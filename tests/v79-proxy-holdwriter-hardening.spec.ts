import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { classifySseEvent, ModelProxyServer, parseUsageTail, type ResolvedProxyTarget } from '../src/runtime/model-proxy.ts'
import { joinUpstreamUrl, parseStreamUsage } from '../src/runtime/model-proxy-http.ts'
import { inspectRequestContext, ModelRouter, type RouteCandidate } from '../src/runtime/model-router.ts'

const cleanups: Array<() => Promise<void> | void> = []

async function startMock(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void | Promise<void>) {
  const sockets = new Set<Socket>()
  const reqs: Array<{ url: string; body: string }> = []
  let count = 0
  const srv = createServer((req, res) => {
    count++
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      reqs.push({ url: req.url ?? '', body })
      void handler(req, body, res)
    })
  })
  srv.on('connection', (s: Socket) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  cleanups.push(async () => { for (const s of sockets) s.destroy(); await new Promise<void>(r => srv.close(() => r())) })
  return { url: `http://127.0.0.1:${port}`, hits: () => count, reqs }
}

const mkCand = (id: string, api: RouteCandidate['api'], baseUrl: string, apiKey = 'sk-test'): RouteCandidate => (
  { id, providerId: id.split(':')[0]!, keyId: 'default', api, baseUrl, apiKey, model: '', weight: 1, label: id }
)

async function startProxy(
  resolveTarget: (targetId: string, reqModel?: string) => ResolvedProxyTarget | undefined,
  opts?: { holdTimeoutMs?: number; requestTimeoutMs?: number; now?: () => number; scrubError?: (raw: string) => string },
) {
  const router = new ModelRouter(opts?.now)
  const proxy = new ModelProxyServer({ router, resolveTarget, ...opts })
  const origin = await proxy.start()
  cleanups.push(() => proxy.close())
  return { proxy, origin, router }
}

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!() } catch { /* ignore */ }
  }
})

describe('v7.9.10 ModelProxy holdWriter, SSE framing & fault hardening', () => {
  it('Hooks: resolveTarget receives reqModel (body + Gemini path) and scrubError redacts error surfaces', async () => {
    const seenModels: Array<string | undefined> = []
    const up = await startMock((_req, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end('{"error":"bad sk-CANARY-SECRET-9999 param"}')
    })
    const { proxy, origin, router } = await startProxy((id, reqModel) => {
      seenModels.push(reqModel)
      return { targetId: id, api: 'openai-completions', strategy: 'order', affinity: 'off', candidates: [mkCand('a:k', 'openai-completions', `${up.url}/v1`)] }
    }, { requestTimeoutMs: 120, scrubError: raw => raw.replace(/sk-CANARY-[A-Z0-9-]+/g, '[REDACTED]') })

    const r1 = await fetch(`${origin}/r/p/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.4', messages: [] }),
    })
    expect(r1.status).toBe(400)
    await fetch(`${origin}/r/p/v1beta/models/gemini-2.5%2Bpro:streamGenerateContent?alt=sse`, {
      method: 'POST', headers: { 'x-goog-api-key': proxy.token, 'content-type': 'application/json' }, body: JSON.stringify({ contents: [] }),
    })
    expect(seenModels).toEqual(['gpt-5.4', 'gemini-2.5+pro'])
    const traceErr = router.getTraces()[0]?.tries[0]?.error ?? ''
    expect(traceErr).not.toContain('sk-CANARY-')
    expect(traceErr).toContain('[REDACTED]')

    const closedSrv = createServer()
    await new Promise<void>(r => closedSrv.listen(0, '127.0.0.1', r))
    const closedPort = (closedSrv.address() as { port: number }).port
    await new Promise<void>(r => closedSrv.close(() => r()))
    const { proxy: p2, origin: o2, router: rtr2 } = await startProxy(
      id => ({ targetId: id, api: 'openai-completions', strategy: 'order', affinity: 'off', candidates: [mkCand('x:k', 'openai-completions', `http://127.0.0.1:${closedPort}/v1`)] }),
      { scrubError: raw => `SCRUBBED(${raw ? 'err' : ''})` },
    )
    const r2 = await fetch(`${o2}/r/t/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${p2.token}`, 'content-type': 'application/json' }, body: '{"model":"m"}' })
    expect(r2.status).toBe(502)
    expect(await r2.text()).toContain('SCRUBBED(err)')
    expect(rtr2.getStatesSnapshot()['x:k']?.lastError).toBe('SCRUBBED(err)')
  })

  it('P1: Anthropic empty text/thinking content_block_start holds pre-content for failover; tool_use & non-empty commit', async () => {
    expect(classifySseEvent('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n').kind).toBe('lead')
    expect(classifySseEvent('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n').kind).toBe('lead')
    expect(classifySseEvent('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"Hi"}}\n\n').kind).toBe('content')
    expect(classifySseEvent('event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"Bash","input":{}}}\n\n').kind).toBe('content')
    expect(classifySseEvent('event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","id":"t2","name":"search","input":{}}}\n\n').kind).toBe('content')

    let modeA: 'empty-text' | 'empty-thinking' | 'tool-use-drop' = 'empty-text'
    const upA = await startMock((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\nevent: ping\ndata: {"type":"ping"}\n\n')
      if (modeA === 'tool-use-drop') {
        res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"Read","input":{}}}\n\n', () => { setTimeout(() => res.destroy(), 20) })
        return
      }
      const block = modeA === 'empty-text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' }
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: block })}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n`)
      res.end()
    })
    const upB = await startMock((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"ANTH_B_OK"}}\n\n')
    })
    const { proxy, origin, router } = await startProxy(() => ({
      targetId: 'ant', api: 'anthropic-messages', strategy: 'order', affinity: 'off',
      candidates: [mkCand('a:k', 'anthropic-messages', `${upA.url}/v1`), mkCand('b:k', 'anthropic-messages', `${upB.url}/v1`)],
    }))
    for (const m of ['empty-text', 'empty-thinking'] as const) {
      modeA = m
      const res = await fetch(`${origin}/r/ant/v1/messages`, { method: 'POST', headers: { 'x-api-key': proxy.token, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, messages: [{ role: 'user', content: 'hi' }] }) })
      const txt = await res.text()
      expect(res.status).toBe(200)
      expect(txt).toContain('ANTH_B_OK')
      expect(txt).not.toContain('Overloaded')
    }
    expect(upB.hits()).toBe(2)

    router.reset()
    modeA = 'tool-use-drop'
    const resTool = await fetch(`${origin}/r/ant/v1/messages`, { method: 'POST', headers: { 'x-api-key': proxy.token, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, messages: [{ role: 'user', content: 'hi' }] }) })
    expect(await resTool.text()).toContain('tool_use')
    expect(upB.hits()).toBe(2)
  })

  it('P2: OpenAI Chat chunk with type="chat.completion.chunk" and empty/role-only delta stays lead and fails over', async () => {
    expect(classifySseEvent('data: {"id":"1","type":"chat.completion.chunk","choices":[{"delta":{"role":"assistant"}}]}\n\n').kind).toBe('lead')
    expect(classifySseEvent('data: {"id":"1","type":"chat.completion.chunk","choices":[{"delta":{"content":"hi"}}]}\n\n').kind).toBe('content')

    const upA = await startMock((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': OPENROUTER PROCESSING\n\ndata: {"id":"1","type":"chat.completion.chunk","choices":[]}\n\ndata: {"id":"1","type":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\ndata: {"error":{"message":"rate_limit_exceeded"}}\n\n')
      res.end()
    })
    const upB = await startMock((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: {"id":"2","type":"chat.completion.chunk","choices":[{"delta":{"content":"OAI_B_OK"}}]}\n\n')
    })
    const { proxy, origin, router } = await startProxy(() => ({
      targetId: 'oai', api: 'openai-completions', strategy: 'order', affinity: 'off',
      candidates: [mkCand('a:k', 'openai-completions', `${upA.url}/v1`), mkCand('b:k', 'openai-completions', `${upB.url}/v1`)],
    }))
    const res = await fetch(`${origin}/r/oai/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-5.4', stream: true, messages: [{ role: 'user', content: 'hi' }] }) })
    expect(await res.text()).toContain('OAI_B_OK')
    expect(upB.hits()).toBe(1)
    expect(router.getStatesSnapshot()['a:k']?.lastStatus).toBe(429)
  })

  it('P3: Client AbortController.abort() pre-commit does not contact Relay B and does not penalize Relay A', async () => {
    let closedA = false
    const upA = await startMock((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      res.write('event: message_start\ndata: {"type":"message_start"}\n\n')
      res.on('close', () => { closedA = true })
    })
    const upB = await startMock((_req, _body, res) => { res.writeHead(200); res.end('B') })
    const { proxy, origin, router } = await startProxy(() => ({
      targetId: 'abort', api: 'anthropic-messages', strategy: 'order', affinity: 'off',
      candidates: [mkCand('a:k', 'anthropic-messages', `${upA.url}/v1`), mkCand('b:k', 'anthropic-messages', `${upB.url}/v1`)],
    }), { holdTimeoutMs: 5000 })

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 35)
    await expect(fetch(`${origin}/r/abort/v1/messages`, { method: 'POST', headers: { 'x-api-key': proxy.token, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude', stream: true, messages: [{ role: 'user', content: 'hi' }] }), signal: ac.signal })).rejects.toThrow()
    await new Promise(r => setTimeout(r, 60))
    expect(closedA).toBe(true)
    expect(upB.hits()).toBe(0)
    expect(router.getStatesSnapshot()['a:k']).toBeUndefined()
  })

  it('P4 & P5: Gemini SSE code:429 / Resource exhausted -> 429 rate cooldown, and lowercase %2f path model rewrite', async () => {
    expect(joinUpstreamUrl('http://127.0.0.1:1/v1beta', '/v1beta/models/org%2fgemini-fast:streamGenerateContent?alt=sse', 'google-generative-ai', 'org/gemini-fast', 'org/gemini-2.5-pro').pathname)
      .toBe('/v1beta/models/org%2Fgemini-2.5-pro:streamGenerateContent')

    let errPayload = '{"error":{"code":429,"message":"Resource exhausted"}}'
    const upA = await startMock((_req, _body, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(`data: ${errPayload}\n\n`) })
    const upB = await startMock((_req, _body, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: {"candidates":[{"content":{"parts":[{"text":"GEM_OK"}]}}]}\n\n') })
    const { proxy, origin, router } = await startProxy(() => ({
      targetId: 'gem', api: 'google-generative-ai', strategy: 'order', affinity: 'off', modelMap: { 'org/gemini-fast': 'org/gemini-2.5-pro' },
      candidates: [mkCand('a:k', 'google-generative-ai', `${upA.url}/v1beta`), mkCand('b:k', 'google-generative-ai', `${upB.url}/v1beta`)],
    }))

    const r1 = await fetch(`${origin}/r/gem/v1beta/models/org%2fgemini-fast:streamGenerateContent?alt=sse`, { method: 'POST', headers: { 'x-goog-api-key': proxy.token, 'content-type': 'application/json' }, body: '{"contents":[]}' })
    expect(await r1.text()).toContain('GEM_OK')
    expect(upB.reqs[0]?.url).toBe('/v1beta/models/org%2Fgemini-2.5-pro:streamGenerateContent?alt=sse')
    expect(router.getStatesSnapshot()['a:k']?.lastStatus).toBe(429)
    expect(router.getStatesSnapshot()['a:k']?.cooldownKind).toBe('rate')

    router.reset()
    errPayload = '{"error":{"message":"Resource exhausted without numeric code"}}'
    const r2 = await fetch(`${origin}/r/gem/v1beta/models/org%2Fgemini-fast:streamGenerateContent?alt=sse`, { method: 'POST', headers: { 'x-goog-api-key': proxy.token, 'content-type': 'application/json' }, body: '{"contents":[]}' })
    expect(await r2.text()).toContain('GEM_OK')
    expect(router.getStatesSnapshot()['a:k']?.lastStatus).toBe(429)
    expect(router.getStatesSnapshot()['a:k']?.cooldownKind).toBe('rate')
  })

  it('P6: >8KB Anthropic stream preserves message_start input_tokens & cache_read_input_tokens via parseStreamUsage', async () => {
    expect(parseUsageTail('{"input_tokens":10,"output_tokens":5}').tokens).toBe(15)
    expect(parseStreamUsage('{"input_tokens":500,"cache_read_input_tokens":2048,"output_tokens":1}', '{"output_tokens":25}')).toEqual({ tokens: 525, cacheRead: 2048 })

    const bigDelta = `data: {"type":"content_block_delta","delta":{"text":"${'A'.repeat(10_000)}"}}\n\n`
    const up = await startMock(async (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":500,"cache_read_input_tokens":2048,"output_tokens":1}}}\n\n')
      res.write(bigDelta)
      res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tok')
      await new Promise(r => setTimeout(r, 10))
      res.write('ens":25}}\n\n')
      res.end()
    })
    const { proxy, origin, router } = await startProxy(() => ({
      targetId: 'anth-big', api: 'anthropic-messages', strategy: 'order', affinity: 'auto', candidates: [mkCand('ab:k', 'anthropic-messages', `${up.url}/v1`)],
    }))
    const reqBody = { model: 'claude', stream: true, messages: [{ role: 'user', content: 'long reply' }] }
    const res = await fetch(`${origin}/r/anth-big/v1/messages`, { method: 'POST', headers: { 'x-api-key': proxy.token, 'content-type': 'application/json', 'x-session-id': 's-big' }, body: JSON.stringify(reqBody) })
    await res.text()
    expect(res.status).toBe(200)
    expect(router.getTraces()[0]?.tokens).toBe(525)
    const plan = router.planRoute({ targetId: 'anth-big', strategy: 'order', affinityMode: 'auto', candidates: [mkCand('ab:k', 'anthropic-messages', `${up.url}/v1`)], ctx: inspectRequestContext({ 'x-session-id': 's-big' }, reqBody) })
    expect(plan.affinity.cacheRead).toBe(2048)
    expect(plan.affinity.kept).toBe(true)
  })

  it('P7: Post-commit upstream TCP drop never splices Relay B and never calls recordSuccess (preserves strikes)', async () => {
    let fakeNow = 1_000_000
    const upA = await startMock((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"PARTIAL_A"}}\n\n', () => { setTimeout(() => res.destroy(), 20) })
    })
    const upB = await startMock((_req, _body, res) => { res.writeHead(200); res.end('SHOULD_NOT_SPLICE') })
    const { proxy, origin, router } = await startProxy(() => ({
      targetId: 'drop', api: 'anthropic-messages', strategy: 'order', affinity: 'off',
      candidates: [mkCand('a:k', 'anthropic-messages', `${upA.url}/v1`), mkCand('b:k', 'anthropic-messages', `${upB.url}/v1`)],
    }), { now: () => fakeNow })

    router.recordFail('a:k', { action: 'switch', kind: 'transient', cooldownMs: 1 }, 502, 'prev1', fakeNow)
    fakeNow += 100
    router.recordFail('a:k', { action: 'switch', kind: 'transient', cooldownMs: 1 }, 502, 'prev2', fakeNow)
    fakeNow += 100
    expect(router.getStatesSnapshot()['a:k']?.strikes).toBe(2)

    const res = await fetch(`${origin}/r/drop/v1/messages`, { method: 'POST', headers: { 'x-api-key': proxy.token, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude', stream: true, messages: [{ role: 'user', content: 'hi' }] }) })
    const txt = await res.text()
    expect(txt).toContain('PARTIAL_A')
    expect(txt).not.toContain('SHOULD_NOT_SPLICE')
    expect(upB.hits()).toBe(0)
    expect(router.getStatesSnapshot()['a:k']?.strikes).toBe(2)
    const trace = router.getTraces()[0]!
    expect(trace.winnerId).toBeUndefined()
    expect(trace.status).toBe(502)
    expect(trace.tries[0]?.ok).toBe(false)
    expect(trace.tries[0]?.verdict).toBe('mid-stream-drop')

    let closedPost = false
    const upSlow = await startMock((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"CHUNK_OK"}}\n\n')
      res.on('close', () => { if (!res.writableFinished) closedPost = true })
    })
    const pAbort = await startProxy(() => ({ targetId: 'post-abort', api: 'anthropic-messages', strategy: 'order', affinity: 'off', candidates: [mkCand('s:k', 'anthropic-messages', `${upSlow.url}/v1`)] }), { holdTimeoutMs: 50 })
    const ac = new AbortController()
    const rAbort = await fetch(`${pAbort.origin}/r/post-abort/v1/messages`, { method: 'POST', headers: { 'x-api-key': pAbort.proxy.token, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude', stream: true, messages: [{ role: 'user', content: 'hi' }] }), signal: ac.signal })
    await rAbort.body!.getReader().read()
    ac.abort()
    await new Promise(r => setTimeout(r, 60))
    expect(closedPost).toBe(true)
    expect(pAbort.router.getTraces()[0]?.winnerId).toBe('s:k')
  })
})
