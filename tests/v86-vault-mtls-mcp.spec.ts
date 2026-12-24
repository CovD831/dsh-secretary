import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectorGateway, type SpawnLike } from '../src/runtime/connectors/index.ts'
import { mtlsHttpsFetch, type MtlsCredentials } from '../src/runtime/connectors/mtls-fetch.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { listEnabledMcpConfigs, McpRegistry, resolveSessionMcpWiring } from '../src/runtime/mcp-registry.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
const mkTmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); temps.push(d); return d }
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }) })

function makeCore() {
  const dir = mkTmp('v86-core-'), store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus(), appender = createSpineAppender(store, { kick: () => {} })
  return { dir, store, bus, appender, rulings: new RulingManager(store, appender, bus) }
}

function makeMtlsPki(dir: string) {
  const caKey = join(dir, 'ca.key'), caCert = join(dir, 'ca.crt')
  const srvKey = join(dir, 'srv.key'), srvCsr = join(dir, 'srv.csr'), srvCert = join(dir, 'srv.crt'), srvExt = join(dir, 'srv.ext')
  const cliKey = join(dir, 'cli.key'), cliCsr = join(dir, 'cli.csr'), cliCert = join(dir, 'cli.crt')
  const otherKey = join(dir, 'other.key'), otherCert = join(dir, 'other.crt')
  writeFileSync(srvExt, 'subjectAltName=IP:127.0.0.1,DNS:localhost\n')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '7', '-subj', '/CN=v86-test-ca'], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', srvKey, '-out', srvCsr, '-subj', '/CN=127.0.0.1'], { stdio: 'ignore' })
  execFileSync('openssl', ['x509', '-req', '-in', srvCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', srvCert, '-days', '7', '-extfile', srvExt], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', cliKey, '-out', cliCsr, '-subj', '/CN=v86-client'], { stdio: 'ignore' })
  execFileSync('openssl', ['x509', '-req', '-in', cliCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', cliCert, '-days', '7'], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', otherKey, '-out', otherCert, '-days', '7', '-subj', '/CN=rogue-client'], { stdio: 'ignore' })
  return {
    ca: readFileSync(caCert, 'utf8'), srvKey: readFileSync(srvKey, 'utf8'), srvCert: readFileSync(srvCert, 'utf8'),
    cliKey: readFileSync(cliKey, 'utf8'), cliCert: readFileSync(cliCert, 'utf8'),
    otherKey: readFileSync(otherKey, 'utf8'), otherCert: readFileSync(otherCert, 'utf8'),
  }
}

describe('v86 Vault Ref Guard, Zero-Dep mTLS, MCP Vault Migration & Overview', () => {
  it('1. real node:https mTLS handshake succeeds, rejects missing/untrusted client cert & rejects http:// tlsRefId', async () => {
    const pki = makeMtlsPki(mkTmp('v86-pki-')), c = makeCore()
    const srv = createHttpsServer({
      key: pki.srvKey, cert: pki.srvCert, ca: pki.ca, requestCert: true, rejectUnauthorized: true,
    }, (req, res) => {
      if (req.url === '/redirect') { res.writeHead(302, { location: 'https://evil.example/steal' }); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, auth: req.headers.authorization ?? null }))
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port
    try {
      const gw = new ConnectorGateway({ stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings })
      gw.upsert({ id: 'mtls-ca', kind: 'tls', secret: pki.cliKey, secondarySecret: pki.cliCert, caSecret: pki.ca })
      expect((await gw.testConnection('mtls-ca')).ok).toBe(true)
      expect((await gw.testConnection('mtls-ca')).preview).toContain('CA 已校验')
      expect(gw.getPublic('mtls-ca')?.caConfigured).toBe(true)
      expect(gw.getPublic('mtls-ca')?.caMasked).toMatch(/^TLS-CA · sha256:/)

      gw.upsert({ id: 'bad-ca', kind: 'tls', secret: pki.cliKey, secondarySecret: pki.cliCert, caSecret: 'not-a-pem' })
      expect((await gw.testConnection('bad-ca')).ok).toBe(false)

      expect(() => gw.upsert({ id: 'bad-http', kind: 'http', baseUrl: `http://127.0.0.1:${port}`, tlsRefId: 'mtls-ca', authKind: 'none' })).toThrow(/https/)
      gw.upsert({ id: 'mtls-api', kind: 'http', baseUrl: `https://127.0.0.1:${port}`, allowPrivateHost: true, authKind: 'none', tlsRefId: 'mtls-ca' })
      expect(() => gw.upsert({ id: 'mtls-api', baseUrl: `http://127.0.0.1:${port}` })).toThrow(/https/)

      const okRes = await gw.call({ connectorId: 'mtls-api', method: 'GET', path: '/hello' })
      expect(okRes.ok).toBe(true)
      expect(JSON.parse(okRes.body)).toMatchObject({ ok: true })

      const redir = await gw.call({ connectorId: 'mtls-api', method: 'GET', path: '/redirect' })
      expect(redir.ok).toBe(false)
      expect(redir.status).toBe(302)

      await expect(mtlsHttpsFetch(`http://127.0.0.1:${port}/x`, { method: 'GET', headers: {}, mtls: { cert: pki.cliCert, key: pki.cliKey } })).rejects.toThrow(/HTTPS/)
      await expect(mtlsHttpsFetch(`https://127.0.0.1:${port}/x`, { method: 'GET', headers: {}, mtls: { cert: pki.otherCert, key: pki.otherKey, ca: pki.ca } })).rejects.toThrow()

      let seenMtls: MtlsCredentials | undefined
      const gwStub = new ConnectorGateway({
        stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings,
        fetchImpl: async (_u, init) => { seenMtls = (init as RequestInit & { mtls?: MtlsCredentials }).mtls; return new Response('stub-ok', { status: 200 }) },
      })
      const stubRes = await gwStub.call({ connectorId: 'mtls-api', method: 'GET', path: '/stub' })
      expect(stubRes.ok).toBe(true)
      expect(seenMtls?.ca).toContain('BEGIN CERTIFICATE')
      expect(() => gw.remove('mtls-ca')).toThrow(/引用/)
    } finally {
      await new Promise<void>(r => srv.close(() => r()))
      c.store.close()
    }
  })

  it('2. migrates legacy plaintext mcp.json atomically to shared vault, scrubs custom secrets & cleans up on delete', async () => {
    const c = makeCore(), mcpPath = join(c.dir, 'mcp.json')
    mkdirSync(c.dir, { recursive: true })
    writeFileSync(mcpPath, JSON.stringify({
      mcpServers: {
        legacy_stdio: { command: 'node', args: ['srv.js'], env: { API_TOKEN: 'legacy-env-secret-1234' }, exposure: 'deferred' },
        legacy_http: { type: 'streamable-http', url: 'https://mcp.example.com/v1', headers: { Authorization: 'Bearer legacy-hdr-secret-5678' } },
      },
    }, null, 2))
    const gw = new ConnectorGateway({ stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings })
    const mcp = new McpRegistry({ stateDir: c.dir, vault: gw.vault })
    const diskText = readFileSync(mcpPath, 'utf8')
    expect(diskText).not.toContain('legacy-env-secret-1234')
    expect(diskText).not.toContain('legacy-hdr-secret-5678')
    expect(diskText).toContain('secretEnvKeys')
    expect(diskText).toContain('secretHeaderKeys')

    const enabled = listEnabledMcpConfigs(c.dir, gw.vault)
    expect(enabled.find(x => x.name === 'legacy_stdio')?.config.env?.API_TOKEN).toBe('legacy-env-secret-1234')
    expect(enabled.find(x => x.name === 'legacy_http')?.config.headers?.Authorization).toBe('Bearer legacy-hdr-secret-5678')

    mcp.upsertServer('legacy_stdio', { description: 'keep', env: { API_TOKEN: '***1234' } })
    expect(gw.vault.get('mcp:legacy_stdio:env:API_TOKEN')).toBe('legacy-env-secret-1234')

    gw.vault.set('custom-short', 'z9x8c7v6')
    const wiring = resolveSessionMcpWiring(c.dir, 'coding', gw.vault)
    const scrubExt = wiring.extensions.find(e => typeof e !== 'function' && e.name === 'v4-mcp-vault-scrub')!
    let onToolResult: ((ev: { toolName: string; content: Array<{ type: string; text: string }> }) => unknown) | undefined
    ;(typeof scrubExt === 'function' ? scrubExt : scrubExt.factory)({ on: (ev: string, fn: typeof onToolResult) => { if (ev === 'tool_result') onToolResult = fn } } as never)
    const scrubbed = onToolResult!({ toolName: 'mcp__legacy_stdio__ping', content: [{ type: 'text', text: 'leak=z9x8c7v6' }] }) as { content: Array<{ text: string }> }
    expect(scrubbed.content[0]!.text).toBe('leak=[REDACTED_SECRET]')

    mcp.deleteServer('legacy_stdio')
    expect(gw.vault.has('mcp:legacy_stdio:env:API_TOKEN')).toBe(false)
    expect(existsSync(mcpPath)).toBe(true)
    c.store.close()
  })

  it('3. secretRefId single-hop reuse across HTTP/SSH/MCP, live rotation & 409 delete protection', async () => {
    const c = makeCore(), seenAuth: string[] = [], sshPasses: string[] = []
    const spawnImpl = ((_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      if (opts.env?.DSH_EPHEMERAL_SSH_PASS) sshPasses.push(opts.env.DSH_EPHEMERAL_SSH_PASS)
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean }
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true
      queueMicrotask(() => { child.stdout.emit('data', Buffer.from('Linux 6.1')); child.emit('close', 0) })
      return child
    }) as unknown as SpawnLike
    const mcp = new McpRegistry({ stateDir: c.dir })
    const gw = new ConnectorGateway({
      stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings, vault: mcp.vault,
      spawnImpl, getExternalRefs: () => mcp.listVaultRefs(),
      fetchImpl: async (_u, init) => { seenAuth.push(String((init?.headers as Record<string, string>)?.Authorization ?? '')); return new Response('ok', { status: 200 }) },
    })

    gw.upsert({ id: 'shared-tok', kind: 'token', secret: 'tok_v1_alpha_1111' })
    expect(() => gw.upsert({ id: 'self-ref', kind: 'http', baseUrl: 'https://api.example.com', secretRefId: 'self-ref' })).toThrow(/自引用/)
    expect(() => gw.upsert({ id: 'miss-ref', kind: 'http', baseUrl: 'https://api.example.com', secretRefId: 'nope-tok' })).toThrow(/不存在/)

    gw.upsert({ id: 'api-ref', kind: 'http', baseUrl: 'https://api.example.com', allowPrivateHost: true, secretRefId: 'shared-tok' })
    expect(gw.getPublic('api-ref')?.secretConfigured).toBe(true)
    expect(gw.getPublic('api-ref')?.secretMasked).toContain('ref:shared-tok')
    expect((await gw.call({ connectorId: 'api-ref', method: 'GET', path: '/a' })).ok).toBe(true)
    expect(seenAuth.at(-1)).toBe('Bearer tok_v1_alpha_1111')

    gw.upsert({ id: 'shared-tok', secret: 'tok_v2_beta_2222' })
    expect((await gw.call({ connectorId: 'api-ref', method: 'GET', path: '/b' })).ok).toBe(true)
    expect(seenAuth.at(-1)).toBe('Bearer tok_v2_beta_2222')

    gw.upsert({ id: 'ssh-ref', kind: 'ssh', sshHost: '10.0.0.5', sshAuthType: 'password', secretRefId: 'shared-tok' })
    expect((await gw.testConnection('ssh-ref')).ok).toBe(true)
    expect(sshPasses.at(-1)).toBe('tok_v2_beta_2222')

    mcp.upsertServer('mcp_http', { type: 'http', url: 'https://mcp.example.com/h', secretRefId: 'shared-tok' })
    mcp.upsertServer('mcp_hdr', { type: 'http', url: 'https://mcp.example.com/c', secretRefId: 'shared-tok', secretRefHeader: 'X-Api-Token' })
    mcp.upsertServer('mcp_stdio', { command: 'node', args: ['s.js'], secretRefId: 'shared-tok', secretRefEnv: 'SHARED_API_TOKEN' })
    const cfgs = listEnabledMcpConfigs(c.dir, gw.vault)
    expect(cfgs.find(x => x.name === 'mcp_http')?.config.headers?.Authorization).toBe('Bearer tok_v2_beta_2222')
    expect(cfgs.find(x => x.name === 'mcp_hdr')?.config.headers?.['X-Api-Token']).toBe('tok_v2_beta_2222')
    expect(cfgs.find(x => x.name === 'mcp_stdio')?.config.env?.SHARED_API_TOKEN).toBe('tok_v2_beta_2222')

    expect(gw.getPublic('shared-tok')?.referencedBy?.length).toBe(5)
    let delErr: { statusCode?: number; message?: string } | undefined
    try { gw.remove('shared-tok') } catch (e) { delErr = e as { statusCode?: number; message?: string } }
    expect(delErr?.statusCode).toBe(409)

    gw.upsert({ id: 'api-ref', clearSecretRef: true })
    gw.upsert({ id: 'ssh-ref', secretRefId: '' })
    mcp.upsertServer('mcp_http', { secretRefId: '' })
    mcp.upsertServer('mcp_hdr', { secretRefId: '' })
    mcp.upsertServer('mcp_stdio', { secretRefId: '' })
    expect(gw.remove('shared-tok')).toBe(true)
    c.store.close()
  })

  it('4. GET /api/vault/overview aggregates all 5 domains with zero plaintext secrets & HTTP 409 delete guard', async () => {
    const app = await createBackendApp({ stateDir: mkTmp('v86-app-'), includeBuiltinDeposits: false })
    const port = await app.start(0), base = `http://127.0.0.1:${port}`
    try {
      const secrets = { tok: 'tok_overview_secret_1111', api: 'api_overview_secret_2222', prov: 'sk-prov-overview-3333', mcp: 'mcp_overview_secret_4444', notif: 'notif_overview_secret_5555', relay: 'relay_overview_secret_6666' }
      const r1 = await fetch(`${base}/api/connectors/ov-tok`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'token', secret: secrets.tok }) })
      expect(r1.status).toBe(200)
      const r2 = await fetch(`${base}/api/connectors/ov-api`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'http', baseUrl: 'https://api.example.com', secret: secrets.api, secretRefId: 'ov-tok' }) })
      expect(r2.status).toBe(200)
      app.host.providers.upsertProvider({ id: 'ovp', name: 'OV Provider', api: 'openai-completions', baseUrl: 'https://llm.example.com/v1', apiKey: secrets.prov, models: [{ id: 'm1', name: 'M1' }] })
      app.mcp.upsertServer('ov_mcp', { command: 'node', args: ['x.js'], env: { MY_KEY: secrets.mcp }, secretRefId: 'ov-tok' })
      app.host.vault.set('notif:feishu:url', `https://open.feishu.cn/open-apis/bot/v2/hook/${secrets.notif}`)
      app.host.vault.set('notif:feishu:secret', secrets.notif)
      app.host.vault.set('mobile:relay-key', secrets.relay)

      expect((await fetch(`${base}/api/connectors/ov-tok`, { method: 'DELETE' })).status).toBe(409)
      const res = await fetch(`${base}/api/vault/overview`)
      expect(res.status).toBe(200)
      const text = await res.text()
      for (const s of Object.values(secrets)) expect(text).not.toContain(s)
      const { entries } = JSON.parse(text) as { entries: Array<{ domain: string; ownerId: string; configured: boolean }> }
      const domains = new Set(entries.map(e => e.domain))
      expect([...domains].sort()).toEqual(['connector', 'mcp', 'provider', 'system', 'vault'])
      expect(entries.every(e => e.configured)).toBe(true)
    } finally {
      await app.close()
    }
  })
})
