import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { testHarnessHandshake } from '../src/runtime/cli-adapters/handshake-probe.ts'
import { ConnectorVault } from '../src/runtime/connectors/vault.ts'
import { runIsolatedDiffReview } from '../src/runtime/isolated-verifier.ts'
import { ModelProxyServer } from '../src/runtime/model-proxy.ts'
import { classifyUpstreamFailure, inspectRequestContext, mapModel, ModelRouter } from '../src/runtime/model-router.ts'
import { ProviderSecretStore } from '../src/runtime/provider-store.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { executePiTask } from '../src/runtime/worker-pi-exec.ts'
import type { TaskRecord } from '../src/runtime/worker-guard.ts'
import { createBackendApp } from '../src/server/app.ts'

const temps: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

async function startMockUpstream(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res))
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  const close = () => { srv.closeAllConnections?.(); return new Promise<void>(r => srv.close(() => r())) }
  cleanups.push(close)
  return { url: `http://127.0.0.1:${port}`, close }
}

function sendOaiSse(res: ServerResponse, text: string, model = 'gpt-5.4'): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function sendAnthSse(res: ServerResponse, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m1","role":"assistant","usage":{"input_tokens":8,"output_tokens":0}}}\n\n')
  res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n')
  res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`)
  res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n')
  res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n')
  res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
  res.end()
}

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!() } catch { /* ignore */ }
  }
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('v7.9.10 Vault 存储迁移、同协议路由与防膨胀回环代理', () => {
  it('Card 1 & V4: 旧明文 byok-providers.json 原子迁入 ConnectorVault（含混合失败保护与多密钥脱敏）', async () => {
    const dir = makeTemp('v79-mig-')
    mkdirSync(join(dir, 'models'), { recursive: true })
    const legacySecret = 'sk-legacy-plaintext-998877'
    writeFileSync(join(dir, 'models', 'byok-providers.json'), JSON.stringify([
      { id: 'relay-a', name: 'Relay A', api: 'openai-completions', baseUrl: 'https://a.example/v1', apiKey: legacySecret, models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }] },
      { id: 'relay-bk', name: 'Relay BK', api: 'openai-completions', baseUrl: 'https://b.example/v1', keys: [{ id: 'k1', apiKey: 'sk-backup-only-guard-8877' }], models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }] },
    ], null, 2), 'utf8')

    // V4: 若哪怕仅备用密钥条目 Vault 校验失败，严禁剥离磁盘任何明文
    const failVault = new ConnectorVault(dir)
    const origGet = failVault.get.bind(failVault)
    failVault.get = id => (id === 'provider:relay-bk:k:k1' ? 'mismatch' : origGet(id))
    new ProviderSecretStore(join(dir, 'models'), failVault).loadProviders()
    const afterFailDisk = readFileSync(join(dir, 'models', 'byok-providers.json'), 'utf8')
    expect(afterFailDisk).toContain(legacySecret)
    expect(afterFailDisk).toContain('sk-backup-only-guard-8877')
    failVault.get = origGet

    const pm1 = await ProviderManager.create(dir)
    cleanups.push(() => pm1.close())
    const diskJson = readFileSync(join(dir, 'models', 'byok-providers.json'), 'utf8')
    expect(diskJson).not.toContain(legacySecret)
    expect(diskJson).not.toContain('sk-backup-only-guard-8877')
    expect(pm1.listProviders()[0]?.keyConfigured).toBe(true)
    expect(pm1.listProviders()[0]?.keyMasked).toBe('sk-l***8877')

    const pm2 = await ProviderManager.create(dir)
    cleanups.push(() => pm2.close())
    expect(() => pm2.resolveExternalCliEnv('relay-a', 'codex')).toThrow(/回环代签网关未启动/)
    await pm2.ensureProxyStarted()
    const codexEnv = pm2.resolveExternalCliEnv('relay-a', 'codex')
    expect(codexEnv?.OPENAI_API_KEY).toMatch(/^gw_/)
    expect(codexEnv?.OPENAI_BASE_URL).toContain('/m/relay-a/v1')
    const updated = pm2.upsertProvider({
      id: 'relay-a', name: 'Relay A', api: 'openai-completions', baseUrl: 'https://a.example/v1',
      keys: [{ id: 'b1', name: 'Backup 1', apiKey: 'sk-backup-1111' }, { id: 'b2', name: 'Backup 2', apiKey: 'sk-backup-2222' }],
      models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
    })
    expect(updated.keyCount).toBe(3)
    expect(JSON.stringify(updated)).not.toContain('sk-backup-')
  })

  it('Card 1: 共享单 ConnectorVault 实例交替写入连接器与模型密钥互不覆写丢失', async () => {
    const dir = makeTemp('v79-shared-vault-')
    const app1 = await createBackendApp({ stateDir: dir, includeBuiltinDeposits: false })
    app1.connectors.upsert({ id: 'gh-prod', preset: 'github', name: 'GH', baseUrl: 'https://api.github.com', authKind: 'bearer', secret: 'ghp_shared_vault_secret_123' })
    app1.host.providers.upsertProvider({ id: 'p-vault', name: 'P1', api: 'openai-completions', baseUrl: 'https://p1.example/v1', apiKey: 'sk-provider-shared-456', models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }] })
    await app1.close()

    const vaultVerify = new ConnectorVault(dir)
    expect(vaultVerify.get('gh-prod')).toBe('ghp_shared_vault_secret_123')
    expect(vaultVerify.get('provider:p-vault')).toBe('sk-provider-shared-456')

    const app2 = await createBackendApp({ stateDir: dir, includeBuiltinDeposits: false })
    cleanups.push(() => app2.close())
    expect(app2.connectors.getPublic('gh-prod')?.secretConfigured).toBe(true)
    expect(app2.host.providers.listProviders()[0]?.keyConfigured).toBe(true)
  })

  it('Card 2 & 同模型池过滤: 并发防雪崩、401停用、同模型路由池精准过滤且不跨模型替换', async () => {
    let fakeNow = 1_000_000
    const router = new ModelRouter(() => fakeNow)
    const t0 = fakeNow
    const vRate = classifyUpstreamFailure(429, {}, 'rate limited', 0, fakeNow)
    for (let i = 0; i < 5; i++) router.recordFail('c1', vRate, 429, '429', t0)
    expect(router.getStatesSnapshot(fakeNow)['c1']?.strikes).toBe(1)
    router.recordSuccess('c1', 120, 500, t0 - 10)
    expect(router.getStatesSnapshot(fakeNow)['c1']?.coolingMs).toBeGreaterThan(0)

    router.recordFail('c1', classifyUpstreamFailure(401, {}, 'invalid key', 0, fakeNow), 401, 'bad key', fakeNow)
    expect(router.getStatesSnapshot(fakeNow)['c1']?.disabled).toBe(true)
    router.reset('c1')
    expect(router.getStatesSnapshot(fakeNow)['c1']).toBeUndefined()

    expect(classifyUpstreamFailure(400, {}, '{"error":"余额不足请充值"}', 0).action).toBe('switch')
    expect(classifyUpstreamFailure(400, {}, '{"error":"model_not_found"}', 0).action).toBe('switch')
    expect(classifyUpstreamFailure(400, {}, '{"error":"temperature out of range"}', 0).action).toBe('final')

    const ctxSub = inspectRequestContext({ 'x-session-id': 's1' }, { messages: [{ role: 'user', content: 'subagent task' }] })
    const ctxMain = inspectRequestContext({ 'x-session-id': 's1' }, { messages: [{ role: 'user', content: 'main agent task' }] })
    expect(ctxSub.sessionKey).not.toBe(ctxMain.sessionKey)
    expect(mapModel('sonnet-fast', undefined, { 'sonnet-*': 'claude-sonnet-4-6' })).toBe('claude-sonnet-4-6')

    // 同模型池严格过滤：请求 claude-sonnet-4-6 只发往声明了该模型（或未限列表）的成员，绝不落到仅服务 deepseek-v4 的 p3
    const seenHits: string[] = []
    const upAnth = await startMockUpstream((req, body, res) => {
      seenHits.push(`${req.headers['x-api-key']}:${JSON.parse(body).model}`)
      if (req.headers['x-api-key'] === 'sk-p1-sonnet') {
        res.writeHead(429, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'busy' }))
        return
      }
      sendAnthSse(res, 'SAME_MODEL_OK')
    })
    const upOther = await startMockUpstream((_req, body, res) => {
      seenHits.push(`p3:${JSON.parse(body).model}`)
      sendAnthSse(res, 'WRONG_PROVIDER')
    })

    const pm = await ProviderManager.create(makeTemp('v79-same-model-'), { startProxy: true })
    cleanups.push(() => pm.close())
    pm.upsertProvider({ id: 'p1', name: 'P1', api: 'anthropic-messages', baseUrl: `${upAnth.url}/v1`, apiKey: 'sk-p1-sonnet', models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet' }] })
    pm.upsertProvider({ id: 'p2', name: 'P2', api: 'anthropic-messages', baseUrl: `${upAnth.url}/v1`, apiKey: 'sk-p2-sonnet', models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet' }, { id: 'claude-opus-4-6', name: 'Opus' }] })
    pm.upsertProvider({ id: 'p3', name: 'P3', api: 'anthropic-messages', baseUrl: `${upOther.url}/v1`, apiKey: 'sk-p3-ds', models: [{ id: 'deepseek-v4', name: 'DS' }] })
    await pm.upsertPool({
      id: 'anth-same', name: 'Same', api: 'anthropic-messages', strategy: 'order', affinity: 'off',
      members: [{ providerId: 'p1' }, { providerId: 'p2' }, { providerId: 'p3', model: 'deepseek-v4' }],
    })
    const env = pm.resolveExternalCliEnv('anth-same', 'claude')!
    const res = await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, {
      method: 'POST', headers: { 'x-api-key': env.ANTHROPIC_AUTH_TOKEN!, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('SAME_MODEL_OK')
    expect(seenHits).toEqual(['sk-p1-sonnet:claude-sonnet-4-6', 'sk-p2-sonnet:claude-sonnet-4-6'])
  })

  it('Card 2: 回环代理 429/SSE holdWriter 首内容前切换、已吐正文绝不拼接、modelMap 与零明文环境变量', async () => {
    let upAHits = 0, upBHits = 0, lastBAuth = '', lastBPath = '', lastBModel = ''
    let modeA: 'sse-pre-err' | 'sse-mid-drop' = 'sse-pre-err'

    const upA = await startMockUpstream((_req, _body, res) => {
      upAHits++
      if (modeA === 'sse-pre-err') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('event: message_start\ndata: {"type":"message_start"}\n\n')
        res.write('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n')
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"PARTIAL_A"}}\n\n', () => {
        setTimeout(() => res.destroy(), 20)
      })
    })
    const upB = await startMockUpstream((req, body, res) => {
      upBHits++
      lastBAuth = String(req.headers['x-api-key'] ?? '')
      lastBPath = req.url ?? ''
      try { lastBModel = String(JSON.parse(body).model ?? '') } catch { lastBModel = '' }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"OK_FROM_B"}}\n\n')
      res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"input_tokens":50,"output_tokens":10,"cache_read_input_tokens":2048}}\n\n')
      res.end()
    })

    const pm = await ProviderManager.create(makeTemp('v79-proxy-e2e-'), { startProxy: true })
    cleanups.push(() => pm.close())
    pm.upsertProvider({ id: 'anth-a', name: 'Anth A', api: 'anthropic-messages', baseUrl: `${upA.url}/v1`, apiKey: 'sk-secret-a', models: [{ id: 'sonnet-alias', name: 'Sonnet' }] })
    pm.upsertProvider({ id: 'anth-b', name: 'Anth B', api: 'anthropic-messages', baseUrl: `${upB.url}/v1`, apiKey: 'sk-secret-b', models: [{ id: 'sonnet-alias', name: 'Sonnet' }] })
    await pm.upsertPool({
      id: 'anth-pool', name: 'Claude Pool', api: 'anthropic-messages', strategy: 'order', affinity: 'auto',
      members: [{ providerId: 'anth-a' }, { providerId: 'anth-b' }],
      modelMap: { 'sonnet-*': 'claude-sonnet-4-6-real' },
    })

    const cliEnv = pm.resolveExternalCliEnv('anth-pool', 'claude')!
    expect(cliEnv.ANTHROPIC_AUTH_TOKEN).toMatch(/^gw_/)
    const badTok = await fetch(`${cliEnv.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'wrong-token' }, body: '{}' })
    expect(badTok.status).toBe(401)

    const res1 = await fetch(`${cliEnv.ANTHROPIC_BASE_URL}/v1/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cliEnv.ANTHROPIC_AUTH_TOKEN}` },
      body: JSON.stringify({ model: 'sonnet-alias', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const txt1 = await res1.text()
    expect(res1.status).toBe(200)
    expect(txt1).toContain('OK_FROM_B')
    expect(lastBAuth).toBe('sk-secret-b')
    expect(lastBPath).toBe('/v1/messages?beta=true')
    expect(lastBModel).toBe('claude-sonnet-4-6-real')
    expect(upAHits).toBe(1)

    modeA = 'sse-mid-drop'
    const proxyDirect = new ModelProxyServer({
      router: new ModelRouter(),
      holdTimeoutMs: 200,
      resolveTarget: () => ({
        targetId: 't', api: 'anthropic-messages', strategy: 'order', affinity: 'off',
        candidates: [
          { id: 'a', providerId: 'a', keyId: 'k', api: 'anthropic-messages', baseUrl: `${upA.url}/v1`, apiKey: 'ka', model: '', weight: 1, label: 'A' },
          { id: 'b', providerId: 'b', keyId: 'k', api: 'anthropic-messages', baseUrl: `${upB.url}/v1`, apiKey: 'kb', model: '', weight: 1, label: 'B' },
        ],
      }),
    })
    const origin2 = await proxyDirect.start()
    cleanups.push(() => proxyDirect.close())
    const bHitsBefore = upBHits
    const res2 = await fetch(`${origin2}/r/t/v1/messages`, {
      method: 'POST', headers: { 'x-api-key': proxyDirect.token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
    })
    expect(await res2.text()).toContain('PARTIAL_A')
    expect(upBHits).toBe(bHitsBefore)
  })

  it('V1 + V2 + V3 + R11a/b: HTTP 400 校验证护、零明文脱敏、空池注销与非变更握手探针 V5/V6/U1', async () => {
    const dir = makeTemp('v79-hardening-')
    const shortKey = 'sk-SHORT99'
    const longKey = 'sk-CANARY-LONG-112233445566'
    const seenUrls: string[] = []

    const up = await startMockUpstream((req, _body, res) => {
      seenUrls.push(`${req.method} ${req.url} auth=${req.headers.authorization ?? req.headers['x-api-key'] ?? req.headers['x-goog-api-key'] ?? ''}`)
      if (req.url === '/v1/models' && req.headers.authorization === `Bearer ${longKey}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: `bad ${longKey} ${shortKey}` }))
        return
      }
      if (req.url === '/v1/models' && req.headers['x-api-key'] === 'sk-anth-1') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6', display_name: 'Sonnet 4.6' }] }))
        return
      }
      if (req.url === '/v1beta/models') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'no models endpoint' }))
        return
      }
      if (req.headers.authorization === `Bearer ${shortKey}` || req.headers.authorization === `Bearer ${longKey}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: `401 echoing ${longKey} and ${shortKey}` }))
        return
      }
      if (req.url === '/v1/messages' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'm1', content: [{ type: 'text', text: 'ok' }] }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }], choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
    })

    const app = await createBackendApp({ stateDir: dir, includeBuiltinDeposits: false })
    cleanups.push(() => app.close())
    const port = await app.start(0)
    const base = `http://127.0.0.1:${port}`

    // V2: 畸形输入必须稳定返回 400 且绝不半写入 Vault
    for (const [path, body] of [
      ['/api/providers/no-base', JSON.stringify({ name: 'X', api: 'openai-completions', models: [] })],
      ['/api/providers/no-models', JSON.stringify({ name: 'X', api: 'openai-completions', baseUrl: 'https://x.test/v1', apiKey: 'sk-NEVER-PARTIAL' })],
      ['/api/providers/bad-kid', JSON.stringify({ name: 'X', api: 'openai-completions', baseUrl: 'https://x.test/v1', keys: [{ apiKey: 'sk-k' }], models: [] })],
      ['/api/providers/bad-json', '{bad-json'],
      ['/api/providers/%ZZ', '{}'],
    ] as const) {
      const r = await fetch(`${base}${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body })
      expect(r.status).toBe(400)
    }
    expect(app.host.vault.has('provider:no-models')).toBe(false)

    // U1: Anthropic bare baseUrl 调 fetchModels / probeModel 走 /v1/models 与 /v1/messages + x-api-key
    await fetch(`${base}/api/providers/a-bare`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ABare', api: 'anthropic-messages', baseUrl: up.url, apiKey: 'sk-anth-1', models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet' }] }),
    })
    const anthModels = await (await fetch(`${base}/api/providers/models`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'a-bare', baseUrl: up.url, api: 'anthropic-messages' }),
    })).json() as { ok: boolean; models: Array<{ id: string }> }
    expect(anthModels.ok).toBe(true)
    expect(anthModels.models[0]?.id).toBe('claude-sonnet-4-6')
    const anthProbe = await (await fetch(`${base}/api/providers/probe`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'a-bare', baseUrl: up.url, model: 'claude-sonnet-4-6', api: 'anthropic-messages' }),
    })).json() as { ok: boolean }
    expect(anthProbe.ok).toBe(true)

    // U1: Anthropic 带 /v1 的单密钥注册给 Pi 时应剥离尾部 /v1
    app.host.providers.upsertProvider({ id: 'a-v1', name: 'AV1', api: 'anthropic-messages', baseUrl: `${up.url}/v1`, apiKey: 'sk-anth-1', models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet' }] })
    expect(app.host.providers.resolveExplicitModel('a-v1', 'claude-sonnet-4-6')?.baseUrl).toBe(up.url)

    // V1: 触发短/长密钥 401 回显，/api/routing/status 与 /api/providers/probe 严禁泄漏明文
    await fetch(`${base}/api/providers/p-bad`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', api: 'openai-completions', baseUrl: `${up.url}/v1`, apiKey: longKey, keys: [{ id: 's1', apiKey: shortKey }], models: [{ id: 'gpt-5.4', name: 'GPT' }] }),
    })
    await fetch(`${base}/api/providers/p-good`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Good', api: 'openai-completions', baseUrl: `${up.url}/v1`, apiKey: 'sk-good-key-9999', models: [{ id: 'gpt-5.4', name: 'GPT' }] }),
    })

    // R11a: 禁止重复 providerId；null 成员返回 400
    expect((await fetch(`${base}/api/routing/pools/dup-m`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Dup', api: 'openai-completions', strategy: 'order', affinity: 'off', members: [{ providerId: 'p-bad' }, { providerId: 'p-bad' }] }),
    })).status).toBe(400)
    expect((await fetch(`${base}/api/routing/pools/null-m`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Null', api: 'openai-completions', strategy: 'order', affinity: 'off', members: [null] }),
    })).status).toBe(400)

    await fetch(`${base}/api/routing/pools/v-pool`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'VPool', api: 'openai-completions', strategy: 'order', affinity: 'off', members: [{ providerId: 'p-bad' }, { providerId: 'p-good' }], modelMap: { 'alias-x': 'gpt-5.4' } }),
    })

    // V5: 零 Token 握手探针绝不污染 ModelRouter 状态与轨迹
    app.host.updateSettings({ models: { codingWorker: { provider: 'v-pool', model: 'alias-x' } } })
    const hs = await (await fetch(`${base}/api/harnesses/pi/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as { ok: boolean }
    expect(hs.ok).toBe(true)
    const stBeforeTraffic = await (await fetch(`${base}/api/routing/status`)).json() as { states: Record<string, unknown>; traces: unknown[] }
    expect(Object.keys(stBeforeTraffic.states)).toHaveLength(0)
    expect(stBeforeTraffic.traces).toHaveLength(0)

    // V6: Gemini 探针走 /v1beta/models + x-goog-api-key（绝不走 /v1beta/v1/models）
    app.host.providers.upsertProvider({ id: 'g1', name: 'G1', api: 'google-generative-ai', baseUrl: `${up.url}/v1beta`, apiKey: 'sk-gem-1', models: [{ id: 'gemini-2.5-pro', name: 'Gemini' }] })
    seenUrls.length = 0
    const gemProbe = await testHarnessHandshake({
      harness: 'pi', providers: app.host.providers,
      settings: SettingsSchema.parse({ models: { codingWorker: { provider: 'g1', model: 'gemini-2.5-pro' } } }),
      workDir: dir, stateDir: dir,
    })
    expect(gemProbe.ok).toBe(true)
    expect(seenUrls.some(u => u.includes('GET /v1beta/models') && u.includes('sk-gem-1'))).toBe(true)
    expect(seenUrls.some(u => u.includes('/v1beta/v1/models'))).toBe(false)

    // V1 实测代理回显 + /api/providers/probe 回显
    const env = app.host.providers.resolveExternalCliEnv('v-pool', 'codex')!
    await fetch(`${env.OPENAI_BASE_URL}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] }),
    })
    const statusText = await (await fetch(`${base}/api/routing/status`)).text()
    expect(statusText).not.toContain(longKey)
    expect(statusText).not.toContain(shortKey)
    const probeLeakText = await (await fetch(`${base}/api/providers/probe`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'p-bad', baseUrl: `${up.url}/v1`, apiKey: shortKey, model: 'gpt-5.4' }),
    })).text()
    expect(probeLeakText).not.toContain(shortKey)

    // V3 & R11b: 全成员禁用或全部删除后，池从 Runtime 注销且握手诚实失败
    await fetch(`${base}/api/routing/pools/v-pool`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'VPool', api: 'openai-completions', strategy: 'order', affinity: 'off', members: [{ providerId: 'p-bad', enabled: false }], modelMap: { 'alias-x': 'gpt-5.4' } }),
    })
    expect(app.host.providers.resolveExplicitModel('v-pool', 'alias-x')).toBeUndefined()

    await fetch(`${base}/api/routing/pools/v-pool`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'VPool', api: 'openai-completions', strategy: 'order', affinity: 'off', members: [{ providerId: 'p-good' }], modelMap: { 'alias-x': 'gpt-5.4' } }),
    })
    expect(app.host.providers.resolveExplicitModel('v-pool', 'alias-x')).toBeDefined()
    await fetch(`${base}/api/providers/p-good`, { method: 'DELETE' })
    expect(app.host.providers.resolveExplicitModel('v-pool', 'alias-x')).toBeUndefined()
    expect((await app.host.providers.probeTargetReadiness('v-pool')).reachable).toBe(false)
    for (const id of ['a-bare', 'a-v1', 'p-bad', 'g1']) await fetch(`${base}/api/providers/${id}`, { method: 'DELETE' })
    const deadHs = await (await fetch(`${base}/api/harnesses/pi/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as { ok: boolean }
    expect(deadHs.ok).toBe(false)
  })

  it('5-Role 跨协议备用切换（secretary/reviewer/createTextCompletionFn/isolatedDiffReview/executePiTask）与用户显式选模 0% 替换守卫', async () => {
    const dir = makeTemp('v79-5role-fb-')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1\n', 'utf8')

    let failMode: '500' | '401' | 'ok' = '500'
    const upPrimary = await startMockUpstream((_req, _body, res) => {
      if (failMode === '500') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: '500 primary exploded' } }))
        return
      }
      if (failMode === '401') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: '401 unauthorized' } }))
        return
      }
      sendOaiSse(res, 'PRIMARY_OK')
    })
    const upFallback = await startMockUpstream((_req, body, res) => {
      const txt = JSON.stringify(body)
      if (txt.includes('## git diff')) {
        sendAnthSse(res, JSON.stringify({ verdict: 'approve', summary: 'fb review ok', findings: [] }))
        return
      }
      sendAnthSse(res, 'FALLBACK_ANTH_OK')
    })

    const pm = await ProviderManager.create(join(dir, 'pm'), { startProxy: true })
    cleanups.push(() => pm.close())
    pm.upsertProvider({ id: 'oai-prim', name: 'OAI Prim', api: 'openai-completions', baseUrl: `${upPrimary.url}/v1`, apiKey: 'sk-o1', models: [{ id: 'gpt-5.4', name: 'GPT' }] })
    pm.upsertProvider({ id: 'anth-fb', name: 'Anth FB', api: 'anthropic-messages', baseUrl: upFallback.url, apiKey: 'sk-a1', models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet' }] })

    const settings: Settings = SettingsSchema.parse({
      models: {
        secretary: { provider: 'oai-prim', model: 'gpt-5.4', fallback: { provider: 'anth-fb', model: 'claude-sonnet-4-6' } },
        fastWorker: { provider: 'oai-prim', model: 'gpt-5.4', fallback: { provider: 'anth-fb', model: 'claude-sonnet-4-6' } },
        codingWorker: { provider: 'oai-prim', model: 'gpt-5.4', fallback: { provider: 'anth-fb', model: 'claude-sonnet-4-6' } },
        reviewer: { provider: 'oai-prim', model: 'gpt-5.4', fallback: { provider: 'anth-fb', model: 'claude-sonnet-4-6' } },
        dreamer: { provider: 'oai-prim', model: 'gpt-5.4', fallback: { provider: 'anth-fb', model: 'claude-sonnet-4-6' } },
      },
    })

    // 1) reviewer 读取与耗尽时切到跨协议 fallback
    expect(pm.resolveRoleModelDetailed('reviewer', settings)?.model.id).toBe('gpt-5.4')
    pm.router.recordFail('oai-prim:default', { action: 'switch', kind: 'auth' }, 401, '401', Date.now())
    const revExhausted = pm.resolveRoleModelDetailed('reviewer', settings)
    expect(revExhausted?.model.provider).toBe('anth-fb')
    expect(revExhausted?.fallbackFrom).toBe('oai-prim/gpt-5.4')
    pm.resetRoutingState()

    // 2) createTextCompletionFn 运行时主失败 -> 重试 fallback
    const comp = await pm.createTextCompletionFn(() => settings, 'dreamer')({ system: 'sys', user: 'hi' })
    expect(comp?.text).toBe('FALLBACK_ANTH_OK')
    expect(comp?.model).toBe('anth-fb/claude-sonnet-4-6')

    // 3) runIsolatedDiffReview 默认 reviewer 角色，0 轮主失败 -> 切 fallback 复核通过
    const revOut = await runIsolatedDiffReview({
      stateDir: join(dir, 'pm'), providers: pm, getSettings: () => settings,
      taskPrompt: 'check', workDir: repo, codeChangedPaths: ['a.ts'], changedPaths: ['a.ts'], changedCodeLines: 1, zeroTools: true,
    })
    expect(revOut.status).toBe('ok')
    if (revOut.status === 'ok') expect(revOut.reviewerModel).toBe('anth-fb/claude-sonnet-4-6')

    // 4) executePiTask：默认角色可 pre-progress 切 fallback；用户显式指定模型绝不替换 (0% substitution)
    const host = await SecretaryHost.create({ stateDir: join(dir, 'host') })
    cleanups.push(() => host.close())
    host.providers.upsertProvider({ id: 'oai-prim', name: 'OAI Prim', api: 'openai-completions', baseUrl: `${upPrimary.url}/v1`, apiKey: 'sk-o1', models: [{ id: 'gpt-5.4', name: 'GPT' }] })
    host.providers.upsertProvider({ id: 'anth-fb', name: 'Anth FB', api: 'anthropic-messages', baseUrl: upFallback.url, apiKey: 'sk-a1', models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet' }] })
    host.updateSettings(settings)

    const mkTask = (id: string, pin?: { provider: string; model: string }): TaskRecord => ({
      id, mode: 'readonly', title: id, prompt: 'say ok', workDir: repo, editMode: 'in-place', status: 'running',
      createdAt: new Date().toISOString(), ...(pin ? { provider: pin.provider, model: pin.model } : {}),
    })
    const runTask = (task: TaskRecord) => executePiTask({
      task, prompt: task.prompt, approvalMode: 'full-trust', verifyCommands: [],
      signal: new AbortController().signal, shutdownSignal: new AbortController().signal,
      maxTurns: 3, maxTokens: 50_000, stateDir: host.stateDir, sessionsDir: host.sessionsDir, memoryDir: host.memoryDir,
      bus: host.bus, appender: host.appender, providers: host.providers, rulings: host.rulings,
      getSettings: () => host.getSettings(), getTask: id => host.tasks.get(id),
      upsert: r => r, finishFailed: (init, error) => ({ ...init, status: 'failed', error }),
      isClosed: () => false, now: () => new Date(), diffReviewStage: 'disabled',
      runDiffReview: async () => ({ status: 'ok', verdict: 'approve', summary: 'skip', findings: [] }),
      registerPiSession: () => {}, unregisterPiSession: () => {},
    })

    const roleDone = await runTask(mkTask('tk-role-fb'))
    expect(roleDone.status).toBe('completed')
    expect(roleDone.delivery?.summary).toContain('FALLBACK_ANTH_OK')

    const pinnedFail = await runTask(mkTask('tk-pinned', { provider: 'oai-prim', model: 'gpt-5.4' }))
    expect(pinnedFail.status).toBe('failed')
    expect(pinnedFail.error).not.toContain('FALLBACK_ANTH_OK')

    // 5) SecretaryHost.chat 预回复 401 失败切换 secretary.fallback（避免 Pi 内置 500 重试退避）
    failMode = '401'
    const chatRes = await host.chat('hello fallback')
    expect(chatRes.replyEntry.text).toContain('FALLBACK_ANTH_OK')
    failMode = 'ok'
  }, 15_000)
})
