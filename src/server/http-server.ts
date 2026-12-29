/** 回环 HTTP + SSE 控制与只读投影服务器（仅绑定 127.0.0.1，为未来极简 Web 与 CLI 提供唯一事实面）。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { assembleMemoryPrompt } from '../memory/index.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { StoredProviderConfig } from '../runtime/providers.ts'
import type { StartTaskInput } from '../runtime/workers.ts'
import { cleanupWorktreeTask, mergeWorktreeTask } from '../runtime/worktree-delivery.ts'
import { redactValue } from '../spine/redact.ts'
import { createEventsWsController, type EventsWsController } from './events-ws.ts'
import { readJsonBody, writeJson } from './http-helpers.ts'
import { OperationIdempotencyGate } from './idempotency.ts'
import { authorizeLoopbackFallback, type MobileAuthService } from './mobile-auth.ts'
import { applyMobileCorsHeaders } from './mobile-net.ts'
import { formatHttpError, normalizeAndValidateWorkspaces, pickDirectoryDialog } from './workspace-helper.ts'

export type ExtraRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  readJson: <T = Record<string, unknown>>() => Promise<T>,
  sendJson: (status: number, body: unknown) => void,
) => Promise<boolean>

export interface SecretaryServerOptions {
  readonly host: SecretaryHost
  readonly listenHost?: '127.0.0.1' | '0.0.0.0'
  readonly mobileAuth?: MobileAuthService
  readonly extraRoutes?: readonly ExtraRouteHandler[]
  readonly onError?: (err: unknown) => void
}

function safeDecodeParam(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw Object.assign(new Error('URL 参数编码非法'), { statusCode: 400 }) }
}

export class SecretaryHttpServer {
  private server?: Server
  private boundPort = 0
  private boundHost: '127.0.0.1' | '0.0.0.0' = '127.0.0.1'
  private readonly sseClients = new Map<ServerResponse, string | undefined>()
  private readonly wsEvents: EventsWsController
  private readonly drainingServers = new Set<Server>()
  private rebindChain: Promise<void> = Promise.resolve()
  private readonly idempotency = new OperationIdempotencyGate()
  private heartbeat?: ReturnType<typeof setInterval>
  private unsubBus?: () => void

  constructor(private readonly opts: SecretaryServerOptions) {
    if (opts.listenHost) this.boundHost = opts.listenHost
    this.wsEvents = createEventsWsController({
      host: opts.host,
      ...(opts.mobileAuth ? { mobileAuth: opts.mobileAuth } : {}),
      ...(opts.onError ? { onError: opts.onError } : {}),
    })
  }

  port(): number { return this.boundPort }
  bindHost(): '127.0.0.1' | '0.0.0.0' { return this.boundHost }
  baseUrl(): string { return `http://127.0.0.1:${this.boundPort}` }

  private async listenOn(port: number, host: '127.0.0.1' | '0.0.0.0'): Promise<Server> {
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(err => {
        this.opts.onError?.(err)
        if (!res.headersSent) { const { status, message } = formatHttpError(err); writeJson(res, status, { error: message }) }
      })
    })
    this.wsEvents.attach(server)
    await new Promise<void>((resolveStart, rejectStart) => {
      server.once('error', rejectStart)
      server.listen(port, host, () => { server.off('error', rejectStart); resolveStart() })
    })
    return server
  }

  private dropSseClients(): void {
    for (const c of this.sseClients.keys()) { try { c.end(); c.destroy() } catch { /* ignore */ } }
    this.sseClients.clear()
    this.wsEvents.closeAll()
  }
  private broadcastSse(frame: string): void {
    for (const c of this.sseClients.keys()) { try { c.write(frame) } catch { this.sseClients.delete(c) } }
  }
  disconnectDeviceSse(targetId: string): void {
    for (const [c, devId] of this.sseClients) {
      if (devId && (targetId === 'all' || devId === targetId)) { this.sseClients.delete(c); try { c.end(); c.destroy() } catch { /* ignore */ } }
    }
    this.wsEvents.disconnectDevice(targetId)
  }

  async start(port = 0, host?: '127.0.0.1' | '0.0.0.0'): Promise<number> {
    if (this.server) return this.boundPort
    const targetHost = host ?? this.opts.listenHost ?? '127.0.0.1'
    const server = await this.listenOn(port, targetHost)
    this.server = server; this.boundHost = targetHost
    this.boundPort = (server.address() as AddressInfo).port
    this.unsubBus = this.opts.host.bus.subscribe(ev => {
      const json = JSON.stringify(ev)
      if (this.sseClients.size > 0) this.broadcastSse(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${json}\n\n`)
      this.wsEvents.broadcastEvent(json)
    })
    this.heartbeat = setInterval(() => this.broadcastSse(': heartbeat\n\n'), 15_000)
    this.heartbeat.unref()
    return this.boundPort
  }

  async rebind(nextHost: '127.0.0.1' | '0.0.0.0'): Promise<void> {
    const run = this.rebindChain.then(async () => {
      if (!this.server || this.boundHost === nextHost) return
      const oldServer = this.server, prevHost = this.boundHost, port = this.boundPort
      this.dropSseClients(); this.drainingServers.add(oldServer)
      oldServer.once('close', () => { this.drainingServers.delete(oldServer) })
      oldServer.close(); oldServer.closeIdleConnections?.()
      try {
        const nextServer = await this.listenOn(port, nextHost)
        this.server = nextServer; this.boundHost = nextHost; this.boundPort = (nextServer.address() as AddressInfo).port
      } catch (err) {
        try { this.server = await this.listenOn(port, prevHost); this.boundHost = prevHost } catch { this.server = undefined }
        throw err
      }
    })
    this.rebindChain = run.catch(() => undefined); return run
  }

  async close(): Promise<void> {
    await this.rebindChain.catch(() => undefined)
    this.unsubBus?.(); this.unsubBus = undefined
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = undefined }
    this.dropSseClients()
    const all = [...this.drainingServers, ...(this.server ? [this.server] : [])]
    this.server = undefined; this.boundPort = 0; this.drainingServers.clear()
    await Promise.all(all.map(srv => new Promise<void>(r => { srv.closeAllConnections?.(); srv.close(() => r()) })))
  }

  private handleSse(req: IncomingMessage, res: ServerResponse, url: URL, deviceId?: string): void {
    const sinceParam = Number(url.searchParams.get('sinceSeq') ?? req.headers['last-event-id'] ?? 0)
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const replay = this.opts.host.bus.since(sinceParam)
      .map(ev => `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join('')
    res.write(`: connected\n\n${replay}`)
    this.sseClients.set(res, deviceId)
    req.on('close', () => { this.sseClients.delete(res) })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const serverAtStart = this.server
    const url = new URL(req.url ?? '/', 'http://127.0.0.1'), p = url.pathname, method = (req.method ?? 'GET').toUpperCase()
    applyMobileCorsHeaders(req, res, p)
    const gate = this.opts.mobileAuth ? this.opts.mobileAuth.authorizeRequest(req, method, p) : authorizeLoopbackFallback(req, method)
    if (!gate.ok) { res.setHeader('connection', 'close'); writeJson(res, gate.status, gate.body); return }
    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }
    const host = this.opts.host
    const read = <T = Record<string, unknown>>() => readJsonBody<T>(req)
    const baseSend = (status: number, body: unknown) => {
      if (this.server !== serverAtStart && !res.headersSent) res.setHeader('connection', 'close')
      writeJson(res, status, body)
    }

    if (method === 'GET' && p === '/api/events/stream') { this.handleSse(req, res, url, gate.device?.id); return }
    await this.idempotency.execute({ req, res, principal: gate.device?.id ? `dev:${gate.device.id}` : 'loopback', method, pathname: p, send: baseSend, runHandler: async send => {
    if (method === 'GET' && p === '/api/health') { send(200, { ok: true, latestSeq: host.bus.latestSeq(), providers: host.providers.listProviders().length, tasks: host.tasks.list().length, chatInFlight: host.isChatInFlight(), brain: host.getBrainState() }); return }
    if (method === 'POST' && p === '/api/chat/abort') { send(200, { ok: await host.abortChat() }); return }
    if (method === 'POST' && p === '/api/chat/reset') { send(200, await host.resetSecretarySession()); return }
    if (method === 'POST' && p === '/api/chat') {
      const body = await read<{ text?: unknown; workspaceId?: unknown; files?: unknown; attachmentIds?: unknown; clientMsgId?: unknown; mode?: unknown }>()
      if (typeof body.text !== 'string' || !body.text.trim()) { send(400, { error: 'text 不能为空' }); return }
      const toStrArr = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined
      send(200, await host.chat(body.text, {
        ...(typeof body.workspaceId === 'string' && body.workspaceId.trim() ? { workspaceId: body.workspaceId.trim() } : {}),
        ...(body.files !== undefined ? { files: toStrArr(body.files) } : {}),
        ...(body.attachmentIds !== undefined ? { attachmentIds: toStrArr(body.attachmentIds) } : {}),
        ...(typeof body.clientMsgId === 'string' && body.clientMsgId.trim() ? { clientMsgId: body.clientMsgId } : {}),
        ...(body.mode === 'fast' || body.mode === 'plan' ? { mode: body.mode } : {}),
      })); return
    }
    if (method === 'GET' && p === '/api/feed') {
      const limit = Number(url.searchParams.get('limit') ?? 100)
      send(200, { items: host.getFeed(Number.isFinite(limit) ? limit : 100), latestSeq: host.bus.latestSeq() }); return
    }
    if (method === 'GET' && p === '/api/tasks') {
      const items = host.tasks.list().map(t => {
        if (!t.delivery?.patches) return t
        const { patches: _patches, ...delivery } = t.delivery
        return { ...t, delivery }
      })
      send(200, { items }); return
    }
    if (method === 'POST' && p === '/api/tasks') {
      const body = await read<StartTaskInput>()
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) { send(400, { error: 'prompt 不能为空' }); return }
      if (body.title !== undefined && typeof body.title !== 'string') { send(400, { error: 'title 必须为字符串' }); return }
      send(202, await host.tasks.start({ ...body, mode: body.mode ?? 'readonly', title: body.title?.trim() || body.prompt.slice(0, 40) })); return
    }
    const taskTraceMatch = /^\/api\/tasks\/([^/]+)\/trace$/.exec(p)
    if (method === 'GET' && taskTraceMatch) {
      const rec = host.tasks.get(safeDecodeParam(taskTraceMatch[1]!))
      if (!rec) { send(404, { error: '任务不存在' }); return }
      const key = rec.sessionFile ?? rec.sessionId
      const events = key ? await host.traceStore.readAll(key) : []
      send(200, { taskId: rec.id, sessionId: rec.sessionId, events: redactValue(events ?? []).value }); return
    }
    const taskCancelMatch = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(p)
    if (method === 'POST' && taskCancelMatch) {
      const cancelled = host.tasks.cancel(safeDecodeParam(taskCancelMatch[1]!))
      send(cancelled ? 200 : 404, { ok: cancelled }); return
    }
    const taskMergeMatch = /^\/api\/tasks\/([^/]+)\/merge$/.exec(p)
    if (method === 'POST' && taskMergeMatch) {
      const rec = host.tasks.get(safeDecodeParam(taskMergeMatch[1]!))
      if (!rec) { send(404, { error: '任务不存在' }); return }
      const ws = host.getSettings().workspaces.find(w => w.id === rec.workspaceId)
      if (!ws) { send(400, { error: '找不到该任务对应的工作区配置' }); return }
      const wi = rec.workItemId ? host.workItems.get(rec.workItemId) : host.workItems.findByTask(rec.id)
      const outcome = await mergeWorktreeTask(rec, ws, {
        stateDir: host.stateDir,
        ...(wi ? { workItem: wi, onAcceptanceReport: r => { host.workItems.recordAcceptanceReport(wi.id, r) } } : {}),
      })
      const nowIso = new Date().toISOString()
      const updated = host.tasks.patchRecord(rec.id, { worktreeMergedAt: nowIso, ...(outcome.worktreeRemoved ? { worktreeCleanedAt: nowIso } : {}) })
      send(200, { ...outcome, task: updated })
      return
    }
    const taskCleanMatch = /^\/api\/tasks\/([^/]+)\/cleanup$/.exec(p)
    if (method === 'POST' && taskCleanMatch) {
      const rec = host.tasks.get(safeDecodeParam(taskCleanMatch[1]!))
      if (!rec) { send(404, { error: '任务不存在' }); return }
      const ws = host.getSettings().workspaces.find(w => w.id === rec.workspaceId)
      if (!ws) { send(400, { error: '找不到该任务对应的工作区配置' }); return }
      const body = await read<{ discardUnmerged?: boolean }>()
      const outcome = await cleanupWorktreeTask(rec, ws, Boolean(body.discardUnmerged))
      const updated = host.tasks.patchRecord(rec.id, { worktreeCleanedAt: new Date().toISOString() })
      send(200, { ...outcome, task: updated })
      return
    }
    const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(p)
    if (method === 'GET' && taskMatch) {
      const rec = host.tasks.get(safeDecodeParam(taskMatch[1]!))
      if (!rec) { send(404, { error: '任务不存在' }); return }
      send(200, rec)
      return
    }
    if (method === 'GET' && p === '/api/rulings') {
      const status = url.searchParams.get('status') as 'pending' | 'resolved' | 'cancelled' | null
      send(200, { items: host.rulings.list(status ? { status } : undefined) })
      return
    }
    const rulingMatch = /^\/api\/rulings\/([^/]+)$/.exec(p)
    if (method === 'POST' && rulingMatch && rulingMatch[1] !== 'batch-resolve') {
      const body = await read<{ decision?: 'approve' | 'reject'; selectedOptionId?: string; note?: string; falseBlock?: boolean; grantScope?: 'once' | 'thread' | 'persistent' }>()
      if (body.decision !== 'approve' && body.decision !== 'reject') { send(400, { error: 'decision 必须为 approve 或 reject' }); return }
      const grantScope = body.grantScope === 'thread' || body.grantScope === 'persistent' ? body.grantScope : (body.grantScope === 'once' ? 'once' : undefined)
      const resolved = host.rulings.resolve(safeDecodeParam(rulingMatch[1]!), {
        decision: body.decision, ...(body.selectedOptionId ? { selectedOptionId: body.selectedOptionId } : {}), ...(body.note ? { note: body.note } : {}), ...(body.falseBlock === true ? { falseBlock: true } : {}), ...(grantScope ? { grantScope } : {}),
      })
      send(200, resolved)
      return
    }
    if (method === 'GET' && p === '/api/settings') { send(200, host.getSettings()); return }
    if (method === 'PATCH' && p === '/api/settings') {
      const body = await read<unknown>()
      if (!body || typeof body !== 'object' || Array.isArray(body)) { send(400, { error: '请求体必须为 JSON 对象' }); return }
      send(200, host.updateSettings(body)); return
    }
    if (method === 'GET' && p === '/api/workspaces') { send(200, { items: host.getSettings().workspaces }); return }
    if (method === 'POST' && p === '/api/workspaces/pick') { send(200, await pickDirectoryDialog()); return }
    if (method === 'PUT' && p === '/api/workspaces') {
      const body = await read<unknown>()
      if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray((body as { workspaces?: unknown }).workspaces)) { send(400, { error: '请求体必须为包含 workspaces 数组的对象' }); return }
      const normalized = await normalizeAndValidateWorkspaces((body as { workspaces: unknown[] }).workspaces, host.stateDir)
      const updated = host.updateSettings({ workspaces: normalized as never })
      send(200, { items: updated.workspaces })
      return
    }
    if (method === 'GET' && p === '/api/providers') { send(200, { items: host.providers.listProviders() }); return }
    if (method === 'POST' && p === '/api/providers/models') {
      const body = await read<{ providerId?: string; baseUrl: string; apiKey?: string; api?: StoredProviderConfig['api'] }>()
      send(200, await host.providers.fetchModels(body))
      return
    }
    if (method === 'POST' && p === '/api/providers/probe') {
      const body = await read<{ providerId?: string; baseUrl: string; apiKey?: string; model: string; api?: StoredProviderConfig['api'] }>()
      send(200, await host.providers.probeModel(body))
      return
    }
    const providerMatch = /^\/api\/providers\/([^/]+)$/.exec(p)
    if (method === 'PUT' && providerMatch) {
      const body = await read<Omit<StoredProviderConfig, 'id'>>()
      send(200, host.providers.upsertProvider({ ...body, id: safeDecodeParam(providerMatch[1]!) }))
      return
    }
    if (method === 'DELETE' && providerMatch) { send(200, { ok: host.providers.removeProvider(safeDecodeParam(providerMatch[1]!)) }); return }
    if (method === 'GET' && p === '/api/memory/recall') {
      const q = url.searchParams.get('q') ?? '', caller = { role: 'secretary' as const, maxClearance: 'private' as const }
      const assembled = await assembleMemoryPrompt({ dir: host.memoryDir, caller, query: q, ftsIndex: host.ftsIndex })
      const transcriptHits = await host.transcriptFts.search(q, caller, { limit: 5 }), qLower = q.trim().toLowerCase()
      const matchingResidents = qLower ? assembled.residentEntries.filter(e =>
        e.statement.toLowerCase().includes(qLower) || (e.verbatimQuote?.toLowerCase().includes(qLower) ?? false) || (e.topicKey?.toLowerCase().includes(qLower) ?? false)) : []
      const seenIds = new Set<string>()
      const entries = [...assembled.triggeredEntries, ...assembled.retrievedEntries, ...matchingResidents].filter(e => !seenIds.has(e.id) && (seenIds.add(e.id), true))
      send(200, { text: assembled.text, entries, residentEntries: assembled.residentEntries, triggeredEntries: assembled.triggeredEntries, retrievedEntries: assembled.retrievedEntries, transcriptHits }); return
    }
    for (const extra of this.opts.extraRoutes ?? []) {
      if (await extra(req, res, url, read, send)) return
    }
    send(404, { error: `Not Found: ${method} ${p}` })
    } })
  }
}
