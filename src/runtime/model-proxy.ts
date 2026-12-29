/** 本机回环同协议字节透传代理服务器：统一网关托管、>=300s 长思考超时、故障转移调度与 M0 审计。 */
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { SpineAppender, StreamId } from '../spine/types.ts'
import type { AssetPolicyStore } from './asset-policy.ts'
import type { BudgetCategory, BudgetCostStatus, BudgetGate } from './budget-gate.ts'
import { LoopbackGatewayServer, type GatewayLeaseInfo, type GatewayLeaseScope } from './loopback-gateway.ts'
import type { AffinityMode, ProviderApiProtocol, RoutingStrategy } from './provider-store.ts'
import {
  classifyUpstreamFailure, inspectRequestContext, mapModel, ModelRouter,
  type AffinityTrace, type RouteCandidate, type RouteTryTrace,
} from './model-router.ts'
import {
  buildUpstreamModelHeaders, classifySseEvent, computeModelCallCost, filterRespHeaders, findSseBoundary,
  joinUpstreamUrl, parseStreamUsageDetailed, runModelProxyPreflight, type ModelUnitCost,
} from './model-proxy-http.ts'
import type { RulingManager } from './rulings.ts'

export { classifySseEvent, parseUsageTail } from './model-proxy-http.ts'

export interface ResolvedProxyTarget {
  readonly targetId: string; readonly api: ProviderApiProtocol; readonly strategy: RoutingStrategy
  readonly affinity: AffinityMode; readonly modelMap?: Readonly<Record<string, string>>
  readonly candidates: readonly RouteCandidate[]
}

export interface ModelProxyOptions {
  readonly router: ModelRouter; readonly resolveTarget: (targetId: string, requestedModel?: string) => ResolvedProxyTarget | undefined
  readonly server?: LoopbackGatewayServer; readonly appender?: SpineAppender
  readonly budgetGate?: BudgetGate; readonly assetPolicy?: AssetPolicyStore; readonly rulings?: RulingManager
  readonly resolveUnitCost?: (providerId: string, modelId: string) => ModelUnitCost | undefined
  readonly slidingTtlMs?: number; readonly hardTtlMs?: number
  readonly holdTimeoutMs?: number; readonly requestTimeoutMs?: number; readonly now?: () => number
  readonly scrubError?: (raw: string) => string
}

const MAX_REQ_BYTES = 32 * 1024 * 1024, MAX_HOLD_BYTES = 1024 * 1024, MAX_ERR_BYTES = 64 * 1024
const DEFAULT_HOLD_MS = 15_000, DEFAULT_REQ_MS = 300_000
const MODEL_ROUTE_RE = /^\/(?:m|r)\/([a-z0-9-]+)(\/.*)?$/i

export class ModelProxyServer {
  readonly gateway: LoopbackGatewayServer
  readonly token: string
  private readonly ownsGateway: boolean
  private readonly now: () => number
  private readonly holdTimeoutMs: number
  private readonly requestTimeoutMs: number
  private appender?: SpineAppender
  private budgetGate?: BudgetGate
  private assetPolicy?: AssetPolicyStore
  private rulings?: RulingManager

  constructor(private readonly opts: ModelProxyOptions) {
    this.now = opts.now ?? (() => Date.now())
    this.holdTimeoutMs = opts.holdTimeoutMs ?? DEFAULT_HOLD_MS
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQ_MS
    this.appender = opts.appender
    this.budgetGate = opts.budgetGate
    this.assetPolicy = opts.assetPolicy
    this.rulings = opts.rulings
    this.ownsGateway = !opts.server
    this.gateway = opts.server ?? new LoopbackGatewayServer({
      now: this.now,
      ...(opts.slidingTtlMs !== undefined ? { slidingTtlMs: opts.slidingTtlMs } : {}),
      ...(opts.hardTtlMs !== undefined ? { hardTtlMs: opts.hardTtlMs } : {}),
    })
    this.token = this.gateway.issueToken({ kind: 'internal' })
    this.gateway.setModelHandler((req, res, lease, pathname, rawSearch) => this.handleModelRequest(req, res, lease, pathname, rawSearch))
  }

  setAppender(appender: SpineAppender): void { this.appender = appender }
  setBudgetGate(gate: BudgetGate): void { this.budgetGate = gate }
  setAssetPolicy(policy: AssetPolicyStore): void { this.assetPolicy = policy }
  setRulings(rulings: RulingManager): void { this.rulings = rulings }
  getOrigin(): string | undefined { return this.gateway.getOrigin() }
  isRunning(): boolean { return this.gateway.isRunning() }
  issueToken(scope: GatewayLeaseScope, opts?: { readonly slidingTtlMs?: number; readonly hardTtlMs?: number }): string {
    return this.gateway.issueToken(scope, opts)
  }
  revokeToken(token: string): boolean { return this.gateway.revokeToken(token) }
  revokeByThread(threadId: string): number { return this.gateway.revokeByThread(threadId) }
  async start(): Promise<string> { return this.gateway.start() }

  async close(): Promise<void> {
    this.gateway.revokeToken(this.token)
    this.gateway.setModelHandler(undefined)
    if (this.ownsGateway) await this.gateway.close()
  }

  private recordAudit(
    lease: GatewayLeaseInfo, targetId: string, reqModel: string, status: number, ok: boolean,
    durationMs: number, tokens: number, cacheRead: number, winner?: RouteCandidate, error?: string,
    cost?: { readonly costStatus: BudgetCostStatus; readonly costUsd?: number },
  ): void {
    if (!this.appender) return
    const s = lease.scope
    const stream: StreamId = s.threadId ? `thread:${s.threadId}` : s.taskId ? `ticket:${s.taskId}` : 'model:proxy'
    this.appender.append({
      id: `model:${targetId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`,
      at: new Date(this.now()).toISOString(),
      stream, type: 'model.proxied', source: { kind: 'system', ref: 'loopback-gateway' }, evidence: [], taint: 'trusted',
      payload: {
        targetId, ...(winner ? { candidateId: winner.id, providerId: winner.providerId } : {}),
        requestedModel: reqModel, ...(winner?.model ? { model: winner.model } : {}),
        status, ok, durationMs, tokens, cacheRead, costStatus: cost?.costStatus ?? 'unmeasured',
        ...(cost?.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
        ...(s.threadId ? { threadId: s.threadId } : {}),
        ...(s.taskId ? { taskId: s.taskId } : {}),
        ...(s.workspaceId ? { workspaceId: s.workspaceId } : {}),
        ...(error ? { error: error.slice(0, 160) } : {}),
      },
    })
  }

  private async handleModelRequest(req: IncomingMessage, res: ServerResponse, lease: GatewayLeaseInfo, pathname: string, rawSearch: string): Promise<void> {
    const m = MODEL_ROUTE_RE.exec(pathname)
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
    const suffixPath = m[2] || '/'
    const suffix = rawSearch ? `${suffixPath}?${rawSearch}` : suffixPath
    const pathModel = /\/models\/([^/:?]+):/i.exec(suffixPath)?.[1]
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
    const first = plan.ordered[0]!, category: BudgetCategory = /(?:\/images\/|\/videos?(?:\/|$)|\/audio\/speech)/i.test(suffixPath) ? 'media' : 'text'
    const firstUnitCost = this.opts.resolveUnitCost?.(first.providerId, first.model || reqModel)
    const blocked = await runModelProxyPreflight({
      policy: this.assetPolicy, budgetGate: this.budgetGate, rulings: this.rulings,
      assetId: `model:${first.providerId}`, targetId: target.targetId, method: req.method, suffixPath, category,
      threadId: lease.scope.threadId ?? lease.scope.taskId, workspaceId: lease.scope.workspaceId,
      headless: lease.scope.headless, priced: Boolean(firstUnitCost),
    })
    if (blocked) {
      res.writeHead(blocked.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(blocked.body))
      this.recordAudit(lease, target.targetId, reqModel, blocked.status, false, 0, 0, 0, first, blocked.error)
      return
    }
    await this.dispatchWithFailover(req, res, lease, target.targetId, target.strategy, ctx.sessionKey, reqModel, suffix, category, rawBody, parsedBody, plan.ordered, plan.affinity, plan.lockedFamily)
  }

  private async dispatchWithFailover(
    req: IncomingMessage, res: ServerResponse, lease: GatewayLeaseInfo, targetId: string, strategy: RoutingStrategy, sessionKey: string,
    reqModel: string, suffix: string, category: BudgetCategory, rawBody: Buffer, parsedBody: Record<string, unknown> | undefined,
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
        const headers = buildUpstreamModelHeaders(req.headers, c.api, c.apiKey, bodyBuf.length, req.method ?? 'POST')

        const attempt = await this.tryOneCandidate(url, req.method ?? 'POST', headers, bodyBuf, res, hasMore, fn => { activeAbort = fn })
        const dur = Math.max(0, this.now() - sentAt), totalDur = this.now() - tStart
        const cleanErr = this.opts.scrubError ? this.opts.scrubError(attempt.errText) : attempt.errText
        if (attempt.committed) {
          const unitCost = this.opts.resolveUnitCost?.(c.providerId, c.model || reqModel)
          const bill = computeModelCallCost(unitCost, attempt)
          const tid = lease.scope.threadId ?? lease.scope.taskId
          this.budgetGate?.recordAfterRequest({ assetId: `model:${c.providerId}`, category, ...(tid ? { threadId: tid } : {}), costStatus: bill.costStatus, ...(bill.costUsd !== undefined ? { costUsd: bill.costUsd } : {}), tokens: attempt.tokens })
          if (!clientGone && attempt.errText) {
            tries.push({ candidateId: c.id, label: c.label, model: c.model, status: 502, durationMs: dur, ok: false, error: cleanErr.slice(0, 160), verdict: 'mid-stream-drop' })
            this.opts.router.pushTrace({ at: new Date(tStart).toISOString(), targetId, requestedModel: reqModel, strategy, affinity, ...(lockedFamily ? { lockedFamily } : {}), tries, status: 502, durationMs: totalDur, tokens: attempt.tokens })
            this.recordAudit(lease, targetId, reqModel, 502, false, totalDur, attempt.tokens, attempt.cacheRead, c, cleanErr, bill)
            return
          }
          this.opts.router.recordSuccess(c.id, attempt.ttftMs ?? dur, attempt.tokens, sentAt)
          this.opts.router.recordAffinity(targetId, sessionKey, c.id, c.model, attempt.cacheRead)
          tries.push({ candidateId: c.id, label: c.label, model: c.model, status: attempt.status, durationMs: dur, ok: true })
          this.opts.router.pushTrace({ at: new Date(tStart).toISOString(), targetId, requestedModel: reqModel, strategy, affinity, ...(lockedFamily ? { lockedFamily } : {}), tries, winnerId: c.id, status: attempt.status, durationMs: totalDur, tokens: attempt.tokens })
          this.recordAudit(lease, targetId, reqModel, attempt.status, true, totalDur, attempt.tokens, attempt.cacheRead, c, undefined, bill)
          return
        }
        if (clientGone) return
        const strikes = this.opts.router.getStatesSnapshot()[c.id]?.strikes ?? 0
        const verdict = classifyUpstreamFailure(attempt.status, attempt.headers, attempt.errText, strikes, this.now())
        if (verdict.action === 'switch') this.opts.router.recordFail(c.id, verdict, attempt.status, cleanErr, sentAt)
        tries.push({ candidateId: c.id, label: c.label, model: c.model, status: attempt.status, durationMs: dur, ok: false, error: cleanErr.slice(0, 160), verdict: verdict.action === 'switch' ? verdict.kind : 'final' })
        if (verdict.action === 'switch' && hasMore && !clientGone) continue
        const finalStatus = attempt.status || 502
        if (!res.headersSent) {
          res.writeHead(finalStatus, attempt.rawHeaders)
          res.end(attempt.rawErrBuf.length > 0 ? attempt.rawErrBuf : Buffer.from(JSON.stringify({ error: { message: cleanErr || 'Upstream request failed' } })))
        }
        this.opts.router.pushTrace({ at: new Date(tStart).toISOString(), targetId, requestedModel: reqModel, strategy, affinity, ...(lockedFamily ? { lockedFamily } : {}), tries, status: finalStatus, durationMs: totalDur })
        this.recordAudit(lease, targetId, reqModel, finalStatus, false, totalDur, 0, 0, c, cleanErr)
        return
      }
    } finally { res.off('close', onClose) }
  }

  private tryOneCandidate(
    url: URL, method: string, headers: Record<string, string | string[]>, bodyBuf: Buffer,
    clientRes: ServerResponse, hasMore: boolean, setAbort: (fn: () => void) => void,
  ): Promise<{
    readonly committed: boolean; readonly status: number; readonly ttftMs?: number; readonly tokens: number; readonly cacheRead: number
    readonly inputTokens: number; readonly outputTokens: number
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
            finish({ committed: false, status, tokens: 0, cacheRead: 0, inputTokens: 0, outputTokens: 0, errText: buf.toString('utf8', 0, MAX_ERR_BYTES), headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: buf })
          })
          upRes.on('error', e => finish({ committed: false, status, tokens: 0, cacheRead: 0, inputTokens: 0, outputTokens: 0, errText: e.message, headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) }))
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
              finish({ committed: false, status: cls.status ?? 502, tokens: 0, cacheRead: 0, inputTokens: 0, outputTokens: 0, errText: cls.message ?? 'stream_error', headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: combined })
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
          const u = parseStreamUsageDetailed(head, tail)
          finish({ committed: true, status, ttftMs: firstByteAt, ...u, errText: '', headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) })
        })
        upRes.on('error', e => {
          if (settled) return
          const msg = e.message || 'Upstream stream error'
          if (committed) { clientRes.end(); finish({ committed: true, status, ttftMs: firstByteAt, ...parseStreamUsageDetailed(head, tail), errText: msg, headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) }) }
          else finish({ committed: false, status: 502, tokens: 0, cacheRead: 0, inputTokens: 0, outputTokens: 0, errText: msg, headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) })
        })
        upRes.on('close', () => {
          if (settled) return
          if (committed) { clientRes.end(); finish({ committed: true, status, ttftMs: firstByteAt, ...parseStreamUsageDetailed(head, tail), errText: 'Upstream closed', headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) }) }
          else finish({ committed: false, status: 502, tokens: 0, cacheRead: 0, inputTokens: 0, outputTokens: 0, errText: 'Upstream closed', headers: upRes.headers, rawHeaders: respHeaders, rawErrBuf: Buffer.alloc(0) })
        })
      })
      setAbort(() => upReq.destroy())
      upReq.on('timeout', () => { upReq.destroy(); if (!committed) finish({ committed: false, status: 408, tokens: 0, cacheRead: 0, inputTokens: 0, outputTokens: 0, errText: 'Upstream timeout', headers: {}, rawHeaders: {}, rawErrBuf: Buffer.alloc(0) }) })
      upReq.on('error', e => {
        if (committed) { clientRes.end(); finish({ committed: true, status: 200, ttftMs: firstByteAt, tokens: 0, cacheRead: 0, inputTokens: 0, outputTokens: 0, errText: e.message || 'Upstream request error', headers: {}, rawHeaders: {}, rawErrBuf: Buffer.alloc(0) }) }
        else finish({ committed: false, status: 502, tokens: 0, cacheRead: 0, inputTokens: 0, outputTokens: 0, errText: e.message || 'Upstream request error', headers: {}, rawHeaders: {}, rawErrBuf: Buffer.alloc(0) })
      })
      if (bodyBuf.length > 0) upReq.write(bodyBuf)
      upReq.end()
    })
  }
}
