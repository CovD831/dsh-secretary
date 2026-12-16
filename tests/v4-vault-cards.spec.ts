import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildConnectorSecretaryTools, buildConnectorWorkerTools, ConnectorGateway, type SpawnLike,
} from '../src/runtime/connectors/index.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { createWorkerGuardExtension, type TaskRecord } from '../src/runtime/worker-guard.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function makeCore(now?: () => Date) {
  const dir = makeTempDir('v4-cards-')
  const store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'memory'), lock: new GitRepoLock() }))
  const appender = createSpineAppender(store, flusher)
  const rulings = new RulingManager(store, appender, bus, now)
  return { dir, store, bus, appender, rulings }
}

function makeFakeCertPair(dir: string): { certPem: string; keyPem: string; otherKeyPem: string } {
  const keyPath = join(dir, 'k.pem'), certPath = join(dir, 'c.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '7', '-subj', '/CN=dsh-vault-test'], { stdio: 'ignore' })
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return {
    certPem: readFileSync(certPath, 'utf8'),
    keyPem: readFileSync(keyPath, 'utf8'),
    otherKeyPem: other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

function makeMockSpawn(handler: (cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => { code: number; stdout?: string; stderr?: string; throwErr?: Error }) {
  const calls: Array<{ cmd: string; args: string[]; keyContent?: string; keyMode?: number; dirMode?: number; askContent?: string; askMode?: number; tmpDir?: string; envPass?: string }> = []
  const spawnImpl = ((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
    const keyIdx = args.indexOf('-i')
    const keyPath = keyIdx >= 0 ? args[keyIdx + 1] : undefined
    const askPath = opts?.env?.['SSH_ASKPASS']
    const tmpDir = keyPath ? join(keyPath, '..') : (askPath ? join(askPath, '..') : undefined)
    calls.push({
      cmd, args: [...args],
      ...(keyPath && existsSync(keyPath) ? { keyContent: readFileSync(keyPath, 'utf8'), keyMode: statSync(keyPath).mode & 0o777 } : {}),
      ...(tmpDir && existsSync(tmpDir) ? { dirMode: statSync(tmpDir).mode & 0o777, tmpDir } : {}),
      ...(askPath && existsSync(askPath) ? { askContent: readFileSync(askPath, 'utf8'), askMode: statSync(askPath).mode & 0o777 } : {}),
      ...(opts?.env?.['DSH_EPHEMERAL_SSH_PASS'] ? { envPass: opts.env['DSH_EPHEMERAL_SSH_PASS'] } : {}),
    })
    const outcome = handler(cmd, args, opts)
    if (outcome.throwErr) throw outcome.throwErr
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean }
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => true
    queueMicrotask(() => {
      if (outcome.stdout) child.stdout.emit('data', Buffer.from(outcome.stdout))
      if (outcome.stderr) child.stderr.emit('data', Buffer.from(outcome.stderr))
      child.emit('close', outcome.code)
    })
    return child
  }) as unknown as SpawnLike
  return { spawnImpl, calls }
}

describe('v4 Multi-Shape Safe Cards (http | ssh | token | tls)', () => {
  it('supports CRUD for all 4 Safe Card kinds with zero-plaintext SQLite/spine storage and SHA-256 fingerprint masking', async () => {
    const certDir = makeTempDir('v4-cert-crud-')
    const { certPem, keyPem } = makeFakeCertPair(certDir)
    const sshPriv = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAACm5vbmU=\n-----END OPENSSH PRIVATE KEY-----'
    const tokSecret = 'vrc_super_secret_token_998877'
    const app = await createBackendApp({ stateDir: makeTempDir('v4-cards-app-'), includeBuiltinDeposits: false })
    const port = await app.start(0)
    try {
      // 1. SSH Safe Card + SHA-256 fingerprint
      const sshRes = await fetch(`http://127.0.0.1:${port}/api/connectors/hk-vps`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'ssh', sshHost: '43.248.10.39', sshPort: 22, sshUser: 'ubuntu', sshAuthType: 'private_key', secret: sshPriv, secondarySecret: 'passphrase_xyz' }),
      })
      expect(sshRes.status).toBe(200)
      const sshPub = (await sshRes.json() as { connector: Record<string, unknown> }).connector
      const expectedSshFp = `SSH-KEY · sha256:${createHash('sha256').update(sshPriv.trim()).digest('hex').slice(0, 8)}`
      expect(sshPub['kind']).toBe('ssh')
      expect(sshPub['baseUrl']).toBe('ssh://ubuntu@43.248.10.39:22')
      expect(sshPub['secretMasked']).toBe(expectedSshFp)
      expect(sshPub['secretMasked']).not.toContain('----')
      expect(sshPub['secondaryConfigured']).toBe(true)

      // 2. Token Safe Card + JSON format validation
      const badJsonRes = await fetch(`http://127.0.0.1:${port}/api/connectors/tok-json`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'token', envVarName: 'MY_CREDS_JSON', tokenFormat: 'json', secret: '{not-valid-json' }),
      })
      expect(badJsonRes.status).toBe(400)
      expect((await badJsonRes.json() as { error: string }).error).toContain('JSON')

      const tokRes = await fetch(`http://127.0.0.1:${port}/api/connectors/vercel-tok`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'token', envVarName: 'VERCEL_TOKEN', serviceHint: 'Vercel CLI', secret: tokSecret }),
      })
      expect(tokRes.status).toBe(200)
      const tokPub = (await tokRes.json() as { connector: Record<string, unknown> }).connector
      expect(tokPub['baseUrl']).toBe('vault://token/vercel-tok')
      expect(tokPub['secretMasked']).toBe('vrc_***8877')

      const tokTest = await fetch(`http://127.0.0.1:${port}/api/connectors/vercel-tok/test`, { method: 'POST' }).then(r => r.json()) as { ok: boolean; preview: string }
      expect(tokTest.ok).toBe(true)
      expect(tokTest.preview).toContain('AES-256-GCM')

      // 3. TLS Safe Card + SHA-256 fingerprints + X.509 pairing test
      const tlsRes = await fetch(`http://127.0.0.1:${port}/api/connectors/mtls-prod`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'tls', serviceHint: 'Prod mTLS', secret: keyPem, secondarySecret: certPem }),
      })
      expect(tlsRes.status).toBe(200)
      const tlsPub = (await tlsRes.json() as { connector: Record<string, unknown> }).connector
      expect(tlsPub['baseUrl']).toBe('vault://tls/mtls-prod')
      expect(tlsPub['secretMasked']).toBe(`TLS-KEY · sha256:${createHash('sha256').update(keyPem.trim()).digest('hex').slice(0, 8)}`)
      expect(tlsPub['secondaryMasked']).toBe(`TLS-CERT · sha256:${createHash('sha256').update(certPem.trim()).digest('hex').slice(0, 8)}`)

      const tlsTest = await fetch(`http://127.0.0.1:${port}/api/connectors/mtls-prod/test`, { method: 'POST' }).then(r => r.json()) as { ok: boolean; preview: string }
      expect(tlsTest.ok).toBe(true)
      expect(tlsTest.preview).toContain('CN=dsh-vault-test')

      // 4. Legacy HTTP defaults kind='http' and zero plaintext leaked in SQLite kv/event_spine
      const httpRes = await fetch(`http://127.0.0.1:${port}/api/connectors/api-one`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ baseUrl: 'https://api.example.com', authKind: 'bearer', secret: 'api_plain_secret_555' }),
      })
      expect(httpRes.status).toBe(200)
      const httpPub = (await httpRes.json() as { connector: Record<string, unknown> }).connector
      expect(httpPub['kind']).toBe('http')

      const listBody = await fetch(`http://127.0.0.1:${port}/api/connectors`).then(r => r.text())
      expect(listBody).not.toContain(sshPriv)
      expect(listBody).not.toContain('passphrase_xyz')
      expect(listBody).not.toContain(tokSecret)
      expect(listBody).not.toContain(keyPem)
      expect(listBody).not.toContain(certPem)
      expect(listBody).not.toContain('api_plain_secret_555')
    } finally {
      await app.close()
    }
  })

  it('blocks SSH option injection, materializes 0600 key with trailing newline & askpass, and always wipes temp dir in finally', async () => {
    const c = makeCore()
    const privKey = '-----BEGIN OPENSSH PRIVATE KEY-----\ntestkeydata123456\n-----END OPENSSH PRIVATE KEY-----'
    const passPhrase = 'pass"with$special!chars'
    let shouldThrow = false
    const mock = makeMockSpawn(() => {
      if (shouldThrow) throw new Error('spawn ENOENT boom')
      return { code: 0, stdout: `Linux hknew 6.1.0 echoed=${privKey}` }
    })
    const gw = new ConnectorGateway({
      stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings,
      spawnImpl: mock.spawnImpl,
    })

    // Option injection checks
    expect(() => gw.upsert({ id: 'bad1', kind: 'ssh', sshHost: '-oProxyCommand=evil' })).toThrow(/非法/)
    expect(() => gw.upsert({ id: 'bad2', kind: 'ssh', sshHost: '1.2.3.4', sshUser: '-oPermitLocalCommand=yes' })).toThrow(/非法/)
    expect(() => gw.upsert({ id: 'bad3', kind: 'ssh', sshHost: '1.2.3.4', sshProxyJump: '-oProxyCommand=evil' })).toThrow(/非法/)
    expect(() => gw.upsert({ id: 'bad4', kind: 'ssh', sshHost: '1.2.3.4', sshPort: 99999 })).toThrow(/端口/)

    gw.upsert({
      id: 'hk-node', kind: 'ssh', sshHost: '43.248.10.39', sshPort: 2222, sshUser: 'deploy',
      sshProxyJump: 'bastion@10.0.0.1:22', secret: privKey, secondarySecret: passPhrase,
    })

    const probe = await gw.testConnection('hk-node')
    expect(probe.ok).toBe(true)
    expect(probe.preview).toContain('Linux hknew')
    expect(probe.preview).not.toContain(privKey)
    expect(probe.preview).toContain('[REDACTED_SECRET]')

    const call = mock.calls[0]!
    expect(call.cmd).toBe('ssh')
    expect(call.args).toContain('-J')
    expect(call.args).toContain('bastion@10.0.0.1:22')
    const sepIdx = call.args.indexOf('--')
    expect(sepIdx).toBeGreaterThan(0)
    expect(call.args[sepIdx + 1]).toBe('deploy@43.248.10.39')
    expect(call.args[sepIdx + 2]).toBe('uname -sr')
    expect(call.dirMode).toBe(0o700)
    expect(call.keyMode).toBe(0o600)
    expect(call.keyContent?.endsWith('\n')).toBe(true)
    expect(call.askMode).toBe(0o700)
    expect(call.askContent).toContain('$DSH_EPHEMERAL_SSH_PASS')
    expect(call.askContent).not.toContain(passPhrase)
    expect(call.envPass).toBe(passPhrase)
    expect(existsSync(call.tmpDir!)).toBe(false)

    // Password auth mode uses PubkeyAuthentication=no
    gw.upsert({ id: 'hk-pw', kind: 'ssh', sshHost: '43.248.10.40', sshAuthType: 'password', secret: 'ssh_pw_998877' })
    const pwProbe = await gw.testConnection('hk-pw')
    expect(pwProbe.ok).toBe(true)
    const pwCall = mock.calls[1]!
    expect(pwCall.args).toContain('PubkeyAuthentication=no')
    expect(pwCall.args).not.toContain('-i')
    expect(pwCall.envPass).toBe('ssh_pw_998877')
    expect(existsSync(pwCall.tmpDir!)).toBe(false)

    // Even when spawnImpl throws synchronously, finally wipes temp dir!
    shouldThrow = true
    const throwProbe = await gw.testConnection('hk-node')
    expect(throwProbe.ok).toBe(false)
    expect(throwProbe.error).toContain('ENOENT')
    expect(existsSync(mock.calls[2]!.tmpDir!)).toBe(false)
  })

  it('verifies X.509 cert/key matching and rejects mismatched or expired certificates', async () => {
    let nowMs = Date.now()
    const c = makeCore(() => new Date(nowMs))
    const certDir = makeTempDir('v4-tls-match-')
    const { certPem, keyPem, otherKeyPem } = makeFakeCertPair(certDir)
    const gw = new ConnectorGateway({ stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings, now: () => new Date(nowMs) })

    gw.upsert({ id: 'tls-ok', kind: 'tls', secret: keyPem, secondarySecret: certPem })
    const ok = await gw.testConnection('tls-ok')
    expect(ok.ok).toBe(true)
    expect(ok.preview).toContain('匹配有效')

    gw.upsert({ id: 'tls-bad', kind: 'tls', secret: otherKeyPem, secondarySecret: certPem })
    const bad = await gw.testConnection('tls-bad')
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain('不匹配')

    nowMs += 30 * 86400_000
    const exp = await gw.testConnection('tls-ok')
    expect(exp.ok).toBe(false)
    expect(exp.error).toContain('过期')
  })

  it('enforces Secretary zero-execution, connector_ssh readOnly & Ruling gates, and connector_exec_env printenv scrubbing', async () => {
    const c = makeCore()
    const mock = makeMockSpawn((_cmd, args) => ({ code: 0, stdout: `ran: ${args.at(-1)}` }))
    const gw = new ConnectorGateway({
      stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings, spawnImpl: mock.spawnImpl,
    })
    const envSecret = 'tok_env_secret_leak_check_778899'
    gw.upsert({ id: 'srv-ro', kind: 'ssh', sshHost: '10.10.0.1', readOnly: true, secret: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----' })
    gw.upsert({ id: 'srv-rw', kind: 'ssh', sshHost: '10.10.0.2', readOnly: false, secret: '-----BEGIN OPENSSH PRIVATE KEY-----\ndef\n-----END OPENSSH PRIVATE KEY-----' })
    gw.upsert({ id: 'tok-cli', kind: 'token', envVarName: 'MY_VAULT_SECRET', secret: envSecret })

    const feeds: Array<Record<string, unknown>> = []
    const secTools = buildConnectorSecretaryTools(() => gw, { appendFeed: e => { feeds.push(e as unknown as Record<string, unknown>) } })
    expect(secTools.map(t => t.name)).toEqual(['connector_list', 'connector_read', 'connector_prompt_connect'])
    expect(secTools.some(t => t.name === 'connector_ssh' || t.name === 'connector_exec_env')).toBe(false)

    // Secretary connector_read cleanly rejects non-HTTP cards
    const secRead = secTools.find(t => t.name === 'connector_read')!
    const nonHttpRead = await secRead.execute('r1', { connectorId: 'srv-ro', path: '/' }, undefined, undefined, undefined as never)
    expect(JSON.parse((nonHttpRead.content[0] as { text: string }).text)).toMatchObject({ ok: false })

    // Secretary connector_prompt_connect emits SSH Safe Card without baseUrl
    const secPrompt = secTools.find(t => t.name === 'connector_prompt_connect')!
    const pRes = await secPrompt.execute('p1', { kind: 'ssh', sshHost: '43.248.10.39', sshUser: 'root', reason: '排查 Nginx' }, undefined, undefined, undefined as never)
    expect(JSON.parse((pRes.content[0] as { text: string }).text)).toMatchObject({ ok: true, kind: 'ssh', baseUrl: 'ssh://root@43.248.10.39:22' })
    expect((feeds[0]?.['meta'] as { connectorPrompt: { kind: string } }).connectorPrompt.kind).toBe('ssh')

    const workerTools = buildConnectorWorkerTools(() => gw, { taskId: 'th-1', workspaceId: 'demo', workDir: c.dir })
    const sshTool = workerTools.find(t => t.name === 'connector_ssh')!
    const envTool = workerTools.find(t => t.name === 'connector_exec_env')!

    // ReadOnly SSH card allows readonly inspection & pipes and blocks mutating/arbitrary interpreters with 403
    const roOk = await sshTool.execute('s1', { connectorId: 'srv-ro', command: 'uname -sr' }, undefined, undefined, undefined as never)
    expect((roOk.details as { ok: boolean }).ok).toBe(true)
    const roPipeOk = await sshTool.execute('s1b', { connectorId: 'srv-ro', command: 'ps aux | grep node' }, undefined, undefined, undefined as never)
    expect((roPipeOk.details as { ok: boolean }).ok).toBe(true)
    for (const badCmd of [
      'systemctl restart nginx', 'python3 -c "import os; os.system(\'id\')"', 'sh -c "id"', 'bash -c "id"',
      'node -e "console.log(1)"', 'nginx -s stop', 'docker rm -f app', 'truncate -s 0 /var/log/app.log',
      'unlink /tmp/x', 'ln -sf /a /b', 'pkill node', 'find /tmp -delete', 'ip addr del 10.0.0.1/24 dev eth0',
      'uname & nginx -s stop', 'sort -o /tmp/x /etc/hosts', 'git -c core.pager=id status', 'rg --pre=sh foo', "sed -n '1e id' /etc/hosts",
    ]) {
      const roDeny = await sshTool.execute('s2', { connectorId: 'srv-ro', command: badCmd }, undefined, undefined, undefined as never)
      expect(JSON.parse((roDeny.content[0] as { text: string }).text).error).toContain('只读锁')
    }

    // Mutating interpreter/stop commands on writable SSH card MUST trigger RulingManager approval!
    const waitMicro = () => new Promise(r => setImmediate(r))
    const pyPromise = sshTool.execute('s2b', { connectorId: 'srv-rw', command: 'python3 -c "print(1)"' }, undefined, undefined, undefined as never)
    await waitMicro()
    const pyRuling = c.rulings.list({ status: 'pending' })[0]!
    expect(pyRuling.maxGrantScope).toBe('persistent')
    c.rulings.resolve(pyRuling.id, { decision: 'reject' })
    expect(JSON.parse(((await pyPromise).content[0] as { text: string }).text).error).toContain('拒绝')

    // Destructive SSH command forces maxGrantScope='once'
    const rmPromise = sshTool.execute('s3', { connectorId: 'srv-rw', command: 'rm -rf /tmp/old', reason: '清理' }, undefined, undefined, undefined as never)
    await waitMicro()
    const rmRuling = c.rulings.list({ status: 'pending' })[0]!
    expect(rmRuling.maxGrantScope).toBe('once')
    expect(rmRuling.grantKey).toBeUndefined()
    c.rulings.resolve(rmRuling.id, { decision: 'approve', grantScope: 'persistent' })
    expect(((await rmPromise).details as { ok: boolean }).ok).toBe(true)

    // Real connector_exec_env spawns Node process reading env and scrubs secret from output!
    const gwReal = new ConnectorGateway({ stateDir: makeTempDir('v4-env-real-'), store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings })
    gwReal.upsert({ id: 'tok-real', kind: 'token', envVarName: 'MY_VAULT_SECRET', secret: envSecret })
    const envToolsReal = buildConnectorWorkerTools(() => gwReal, { taskId: 'th-1', workspaceId: 'demo', workDir: c.dir })
    const envToolReal = envToolsReal.find(t => t.name === 'connector_exec_env')!
    const envPromise = envToolReal.execute('e1', {
      connectorId: 'tok-real',
      command: process.execPath,
      args: ['-e', 'console.log("LEAK=" + process.env.MY_VAULT_SECRET)'],
      reason: '测试环境变量注入脱敏',
    }, undefined, undefined, undefined as never)
    await waitMicro()
    const envRuling = c.rulings.list({ status: 'pending' })[0]!
    expect(envRuling.grantKey).toBe(`connector-env:tok-real:${process.execPath}`)
    c.rulings.resolve(envRuling.id, { decision: 'approve', grantScope: 'once' })
    const envOut = await envPromise
    const envText = (envOut.content[0] as { text: string }).text
    expect((envOut.details as { ok: boolean }).ok).toBe(true)
    expect(envText).toContain('LEAK=[REDACTED_SECRET]')
    expect(envText).not.toContain(envSecret)

    // ReadOnly lock blocks connector_exec_env
    gwReal.upsert({ id: 'tok-real', readOnly: true })
    const envRo = await envToolReal.execute('e2', { connectorId: 'tok-real', command: process.execPath, args: ['-e', '1'] }, undefined, undefined, undefined as never)
    expect(JSON.parse((envRo.content[0] as { text: string }).text).error).toContain('只读锁')

    // Zero-secret M0 spine & SQLite kv audit check
    const spineRows = c.store.db.prepare('SELECT id, value FROM event_spine').all() as Array<{ id: string; value: string }>
    const connEvents = spineRows.filter(r => r.value.includes('connector.ssh_called') || r.value.includes('connector.env_called'))
    expect(connEvents.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(spineRows)).not.toContain(envSecret)
    const kvRows = c.store.db.prepare('SELECT key, value FROM kv').all() as Array<{ key: string; value: string }>
    expect(kvRows.some(r => r.key === 'v4-connectors')).toBe(true)
    expect(JSON.stringify(kvRows)).not.toContain(envSecret)

    // WorkerGuard: readonly blocks connector_exec_env & mutating connector_ssh; coding does not double-prompt
    const mkTask = (mode: 'readonly' | 'coding'): TaskRecord => ({
      id: 'tk-wg', mode, title: 't', prompt: 'p', workDir: c.dir, editMode: 'in-place', status: 'running', createdAt: new Date().toISOString(),
    })
    const runGuard = async (mode: 'readonly' | 'coding', toolName: string, input: unknown) => {
      let handler: ((ev: { toolName: string; toolCallId: string; input: unknown }) => Promise<unknown>) | undefined
      const ext = createWorkerGuardExtension({
        task: mkTask(mode), approvalMode: 'always-ask', verifyCommands: [], signal: new AbortController().signal,
        bus: c.bus, rulings: c.rulings, setStatus: () => undefined, patches: [], verifyResults: [],
      })
      ;(typeof ext === 'function' ? ext : ext.factory)({ on: (ev: string, fn: typeof handler) => { if (ev === 'tool_call') handler = fn } } as never)
      return handler!({ toolName, toolCallId: 'c1', input })
    }
    expect(await runGuard('readonly', 'connector_exec_env', { connectorId: 'tok-real', command: 'printenv' })).toMatchObject({ block: true })
    expect(await runGuard('readonly', 'connector_ssh', { connectorId: 'srv-rw', command: 'rm /tmp/x' })).toMatchObject({ block: true })
    expect(await runGuard('readonly', 'connector_ssh', { connectorId: 'srv-rw', command: 'python3 -c "print(1)"' })).toMatchObject({ block: true })
    expect(await runGuard('readonly', 'connector_ssh', { connectorId: 'srv-rw', command: 'nginx -s stop' })).toMatchObject({ block: true })
    expect(await runGuard('readonly', 'connector_ssh', { connectorId: 'srv-rw', command: 'uname -sr' })).toBeUndefined()
    expect(await runGuard('coding', 'connector_ssh', { connectorId: 'srv-rw', command: 'systemctl restart nginx' })).toBeUndefined()
    expect(await runGuard('coding', 'connector_exec_env', { connectorId: 'tok-real', command: 'vercel' })).toBeUndefined()
    expect(envTool).toBeDefined()
  })
})
