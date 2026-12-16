/** 回环 HTTP + SSE 控制与只读投影服务器（仅绑定 127.0.0.1，为未来极简 Web 与 CLI 提供唯一事实面）。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { assembleMemoryPrompt } from '../memory/index.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { StoredProviderConfig } from '../runtime/providers.ts'
import type { StartTaskInput } from '../runtime/workers.ts'
import { cleanupWorktreeTask, mergeWorktreeTask } from '../runtime/worktree-delivery.ts'
import { redactValue } from '../spine/redact.ts'
import { authorizeLoopbackFallback, type MobileAuthService } from './mobile-auth.ts'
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

const MAX_BODY_BYTES = 1_048_576

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if ((size += buf.length) > MAX_BODY_BYTES) throw new Error('请求体超出 1MB 限制')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return (text ? JSON.parse(text) : {}) as T
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(body))
}

export class SecretaryHttpServer {
  private server?: Server
  private boundPort = 0
  private boundHost: '127.0.0.1' | '0.0.0.0' = '127.0.0.1'
  private readonly sseClients = new Map<ServerResponse, string | undefined>()
  private readonly drainingServers = new Set<Server>()
  private rebindChain: Promise<void> = Promise.resolve()
  private heartbeat?: ReturnType<typeof setInterval>
  private unsubBus?: () => void

  constructor(private readonly opts: SecretaryServerOptions) {
    if (opts.listenHost) this.boundHost = opts.listenHost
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
    await new Promise<void>((resolveStart, rejectStart) => {
      server.once('error', rejectStart)
      server.listen(port, host, () => { server.off('error', rejectStart); resolveStart() })
    })
    return server
  }

  private dropSseClients(): void {
    for (const c of this.sseClients.keys()) { try { c.end(); c.destroy() } catch { /* ignore */ } }
    this.sseClients.clear()
  }
  private broadcastSse(frame: string): void {
    for (const c of this.sseClients.keys()) { try { c.write(frame) } catch { this.sseClients.delete(c) } }
  }
  disconnectDeviceSse(targetId: string): void {
    for (const [c, devId] of this.sseClients) {
      if (devId && (targetId === 'all' || devId === targetId)) { this.sseClients.delete(c); try { c.end(); c.destroy() } catch { /* ignore */ } }
    }
  }

  async start(port = 0, host?: '127.0.0.1' | '0.0.0.0'): Promise<number> {
    if (this.server) return this.boundPort
    const targetHost = host ?? this.opts.listenHost ?? '127.0.0.1'
    const server = await this.listenOn(port, targetHost)
    this.server = server; this.boundHost = targetHost
    this.boundPort = (server.address() as AddressInfo).port
    this.unsubBus = this.opts.host.bus.subscribe(ev => {
      if (this.sseClients.size > 0) this.broadcastSse(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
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
    const gate = this.opts.mobileAuth ? this.opts.mobileAuth.authorizeRequest(req, method, p) : authorizeLoopbackFallback(req, method)
    if (!gate.ok) { res.setHeader('connection', 'close'); writeJson(res, gate.status, gate.body); return }
    const host = this.opts.host
    const read = <T = Record<string, unknown>>() => readJsonBody<T>(req)
    const send = (status: number, body: unknown) => {
      if (this.server !== serverAtStart && !res.headersSent) res.setHeader('connection', 'close')
      writeJson(res, status, body)
    }

    if (method === 'GET' && p === '/api/events/stream') { this.handleSse(req, res, url, gate.device?.id); return }
    if (method === 'GET' && p === '/api/health') { send(200, { ok: true, latestSeq: host.bus.latestSeq(), providers: host.providers.listProviders().length, tasks: host.tasks.list().length, chatInFlight: host.isChatInFlight() }); return }
    if (method === 'POST' && p === '/api/chat/abort') { send(200, { ok: await host.abortChat() }); return }
    if (method === 'POST' && p === '/api/chat/reset') { send(200, await host.resetSecretarySession()); return }
    if (method === 'POST' && p === '/api/chat') {
      const body = await read<{ text?: string }>()
      if (!body.text?.trim()) { send(400, { error: 'text 不能为空' }); return }
      const result = await host.chat(body.text)
      send(200, result)
      return
    }
    if (method === 'GET' && p === '/api/feed') {
      const limit = Number(url.searchParams.get('limit') ?? 100)
      send(200, { items: host.getFeed(Number.isFinite(limit) ? limit : 100), latestSeq: host.bus.latestSeq() })
      return
    }
    if (method === 'GET' && p === '/api/tasks') {
      const items = host.tasks.list().map(t => {
        if (!t.delivery?.patches) return t
        const { patches: _patches, ...delivery } = t.delivery
        return { ...t, delivery }
      })
      send(200, { items })
      return
    }
    if (method === 'POST' && p === '/api/tasks') {
      const body = await read<StartTaskInput>()
      if (!body.prompt?.trim()) { send(400, { error: 'prompt 不能为空' }); return }
      const rec = await host.tasks.start({ ...body, mode: body.mode ?? 'readonly', title: body.title?.trim() || body.prompt.slice(0, 40) })
      send(202, rec)
      return
    }
    const taskTraceMatch = /^\/api\/tasks\/([^/]+)\/trace$/.exec(p)
    if (method === 'GET' && taskTraceMatch) {
      const rec = host.tasks.get(decodeURIComponent(taskTraceMatch[1]!))
      if (!rec) { send(404, { error: '任务不存在' }); return }
      const key = rec.sessionFile ?? rec.sessionId
      const events = key ? await host.traceStore.readAll(key) : []
      send(200, { taskId: rec.id, sessionId: rec.sessionId, events: redactValue(events ?? []).value })
      return
    }
    const taskCancelMatch = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(p)
    if (method === 'POST' && taskCancelMatch) {
      const cancelled = host.tasks.cancel(decodeURIComponent(taskCancelMatch[1]!))
      send(cancelled ? 200 : 404, { ok: cancelled })
      return
    }
    const taskMergeMatch = /^\/api\/tasks\/([^/]+)\/merge$/.exec(p)
    if (method === 'POST' && taskMergeMatch) {
      const rec = host.tasks.get(decodeURIComponent(taskMergeMatch[1]!))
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
      const rec = host.tasks.get(decodeURIComponent(taskCleanMatch[1]!))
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
      const rec = host.tasks.get(decodeURIComponent(taskMatch[1]!))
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
    if (method === 'POST' && rulingMatch) {
      const body = await read<{ decision?: 'approve' | 'reject'; selectedOptionId?: string; note?: string; falseBlock?: boolean; grantScope?: 'once' | 'thread' | 'persistent' }>()
      if (body.decision !== 'approve' && body.decision !== 'reject') { send(400, { error: 'decision 必须为 approve 或 reject' }); return }
      const grantScope = body.grantScope === 'thread' || body.grantScope === 'persistent' ? body.grantScope : (body.grantScope === 'once' ? 'once' : undefined)
      const resolved = host.rulings.resolve(decodeURIComponent(rulingMatch[1]!), {
        decision: body.decision, ...(body.selectedOptionId ? { selectedOptionId: body.selectedOptionId } : {}), ...(body.note ? { note: body.note } : {}), ...(body.falseBlock === true ? { falseBlock: true } : {}), ...(grantScope ? { grantScope } : {}),
      })
      send(200, resolved)
      return
    }
    if (method === 'GET' && p === '/api/settings') { send(200, host.getSettings()); return }
    if (method === 'PATCH' && p === '/api/settings') { send(200, host.updateSettings(await read())); return }
    if (method === 'GET' && p === '/api/workspaces') { send(200, { items: host.getSettings().workspaces }); return }
    if (method === 'POST' && p === '/api/workspaces/pick') { send(200, await pickDirectoryDialog()); return }
    if (method === 'PUT' && p === '/api/workspaces') {
      const body = await read<{ workspaces?: unknown[] }>()
      const normalized = await normalizeAndValidateWorkspaces(body.workspaces ?? [])
      const updated = host.updateSettings({ workspaces: normalized as never })
      send(200, { items: updated.workspaces })
      return
    }
    if (method === 'GET' && p === '/api/providers') { send(200, { items: host.providers.listProviders() }); return }
    if (method === 'POST' && p === '/api/providers/models') {
      const body = await read<{ providerId?: string; baseUrl: string; apiKey?: string }>()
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
      send(200, host.providers.upsertProvider({ ...body, id: decodeURIComponent(providerMatch[1]!) }))
      return
    }
    if (method === 'DELETE' && providerMatch) { send(200, { ok: host.providers.removeProvider(decodeURIComponent(providerMatch[1]!)) }); return }
    if (method === 'GET' && p === '/api/memory/recall') {
      const q = url.searchParams.get('q') ?? ''
      const caller = { role: 'secretary' as const, maxClearance: 'private' as const }
      const assembled = await assembleMemoryPrompt({ dir: host.memoryDir, caller, query: q, ftsIndex: host.ftsIndex })
      const transcriptHits = await host.transcriptFts.search(q, caller, { limit: 5 })
      const qLower = q.trim().toLowerCase()
      const matchingResidents = qLower
        ? assembled.residentEntries.filter(e =>
          e.statement.toLowerCase().includes(qLower)
          || (e.verbatimQuote?.toLowerCase().includes(qLower) ?? false)
          || (e.topicKey?.toLowerCase().includes(qLower) ?? false))
        : []
      const seenIds = new Set<string>()
      const entries = [...assembled.triggeredEntries, ...assembled.retrievedEntries, ...matchingResidents].filter(e => !seenIds.has(e.id) && (seenIds.add(e.id), true))
      send(200, { text: assembled.text, entries, residentEntries: assembled.residentEntries, triggeredEntries: assembled.triggeredEntries, retrievedEntries: assembled.retrievedEntries, transcriptHits })
      return
    }
    for (const extra of this.opts.extraRoutes ?? []) {
      if (await extra(req, res, url, read, send)) return
    }
    send(404, { error: `Not Found: ${method} ${p}` })
  }
}
