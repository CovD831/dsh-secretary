/** 本机回环同协议字节透传代理服务器：临时 Token 鉴权、故障转移调度与 SSE 首内容前 holdWriter。 */
import { randomBytes } from 'node:crypto'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AffinityMode, ProviderApiProtocol, RoutingStrategy } from './provider-store.ts'
import {
  classifyUpstreamFailure, inspectRequestContext, mapModel, ModelRouter,
  type AffinityTrace, type RouteCandidate, type RouteTryTrace,
} from './model-router.ts'
import {
  classifySseEvent, extractAuthToken, filterRespHeaders, findSseBoundary, HOP_HEADERS, joinUpstreamUrl,
  parseStreamUsage, tokensEqual,
} from './model-proxy-http.ts'

export { classifySseEvent, parseUsageTail } from './model-proxy-http.ts'

export interface ResolvedProxyTarget {
  readonly targetId: string; readonly api: ProviderApiProtocol; readonly strategy: RoutingStrategy
  readonly affinity: AffinityMode; readonly modelMap?: Readonly<Record<string, string>>
  readonly candidates: readonly RouteCandidate[]
}

export interface ModelProxyOptions {
  readonly router: ModelRouter; readonly resolveTarget: (targetId: string, requestedModel?: string) => ResolvedProxyTarget | undefined
  readonly holdTimeoutMs?: number; readonly requestTimeoutMs?: number; readonly now?: () => number
  readonly scrubError?: (raw: string) => string
}

const MAX_REQ_BYTES = 32 * 1024 * 1024, MAX_HOLD_BYTES = 1024 * 1024, MAX_ERR_BYTES = 64 * 1024
const DEFAULT_HOLD_MS = 15_000, DEFAULT_REQ_MS = 120_000

export class ModelProxyServer {
  readonly token = `mp_${randomBytes(24).toString('hex')}`
  private server?: Server
  private boundPort = 0
  private readonly now: () => number
  private readonly holdTimeoutMs: number
  private readonly requestTimeoutMs: number

  constructor(private readonly opts: ModelProxyOptions) {
    this.now = opts.now ?? (() => Date.now())
    this.holdTimeoutMs = opts.holdTimeoutMs ?? DEFAULT_HOLD_MS
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQ_MS
  }

  getOrigin(): string | undefined { return this.boundPort > 0 ? `http://127.0.0.1:${this.boundPort}` : undefined }
  isRunning(): boolean { return Boolean(this.server && this.boundPort > 0) }

  async start(): Promise<string> {
    if (this.server && this.boundPort > 0) return `http://127.0.0.1:${this.boundPort}`
    const srv = createServer((req, res) => { void this.handleRequest(req, res) })
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => { srv.removeListener('error', reject); resolve() })
    })
    srv.unref()
    const addr = srv.address()
    this.boundPort = typeof addr === 'object' && addr ? addr.port : 0
    this.server = srv
    return `http://127.0.0.1:${this.boundPort}`
  }

  async close(): Promise<void> {
    const srv = this.server
    this.server = undefined; this.boundPort = 0
    if (srv) await new Promise<void>(resolve => srv.close(() => resolve()))
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const tok = extractAuthToken(req.headers)
    if (!tok || !tokensEqual(tok, this.token)) {
      res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Unauthorized proxy token' } })); return
    }
    const m = /^\/r\/([a-z0-9-]+)(\/.*)?$/i.exec(req.url ?? '')
    if (!m) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Invalid proxy route' } })); return }

    const chunks: Buffer[] = []; let total = 0
    for await (const ch of req) {
      const b = Buffer.isBuffer(ch) ? ch : Buffer.from(ch)
      total += b.length
      if (total > MAX_REQ_BYTES) { res.writeHead(413, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Request body too large' } })); return }
      chunks.push(b)
    }
    const rawBody = Buffer.concat(chunks)
    let parsedBody: Record<string, unknown> | undefined
    if (rawBody.length > 0 && rawBody[0] === 123) {
      try { parsedBody = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown> } catch { /* raw passthrough */ }
    }
    const suffix = m[2] || '/', pathModel = /\/models\/([^/:?]+):/i.exec(suffix)?.[1]
    let reqModel = typeof parsedBody?.model === 'string' ? parsedBody.model : ''
    if (!reqModel && pathModel) {
      try { reqModel = decodeURIComponent(pathModel) } catch { reqModel = pathModel }
    }
    const target = this.opts.resolveTarget(m[1]!, reqModel)
    if (!target || target.candidates.length === 0) {
      res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: `Unknown or empty routing target: ${m[1]}` } })); return
    }
    const mapped = target.candidates.map(c => ({ ...c, model: mapModel(reqModel, c.model || undefined, target.modelMap) }))
    const ctx = inspectRequestContext(req.headers, parsedBody)
    const plan = this.opts.router.planRoute({ targetId: target.targetId, strategy: target.strategy, affinityMode: target.affinity, candidates: mapped, ctx })
    if (plan.ordered.length === 0) {
      res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'All candidates are disabled or unavailable' } })); return
    }
    await this.dispatchWithFailover(req, res, target.targetId, target.strategy, ctx.sessionKey, reqModel, suffix, rawBody, parsedBody, plan.ordered, plan.affinity, plan.lockedFamily)
  }

  private async dispatchWithFailover(
    req: IncomingMessage, res: ServerResponse, targetId: string, strategy: RoutingStrategy, sessionKey: string,
    reqModel: string, suffix: string, rawBody: Buffer, parsedBody: Record<string, unknown> | undefined,
    ordered: readonly RouteCandidate[], affinity: AffinityTrace, lockedFamily?: string,
  ): Promise<void> {
    const tStart = this.now(), tries: RouteTryTrace[] = []
    let clientGone = false, activeAbort: (() => void) | undefined
    const onClose = () => { if (!res.writableFinished) { clientGone = true; activeAbort?.() } }
    res.on('close', onClose)
    try {
      for (let i = 0; i < ordered.length; i++) {
        if (clientGone) return
        const c = ordered[i]!, hasMore = i + 1 < ordered.length, sentAt = this.now()
        const bodyBuf = parsedBody && typeof parsedBody.model === 'string' && c.model && c.model !== parsedBody.model
          ? Buffer.from(JSON.stringify({ ...parsedBody, model: c.model }), 'utf8')
          : rawBody
        const url = joinUpstreamUrl(c.baseUrl, suffix, c.api, reqModel, c.model)
        const headers: Record<string, string | string[]> = { 'accept-encoding': 'identity' }
        for (const [k, v] of Object.entries(req.headers)) { if (v !== undefined && !HOP_HEADERS.has(k.toLowerCase())) headers[k] = v }
        if (c.api === 'anthropic-messages') {
          if (c.apiKey) headers['x-api-key'] = c.apiKey
          if (!Object.keys(headers).some(k => k.toLowerCase() === 'anthropic-version')) headers['anthropic-version'] = '2023-06-01'
        } else if (c.api === 'google-generative-ai') {
          if (c.apiKey) headers['x-goog-api-key'] = c.apiKey
        } else if (c.apiKey) {
          headers.authorization = `Bearer ${c.apiKey}`
        }
        if (bodyBuf.length > 0 || (req.method ?? 'GET') === 'POST') headers['content-length'] = String(bodyBuf.length)

        const attempt = await this.tryOneCandidate(url, req.method ?? 'POST', headers, bodyBuf, res, hasMore, fn => { activeAbort = fn })
        const dur = Math.max(0, this.now() - sentAt)
        const cleanErr = this.opts.scrubError ? this.opts.scrubError(attempt.errText) : attempt.errText
        if (attempt.committed) {
          if (!clientGone && attempt.errText) {
            tries.push({ candidateId: c.id, label: c.label, model: c.model, status: 502, durationMs: dur, ok: false, error: cleanErr.slice(0, 160), verdict: 'mid-stream-drop' })
            this.opts.router.pushTrace({ at: new Date(tStart).toISOString(), targetId, requestedModel: reqModel, strategy, affinity, ...(lockedFamily ? { lockedFamily } : {}), tries, status: 502, durationMs: this.now() - tStart, tokens: attempt.tokens })
            return
          }
          this.opts.router.recordSuccess(c.id, attempt.ttftMs ?? dur, attempt.tokens, sentAt)
          this.opts.router.recordAffinity(targetId, sessionKey, c.id, c.model, attempt.cacheRead)
          tries.push({ candidateId: c.id, label: c.label, model: c.model, status: attempt.status, durationMs: dur, ok: true })
          this.opts.router.pushTrace({ at: new Date(tStart).toISOString(), targetId, requestedModel: reqModel, strategy, affinity, ...(lockedFamily ? { lockedFamily } : {}), tries, winnerId: c.id, status: attempt.status, durationMs: this.now() - tStart, tokens: attempt.tokens })
          return
        }
        if (clientGone) return
        const strikes = this.opts.router.getStatesSnapshot()[c.id]?.strikes ?? 0
        const verdict = classifyUpstreamFailure(attempt.status, attempt.headers, attempt.errText, strikes, this.now())
        if (verdict.action === 'switch') this.opts.router.recordFail(c.id, verdict, attempt.status, cleanErr, sentAt)
        tries.push({ candidateId: c.id, label: c.label, model: c.model, status: attempt.status, durationMs: dur, ok: false, error: cleanErr.slice(0, 160), verdict: verdict.action === 'switch' ? verdict.kind : 'final' })
        if (verdict.action === 'switch' && hasMore && !clientGone) continue
        if (!res.headersSent) {
          res.writeHead(attempt.status || 502, attempt.rawHeaders)
          res.end(attempt.rawErrBuf.length > 0 ? attempt.rawErrBuf : Buffer.from(JSON.stringify({ error: { message: cleanErr || 'Upstream request failed' } })))
        }
        this.opts.router.pushTrace({ at: new Date(tStart).toISOString(), targetId, requestedModel: reqModel, strategy, affinity, ...(lockedFamily ? { lockedFamily } : {}), tries, status: attempt.status || 502, durationMs: this.now() - tStart })
        return
      }
    } finally { res.off('close', onClose) }
  }

  private tryOneCandidate(
    url: URL, method: string, headers: Record<string, string | string[]>, bodyBuf: Buffer,
    clientRes: ServerResponse, hasMore: boolean, setAbort: (fn: () => void) => void,
  ): Promise<{
    readonly committed: boolean; readonly status: number; readonly ttftMs?: number; readonly tokens: number; readonly cacheRead: number
    readonly errText: string; readonly headers: IncomingHttpHeaders; readonly rawHeaders: Record<string, string | string[]>; readonly rawErrBuf: Buffer
  }> {
    return new Promise(resolve => {
      const startedAt = this.now(), requester = url.protocol === 'https:' ? httpsRequest : httpRequest
      let settled = false, committed = false, firstByteAt: number | undefined, holdTimer: ReturnType<typeof setTimeout> | undefined
      const finish = (v: Parameters<typeof resolve>[0]) => { if (!settled) { settled = true; clearTimeout(holdTimer); resolve(v) } }

      const upReq = requester(url, { method, headers, timeout: this.requestTimeoutMs }, upRes => {
        const status = upRes.statusCode ?? 502, respHeaders = filterRespHeaders(upRes.headers)
        const isSse = status === 200 && String(upRes.headers['content-type'] ?? '').toLowerCase().includes('text/event-stream')
        if (status >= 400) {
          const errChunks: Buffer[] = []; let errLen = 0
          upRes.on('data', (c: Buffer) => { if (errLen < MAX_ERR_BYTES) { errChunks.push(c); errLen += c.length } })
          upRes.on('end', () => {
            const buf = Buffer.concat(errChunks)
            finish({ committed: false, status, tokens: 0, cacheRead: 0, errText: buf.toString('utf8', 0, MAX_ERR_BYTES), headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: buf })
          })
          upRes.on('error', e => finish({ committed: false, status, tokens: 0, cacheRead: 0, errText: e.message, headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) }))
          return
        }
        const held: Buffer[] = []; let heldBytes = 0, scanned = 0, head = '', tail = ''
        const trackChunk = (b: Buffer) => {
          const s = b.toString('utf8')
          if (head.length < 4096) head = (head + s).slice(0, 4096)
          tail = (tail + s).slice(-8192)
        }
        const commit = () => {
          if (committed) return
          committed = true; clearTimeout(holdTimer); firstByteAt = this.now() - startedAt
          clientRes.writeHead(status, respHeaders)
          for (const h of held) { clientRes.write(h); trackChunk(h) }
          held.length = 0
        }
        if (!isSse || !hasMore) commit()
        else holdTimer = setTimeout(() => { if (!settled && !committed) commit() }, this.holdTimeoutMs)

        upRes.on('data', (chunk: Buffer) => {
          if (settled) return
          if (committed) { clientRes.write(chunk); trackChunk(chunk); return }
          held.push(chunk); heldBytes += chunk.length
          const combined = Buffer.concat(held)
          while (true) {
            const end = findSseBoundary(combined, scanned)
            if (end < 0) break
            const cls = classifySseEvent(combined.toString('utf8', scanned, end))
            scanned = end
            if (cls.kind === 'error') {
              upReq.destroy()
              finish({ committed: false, status: cls.status ?? 502, tokens: 0, cacheRead: 0, errText: cls.message ?? 'stream_error', headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: combined })
              return
            }
            if (cls.kind === 'content') { commit(); return }
          }
          if (heldBytes >= MAX_HOLD_BYTES) commit()
        })
        upRes.on('end', () => {
          if (settled) return
          if (!committed) commit()
          clientRes.end()
          const u = parseStreamUsage(head, tail)
          finish({ committed: true, status, ttftMs: firstByteAt, tokens: u.tokens, cacheRead: u.cacheRead, errText: '', headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) })
        })
        upRes.on('error', e => {
          if (settled) return
          if (committed) { clientRes.end(); const u = parseStreamUsage(head, tail); finish({ committed: true, status, ttftMs: firstByteAt, tokens: u.tokens, cacheRead: u.cacheRead, errText: e.message || 'Upstream stream error', headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) }) }
          else finish({ committed: false, status: 502, tokens: 0, cacheRead: 0, errText: e.message || 'Upstream stream error', headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) })
        })
        upRes.on('close', () => {
          if (settled) return
          if (committed) { clientRes.end(); const u = parseStreamUsage(head, tail); finish({ committed: true, status, ttftMs: firstByteAt, tokens: u.tokens, cacheRead: u.cacheRead, errText: 'Upstream closed', headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) }) }
          else finish({ committed: false, status: 502, tokens: 0, cacheRead: 0, errText: 'Upstream closed', headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) })
        })
      })
      setAbort(() => upReq.destroy())
      upReq.on('timeout', () => { upReq.destroy(); if (!committed) finish({ committed: false, status: 408, tokens: 0, cacheRead: 0, errText: 'Upstream timeout', headers: {}, rawHeaders: {}, rawErrBuf: Buffer.alloc(0) }) })
      upReq.on('error', e => {
        if (committed) { clientRes.end(); finish({ committed: true, status: 200, ttftMs: firstByteAt, tokens: 0, cacheRead: 0, errText: e.message || 'Upstream request error', headers: {}, rawHeaders: {}, rawErrBuf: Buffer.alloc(0) }) }
        else finish({ committed: false, status: 502, tokens: 0, cacheRead: 0, errText: e.message || 'Upstream request error', headers: {}, rawHeaders: {}, rawErrBuf: Buffer.alloc(0) })
      })
      if (bodyBuf.length > 0) upReq.write(bodyBuf)
      upReq.end()
    })
  }
}
