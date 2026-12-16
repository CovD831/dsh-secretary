import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectHallucinatedDispatch } from '../src/runtime/briefing-prompts.ts'
import { buildCapabilityPrompt, classifyCapabilityCommand, resolveCapabilitySandboxOpts } from '../src/runtime/capabilities.ts'
import { buildConnectorSecretaryTools, buildConnectorWorkerTools, ConnectorGateway, ConnectorVault, maskSecret, scrubSecretsFromText } from '../src/runtime/connectors/index.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { buildPrecheckSandboxProfile } from '../src/runtime/patrol-scheduler.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { buildMacOsSandboxProfile, buildSandboxChildEnv, checkReadonlyToolGuard, createSandboxedBashOperations, isHardRedline, isOsSandboxAvailable } from '../src/runtime/sandbox.ts'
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

function makeCore() {
  const dir = makeTempDir('v4-p3-')
  const store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const gitLock = new GitRepoLock()
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'memory'), lock: gitLock }))
  const appender = createSpineAppender(store, flusher)
  const rulings = new RulingManager(store, appender, bus)
  return { dir, store, bus, appender, rulings }
}

describe('Phase 3: Zero-Plaintext Connectors, L2 CLI Capabilities & Vault Sandbox Hardening', () => {
  it('encrypts secrets with AES-256-GCM (0600 files), never exposes plaintext on disk, and scrubs plain/urlencoded/base64 leaks', () => {
    const dir = makeTempDir('v4-p3-vault-')
    const secret = 'ghp_SecretToken9988776655+/='
    const v1 = new ConnectorVault(dir)
    v1.set('github', secret)

    expect(statSync(v1.keyPath).mode & 0o777).toBe(0o600)
    expect(statSync(v1.dataPath).mode & 0o777).toBe(0o600)
    expect(readFileSync(v1.dataPath, 'utf8')).not.toContain(secret)

    // 新实例重新解密读取
    const v2 = new ConnectorVault(dir)
    expect(v2.get('github')).toBe(secret)
    expect(maskSecret(secret)).toBe('ghp_***5+/=')
    expect(maskSecret('short')).toBe('***')

    const echoed = `raw=${secret} url=${encodeURIComponent(secret)} b64=${Buffer.from(secret).toString('base64')}`
    const scrubbed = scrubSecretsFromText(echoed, [secret])
    expect(scrubbed).not.toContain(secret)
    expect(scrubbed).not.toContain(encodeURIComponent(secret))
    expect(scrubbed).not.toContain(Buffer.from(secret).toString('base64'))
    expect(scrubbed).toContain('[REDACTED_SECRET]')

    expect(v2.delete('github')).toBe(true)
    expect(new ConnectorVault(dir).get('github')).toBeUndefined()
  })

  it('enforces SSRF lock, path smuggling lock, 3xx redirect refusal, response scrubbing, and 3-tier approval gates', async () => {
    const c = makeCore()
    const secret = 'tok_gateway_super_secret_123456'
    const calls: Array<{ url: string; method: string; auth: string | null; redirect?: string }> = []
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization'), redirect: init?.redirect })
      if (url.includes('/redirect')) return new Response('', { status: 302, headers: { location: 'https://evil.example/steal' } })
      return new Response(JSON.stringify({ ok: true, leakPlain: secret, leakB64: Buffer.from(secret).toString('base64') }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    const gw = new ConnectorGateway({
      stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings,
      fetchImpl: mockFetch,
      lookupFn: async host => (host === 'api.example.com' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]),
    })

    // 1. SSRF 默认拦截私网/本机
    gw.upsert({ id: 'priv', name: 'Private', baseUrl: 'http://127.0.0.1:9999', authKind: 'bearer', secret })
    await expect(gw.call({ connectorId: 'priv', method: 'GET', path: '/status' })).rejects.toThrow(/私网/)
    gw.upsert({ id: 'priv', allowPrivateHost: true })
    const privRes = await gw.call({ connectorId: 'priv', method: 'GET', path: '/status' })
    expect(privRes.ok).toBe(true)

    // 2. 路径走私与越界拦截 + 3xx 重定向拒绝 + 回包脱敏 + 非信任数据围栏
    const pub = gw.upsert({ id: 'prod', name: 'Prod API', baseUrl: 'https://api.example.com/v1', authKind: 'bearer', secret })
    expect(pub.secretConfigured).toBe(true)
    expect(pub.secretMasked).toBe('tok_***3456')
    expect(JSON.stringify(pub)).not.toContain(secret)

    await expect(gw.call({ connectorId: 'prod', method: 'GET', path: '//evil.com/x' })).rejects.toThrow(/非法/)
    await expect(gw.call({ connectorId: 'prod', method: 'GET', path: 'https://evil.com/x' })).rejects.toThrow(/非法/)
    await expect(gw.call({ connectorId: 'prod', method: 'GET', path: '/../../etc/passwd' })).rejects.toThrow(/穿越/)

    const redir = await gw.call({ connectorId: 'prod', method: 'GET', path: '/redirect' })
    expect(redir.ok).toBe(false)
    expect(redir.error).toContain('重定向')
    expect(calls.at(-1)?.redirect).toBe('manual')

    // 3. GET 免审批直通，真实注入 Authorization，回包彻底擦除明文与 Base64 并包裹围栏
    const getRes = await gw.call({ connectorId: 'prod', method: 'GET', path: '/health' })
    expect(getRes.ok).toBe(true)
    expect(calls.at(-1)?.auth).toBe(`Bearer ${secret}`)
    expect(getRes.body).not.toContain(secret)
    expect(getRes.body).not.toContain(Buffer.from(secret).toString('base64'))
    expect(getRes.wrapped).toContain('[UNTRUSTED_CONNECTOR_DATA connector=prod')

    // 4. POST 挂审批且支持 persistent 跨次静默放行
    const waitMicro = () => new Promise(r => setImmediate(r))
    const postPromise = gw.call({ connectorId: 'prod', method: 'POST', path: '/deployments/run', body: { ref: 'main' } }, { taskId: 'th-1', workspaceId: 'demo' })
    await waitMicro()
    const pendingPost = c.rulings.list({ status: 'pending' })
    expect(pendingPost).toHaveLength(1)
    expect(pendingPost[0]?.maxGrantScope).toBe('persistent')
    expect(pendingPost[0]?.grantKey).toBe('connector:prod:POST /deployments/run')
    c.rulings.resolve(pendingPost[0]!.id, { decision: 'approve', grantScope: 'persistent' })
    expect((await postPromise).ok).toBe(true)

    // 第二次同前缀 POST 静默放行（0 新弹窗）
    const post2 = await gw.call({ connectorId: 'prod', method: 'POST', path: '/deployments/run', body: { ref: 'main' } }, { taskId: 'th-2', workspaceId: 'demo' })
    expect(post2.ok).toBe(true)
    expect(c.rulings.list({ status: 'pending' })).toHaveLength(0)

    // 5. DELETE 与 /tokens 敏感路径强制 once（不可升格 persistent）
    const delPromise = gw.call({ connectorId: 'prod', method: 'DELETE', path: '/deployments/1' }, { taskId: 'th-1', workspaceId: 'demo' })
    await waitMicro()
    const pendingDel = c.rulings.list({ status: 'pending' })
    expect(pendingDel).toHaveLength(1)
    expect(pendingDel[0]?.maxGrantScope).toBe('once')
    expect(pendingDel[0]?.grantKey).toBeUndefined()
    c.rulings.resolve(pendingDel[0]!.id, { decision: 'approve', grantScope: 'persistent' })
    expect((await delPromise).ok).toBe(true)

    const tokPromise = gw.call({ connectorId: 'prod', method: 'POST', path: '/tokens/create' }, { taskId: 'th-1', workspaceId: 'demo' })
    await waitMicro()
    const pendingTok = c.rulings.list({ status: 'pending' })
    expect(pendingTok[0]?.maxGrantScope).toBe('once')
    c.rulings.resolve(pendingTok[0]!.id, { decision: 'reject' })
    await expect(tokPromise).rejects.toThrow(/拒绝/)

    // 6. 全局只读锁拒绝写操作；总秘工具严格只读且不含 connector_call
    gw.upsert({ id: 'prod', readOnly: true })
    await expect(gw.call({ connectorId: 'prod', method: 'POST', path: '/deployments/run' }, { taskId: 'th-1', workspaceId: 'demo' })).rejects.toThrow(/全局只读锁/)
    const secTools = buildConnectorSecretaryTools(() => gw)
    expect(secTools.map(t => t.name)).toEqual(['connector_list', 'connector_read'])
    expect(detectHallucinatedDispatch('已为您查询连接器状态', new Set(['connector_read']))).toBe(false)
    const workerTools = buildConnectorWorkerTools(() => gw, { taskId: 'th-1', workspaceId: 'demo' })
    expect(workerTools.map(t => t.name)).toEqual(['connector_list', 'connector_call', 'connector_ssh', 'connector_exec_env'])
  })

  it('classifies L2 gh/wrangler commands, hardens Seatbelt profiles against vault reads, and exempts connector API paths from local FS guard', () => {
    // 1. L2 CLI 只读 vs 写入审批分流
    expect(classifyCapabilityCommand('gh pr list --limit 10')).toMatchObject({ capability: 'github', action: 'readonly' })
    expect(classifyCapabilityCommand('gh pr merge 42 --squash')).toMatchObject({ capability: 'github', action: 'spend' })
    expect(classifyCapabilityCommand('gh auth token')).toMatchObject({ capability: 'github', action: 'spend' })
    expect(classifyCapabilityCommand('gh api /repos/a/b/issues -X POST -f title=hi')).toMatchObject({ capability: 'github', action: 'spend' })
    expect(classifyCapabilityCommand('gh api /repos/a/b/issues')).toMatchObject({ capability: 'github', action: 'readonly' })
    expect(classifyCapabilityCommand('wrangler deployments list')).toMatchObject({ capability: 'cloudflare', action: 'readonly' })
    expect(classifyCapabilityCommand('wrangler deploy')).toMatchObject({ capability: 'cloudflare', action: 'spend' })
    expect(classifyCapabilityCommand('wrangler secret put API_KEY')).toMatchObject({ capability: 'cloudflare', action: 'spend' })

    const capOpts = resolveCapabilitySandboxOpts(['github', 'cloudflare'], '/tmp/home')
    expect(capOpts.preserveXdgConfig).toBe(true)
    expect(capOpts.extraWriteDirs).toContain('/tmp/home/.config/gh')
    expect(capOpts.extraWriteDirs).toContain('/tmp/home/.wrangler')
    expect(buildCapabilityPrompt(['github', 'cloudflare'], '/tmp/ws')).toContain('gh pr list')
    expect(buildCapabilityPrompt(['github', 'cloudflare'], '/tmp/ws')).toContain('wrangler deploy')

    // 2. Seatbelt 禁读连接器密钥库 + 子进程剥离 SECRETARY_VAULT_KEY + 硬红线拦 bash 读 vault
    const stateDir = makeTempDir('v4-p3-sb-')
    const sb = buildMacOsSandboxProfile('/tmp', [], [join(stateDir, 'connectors')])
    expect(sb).toContain('connectors/vault')
    expect(sb).toContain(join(stateDir, 'connectors'))
    const preSb = buildPrecheckSandboxProfile('/tmp', stateDir)
    expect(preSb).toContain('connectors/vault')

    const childEnv = buildSandboxChildEnv({ PATH: '/usr/bin', SECRETARY_VAULT_KEY: 'super-secret-base64' })
    expect(childEnv['SECRETARY_VAULT_KEY']).toBeUndefined()
    expect(isHardRedline('bash', { command: 'cat ~/.dsh-secretary-v3/connectors/vault.key' }, '/tmp')).toBeTruthy()

    // 3. 连接器工具的 HTTP 相对 path 不被本地文件系统路径守卫误杀
    expect(checkReadonlyToolGuard('connector_read', { connectorId: 'prod', path: '/repos/a/b' }, '/tmp/work')).toBeUndefined()
    expect(checkReadonlyToolGuard('connector_call', { connectorId: 'prod', method: 'GET', path: '/tokens/info' }, '/tmp/work')).toBeUndefined()
  })

  it('enforces real OS Seatbelt vault.key read denial and prevents double-prompting on connector_call in worker-guard', async () => {
    const c = makeCore()
    const vault = new ConnectorVault(c.dir)
    vault.set('gh', 'ghp_seatbelt_secret_000111222')

    if (isOsSandboxAvailable()) {
      const workDir = makeTempDir('v4-p3-work-')
      const sb = createSandboxedBashOperations(workDir, {
        extraDenyReadDirs: [join(c.dir, 'connectors')],
      })
      let out = ''
      const res = await sb.operations.exec(`cat "${vault.keyPath}"`, workDir, {
        onData: buf => { out += buf.toString('utf8') },
      })
      expect(res.exitCode).not.toBe(0)
      expect(out).not.toContain(readFileSync(vault.keyPath, 'utf8').trim())
    }

    // worker-guard: readonly 拦截 connector_call POST，允许 GET；coding+always-ask 不对 connector_call 二次弹窗
    const mkTask = (mode: 'readonly' | 'coding'): TaskRecord => ({
      id: 'tk-g1', mode, title: 't', prompt: 'p', workDir: c.dir, editMode: 'in-place',
      status: 'running', createdAt: new Date().toISOString(),
    })
    const runHook = async (mode: 'readonly' | 'coding', input: unknown) => {
      let handler: ((ev: { toolName: string; toolCallId: string; input: unknown }) => Promise<unknown>) | undefined
      const ext = createWorkerGuardExtension({
        task: mkTask(mode), approvalMode: 'always-ask', verifyCommands: [],
        signal: new AbortController().signal, bus: c.bus, rulings: c.rulings,
        setStatus: () => undefined, patches: [], verifyResults: [],
      })
      const factory = typeof ext === 'function' ? ext : ext.factory
      factory({ on: (ev: string, fn: typeof handler) => { if (ev === 'tool_call') handler = fn } } as never)
      return handler!({ toolName: 'connector_call', toolCallId: 'c1', input })
    }
    expect(await runHook('readonly', { connectorId: 'gh', method: 'POST', path: '/x' })).toMatchObject({ block: true })
    expect(await runHook('readonly', { connectorId: 'gh', method: 'GET', path: '/x' })).toBeUndefined()
    expect(await runHook('coding', { connectorId: 'gh', method: 'POST', path: '/x' })).toBeUndefined()
    expect(c.rulings.list({ status: 'pending' })).toHaveLength(0)
  })

  it('wires /api/connectors CRUD & /test end-to-end on createBackendApp against a live local HTTP token server', async () => {
    const secret = 'tok_live_http_test_998877'
    const upstream = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${secret}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ service: 'mock-server', ok: true, echoed: secret }))
    })
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', () => r()))
    const upPort = (upstream.address() as { port: number }).port

    const stateDir = makeTempDir('v4-p3-app-')
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    const port = await app.start(0)
    try {
      const presets = await fetch(`http://127.0.0.1:${port}/api/connectors/presets`).then(r => r.json()) as { presets: Array<{ id: string }> }
      expect(presets.presets.map(p => p.id)).toEqual(expect.arrayContaining(['github', 'cloudflare', 'vercel', 'custom']))

      const saved = await fetch(`http://127.0.0.1:${port}/api/connectors/my-srv`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '自建测试服', preset: 'custom', baseUrl: `http://127.0.0.1:${upPort}`,
          authKind: 'bearer', probePath: '/status', allowPrivateHost: true, secret,
        }),
      }).then(r => r.json()) as { connector: { id: string; secretConfigured: boolean; secretMasked?: string } }
      expect(saved.connector.id).toBe('my-srv')
      expect(saved.connector.secretConfigured).toBe(true)
      expect(saved.connector.secretMasked).toBe('tok_***8877')
      expect(JSON.stringify(saved)).not.toContain(secret)

      const tested = await fetch(`http://127.0.0.1:${port}/api/connectors/my-srv/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }).then(r => r.json()) as { ok: boolean; status: number; preview: string }
      expect(tested.ok).toBe(true)
      expect(tested.status).toBe(200)
      expect(tested.preview).toContain('mock-server')
      expect(tested.preview).not.toContain(secret)

      const del = await fetch(`http://127.0.0.1:${port}/api/connectors/my-srv`, { method: 'DELETE' }).then(r => r.json()) as { ok: boolean; items: unknown[] }
      expect(del.ok).toBe(true)
      expect(del.items).toHaveLength(0)
    } finally {
      await app.close()
      await new Promise<void>(r => upstream.close(() => r()))
    }
  })
})
