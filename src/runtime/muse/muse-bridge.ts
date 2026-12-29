/** Muse 外部代理桥接器：管理本地边缘信箱、VPS 增量同步、极窄 MCP 与 external_untrusted M6 防投毒门禁。 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { MemoryFtsIndex, MemoryWriter } from '../../memory/index.ts'
import type { SpineAppender } from '../../spine/types.ts'
import type { StateStore } from '../../storage/state-store.ts'
import type { RelayNodeClient } from '../../server/relay-client.ts'
import { RelayEdgeMailbox, type EdgePeerRecord, type EdgeReportRecord, type EdgeTaskRecord } from '../../server/relay-edge-mailbox.ts'
import { scrubSecretsFromText } from '../connectors/vault.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import type { RulingManager, RulingRecord } from '../rulings.ts'

export interface MuseTaskView {
  readonly id: string; readonly peerId?: string; readonly title: string; readonly prompt: string
  readonly status: EdgeTaskRecord['status']; readonly attempts: number
  readonly ackStatus?: 'completed' | 'failed'; readonly ackSummary?: string; readonly ackError?: string
  readonly createdAt: string; readonly updatedAt: string
}

interface PendingProposalMeta {
  readonly reportId: string; readonly peerId: string; readonly title: string; readonly summary: string; readonly m0Id: string
}

interface StoredMuseState {
  allowRemote: boolean
  lastSyncedSeq: number
  ingestedReportIds: string[]
  ingestedAckIds: string[]
  tasks: MuseTaskView[]
  reports: EdgeReportRecord[]
  pendingProposals: Record<string, PendingProposalMeta>
}

const KV_MUSE = 'v9-muse-state'

export class MuseBridge {
  readonly mailbox: RelayEdgeMailbox
  private readonly now: () => Date
  private relayClient?: RelayNodeClient
  private unsubRuling?: () => void
  private pendingSyncResolve?: () => void

  constructor(private readonly deps: {
    readonly stateDir: string
    readonly store: StateStore
    readonly appender: SpineAppender
    readonly bus: RuntimeEventBus
    readonly rulings: RulingManager
    readonly memory: MemoryWriter
    readonly ftsIndex: MemoryFtsIndex
    readonly getVaultSecrets?: () => readonly string[]
    readonly onMemoryUpdated?: (scopes: readonly string[]) => void
    readonly now?: () => Date
  }) {
    this.now = deps.now ?? (() => new Date())
    this.mailbox = new RelayEdgeMailbox({ dataDir: join(deps.stateDir, 'muse'), now: this.now })
    this.unsubRuling = deps.rulings.onResolved((rec) => { void this.handleRulingResolved(rec) })
  }

  private loadState(): StoredMuseState {
    const raw = this.deps.store.getRaw<Partial<StoredMuseState>>(KV_MUSE)
    return {
      allowRemote: Boolean(raw?.allowRemote),
      lastSyncedSeq: Number(raw?.lastSyncedSeq ?? 0),
      ingestedReportIds: Array.isArray(raw?.ingestedReportIds) ? raw.ingestedReportIds : [],
      ingestedAckIds: Array.isArray(raw?.ingestedAckIds) ? raw.ingestedAckIds : [],
      tasks: Array.isArray(raw?.tasks) ? raw.tasks : [],
      reports: Array.isArray(raw?.reports) ? raw.reports : [],
      pendingProposals: raw?.pendingProposals && typeof raw.pendingProposals === 'object' ? raw.pendingProposals : {},
    }
  }

  private saveState(st: StoredMuseState): void {
    this.deps.store.setRaw(KV_MUSE, {
      ...st,
      ingestedReportIds: st.ingestedReportIds.slice(-300),
      ingestedAckIds: st.ingestedAckIds.slice(-300),
      tasks: st.tasks.slice(-120),
      reports: st.reports.slice(-120),
    })
  }

  private scrub(s: string): string {
    return scrubSecretsFromText(s, this.deps.getVaultSecrets?.() ?? [])
  }

  isRemoteAllowed(): boolean { return this.loadState().allowRemote }

  setRemoteAllowed(allow: boolean): boolean {
    const st = this.loadState(); st.allowRemote = Boolean(allow); this.saveState(st)
    this.deps.bus.emit('muse.updated', this.getStatus(), this.now().toISOString())
    return st.allowRemote
  }

  attachRelayClient(client: RelayNodeClient): void {
    this.relayClient = client
    client.setMailboxHooks({
      onConnected: () => { void this.syncWithRelayHub() },
      onEvent: () => { void this.syncWithRelayHub() },
      onSyncRes: msg => { this.handleRelaySyncResponse(msg) },
    })
    if (client.getStatus().state === 'connected') void this.syncWithRelayHub()
  }

  issuePeer(name: string): { readonly peer: EdgePeerRecord; readonly plaintextToken: string } {
    const issued = this.mailbox.issuePeer(name)
    this.relayClient?.sendMailboxFrame({ kind: 'mailbox_sync_peers', peers: this.mailbox.listPeers() })
    this.deps.bus.emit('muse.updated', this.getStatus(), this.now().toISOString())
    return issued
  }

  revokePeer(id: string): boolean {
    const ok = this.mailbox.revokePeer(id)
    if (ok) {
      this.relayClient?.sendMailboxFrame({ kind: 'mailbox_sync_peers', peers: this.mailbox.listPeers() })
      this.deps.bus.emit('muse.updated', this.getStatus(), this.now().toISOString())
    }
    return ok
  }

  assignTask(input: { readonly title: string; readonly prompt: string; readonly peerId?: string }): MuseTaskView {
    const title = this.scrub(input.title.trim()), prompt = this.scrub(input.prompt.trim())
    if (!title || !prompt) throw Object.assign(new Error('title 与 prompt 不能为空'), { statusCode: 400 })
    const task = this.mailbox.enqueueTask({ title, prompt, ...(input.peerId ? { peerId: input.peerId } : {}) })
    const view: MuseTaskView = { id: task.id, ...(task.peerId ? { peerId: task.peerId } : {}), title: task.title, prompt: task.prompt, status: task.status, attempts: task.attempts, createdAt: task.createdAt, updatedAt: task.updatedAt }
    const st = this.loadState(); st.tasks = [view, ...st.tasks.filter(t => t.id !== view.id)]; this.saveState(st)
    this.relayClient?.sendMailboxFrame({ kind: 'mailbox_enqueue_task', task: { id: task.id, peerId: task.peerId, title: task.title, prompt: task.prompt, createdAt: task.createdAt } })
    this.deps.appender.append({ id: `muse:task:${task.id}`, at: task.createdAt, stream: `muse:${task.peerId ?? 'all'}`, type: 'muse.task_assigned', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: { taskId: task.id, title: task.title } })
    this.deps.bus.emit('muse.updated', this.getStatus(), task.createdAt)
    return view
  }

  cancelTask(id: string): MuseTaskView | undefined {
    const t = this.mailbox.cancelTask(id)
    const st = this.loadState(), idx = st.tasks.findIndex(x => x.id === id)
    if (idx >= 0) st.tasks[idx] = { ...st.tasks[idx]!, status: 'cancelled', updatedAt: this.now().toISOString() }
    this.saveState(st)
    this.relayClient?.sendMailboxFrame({ kind: 'mailbox_cancel_task', taskId: id })
    this.deps.bus.emit('muse.updated', this.getStatus(), this.now().toISOString())
    return st.tasks[idx] ?? (t ? { id: t.id, title: t.title, prompt: t.prompt, status: t.status, attempts: t.attempts, createdAt: t.createdAt, updatedAt: t.updatedAt } : undefined)
  }

  handleLocalMcpRequest(rawBearer: string | undefined, rpc: Record<string, unknown>): { readonly status: number; readonly body?: unknown } {
    const peer = this.mailbox.verifyPeerToken(rawBearer)
    if (!peer) return { status: 401, body: { error: 'Unauthorized Muse peer token' } }
    const out = this.mailbox.handleMcpRpc(peer, rpc)
    if (out.mutated) this.ingestChanges(this.mailbox.listReports(), this.mailbox.listTasks())
    return { status: out.status, ...(out.body !== undefined ? { body: out.body } : {}) }
  }

  async syncWithRelayHub(): Promise<{ readonly ok: boolean; readonly synced: boolean }> {
    if (!this.relayClient || this.relayClient.getStatus().state !== 'connected') {
      this.ingestChanges(this.mailbox.listReports(), this.mailbox.listTasks())
      return { ok: true, synced: false }
    }
    this.relayClient.sendMailboxFrame({ kind: 'mailbox_sync_peers', peers: this.mailbox.listPeers() })
    for (const t of this.loadState().tasks) {
      if (t.status === 'queued') {
        this.relayClient.sendMailboxFrame({ kind: 'mailbox_enqueue_task', task: { id: t.id, peerId: t.peerId, title: t.title, prompt: t.prompt, createdAt: t.createdAt } })
      } else if (t.status === 'cancelled') {
        this.relayClient.sendMailboxFrame({ kind: 'mailbox_cancel_task', taskId: t.id })
      }
    }
    const st = this.loadState()
    await new Promise<void>(resolveSync => {
      const timer = setTimeout(() => { this.pendingSyncResolve = undefined; resolveSync() }, 1500)
      timer.unref?.()
      this.pendingSyncResolve = () => { clearTimeout(timer); this.pendingSyncResolve = undefined; resolveSync() }
      this.relayClient!.sendMailboxFrame({ kind: 'mailbox_pull_since', reqId: randomUUID(), sinceSeq: st.lastSyncedSeq })
    })
    return { ok: true, synced: true }
  }

  private handleRelaySyncResponse(msg: Record<string, unknown>): void {
    const reports = Array.isArray(msg.reports) ? (msg.reports as EdgeReportRecord[]) : []
    const tasks = Array.isArray(msg.tasks) ? (msg.tasks as EdgeTaskRecord[]) : []
    const latestSeq = Number(msg.latestSeq ?? 0)
    this.ingestChanges(reports, tasks, latestSeq)
    this.pendingSyncResolve?.()
  }

  private ingestChanges(reports: readonly EdgeReportRecord[], tasks: readonly EdgeTaskRecord[], latestSeq?: number): void {
    const st = this.loadState()
    let changed = false
    if (latestSeq && latestSeq > st.lastSyncedSeq) { st.lastSyncedSeq = latestSeq; changed = true }

    for (const r of reports) {
      if (st.ingestedReportIds.includes(r.id)) continue
      changed = true
      st.ingestedReportIds.push(r.id)
      const cleanTitle = this.scrub(r.title), cleanSummary = this.scrub(r.summary), cleanPeer = this.scrub(r.peerName)
      const m0Id = `muse:rep:${r.id}`
      this.deps.appender.append({
        id: m0Id, at: r.createdAt || this.now().toISOString(), stream: `muse:${r.peerId}`, type: 'muse.report_received',
        source: { kind: 'trigger', ref: `muse:${r.peerId}` }, evidence: [], taint: 'untrusted',
        payload: { reportId: r.id, peerId: r.peerId, title: cleanTitle, summary: cleanSummary.slice(0, 240), sourceTrust: 'external_untrusted' },
      })
      const ruling = this.deps.rulings.enqueueProposal({
        question: `[Muse 外部汇报] ${cleanTitle}`,
        inputSummary: `${cleanPeer}：${cleanSummary.slice(0, 180)}`,
        sourceTrust: 'external_untrusted',
        assetId: `muse:${r.peerId}`,
        options: [
          { id: 'adopt_memory', label: '采纳写入记忆', consequence: '人工复核后写入 M3 (asset:muse)' },
          { id: 'ack_only', label: '仅标已读', consequence: '知晓回报，不写入长期记忆' },
        ],
      })
      st.pendingProposals[ruling.id] = { reportId: r.id, peerId: r.peerId, title: cleanTitle, summary: cleanSummary, m0Id }
      st.reports = [{ ...r, title: cleanTitle, summary: cleanSummary, peerName: cleanPeer }, ...st.reports.filter(x => x.id !== r.id)]
    }

    for (const t of tasks) {
      const idx = st.tasks.findIndex(x => x.id === t.id)
      const view: MuseTaskView = {
        id: t.id, ...(t.peerId ? { peerId: t.peerId } : {}), title: this.scrub(t.title), prompt: this.scrub(t.prompt),
        status: t.status, attempts: t.attempts, ...(t.ackStatus ? { ackStatus: t.ackStatus } : {}),
        ...(t.ackSummary ? { ackSummary: this.scrub(t.ackSummary) } : {}), ...(t.ackError ? { ackError: this.scrub(t.ackError) } : {}),
        createdAt: t.createdAt, updatedAt: t.updatedAt,
      }
      if (idx >= 0) st.tasks[idx] = view; else st.tasks.unshift(view)
      changed = true
      if (t.status === 'acked' && !st.ingestedAckIds.includes(t.id)) {
        st.ingestedAckIds.push(t.id)
        this.deps.appender.append({
          id: `muse:ack:${t.id}`, at: t.updatedAt || this.now().toISOString(), stream: `muse:${t.peerId ?? 'all'}`, type: 'muse.task_acked',
          source: { kind: 'trigger', ref: `muse:${t.peerId ?? 'all'}` }, evidence: [], taint: 'untrusted',
          payload: { taskId: t.id, ackStatus: t.ackStatus, ackSummary: view.ackSummary?.slice(0, 200), sourceTrust: 'external_untrusted' },
        })
        if (t.ackStatus === 'failed') {
          this.deps.rulings.enqueueProposal({
            question: `[Muse 任务失败] ${view.title}`,
            inputSummary: view.ackError || view.ackSummary || '外部执行未完成',
            sourceTrust: 'external_untrusted',
            assetId: `muse:${t.peerId ?? 'all'}`,
          })
        }
      }
    }

    if (changed) {
      this.saveState(st)
      this.deps.bus.emit('muse.updated', this.getStatus(), this.now().toISOString())
    }
  }

  private async handleRulingResolved(rec: RulingRecord): Promise<void> {
    const st = this.loadState(), pending = st.pendingProposals[rec.id]
    if (!pending) return
    delete st.pendingProposals[rec.id]
    this.saveState(st)
    if (rec.decision !== 'approve' || rec.selectedOptionId === 'ack_only') return
    const at = this.now().toISOString()
    const adoptEnv = this.deps.appender.append({
      id: `muse:adopt:${pending.reportId}:${Date.now().toString(36)}`, at, stream: 'memory:m3', type: 'muse.proposal_adopted',
      source: { kind: 'human', ref: 'boss' }, evidence: [{ kind: 'event', ref: pending.m0Id }], taint: 'trusted',
      payload: { reportId: pending.reportId, peerId: pending.peerId, rulingId: rec.id },
    })
    await this.deps.memory.propose({
      layer: 'm3', scope: 'asset:muse', workspaceKey: 'asset_muse', slug: `muse-${pending.reportId}`,
      statement: `${pending.title}：${pending.summary.slice(0, 220)}`, verbatimQuote: pending.summary.slice(0, 240),
      evidenceText: '经老板在收件箱审核采纳的 Muse 外部汇报', sourceType: 'user_direct', sourceRef: adoptEnv,
      author: 'user', clearance: 'workspace',
    }).catch(() => undefined)
    await this.deps.ftsIndex.rebuild().catch(() => undefined)
    this.deps.onMemoryUpdated?.(['asset:muse'])
  }

  getStatus() {
    const st = this.loadState(), peers = this.mailbox.listPeers(), relayConnected = this.relayClient?.getStatus().state === 'connected'
    return {
      ok: true, allowRemote: st.allowRemote, relayConnected, remoteMode: relayConnected ? 'vps_relay' : 'local_tunnel',
      mcpPath: '/mcp/muse', peers, tasks: st.tasks, reports: st.reports, lastSyncedSeq: st.lastSyncedSeq,
      capabilities: { l1_watch: 'ready', l2_dispatch: 'ready', l3_ask: 'ready', l4_manage: 'unmeasured' },
      l4Notice: 'Muse 无官方任务开关 API，L4 仅可见不可控 (unmeasured)',
    }
  }

  dispose(): void { this.unsubRuling?.(); this.unsubRuling = undefined; this.pendingSyncResolve?.() }
}
