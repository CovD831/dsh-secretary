/** 本机回环连接器凭据代签网关：统一托管于 LoopbackGatewayServer，单卡流式脱敏、即席安全卡与 M0 审计。 */
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { LoopbackGatewayServer, type GatewayLeaseScope } from '../loopback-gateway.ts'
import { HOP_HEADERS } from '../model-proxy-http.ts'
import type { RulingConnectorPromptMeta } from '../rulings.ts'
import type { ConnectorGateway, PreparedConnectorHttpCall } from './gateway.ts'
import type { ConnectorHttpMethod } from './presets.ts'
import {
  createSecretScrubStream, dispatchPreparedHttp, filterAndScrubProxyRespHeaders,
  isTextualContentType, resolvePromptCard,
} from './proxy-helpers.ts'
import { scrubSecretsFromText } from './vault.ts'

export type ConnectorProxyScope = GatewayLeaseScope

export interface ConnectorProxyOptions {
  readonly gateway: ConnectorGateway
  readonly server?: LoopbackGatewayServer
  readonly now?: () => number
  readonly slidingTtlMs?: number
  readonly hardTtlMs?: number
  readonly onPromptCard?: (threadId: string, card: Record<string, unknown>, reason: string) => void
  readonly onThreadBlockedPrereq?: (threadId: string, prereq: { readonly kind: 'missing_key'; readonly assetId: string; readonly message: string; readonly rulingId: string }) => void
  readonly fetchImpl?: typeof fetch
  readonly maxBodyBytes?: number
  readonly requestTimeoutMs?: number
}

const ALLOWED_METHODS = new Set<ConnectorHttpMethod>(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
const STRIP_CALLER_HEADERS = new Set([
  ...HOP_HEADERS, 'cookie', 'x-dsh-proxy-token', 'x-dsh-reason', 'x-goog-api-key', 'accept-encoding',
])
const DEFAULT_MAX_BODY = 20 * 1024 * 1024
const PROMPT_MAX_BODY = 32 * 1024
const DEFAULT_TIMEOUT_MS = 120_000

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function safeDecode(raw: string): string | undefined {
  try { return decodeURIComponent(raw) } catch { return undefined }
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const ch of req) {
    const buf = Buffer.isBuffer(ch) ? ch : Buffer.from(ch)
    total += buf.length
    if (total > maxBytes) throw Object.assign(new Error(`请求体超过上限 (${maxBytes} bytes)`), { statusCode: 413 })
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function extractCallerHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || STRIP_CALLER_HEADERS.has(k.toLowerCase())) continue
    out[k] = Array.isArray(v) ? v.join(', ') : v
  }
  return out
}

export class ConnectorProxyServer {
  readonly gatewayServer: LoopbackGatewayServer
  private readonly ownsServer: boolean

  constructor(private readonly opts: ConnectorProxyOptions) {
    this.ownsServer = !opts.server
    this.gatewayServer = opts.server ?? new LoopbackGatewayServer({
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.slidingTtlMs !== undefined ? { slidingTtlMs: opts.slidingTtlMs } : {}),
      ...(opts.hardTtlMs !== undefined ? { hardTtlMs: opts.hardTtlMs } : {}),
    })
    this.gatewayServer.setConnectorHandler((req, res, lease, pathname, rawSearch) => {
      return this.handleConnectorRequest(req, res, lease.scope, pathname, rawSearch)
    })
  }

  getOrigin(): string | undefined { return this.gatewayServer.getOrigin() }
  isRunning(): boolean { return this.gatewayServer.isRunning() }
  async start(): Promise<string> { return this.gatewayServer.start() }

  async close(): Promise<void> {
    this.gatewayServer.setConnectorHandler(undefined)
    if (this.ownsServer) await this.gatewayServer.close()
  }

  issueToken(scope: ConnectorProxyScope, opts?: { readonly slidingTtlMs?: number; readonly hardTtlMs?: number }): string {
    return this.gatewayServer.issueToken(scope, opts)
  }
  revokeToken(token: string): boolean { return this.gatewayServer.revokeToken(token) }
  revokeByThread(threadId: string): number { return this.gatewayServer.revokeByThread(threadId) }

  private async handleConnectorRequest(
    req: IncomingMessage, res: ServerResponse, scope: ConnectorProxyScope, pathname: string, rawSearch: string,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'GET' && pathname === '/c') {
      const origin = this.getOrigin() ?? ''
      const connectors = this.opts.gateway.listPublic()
        .filter(c => c.enabled && (c.kind === 'http' || c.kind === 'token') && !c.baseUrl.startsWith('vault://'))
        .map(c => ({
          id: c.id, name: c.name, kind: c.kind, preset: c.preset, authKind: c.authKind,
          readOnly: c.readOnly, secretConfigured: c.secretConfigured,
          ...(c.serviceHint ? { serviceHint: c.serviceHint } : {}),
          proxyBaseUrl: `${origin}/c/${encodeURIComponent(c.id)}`,
        }))
      sendJson(res, 200, { connectors })
      return
    }
    if (method === 'POST' && pathname === '/c-prompt') {
      await this.handlePromptCard(req, res, scope)
      return
    }
    const match = /^\/c\/([^/]+)(\/.*)?$/.exec(pathname)
    if (!match) { sendJson(res, 404, { error: 'Invalid connector proxy route' }); return }
    const connectorId = safeDecode(match[1]!)
    if (!connectorId) { sendJson(res, 400, { error: 'Invalid connector id encoding' }); return }
    if (!ALLOWED_METHODS.has(method as ConnectorHttpMethod)) { sendJson(res, 405, { error: `不支持的 HTTP 方法: ${method}` }); return }
    const subPath = match[2] && match[2].length > 0 ? match[2] : '/'
    await this.handleForward(req, res, scope, connectorId, method as ConnectorHttpMethod, subPath, rawSearch)
  }

  private async handlePromptCard(req: IncomingMessage, res: ServerResponse, scope: ConnectorProxyScope): Promise<void> {
    if (!scope.threadId) { sendJson(res, 400, { error: 'Current proxy token is not bound to a thread' }); return }
    const ctrl = new AbortController()
    const onClose = () => { if (!res.writableFinished) ctrl.abort() }
    res.on('close', onClose)
    try {
      const raw = await readRequestBody(req, PROMPT_MAX_BODY)
      const body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>
      const resolved = resolvePromptCard(body)
      if (resolved.error || !resolved.card) { sendJson(res, 400, { error: resolved.error ?? '安全卡参数非法' }); return }
      const card = resolved.card, id = String(card['id']), name = String(card['name'])
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : `请连接 ${name}`
      const alreadyConnected = Boolean(this.opts.gateway.getPublic(id)?.secretConfigured)
      this.opts.onPromptCard?.(scope.threadId, card, reason)
      const origin = this.getOrigin() ?? '', proxyBaseUrl = `${origin}/c/${encodeURIComponent(id)}`
      if (alreadyConnected || body.wait === false) {
        sendJson(res, 200, { ok: true, prompted: true, connectorId: id, kind: card['kind'], baseUrl: card['baseUrl'], alreadyConnected, proxyBaseUrl })
        return
      }
      const assetId = `connector:${id}`
      const ruling = this.opts.gateway.rulings.enqueueBlockedPrereq({
        prereqKind: 'missing_key', assetId, taskId: scope.threadId, workspaceId: scope.workspaceId,
        question: reason, reason: `等待连接器「${name}」凭据`, inputSummary: String(card['baseUrl'] ?? id), connectorPrompt: card as unknown as RulingConnectorPromptMeta,
      })
      this.opts.onThreadBlockedPrereq?.(scope.threadId, { kind: 'missing_key', assetId, message: reason, rulingId: ruling.id })
      const waitMs = typeof body.waitTimeoutMs === 'number' && Number.isFinite(body.waitTimeoutMs) && body.waitTimeoutMs > 0 ? Math.min(body.waitTimeoutMs, 600_000) : 0
      const timer = waitMs > 0 ? setTimeout(() => ctrl.abort(), waitMs) : undefined
      timer?.unref?.()
      const outcome = await this.opts.gateway.rulings.waitForResolution(ruling.id, ctrl.signal, false)
      if (timer) clearTimeout(timer)
      if (res.writableFinished || res.destroyed) return
      if (outcome.decision === 'approve' && !outcome.cancelled) {
        sendJson(res, 200, { ok: true, prompted: true, connected: true, resumedInProcess: true, rulingId: ruling.id, connectorId: id, kind: card['kind'], baseUrl: card['baseUrl'], alreadyConnected: true, proxyBaseUrl })
      } else if (!outcome.cancelled) {
        sendJson(res, 403, { ok: false, rejected: true, rulingId: ruling.id, connectorId: id, error: outcome.note || '老板已取消该缺件任务' })
      } else {
        sendJson(res, 202, { ok: false, pending: true, rulingId: ruling.id, connectorId: id, error: '缺件票已持久化保留，补齐后将自动续跑' })
      }
    } catch (err) {
      const code = err instanceof SyntaxError ? 400 : (typeof (err as { statusCode?: unknown })?.statusCode === 'number' ? (err as { statusCode: number }).statusCode : 400)
      sendJson(res, code, { error: err instanceof Error ? err.message : String(err) })
    } finally {
      res.off('close', onClose)
    }
  }

  private async handleForward(
    req: IncomingMessage, res: ServerResponse, scope: ConnectorProxyScope,
    connectorId: string, method: ConnectorHttpMethod, subPath: string, rawSearch: string,
  ): Promise<void> {
    const ctrl = new AbortController()
    const timeoutMs = this.opts.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS
    const timer = timeoutMs > 0 ? setTimeout(() => ctrl.abort(new Error(`连接器代理请求超时 (${timeoutMs}ms)`)), timeoutMs) : undefined
    timer?.unref?.()
    const onClose = () => { if (!res.writableFinished) ctrl.abort(new Error('客户端已断开连接')) }
    res.on('close', onClose)

    let prep: PreparedConnectorHttpCall | undefined
    const auditExtra = { via: 'loopback-proxy' as const, ...(scope.threadId ? { threadId: scope.threadId } : {}) }
    try {
      const bodyBuf = await readRequestBody(req, this.opts.maxBodyBytes ?? DEFAULT_MAX_BODY)
      const query: Record<string, string> = {}
      if (rawSearch) for (const [k, v] of new URLSearchParams(rawSearch).entries()) query[k] = v
      const rawReason = req.headers['x-dsh-reason']
      const reason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim().slice(0, 200) : undefined
      prep = await this.opts.gateway.prepareHttpCall(
        { connectorId, method, path: subPath, ...(Object.keys(query).length ? { query } : {}), headers: extractCallerHeaders(req.headers), ...(reason ? { reason } : {}) },
        { taskId: scope.threadId ?? scope.taskId, workspaceId: scope.workspaceId, readOnlyOnly: scope.readOnlyOnly, headless: scope.headless, scopedSecretsOnly: true, signal: ctrl.signal },
      )
      prep.headers['accept-encoding'] = 'identity'
      const reqBody = method !== 'GET' && method !== 'HEAD' && bodyBuf.length > 0 ? bodyBuf : undefined
      const resp = await dispatchPreparedHttp(prep, { ...(reqBody ? { body: reqBody } : {}), signal: ctrl.signal, fetchImpl: this.opts.fetchImpl })

      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => undefined)
        const err = `已拒绝 ${resp.status} 重定向以防止 Token 泄露至第三方域名`
        this.opts.gateway.recordAudit(prep.cfg.id, prep.method, prep.normalizedPath, resp.status, false, err, auditExtra)
        sendJson(res, 502, { error: err })
        return
      }
      const streamingText = isTextualContentType(resp.headers.get('content-type') ?? undefined, resp.status)
      res.writeHead(resp.status, filterAndScrubProxyRespHeaders(resp.headers, prep.connectorSecrets, streamingText))
      if (!resp.body) {
        res.end()
      } else {
        const src = Readable.fromWeb(resp.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>)
        if (streamingText) await pipeline(src, createSecretScrubStream(prep.connectorSecrets), res, { signal: ctrl.signal })
        else await pipeline(src, res, { signal: ctrl.signal })
      }
      this.opts.gateway.recordCallUsage(prep.cfg.id, prep.normalizedPath, { taskId: scope.threadId ?? scope.taskId })
      this.opts.gateway.recordAudit(prep.cfg.id, prep.method, prep.normalizedPath, resp.status, resp.status >= 200 && resp.status < 400, undefined, auditExtra)
    } catch (err) {
      const msg = scrubSecretsFromText(err instanceof Error ? err.message : String(err), prep?.connectorSecrets ?? [])
      if (prep) this.opts.gateway.recordAudit(prep.cfg.id, prep.method, prep.normalizedPath, undefined, false, msg, auditExtra)
      if (!res.headersSent) {
        const code = typeof (err as { statusCode?: unknown })?.statusCode === 'number' ? (err as { statusCode: number }).statusCode : 502
        sendJson(res, code, { error: msg })
      } else if (!res.writableEnded) {
        res.destroy()
      }
    } finally {
      clearTimeout(timer)
      res.off('close', onClose)
    }
  }
}
