import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import {
  buildConnectorWorkerTools, CONNECTOR_PRESETS, ConnectorGateway, ConnectorProxyServer, createSecretScrubStream,
} from '../src/runtime/connectors/index.ts'
import { ClaudeDirectDriver } from '../src/runtime/direct-threads/claude-driver.ts'
import { CodexAppServerDriver } from '../src/runtime/direct-threads/codex-driver.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { buildSandboxChildEnv } from '../src/runtime/process-control.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'
import { collectBlockedLocalPorts } from '../src/server/app-routes.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
const cleanups: Array<() => Promise<void>> = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

async function startHttpServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ origin: string; port: number; close: () => Promise<void> }> {
  const srv = createServer(handler)
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  const close = () => new Promise<void>(resolve => srv.close(() => resolve()))
  cleanups.push(close)
  return { origin: `http://127.0.0.1:${port}`, port, close }
}

afterEach(async () => {
  vi.unstubAllEnvs()
  while (cleanups.length) await cleanups.pop()!().catch(() => undefined)
  while (temps.length) { try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ } }
})

function makeCore() {
  const dir = mkTmp('v817-proxy-')
  const store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
  const appender = createSpineAppender(store, flusher)
  const rulings = new RulingManager(store, appender, bus)
  cleanups.push(async () => { store.close() })
  return { dir, store, bus, appender, rulings }
}

describe('MECH-051: Native-first XDG passthrough & Loopback Connector Proxy', () => {
  it('buildSandboxChildEnv preserves XDG_CONFIG_HOME/XDG_DATA_HOME when preserveXdgConfig=true while keeping XDG_CACHE_HOME in pm-cache', () => {
    const preserved = buildSandboxChildEnv({ XDG_CONFIG_HOME: '/Users/demo/.config', XDG_DATA_HOME: '/Users/demo/.local/share' }, '/tmp/sb-1', { preserveXdgConfig: true })
    expect(preserved.XDG_CONFIG_HOME).toBe('/Users/demo/.config')
    expect(preserved.XDG_DATA_HOME).toBe('/Users/demo/.local/share')
    expect(preserved.XDG_CACHE_HOME).toBe('/tmp/sb-1/pm-cache')
    expect(preserved.TMPDIR).toBe('/tmp/sb-1')

    const isolated = buildSandboxChildEnv({ XDG_CONFIG_HOME: '/Users/demo/.config', XDG_DATA_HOME: '/Users/demo/.local/share' }, '/tmp/sb-1')
    expect(isolated.XDG_CONFIG_HOME).toBe('/tmp/sb-1/pm-cache/config')
    expect(isolated.XDG_DATA_HOME).toBe('/tmp/sb-1/pm-cache/data')
    expect(isolated.XDG_CACHE_HOME).toBe('/tmp/sb-1/pm-cache')
  })

  it('ConnectorProxyServer enforces token auth, zero-plaintext catalog, auth injection, split-chunk SSE scrubbing, and binary streaming', async () => {
    const c = makeCore()
    const bearerSecret = 'sk-relay-split-secret-99887766'
    const basicUser = 'alice'
    const basicPass = 'pass_basic_secret_123456'
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x01])
    const seenAuthHeaders: Array<Record<string, string | string[] | undefined>> = []

    const upstream = await startHttpServer((req, res) => {
      seenAuthHeaders.push({ authorization: req.headers.authorization, cookie: req.headers.cookie, 'x-api-key': req.headers['x-api-key'], url: req.url })
      if (req.url?.startsWith('/sse')) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-echo-secret': `leak-${bearerSecret}`, 'set-cookie': 'sid=private' })
        res.write(`data: {"chunk":1,"val":"${bearerSecret.slice(0, 12)}`)
        setTimeout(() => {
          res.write(`${bearerSecret.slice(12)}","b64":"${Buffer.from(bearerSecret).toString('base64')}"}\n\n`)
          res.end()
        }, 15)
        return
      }
      if (req.url?.startsWith('/image')) {
        res.writeHead(200, { 'content-type': 'image/png', 'x-key-leak': bearerSecret })
        res.end(pngBytes)
        return
      }
      if (req.url?.startsWith('/redirect')) {
        res.writeHead(302, { location: 'https://evil.example/steal' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, query: req.url }))
    })

    const gw = new ConnectorGateway({
      stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    gw.upsert({ id: 'relay-up', name: 'Relay Upstream', preset: 'relay', baseUrl: upstream.origin, authKind: 'bearer', allowPrivateHost: true, secret: bearerSecret })
    gw.upsert({ id: 'basic-up', name: 'Basic Upstream', preset: 'custom', baseUrl: upstream.origin, authKind: 'basic', allowPrivateHost: true, secondarySecret: basicUser, secret: basicPass })
    gw.upsert({ id: 'hdr-up', name: 'Header Upstream', preset: 'custom', baseUrl: upstream.origin, authKind: 'header', authHeaderName: 'X-Custom-Key', allowPrivateHost: true, secret: 'hdr_secret_value_1234' })
    gw.upsert({ id: 'qry-up', name: 'Query Upstream', preset: 'custom', baseUrl: upstream.origin, authKind: 'query', authQueryParam: 'api_key', allowPrivateHost: true, secret: 'qry_secret_value_1234' })
    gw.upsert({ id: 'disabled-up', name: 'Disabled', preset: 'custom', baseUrl: upstream.origin, enabled: false, secret: 'disabled_sec_1234' })
    gw.upsert({ id: 'ssh-box', kind: 'ssh', name: 'SSH', sshHost: '10.0.0.2', sshUser: 'root', secret: 'ssh_priv_key_1234' })
    gw.upsert({ id: 'tok-box', kind: 'token', name: 'Tok', envVarName: 'MY_TOK', secret: 'tok_vault_only_1234' })

    const proxy = new ConnectorProxyServer({ gateway: gw })
    const proxyOrigin = await proxy.start()
    cleanups.push(() => proxy.close())

    // Missing / invalid token -> 401
    expect((await fetch(`${proxyOrigin}/c`)).status).toBe(401)
    expect((await fetch(`${proxyOrigin}/c`, { headers: { authorization: 'Bearer cp_bogus' } })).status).toBe(401)

    const token = proxy.issueToken({ threadId: 'th-1', workspaceId: 'ws-1' })

    // GET /c zero-plaintext catalog
    const catRes = await fetch(`${proxyOrigin}/c`, { headers: { authorization: `Bearer ${token}` } })
    expect(catRes.status).toBe(200)
    const catJson = await catRes.json() as { connectors: Array<Record<string, unknown>> }
    const ids = catJson.connectors.map(x => x.id)
    expect(ids).toEqual(expect.arrayContaining(['relay-up', 'basic-up', 'hdr-up', 'qry-up']))
    expect(ids).not.toContain('disabled-up')
    expect(ids).not.toContain('ssh-box')
    expect(ids).not.toContain('tok-box')
    const rawCat = JSON.stringify(catJson)
    expect(rawCat).not.toContain(bearerSecret)
    expect(rawCat).not.toContain('secretMasked')
    expect(catJson.connectors.find(x => x.id === 'relay-up')?.proxyBaseUrl).toBe(`${proxyOrigin}/c/relay-up`)

    // Auth injection + caller header stripping + split-chunk SSE scrubbing + response header scrubbing
    const sseRes = await fetch(`${proxyOrigin}/c/relay-up/sse`, {
      headers: { authorization: `Bearer ${token}`, cookie: 'attacker=1', 'x-api-key': 'spoofed' },
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('set-cookie')).toBeNull()
    expect(sseRes.headers.get('x-echo-secret')).not.toContain(bearerSecret)
    const sseBody = await sseRes.text()
    expect(sseBody).not.toContain(bearerSecret)
    expect(sseBody).not.toContain(Buffer.from(bearerSecret).toString('base64'))
    expect(sseBody).toContain('[REDACTED_SECRET]')
    expect(seenAuthHeaders[0]?.authorization).toBe(`Bearer ${bearerSecret}`)
    expect(seenAuthHeaders[0]?.cookie).toBeUndefined()
    expect(seenAuthHeaders[0]?.['x-api-key']).toBeUndefined()

    // Binary image passthrough without corruption + header scrubbing
    const imgRes = await fetch(`${proxyOrigin}/c/relay-up/image`, { headers: { authorization: `Bearer ${token}` } })
    expect(imgRes.status).toBe(200)
    expect(imgRes.headers.get('x-key-leak')).not.toContain(bearerSecret)
    const gotBytes = Buffer.from(await imgRes.arrayBuffer())
    expect(gotBytes.equals(pngBytes)).toBe(true)

    // Basic / Header / Query injection
    await fetch(`${proxyOrigin}/c/basic-up/ping`, { headers: { 'x-dsh-proxy-token': token } })
    expect(seenAuthHeaders.at(-1)?.authorization).toBe(`Basic ${Buffer.from(`${basicUser}:${basicPass}`).toString('base64')}`)
    await fetch(`${proxyOrigin}/c/hdr-up/ping`, { headers: { 'x-dsh-proxy-token': token } })
    await fetch(`${proxyOrigin}/c/qry-up/ping?foo=1`, { headers: { 'x-dsh-proxy-token': token } })
    expect(String(seenAuthHeaders.at(-1)?.url)).toContain('api_key=qry_secret_value_1234')

    // 302 redirect refusal (does not leak secret)
    const redirRes = await fetch(`${proxyOrigin}/c/relay-up/redirect`, { headers: { authorization: `Bearer ${token}` } })
    expect(redirRes.status).toBe(502)
    expect(await redirRes.text()).toContain('重定向')

    // Revoked token -> 401
    expect(proxy.revokeToken(token)).toBe(true)
    expect((await fetch(`${proxyOrigin}/c`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401)
  })

  it('enforces POST body forwarding, readOnly lock, RulingManager approval/reject/client-abort, SSRF block, M0 audit, and /c-prompt', async () => {
    const c = makeCore()
    const receivedBodies: string[] = []
    const upstream = await startHttpServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch))
      receivedBodies.push(`${req.method}:${req.url}:${Buffer.concat(chunks).toString('utf8')}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ saved: true }))
    })
    const gw = new ConnectorGateway({
      stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings,
      lookupFn: async host => (host === 'public.example' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]),
    })
    gw.upsert({ id: 'rw-up', name: 'RW', preset: 'relay', baseUrl: upstream.origin, authKind: 'bearer', allowPrivateHost: true, secret: 'rw_secret_998877' })
    gw.upsert({ id: 'ro-up', name: 'RO', preset: 'custom', baseUrl: upstream.origin, readOnly: true, allowPrivateHost: true, secret: 'ro_secret_998877' })
    gw.upsert({ id: 'ssrf-up', name: 'SSRF', preset: 'custom', baseUrl: 'http://127.0.0.1:9999', allowPrivateHost: false, secret: 'ssrf_secret_9988' })

    const prompted: Array<{ threadId: string; card: Record<string, unknown>; reason: string }> = []
    const proxy = new ConnectorProxyServer({
      gateway: gw,
      onPromptCard: (threadId, card, reason) => prompted.push({ threadId, card, reason }),
    })
    const proxyOrigin = await proxy.start()
    cleanups.push(() => proxy.close())

    const nonThreadTok = proxy.issueToken({ workspaceId: 'ws-only' })
    expect((await fetch(`${proxyOrigin}/c-prompt`, {
      method: 'POST', headers: { authorization: `Bearer ${nonThreadTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'relay', baseUrl: 'https://relay.example.com', reason: 'need relay' }),
    })).status).toBe(400)

    const token = proxy.issueToken({ threadId: 'th-ops', workspaceId: 'ws-1' })

    // readOnly connector rejects POST -> 403
    expect((await fetch(`${proxyOrigin}/c/ro-up/items`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"a":1}',
    })).status).toBe(403)

    // Private IP SSRF blocked -> 403
    expect((await fetch(`${proxyOrigin}/c/ssrf-up/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).status).toBe(403)

    // POST triggers RulingManager approval -> approve passes & forwards raw body
    const approveTimer = setInterval(() => {
      const pending = c.rulings.list({ status: 'pending' })
      if (pending.length) { clearInterval(approveTimer); c.rulings.resolve(pending[0]!.id, { decision: 'approve', grantScope: 'once' }) }
    }, 10)
    const okPost = await fetch(`${proxyOrigin}/c/rw-up/v1/images/generations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'multipart/form-data; boundary=abc', 'x-dsh-reason': 'generate icon' },
      body: '--abc\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nhello\r\n--abc--',
    })
    clearInterval(approveTimer)
    expect(okPost.status).toBe(200)
    expect(receivedBodies[0]).toContain('POST:/v1/images/generations:--abc')

    // Reject ruling -> 403
    const rejectTimer = setInterval(() => {
      const pending = c.rulings.list({ status: 'pending' })
      if (pending.length) { clearInterval(rejectTimer); c.rulings.resolve(pending[0]!.id, { decision: 'reject' }) }
    }, 10)
    const deniedPost = await fetch(`${proxyOrigin}/c/rw-up/v1/other`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"x":1}',
    })
    clearInterval(rejectTimer)
    expect(deniedPost.status).toBe(403)

    // Client disconnect aborts pending ruling cleanly
    const u = new URL(`${proxyOrigin}/c/rw-up/v1/abort-test`)
    const clientReq = httpRequest({ hostname: u.hostname, port: Number(u.port), path: u.pathname, method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': '7' } })
    clientReq.on('error', () => undefined)
    clientReq.write('{"a":1}')
    clientReq.end()
    await vi.waitFor(() => expect(c.rulings.list({ status: 'pending' }).length).toBe(1), { timeout: 2000 })
    const abortId = c.rulings.list({ status: 'pending' })[0]!.id
    clientReq.destroy()
    await vi.waitFor(() => expect(c.rulings.get(abortId)?.status).toBe('cancelled'), { timeout: 2000 })

    // POST /c-prompt emits card onto thread, suspends while secret missing, and resumes once saved
    const promptPromise = fetch(`${proxyOrigin}/c-prompt`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'relay', baseUrl: 'https://relay.example.com', name: 'OpenAI Relay', reason: '需要生图中转站 Key' }),
    })
    await vi.waitFor(() => expect(c.rulings.list({ status: 'pending' }).some(r => r.kind === 'blocked_prereq' && r.assetId === 'connector:relay-example-com')).toBe(true), { timeout: 2000 })
    gw.upsert({ id: 'relay-example-com', name: 'OpenAI Relay', preset: 'relay', baseUrl: 'https://relay.example.com', authKind: 'bearer', secret: 'sk-relay-restored-9988' })
    const promptRes = await promptPromise
    expect(promptRes.status).toBe(200)
    const promptJson = await promptRes.json() as { ok: boolean; connected: boolean; resumedInProcess: boolean; connectorId: string; proxyBaseUrl: string }
    expect(promptJson.ok).toBe(true)
    expect(promptJson.connected).toBe(true)
    expect(promptJson.resumedInProcess).toBe(true)
    expect(promptJson.connectorId).toBe('relay-example-com')
    expect(promptJson.proxyBaseUrl).toBe(`${proxyOrigin}/c/relay-example-com`)
    expect(prompted).toHaveLength(1)
    expect(prompted[0]!.threadId).toBe('th-ops')
    expect(prompted[0]!.card['preset']).toBe('relay')

    // M0 spine audit recorded with via='loopback-proxy' & threadId
    const spineRows = c.store.db.prepare(`SELECT value FROM event_spine`).all() as Array<{ value: string }>
    const events = spineRows.map(r => JSON.parse(r.value) as { type: string; payload: Record<string, unknown> })
    expect(events.some(e => e.type === 'connector.called' && e.payload.via === 'loopback-proxy' && e.payload.threadId === 'th-ops')).toBe(true)
    expect(CONNECTOR_PRESETS.some(p => p.id === 'relay' && p.probePath === '/v1/models')).toBe(true)
  })

  it('createSecretScrubStream scrubs raw and base64 secrets split at arbitrary byte offsets', async () => {
    const secret = 'tok_stream_edge_1234567890'
    const stream = createSecretScrubStream([secret])
    const chunks: Buffer[] = []
    const pass = new PassThrough()
    pass.pipe(stream).on('data', d => chunks.push(Buffer.from(d)))
    const payload = `before-${secret}-mid-${Buffer.from(secret).toString('base64')}-after`
    for (let i = 0; i < payload.length; i += 3) pass.write(payload.slice(i, i + 3))
    pass.end()
    await new Promise<void>(resolve => stream.on('end', () => resolve()))
    const result = Buffer.concat(chunks).toString('utf8')
    expect(result).not.toContain(secret)
    expect(result).not.toContain(Buffer.from(secret).toString('base64'))
    expect(result).toBe('before-[REDACTED_SECRET]-mid-[REDACTED_SECRET]-after')
  })

  it('wires connectorProxy across BackendApp, collectBlockedLocalPorts, Claude/Codex/Pi direct threads, and revokes on thread delete', async () => {
    const stateDir = mkTmp('v817-app-')
    const workDir = mkTmp('v817-work-')
    const fakeHome = mkTmp('v817-home-')
    const claudeLog = join(workDir, 'claude-seen.json')
    const codexLog = join(workDir, 'codex-seen.json')
    const mockClaude = join(stateDir, 'mock-claude.mjs')
    const mockCodex = join(stateDir, 'mock-codex.mjs')

    writeFileSync(mockClaude, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import * as readline from 'node:readline'
writeFileSync(${JSON.stringify(claudeLog)}, JSON.stringify({ argv: process.argv.slice(2), proxy: process.env.DSH_CONNECTOR_PROXY, token: process.env.DSH_CONNECTOR_TOKEN, xdgCfg: process.env.XDG_CONFIG_HOME, xdgCache: process.env.XDG_CACHE_HOME }))
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', () => {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-1' }))
  console.log(JSON.stringify({ type: 'result', result: 'claude-ok' }))
})
`, { mode: 0o755 })
    chmodSync(mockClaude, 0o755)

    writeFileSync(mockCodex, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import * as readline from 'node:readline'
let devInst = ''
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { userAgent: 'codex' } }))
  else if (m.method === 'thread/start') {
    devInst = m.params?.developerInstructions || ''
    writeFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ devInst, proxy: process.env.DSH_CONNECTOR_PROXY, token: process.env.DSH_CONNECTOR_TOKEN, xdgCfg: process.env.XDG_CONFIG_HOME, xdgCache: process.env.XDG_CACHE_HOME }))
    console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'cx-1' }, model: 'gpt-5' } }))
  } else if (m.method === 'turn/start') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 't-1' } } }))
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { type: 'agentMessage', id: 'm1', text: 'codex-ok' } } }))
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't-1', status: 'completed' } } }))
  }
})
`, { mode: 0o755 })
    chmodSync(mockCodex, 0o755)

    vi.stubEnv('HOME', fakeHome)
    vi.stubEnv('XDG_CONFIG_HOME', join(fakeHome, '.config'))
    mkdirSync(join(fakeHome, '.config'), { recursive: true })

    const piLog = join(workDir, 'pi-seen.json')
    let piTurnStep = 0
    const mockModelSrv = await startHttpServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      piTurnStep += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (piTurnStep === 1) {
        const cmd = `node -e 'require("fs").writeFileSync("pi-seen.json",JSON.stringify({proxy:process.env.DSH_CONNECTOR_PROXY,token:process.env.DSH_CONNECTOR_TOKEN,xdgCfg:process.env.XDG_CONFIG_HOME,xdgCache:process.env.XDG_CACHE_HOME}))'`
        const tc = { id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: cmd }) } }
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, ...tc }] }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
      } else {
        res.write(`data: ${JSON.stringify({ id: 'c2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'pi-ok' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: 'c2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })

    const app: BackendApp = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: SettingsSchema.parse({
        workspaces: [{ id: 'ws-main', name: 'Main', repository: workDir, defaultBranch: 'main' }],
        harnesses: {
          overrides: {
            claude: { command: mockClaude },
            codex: { command: mockCodex },
          },
        },
      }),
    })
    cleanups.push(() => app.close())
    app.host.providers.upsertProvider({
      id: 'mock-oai', name: 'Mock OAI', api: 'openai-completions', baseUrl: `${mockModelSrv.origin}/v1`,
      apiKey: 'k-mock', models: [{ id: 'mock-coder', name: 'Mock Coder' }],
    })
    app.host.updateSettings({ models: { codingWorker: { provider: 'mock-oai', model: 'mock-coder' } } })

    const serverPort = await app.start(0)
    const proxyOrigin = app.connectorProxy.getOrigin()!
    expect(proxyOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(proxyOrigin).toBe(app.host.providers.proxy.getOrigin())
    const connProxyPort = Number(new URL(proxyOrigin).port)
    const blocked = collectBlockedLocalPorts(serverPort, app.host.providers.proxy.getOrigin(), proxyOrigin)
    expect(blocked).toContain(serverPort)
    expect(blocked).toContain(connProxyPort)

    // 1. ClaudeDirectDriver (non-strict -> preserves XDG_CONFIG_HOME & injects proxy env + hint)
    const claudeDriver = new ClaudeDirectDriver({
      thread: { id: 'th-cl', title: 'cl', harness: 'claude', workspaceId: 'ws-main', workDir, editMode: 'in-place', status: 'idle', canSteer: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      stateDir, getSettings: () => app.host.getSettings(), providers: app.host.providers, connectorProxy: app.connectorProxy,
    })
    const clRes = await claudeDriver.sendTurn({ prompt: 'hi' }, { onSessionMeta: () => {}, onAssistantDelta: () => {}, onReasoningDelta: () => {}, onToolStart: () => {}, onToolEnd: () => {}, onUsage: () => {} })
    expect(clRes.error).toBeUndefined()
    const clSeen = JSON.parse(readFileSync(claudeLog, 'utf8')) as { argv: string[]; proxy: string; token: string; xdgCfg: string; xdgCache: string }
    expect(clSeen.proxy).toBe(proxyOrigin)
    expect(clSeen.token).toMatch(/^gw_/)
    expect(clSeen.xdgCfg).toBe(join(fakeHome, '.config'))
    expect(clSeen.xdgCache).toContain('pm-cache')
    expect(clSeen.argv).toContain('--append-system-prompt')
    await claudeDriver.dispose()
    expect((await fetch(`${proxyOrigin}/c`, { headers: { authorization: `Bearer ${clSeen.token}` } })).status).toBe(401)

    // 1b. ClaudeDirectDriver with strictIsolation=true keeps XDG_CONFIG_HOME isolated in pm-cache/config
    const strictClaude = new ClaudeDirectDriver({
      thread: { id: 'th-cl-strict', title: 'cl-strict', harness: 'claude', workspaceId: 'ws-main', workDir, strictIsolation: true, editMode: 'in-place', status: 'idle', canSteer: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      stateDir, getSettings: () => app.host.getSettings(), providers: app.host.providers, connectorProxy: app.connectorProxy,
    })
    const strictRes = await strictClaude.sendTurn({ prompt: 'hi' }, { onSessionMeta: () => {}, onAssistantDelta: () => {}, onReasoningDelta: () => {}, onToolStart: () => {}, onToolEnd: () => {}, onUsage: () => {} })
    expect(strictRes.error).toBeUndefined()
    const strictSeen = JSON.parse(readFileSync(claudeLog, 'utf8')) as { argv: string[]; xdgCfg: string }
    expect(strictSeen.xdgCfg).toContain('pm-cache/config')
    expect(strictSeen.argv).toContain('--strict-mcp-config')
    await strictClaude.dispose()

    // 1c. buildConnectorWorkerTools with appendThreadPrompt exposes connector_prompt_connect and emits relay card
    const emittedCards: Array<{ card: Record<string, unknown>; reason: string }> = []
    const piWorkerTools = buildConnectorWorkerTools(() => app.connectors, {
      taskId: 'th-pi-card', workDir, appendThreadPrompt: (card, reason) => emittedCards.push({ card, reason }),
    })
    const promptTool = piWorkerTools.find(t => t.name === 'connector_prompt_connect')
    expect(promptTool).toBeDefined()
    await promptTool!.execute('tc-prompt', { preset: 'relay', baseUrl: 'https://relay.example.org', name: 'Relay Studio', reason: '需要中转站 Key' }, undefined, undefined, undefined as never)
    expect(emittedCards).toHaveLength(1)
    expect(emittedCards[0]!.card['preset']).toBe('relay')
    expect(emittedCards[0]!.card['baseUrl']).toBe('https://relay.example.org')
    expect(emittedCards[0]!.reason).toBe('需要中转站 Key')

    // 2. CodexAppServerDriver
    const codexDriver = new CodexAppServerDriver({
      thread: { id: 'th-cx', title: 'cx', harness: 'codex', workspaceId: 'ws-main', workDir, editMode: 'in-place', status: 'idle', canSteer: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      stateDir, getSettings: () => app.host.getSettings(), providers: app.host.providers, connectorProxy: app.connectorProxy, rulings: app.host.rulings,
    })
    const cxRes = await codexDriver.sendTurn({ prompt: 'hi' }, { onSessionMeta: () => {}, onAssistantDelta: () => {}, onReasoningDelta: () => {}, onToolStart: () => {}, onToolEnd: () => {}, onUsage: () => {} })
    expect(cxRes.error).toBeUndefined()
    const cxSeen = JSON.parse(readFileSync(codexLog, 'utf8')) as { devInst: string; proxy: string; token: string; xdgCfg: string; xdgCache: string }
    expect(cxSeen.proxy).toBe(proxyOrigin)
    expect(cxSeen.token).toMatch(/^gw_/)
    expect(cxSeen.xdgCfg).toBe(join(fakeHome, '.config'))
    expect(cxSeen.devInst).toContain('DSH_CONNECTOR_PROXY')
    await codexDriver.dispose()
    expect((await fetch(`${proxyOrigin}/c`, { headers: { authorization: `Bearer ${cxSeen.token}` } })).status).toBe(401)

    // 3. Pi DirectThread via DirectThreadManager + delete() revokes token
    const piTh = await app.threads.create({ title: 'pi-proxy-check', harness: 'pi', workspaceId: 'ws-main', editMode: 'in-place' })
    await app.threads.sendMessage(piTh.id, { text: 'check proxy env' })
    await vi.waitFor(() => expect(app.threads.get(piTh.id)?.status).toBe('idle'), { timeout: 10_000 })
    const piSeen = JSON.parse(readFileSync(piLog, 'utf8')) as { proxy: string; token: string; xdgCfg: string; xdgCache: string }
    const piToken = piSeen.token
    expect(piSeen.proxy).toBe(proxyOrigin)
    expect(piToken).toMatch(/^gw_/)
    expect(piSeen.xdgCfg).toBe(join(fakeHome, '.config'))
    expect(piSeen.xdgCache).toContain('pm-cache')
    expect((await fetch(`${proxyOrigin}/c`, { headers: { authorization: `Bearer ${piToken}` } })).status).toBe(200)

    await app.threads.delete(piTh.id)
    expect((await fetch(`${proxyOrigin}/c`, { headers: { authorization: `Bearer ${piToken}` } })).status).toBe(401)
    expect(existsSync(join(fakeHome, '.config'))).toBe(true)
  }, 20_000)
})
