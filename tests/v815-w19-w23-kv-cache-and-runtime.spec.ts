import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeContext } from '@earendil-works/pi-ai'
import { SettingsSchema } from '../src/policy.ts'
import { isBenignFavicon404 } from '../src/runtime/browser-check.ts'
import { ConnectorGateway } from '../src/runtime/connectors/gateway.ts'
import { validateConnectorHttpPayload } from '../src/runtime/connectors/response-guard.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { hydrateByokModelMetadata, isRemoteByokGateway } from '../src/runtime/model-catalog.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { mergeSettingsPatch } from '../src/runtime/settings-runtime.ts'
import { collectDeclaredToolNames, normalizeRogueToolCallName } from '../src/runtime/tool-name-normalizer.ts'
import { createContextMaskExtension } from '../src/runtime/worker-context.ts'
import { type TaskRecord } from '../src/runtime/worker-guard.ts'
import { executePiTask } from '../src/runtime/worker-pi-exec.ts'
import { createSpineAppender, createSpineFlusher, ensureSpineSchema, type ShardSink } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

const noopSink: ShardSink = {
  latest: async () => undefined,
  repairTorn: async () => 0,
  append: async () => undefined,
  commit: async () => undefined,
}

async function startMockUpstream(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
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

function sendOaiToolCallSse(res: ServerResponse, model: string, id: string, name: string, args: Record<string, unknown>): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({
    id: 'c-tc', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }],
  })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c-tc', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function sendOaiTextSse(res: ServerResponse, model: string, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({ id: 'c-txt', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c-txt', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c-txt', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`)
  res.write('data: [DONE]\n\n')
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

describe('v8.15 W19-W23 KV-Cache & Runtime Fixes [MECH-046]', () => {
  it('Cache-1: createContextMaskExtension uses step hysteresis and keeps frozen markers byte-stable even past hardLimit', async () => {
    const ext = createContextMaskExtension({ softLimitChars: 1500, hardLimitChars: 2400, keepRecentTurns: 2 })
    let ctxHandler: ((ev: { messages: Array<{ role: string; content: unknown; toolName?: string; toolCallId?: string }> }) => Promise<{ messages?: unknown[] } | undefined> | { messages?: unknown[] } | undefined) | undefined
    const fn = typeof ext === 'function' ? ext : ext.factory
    fn({ on: (name: string, cb: never) => { if (name === 'context') ctxHandler = cb } } as never)
    expect(ctxHandler).toBeDefined()

    const mkTool = (i: number, size = 320) => ({
      role: 'toolResult',
      toolName: `read_${i}`,
      toolCallId: `c-${i}`,
      content: `preview_${i}_${'A'.repeat(90)}\n${'x'.repeat(size)}`,
    })

    // Below soft limit: zero mutation
    const small = [mkTool(1, 200), mkTool(2, 200), { role: 'user', content: 'next' }]
    expect(await ctxHandler!({ messages: small })).toBeUndefined()

    // Crosses softLimit (1500): masks down to target (55% = 825), leaving index 3 (read_4) unmasked!
    const growing = [mkTool(1), mkTool(2), mkTool(3), mkTool(4), { role: 'user', content: 'u4' }, { role: 'assistant', content: 'a4' }]
    const r1 = (await ctxHandler!({ messages: growing }))!.messages as Array<{ content: string }>
    const frozen0 = r1[0]!.content
    const frozen1 = r1[1]!.content
    expect(frozen0).toContain('[masked tool output: read_1')
    expect(frozen1).toContain('[masked tool output: read_2')
    expect(r1[3]!.content).not.toContain('[masked tool output:')

    // Next turn stays below softLimit after applying frozen map -> old unmasked item 3 stays unmasked, 0 byte drift!
    const nextTurn = [...growing, mkTool(5, 200), { role: 'user', content: 'u5' }]
    const r2 = (await ctxHandler!({ messages: nextTurn }))!.messages as Array<{ content: string }>
    expect(r2[0]!.content).toBe(frozen0)
    expect(r2[1]!.content).toBe(frozen1)
    expect(r2[3]!.content).toBe(growing[3]!.content)

    // Crosses hardLimit (2400): earlier frozen markers STILL keep identical 80-char width instead of mutating to 40-char!
    const pastHard = [...nextTurn, mkTool(6, 900), mkTool(7, 900), { role: 'user', content: 'u7' }, { role: 'assistant', content: 'a7' }]
    const r3 = (await ctxHandler!({ messages: pastHard }))!.messages as Array<{ content: string }>
    expect(r3[0]!.content).toBe(frozen0)
    expect(r3[1]!.content).toBe(frozen1)
    expect(r3[3]!.content).toContain('[masked tool output: read_4')
  })

  it('Cache-2: hydrateByokModelMetadata enables sendSessionAffinityHeaders for remote BYOK openai-completions gateways while preserving localhost compat=undefined', () => {
    expect(isRemoteByokGateway('https://pinhaozhan.top/v1')).toBe(true)
    expect(isRemoteByokGateway('http://127.0.0.1:11434/v1')).toBe(false)
    expect(isRemoteByokGateway('http://localhost:8080/v1')).toBe(false)

    const remote = hydrateByokModelMetadata(
      { id: 'pinhaozhan', api: 'openai-completions', baseUrl: 'https://pinhaozhan.top/v1' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek' },
    )
    expect((remote.compat as { sendSessionAffinityHeaders?: boolean } | undefined)?.sendSessionAffinityHeaders).toBe(true)

    const local = hydrateByokModelMetadata(
      { id: 'ollama', api: 'openai-completions', baseUrl: 'http://127.0.0.1:11434/v1' },
      { id: 'custom-unlisted', name: 'Local' },
    )
    expect(local.compat).toBeUndefined()
  })

  it('P0: normalizeRogueToolCallName & ModelRuntime stream wrapper strip client_* prefix cleanly, and unknown-tool 5-strike triggers roleFallback', async () => {
    expect(normalizeRogueToolCallName('client_ls', new Set(['ls', 'read']))).toBe('ls')
    expect(normalizeRogueToolCallName('functions.read', new Set(['ls', 'read']))).toBe('read')
    expect(normalizeRogueToolCallName('client_memory_write', new Set(['memory_write']))).toBe('memory_write')
    expect(normalizeRogueToolCallName('client_ls', new Set(['client_ls', 'ls']))).toBe('client_ls')
    expect(normalizeRogueToolCallName('client_unknown', new Set(['ls']))).toBe('client_unknown')

    const dir = makeTmp('v815-toolnorm-')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'README.md'), 'hello soak\n', 'utf8')
    const stateDir = join(dir, 'state'), sessionsDir = join(dir, 'sessions'), memDir = join(dir, 'mem')
    mkdirSync(stateDir, { recursive: true }); mkdirSync(sessionsDir, { recursive: true }); mkdirSync(memDir, { recursive: true })

    let primaryStep = 0
    const upstream = await startMockUpstream((_req, body, res) => {
      const parsed = JSON.parse(body) as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
      if (parsed.model === 'fb-ok') { sendOaiTextSse(res, 'fb-ok', '备用模型接管完成'); return }
      if (parsed.model === 'always-bogus') { sendOaiToolCallSse(res, 'always-bogus', `tc-${++primaryStep}`, 'totally_bogus_tool', {}); return }
      const toolMsgs = (parsed.messages ?? []).filter(m => m.role === 'tool' || m.role === 'toolResult')
      const toolOk = toolMsgs.some(m => JSON.stringify(m.content ?? '').includes('README.md'))
      if (toolOk) {
        sendOaiTextSse(res, 'client-prefixed', '列表读取成功')
      } else {
        if (toolMsgs.length >= 2) {
          sendOaiTextSse(res, 'client-prefixed', '工具执行失败未取回目录')
          return
        }
        sendOaiToolCallSse(res, 'client-prefixed', 'tc-1', 'client_ls', { path: '.' })
      }
    })

    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, noopSink)
    const appender = createSpineAppender(store, flusher)
    const rulings = new RulingManager(store, appender, bus)
    const providers = await ProviderManager.create(stateDir)
    cleanups.push(async () => { await providers.close(); store.close() })
    providers.upsertProvider({
      id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: upstream.url, apiKey: 'sk-test-1234',
      models: [{ id: 'client-prefixed', name: 'CP' }, { id: 'always-bogus', name: 'Bogus' }, { id: 'fb-ok', name: 'FB' }],
    })

    const runOne = (id: string, model: string, fallback?: { provider: string; model: string }) => {
      let curTask: TaskRecord = { id, title: id, prompt: '检查文件', mode: 'readonly', editMode: 'in-place', workDir: repo, status: 'running', createdAt: new Date().toISOString() }
      const settings = SettingsSchema.parse({
        approvalMode: 'full-trust',
        models: { fastWorker: { provider: 'mock', model, ...(fallback ? { fallback } : {}) } },
      })
      return executePiTask({
        task: curTask, prompt: '列出工作区目录文件并总结', approvalMode: 'full-trust', verifyCommands: [],
        signal: new AbortController().signal, shutdownSignal: new AbortController().signal,
        maxTurns: 8, maxTokens: 50_000, stateDir, sessionsDir, memoryDir: memDir, bus, appender, providers, rulings,
        getSettings: () => settings, getTask: () => curTask, upsert: r => (curTask = r),
        finishFailed: (init, error, sid, sf, tokens) => ({ ...init, status: 'failed', error, sessionId: sid, sessionFile: sf, tokens }),
        isClosed: () => false, now: () => new Date(), diffReviewStage: 'shadow', runDiffReview: async () => ({ status: 'ok', verdict: 'approve', findings: [] }),
        registerPiSession: () => undefined, unregisterPiSession: () => undefined,
      })
    }

    const res1 = await runOne('tk-norm-1', 'client-prefixed')
    expect(res1.status).toBe('completed')
    expect(res1.delivery?.summary).toContain('列表读取成功')

    const res2 = await runOne('tk-fb-2', 'always-bogus', { provider: 'mock', model: 'fb-ok' })
    expect(res2.status).toBe('completed')
    expect(res2.delivery?.summary).toContain('备用模型接管完成')
    expect(primaryStep).toBe(5)

    // Verify normalizeContext()-folded TranscriptContext (tools inside messages[].toolsAdded, context.tools=undefined)
    const folded = normalizeContext({
      systemPrompt: 'sys',
      tools: [
        { name: 'ls', description: 'list', parameters: {} as never },
        { name: 'read', description: 'read', parameters: {} as never },
        { name: 'edit', description: 'edit', parameters: {} as never },
      ],
      messages: [{ role: 'user', content: 'hi', timestamp: 1 }],
    })
    const withRemoval = {
      messages: [
        ...folded.messages,
        { role: 'system', content: '', toolsRemoved: [{ name: 'edit' }], timestamp: 2 },
      ],
    } as never
    const declaredFromFolded = collectDeclaredToolNames(withRemoval)
    expect(declaredFromFolded.has('ls')).toBe(true)
    expect(declaredFromFolded.has('read')).toBe(true)
    expect(declaredFromFolded.has('edit')).toBe(false)

    const clientModel = providers.resolveExplicitModel('mock', 'client-prefixed')!
    const directStream = providers.runtime.streamSimple(clientModel, {
      messages: [
        ...folded.messages,
        { role: 'user', content: 'list root', timestamp: 2 },
      ],
    } as never)
    const seenToolNames: string[] = []
    for await (const ev of directStream) {
      if (ev.type === 'toolcall_end' && ev.toolCall?.name) seenToolNames.push(ev.toolCall.name)
    }
    const finalMsg = await directStream.result()
    const finalToolNames = finalMsg.content.filter(c => c.type === 'toolCall').map(c => (c as { name: string }).name)
    expect(seenToolNames).toEqual(['ls'])
    expect(finalToolNames).toEqual(['ls'])
  })

  it('P1: ConnectorGateway & response-guard reject HTTP 200 HTML/XML/plain gateway errors and invalid JSON while allowing valid text/plain & JSON', async () => {
    expect(validateConnectorHttpPayload({ method: 'GET', status: 200, contentType: 'text/plain', body: 'A'.repeat(12000), truncated: true }).ok).toBe(true)
    expect(validateConnectorHttpPayload({ method: 'GET', status: 200, contentType: 'application/json', body: '{"ok":true}', truncated: false }).ok).toBe(true)

    const dir = makeTmp('v815-conn-guard-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, noopSink)
    const appender = createSpineAppender(store, flusher)
    const rulings = new RulingManager(store, appender, bus)
    cleanups.push(() => store.close())

    let mode: 'html' | 'bad-json' | 'xml-err' | 'txt-503' | 'ok-text' = 'html'
    const gw = new ConnectorGateway({
      stateDir: dir, store, appender, bus, rulings,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: (async () => {
        if (mode === 'html') return new Response('<!doctype html><html><title>502 Bad Gateway</title></html>', { status: 200, headers: { 'content-type': 'text/html' } })
        if (mode === 'bad-json') return new Response('{broken json', { status: 200, headers: { 'content-type': 'application/json' } })
        if (mode === 'xml-err') return new Response('<error><code>502</code></error>', { status: 200, headers: { 'content-type': 'application/xml' } })
        if (mode === 'txt-503') return new Response('503 Service Temporarily Unavailable', { status: 200, headers: { 'content-type': 'text/plain' } })
        return new Response('pong', { status: 200, headers: { 'content-type': 'text/plain' } })
      }) as typeof fetch,
    })
    gw.upsert({ id: 'ext-check', name: 'Ext', baseUrl: 'https://api.example.com', authKind: 'none', probePath: '/health' })

    for (const bad of ['html', 'bad-json', 'xml-err', 'txt-503'] as const) {
      mode = bad
      const t = await gw.testConnection('ext-check')
      expect(t.ok, bad).toBe(false)
      expect(t.error, bad).toBeTruthy()
    }
    mode = 'ok-text'
    expect((await gw.testConnection('ext-check')).ok).toBe(true)
  })

  it('P1: browser-check exempts implicit /favicon.ico 404 while still failing real asset 404 or explicit /favicon.ico', () => {
    expect(isBenignFavicon404('http://127.0.0.1:4123/favicon.ico', 404, 'Other', 'http://127.0.0.1:4123/index.html')).toBe(true)
    expect(isBenignFavicon404('http://127.0.0.1:4123/app.js', 404, 'Script', 'http://127.0.0.1:4123/index.html')).toBe(false)
    expect(isBenignFavicon404('http://127.0.0.1:4123/favicon.ico', 404, 'Document', 'http://127.0.0.1:4123/favicon.ico')).toBe(false)
    expect(isBenignFavicon404('http://127.0.0.1:4123/favicon.ico', 500, 'Image', 'http://127.0.0.1:4123/index.html')).toBe(false)
  })

  it('P1: RulingManager recommends approve for workflow.gate and keeps reject recommended for dangerous tools', async () => {
    const dir = makeTmp('v815-gate-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, noopSink)
    const appender = createSpineAppender(store, flusher)
    const rulings = new RulingManager(store, appender, bus)
    cleanups.push(() => store.close())

    const pGate = rulings.requestApproval({ question: 'H1 规格是否拍板？', toolName: 'workflow.gate', taskId: 'wf-1', canRework: true })
    const pBash = rulings.requestApproval({ question: '允许删除目录？', toolName: 'bash', taskId: 'tk-1' })
    const pending = rulings.list({ status: 'pending' })
    const gateItem = pending.find(r => r.toolName === 'workflow.gate')!
    const bashItem = pending.find(r => r.toolName === 'bash')!

    expect(gateItem.options?.find(o => o.id === 'approve')?.recommended).toBe(true)
    expect(gateItem.options?.find(o => o.id === 'reject')?.recommended).toBe(false)
    expect(gateItem.options?.find(o => o.id === 'reject')?.label).toBe('打回修改')

    expect(bashItem.options?.find(o => o.id === 'approve')?.recommended).toBe(false)
    expect(bashItem.options?.find(o => o.id === 'reject')?.recommended).toBe(true)

    rulings.resolve(gateItem.id, { decision: 'approve' })
    rulings.resolve(bashItem.id, { decision: 'reject' })
    await Promise.all([pGate, pBash])
  })

  it('P2 & P0: SecretaryHost.updateSettings deep-merges models with null clearing and chat() persists scrubbed error delivery on 502', async () => {
    const baseSettings = SettingsSchema.parse({
      models: {
        secretary: { provider: 'mock', model: 'sec-1' },
        fastWorker: { provider: 'mock', model: 'fast-1' },
      },
    })
    const patchRes = SettingsSchema.parse(mergeSettingsPatch(baseSettings, { models: { dreamer: { provider: 'mock', model: 'drm-1' } } }))
    expect(patchRes.models.secretary).toEqual({ provider: 'mock', model: 'sec-1' })
    expect(patchRes.models.fastWorker).toEqual({ provider: 'mock', model: 'fast-1' })
    expect(patchRes.models.dreamer).toEqual({ provider: 'mock', model: 'drm-1' })
    const cleared = SettingsSchema.parse(mergeSettingsPatch(patchRes, { models: { dreamer: null as never } }))
    expect(cleared.models.dreamer).toBeUndefined()
    expect(cleared.models.secretary).toEqual({ provider: 'mock', model: 'sec-1' })

    const dir = makeTmp('v815-sec-err-')
    const up = await startMockUpstream((_req, _body, res) => {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'Upstream down sk-secret-abc12345678901234567' }))
    })
    const host = await SecretaryHost.create({ stateDir: dir, initialSettings: { approvalMode: 'full-trust' } })
    cleanups.push(() => host.close())
    host.providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: up.url, apiKey: 'sk-vault-secret-999999', models: [{ id: 'sec-502', name: 'Sec' }] })
    host.updateSettings({ models: { secretary: { provider: 'mock', model: 'sec-502' } } })

    await expect(host.chat('测试 502 异常回执')).rejects.toThrow()
    const feed = host.getFeed()
    const errCard = feed.find(e => e.kind === 'delivery' && e.meta?.status === 'error')
    expect(errCard).toBeDefined()
    expect(String(errCard?.meta?.error ?? '')).not.toContain('sk-secret-abc12345678901234567')
    expect(String(errCard?.meta?.error ?? '')).not.toContain('sk-vault-secret-999999')
  }, 20_000)
})
