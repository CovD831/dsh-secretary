/** 本机回环连接器凭据代签网关：工位短效令牌鉴权、流式文本脱敏/二进制直传、即席安全卡与 M0 审计。 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { HOP_HEADERS, tokensEqual } from '../model-proxy-http.ts'
import type { ConnectorGateway, PreparedConnectorHttpCall } from './gateway.ts'
import type { ConnectorHttpMethod } from './presets.ts'
import {
  createSecretScrubStream, dispatchPreparedHttp, extractProxyToken, filterAndScrubProxyRespHeaders,
  isTextualContentType, resolvePromptCard,
} from './proxy-helpers.ts'
import { scrubSecretsFromText } from './vault.ts'

export interface ConnectorProxyScope {
  readonly threadId?: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly readOnlyOnly?: boolean
}

export interface ConnectorProxyOptions {
  readonly gateway: ConnectorGateway
  readonly onPromptCard?: (threadId: string, card: Record<string, unknown>, reason: string) => void
  readonly fetchImpl?: typeof fetch
  readonly maxBodyBytes?: number
  readonly requestTimeoutMs?: number
}

interface TokenEntry {
  readonly scope: ConnectorProxyScope
}

const ALLOWED_METHODS = new Set<ConnectorHttpMethod>(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
const STRIP_CALLER_HEADERS = new Set([
  ...HOP_HEADERS, 'cookie', 'x-dsh-proxy-token', 'x-dsh-reason', 'x-goog-api-key', 'accept-encoding',
])
const DEFAULT_MAX_BODY = 20 * 1024 * 1024
const PROMPT_MAX_BODY = 32 * 1024
const DEFAULT_TIMEOUT_MS = 120_000

const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex')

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
  private server?: Server
  private boundPort = 0
  private readonly tokens = new Map<string, TokenEntry>()
  private readonly rawByHash = new Map<string, string>()

  constructor(private readonly opts: ConnectorProxyOptions) {}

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
    this.server = undefined
    this.boundPort = 0
    this.tokens.clear()
    this.rawByHash.clear()
    if (srv) await new Promise<void>(resolve => srv.close(() => resolve()))
  }

  issueToken(scope: ConnectorProxyScope): string {
    const token = `cp_${randomBytes(24).toString('hex')}`
    const digest = hashToken(token)
    this.tokens.set(digest, { scope })
    this.rawByHash.set(digest, token)
    return token
  }

  revokeToken(token: string): boolean {
    const digest = hashToken(token)
    this.rawByHash.delete(digest)
    return this.tokens.delete(digest)
  }

  revokeByThread(threadId: string): number {
    let removed = 0
    for (const [digest, entry] of this.tokens) {
      if (entry.scope.threadId === threadId) {
        this.tokens.delete(digest)
        this.rawByHash.delete(digest)
        removed += 1
      }
    }
    return removed
  }

  private authenticate(headers: IncomingHttpHeaders): ConnectorProxyScope | undefined {
    const presented = extractProxyToken(headers)
    if (!presented) return undefined
    const digest = hashToken(presented)
    const entry = this.tokens.get(digest)
    const expected = this.rawByHash.get(digest)
    if (!entry || !expected || !tokensEqual(presented, expected)) return undefined
    return entry.scope
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const scope = this.authenticate(req.headers)
    if (!scope) { sendJson(res, 401, { error: 'Unauthorized connector proxy token' }); return }

    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
    const rawSearch = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : ''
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
    try {
      const raw = await readRequestBody(req, PROMPT_MAX_BODY)
      const body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>
      const resolved = resolvePromptCard(body)
      if (resolved.error || !resolved.card) { sendJson(res, 400, { error: resolved.error ?? '安全卡参数非法' }); return }
      const card = resolved.card, id = String(card['id']), name = String(card['name'])
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : `请连接 ${name}`
      this.opts.onPromptCard?.(scope.threadId, card, reason)
      const origin = this.getOrigin() ?? ''
      sendJson(res, 200, {
        ok: true, prompted: true, connectorId: id, kind: card['kind'], baseUrl: card['baseUrl'],
        alreadyConnected: Boolean(this.opts.gateway.getPublic(id)?.secretConfigured),
        proxyBaseUrl: `${origin}/c/${encodeURIComponent(id)}`,
      })
    } catch (err) {
      const code = err instanceof SyntaxError ? 400 : (typeof (err as { statusCode?: unknown })?.statusCode === 'number' ? (err as { statusCode: number }).statusCode : 400)
      sendJson(res, code, { error: err instanceof Error ? err.message : String(err) })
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
        { taskId: scope.threadId ?? scope.taskId, workspaceId: scope.workspaceId, readOnlyOnly: scope.readOnlyOnly, signal: ctrl.signal },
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
      res.writeHead(resp.status, filterAndScrubProxyRespHeaders(resp.headers, prep.allSecrets, streamingText))
      if (!resp.body) {
        res.end()
      } else {
        const src = Readable.fromWeb(resp.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>)
        if (streamingText) await pipeline(src, createSecretScrubStream(prep.allSecrets), res, { signal: ctrl.signal })
        else await pipeline(src, res, { signal: ctrl.signal })
      }
      this.opts.gateway.recordAudit(prep.cfg.id, prep.method, prep.normalizedPath, resp.status, resp.status >= 200 && resp.status < 400, undefined, auditExtra)
    } catch (err) {
      const secrets = prep?.allSecrets ?? this.opts.gateway.vault.allValues()
      const msg = scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets)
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
