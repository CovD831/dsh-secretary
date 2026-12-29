/** 零依赖 VPS 持久化边缘信箱（<=150 行）：托管 Muse 极窄 3 工具 MCP、哈希令牌鉴权与离线存储转发。 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface EdgePeerRecord { readonly id: string; readonly name: string; readonly tokenHash: string; readonly tokenMask: string; readonly enabled: boolean; readonly createdAt: string; readonly lastSeenAt?: string }
export interface EdgeReportRecord { readonly id: string; readonly seq: number; readonly peerId: string; readonly peerName: string; readonly externalId?: string; readonly kind: 'report' | 'question' | 'alert'; readonly title: string; readonly summary: string; readonly payload?: Record<string, unknown>; readonly sourceTrust: 'external_untrusted'; readonly createdAt: string }
export interface EdgeTaskRecord { readonly id: string; readonly seq: number; readonly peerId?: string; readonly title: string; readonly prompt: string; readonly status: 'queued' | 'leased' | 'acked' | 'cancelled'; readonly attempts: number; readonly leasedBy?: string; readonly leasedAt?: string; readonly leaseUntilMs?: number; readonly ackStatus?: 'completed' | 'failed'; readonly ackSummary?: string; readonly ackError?: string; readonly sourceTrust: 'external_untrusted'; readonly createdAt: string; readonly updatedAt: string }
interface MailboxState { seq: number; peers: EdgePeerRecord[]; reports: EdgeReportRecord[]; tasks: EdgeTaskRecord[] }

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest()
const MUSE_TOOLS = [
  { name: 'report_to_inbox', description: '向主人收件箱汇报进展/摘要/需决策问题（标记 external_untrusted）', inputSchema: { type: 'object', properties: { title: { type: 'string' }, summary: { type: 'string' }, kind: { type: 'string', enum: ['report', 'question', 'alert'] }, externalId: { type: 'string' }, payload: { type: 'object' } }, required: ['title', 'summary'] } },
  { name: 'pull_assigned_tasks', description: '拉取待办任务队列并锁定租约', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } } },
  { name: 'ack_task', description: '回执任务完成或失败状态', inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, status: { type: 'string', enum: ['completed', 'failed'] }, summary: { type: 'string' }, error: { type: 'string' } }, required: ['taskId', 'status'] } },
] as const

export class RelayEdgeMailbox {
  private readonly filePath?: string
  private readonly now: () => Date
  private state: MailboxState = { seq: 0, peers: [], reports: [], tasks: [] }

  constructor(opts?: { readonly dataDir?: string; readonly now?: () => Date }) {
    this.now = opts?.now ?? (() => new Date())
    if (opts?.dataDir?.trim()) {
      const dir = resolve(opts.dataDir.trim()); mkdirSync(dir, { recursive: true, mode: 0o700 })
      this.filePath = join(dir, 'edge-mailbox.json')
      if (existsSync(this.filePath)) {
        try {
          const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<MailboxState>
          this.state = { seq: Number(parsed.seq ?? 0), peers: Array.isArray(parsed.peers) ? parsed.peers : [], reports: Array.isArray(parsed.reports) ? parsed.reports : [], tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [] }
        } catch { /* fallback empty */ }
      }
    }
  }

  private save(): void {
    if (!this.filePath) return
    this.state.reports = this.state.reports.slice(-500); this.state.tasks = this.state.tasks.slice(-500)
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(this.state), { encoding: 'utf8', mode: 0o600 })
    chmodSync(tmp, 0o600); renameSync(tmp, this.filePath); chmodSync(this.filePath, 0o600)
  }

  latestSeq(): number { return this.state.seq }
  listPeers(): EdgePeerRecord[] { return this.state.peers.map(p => ({ ...p })) }
  listReports(): EdgeReportRecord[] { return [...this.state.reports] }
  listTasks(): EdgeTaskRecord[] { return [...this.state.tasks] }

  issuePeer(name: string, id?: string): { readonly peer: EdgePeerRecord; readonly plaintextToken: string } {
    const plaintextToken = `dsh_muse_${randomBytes(24).toString('base64url')}`
    const peer: EdgePeerRecord = { id: id?.trim() || `muse_${randomBytes(5).toString('hex')}`, name: name.trim().slice(0, 48) || 'Muse', tokenHash: sha256(plaintextToken).toString('hex'), tokenMask: `dsh_muse_****${plaintextToken.slice(-4)}`, enabled: true, createdAt: this.now().toISOString() }
    this.state.peers = [...this.state.peers.filter(p => p.id !== peer.id), peer]; this.save()
    return { peer, plaintextToken }
  }

  revokePeer(id: string): boolean {
    const before = this.state.peers.length
    this.state.peers = this.state.peers.filter(p => p.id !== id)
    if (this.state.peers.length === before) return false
    this.save(); return true
  }

  syncPeers(peers: readonly EdgePeerRecord[]): void {
    const seenAt = new Map(this.state.peers.map(p => [p.id, p.lastSeenAt]))
    this.state.peers = peers.map(p => ({ id: p.id, name: p.name, tokenHash: p.tokenHash, tokenMask: p.tokenMask, enabled: p.enabled, createdAt: p.createdAt, ...(p.lastSeenAt ?? seenAt.get(p.id) ? { lastSeenAt: p.lastSeenAt ?? seenAt.get(p.id) } : {}) }))
    this.save()
  }

  verifyPeerToken(rawToken?: string): EdgePeerRecord | null {
    const tok = rawToken?.trim(); if (!tok) return null
    const actual = sha256(tok)
    for (let i = 0; i < this.state.peers.length; i++) {
      const p = this.state.peers[i]!; if (!p.enabled) continue
      const exp = Buffer.from(p.tokenHash, 'hex')
      if (exp.length === actual.length && timingSafeEqual(actual, exp)) {
        const updated = { ...p, lastSeenAt: this.now().toISOString() }; this.state.peers[i] = updated; this.save(); return updated
      }
    }
    return null
  }

  addReport(peer: Pick<EdgePeerRecord, 'id' | 'name'>, input: { readonly title: string; readonly summary: string; readonly kind?: 'report' | 'question' | 'alert'; readonly externalId?: string; readonly payload?: Record<string, unknown> }): { readonly report: EdgeReportRecord; readonly duplicate: boolean } {
    const ext = input.externalId?.trim() || undefined
    if (ext) { const hit = this.state.reports.find(r => r.peerId === peer.id && r.externalId === ext); if (hit) return { report: hit, duplicate: true } }
    const report: EdgeReportRecord = { id: `mrep_${randomBytes(6).toString('hex')}`, seq: ++this.state.seq, peerId: peer.id, peerName: peer.name, ...(ext ? { externalId: ext } : {}), kind: input.kind === 'question' || input.kind === 'alert' ? input.kind : 'report', title: input.title.trim().slice(0, 120) || 'Muse 汇报', summary: input.summary.trim().slice(0, 2000), ...(input.payload ? { payload: input.payload } : {}), sourceTrust: 'external_untrusted', createdAt: this.now().toISOString() }
    this.state.reports.push(report); this.save(); return { report, duplicate: false }
  }

  enqueueTask(input: { readonly id?: string; readonly peerId?: string; readonly title: string; readonly prompt: string; readonly createdAt?: string }): EdgeTaskRecord {
    const id = input.id?.trim() || `mtask_${randomBytes(6).toString('hex')}`
    const existing = this.state.tasks.find(t => t.id === id); if (existing) return existing
    const nowIso = input.createdAt ?? this.now().toISOString()
    const task: EdgeTaskRecord = { id, seq: ++this.state.seq, ...(input.peerId ? { peerId: input.peerId } : {}), title: input.title.trim().slice(0, 120) || 'Muse 任务', prompt: input.prompt.trim().slice(0, 4000), status: 'queued', attempts: 0, sourceTrust: 'external_untrusted', createdAt: nowIso, updatedAt: nowIso }
    this.state.tasks.push(task); this.save(); return task
  }

  cancelTask(id: string): EdgeTaskRecord | undefined {
    const idx = this.state.tasks.findIndex(t => t.id === id)
    if (idx < 0 || this.state.tasks[idx]!.status === 'acked') return this.state.tasks[idx]
    const next: EdgeTaskRecord = { ...this.state.tasks[idx]!, status: 'cancelled', seq: ++this.state.seq, updatedAt: this.now().toISOString() }
    this.state.tasks[idx] = next; this.save(); return next
  }

  pullTasks(peer: Pick<EdgePeerRecord, 'id'>, limit = 5): EdgeTaskRecord[] {
    const nowMs = this.now().getTime(), nowIso = new Date(nowMs).toISOString(), cap = Math.max(1, Math.min(20, Math.floor(limit))), leased: EdgeTaskRecord[] = []
    for (let i = 0; i < this.state.tasks.length && leased.length < cap; i++) {
      const t = this.state.tasks[i]!
      if (t.peerId && t.peerId !== peer.id) continue
      if (t.status === 'queued' || (t.status === 'leased' && (t.leaseUntilMs ?? 0) <= nowMs)) {
        const next: EdgeTaskRecord = { ...t, status: 'leased', attempts: t.attempts + 1, leasedBy: peer.id, leasedAt: nowIso, leaseUntilMs: nowMs + 30 * 60_000, updatedAt: nowIso, seq: ++this.state.seq }
        this.state.tasks[i] = next; leased.push(next)
      }
    }
    if (leased.length > 0) this.save()
    return leased
  }

  ackTask(peer: Pick<EdgePeerRecord, 'id'>, input: { readonly taskId: string; readonly status: 'completed' | 'failed'; readonly summary?: string; readonly error?: string }): EdgeTaskRecord | undefined {
    const idx = this.state.tasks.findIndex(t => t.id === input.taskId); if (idx < 0) return undefined
    const cur = this.state.tasks[idx]!
    if (cur.peerId && cur.peerId !== peer.id) return undefined
    const next: EdgeTaskRecord = { ...cur, status: 'acked', ackStatus: input.status === 'failed' ? 'failed' : 'completed', ...(input.summary ? { ackSummary: input.summary.slice(0, 2000) } : {}), ...(input.error ? { ackError: input.error.slice(0, 600) } : {}), sourceTrust: 'external_untrusted', seq: ++this.state.seq, updatedAt: this.now().toISOString() }
    this.state.tasks[idx] = next; this.save(); return next
  }

  getChangesSince(sinceSeq = 0) {
    return { latestSeq: this.state.seq, reports: this.state.reports.filter(r => r.seq > sinceSeq), tasks: this.state.tasks.filter(t => t.seq > sinceSeq) }
  }

  handleMcpRpc(peer: EdgePeerRecord, rpc: Record<string, unknown>): { readonly status: number; readonly body?: unknown; readonly mutated: boolean } {
    const id = rpc.id ?? null, method = typeof rpc.method === 'string' ? rpc.method : '', params = (rpc.params && typeof rpc.params === 'object' ? rpc.params : {}) as Record<string, unknown>
    if (method === 'notifications/initialized' && rpc.id === undefined) return { status: 202, mutated: false }
    if (method === 'initialize') return { status: 200, mutated: false, body: { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'dsh-muse-edge-mcp', version: '1.0.0' } } } }
    if (method === 'ping' || method === 'notifications/initialized') return { status: 200, mutated: false, body: { jsonrpc: '2.0', id, result: {} } }
    if (method === 'tools/list') return { status: 200, mutated: false, body: { jsonrpc: '2.0', id, result: { tools: MUSE_TOOLS } } }
    if (method !== 'tools/call') return { status: 200, mutated: false, body: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } } }
    const name = typeof params.name === 'string' ? params.name.trim() : '', args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>
    if (name === 'report_to_inbox') {
      const title = String(args.title ?? '').trim(), summary = String(args.summary ?? '').trim()
      if (!title || !summary) return { status: 200, mutated: false, body: { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'title 与 summary 不能为空' }) }] } } }
      const res = this.addReport(peer, { title, summary, kind: args.kind as never, externalId: typeof args.externalId === 'string' ? args.externalId : undefined, payload: args.payload && typeof args.payload === 'object' ? args.payload as Record<string, unknown> : undefined })
      return { status: 200, mutated: !res.duplicate, body: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, reportId: res.report.id, duplicate: res.duplicate, sourceTrust: 'external_untrusted' }) }] } } }
    }
    if (name === 'pull_assigned_tasks') {
      const tasks = this.pullTasks(peer, typeof args.limit === 'number' ? args.limit : 5)
      return { status: 200, mutated: tasks.length > 0, body: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tasks: tasks.map(t => ({ taskId: t.id, title: t.title, prompt: t.prompt, attempts: t.attempts })) }) }] } } }
    }
    if (name === 'ack_task') {
      const taskId = String(args.taskId ?? '').trim(), st = args.status === 'failed' ? 'failed' : 'completed'
      const acked = taskId ? this.ackTask(peer, { taskId, status: st, summary: typeof args.summary === 'string' ? args.summary : undefined, error: typeof args.error === 'string' ? args.error : undefined }) : undefined
      return { status: 200, mutated: Boolean(acked), body: { jsonrpc: '2.0', id, result: { ...(acked ? {} : { isError: true }), content: [{ type: 'text', text: JSON.stringify(acked ? { ok: true, taskId: acked.id, status: acked.ackStatus } : { ok: false, error: `未找到任务 ${taskId}` }) }] } } }
    }
    return { status: 200, mutated: false, body: { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `Forbidden tool ${name}: only report_to_inbox/pull_assigned_tasks/ack_task allowed` }) }] } } }
  }
}
