/** 直连工位线程总控：统一多 Harness 长会话、Worktree 隔离、Queue/Steer/Interrupt 状态机、历史接管与空闲回收。 */
import { randomUUID } from 'node:crypto'
import type { InlineExtension, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { PreToolGuardPolicy } from '../../modules/flywheel.ts'
import type { Settings } from '../../policy.ts'
import type { SpineAppender } from '../../spine/types.ts'
import type { StateStore } from '../../storage/state-store.ts'
import { ThreadStore } from '../../storage/thread-store.ts'
import type { WorkspaceDef } from '../../workspaces/index.ts'
import type { WorkerHarnessId } from '../cli-adapters/types.ts'
import type { AssetPolicyStore } from '../asset-policy.ts'
import type { ConnectorProxyServer } from '../connectors/proxy.ts'
import { resolveMediaRefsInTurn, type MediaBlobStore } from '../media/index.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import type { ProviderManager } from '../providers.ts'
import type { RulingManager } from '../rulings.ts'
import type { SkillRegistry } from '../skill-registry.ts'
import { listImportableSessions, readImportableSessionTimeline, type ImportableSessionEntry } from '../session-discovery.ts'
import type { ToolRiskOracle } from '../worker-guard.ts'
import type { AttachmentStore } from '../workspace-files.ts'
import { buildStructuredHandoffPack } from './handoff-pack.ts'
import { applyThreadUpdatePatch, buildImportedThreadRecord, resolveAndProvisionThread, ThreadPrepareCoordinator, type ThreadUpdatePatch } from './provision-helper.ts'
import { cancelThreadWorkspaceSlot, releaseThreadWorkspaceSlot, tryAcquireOrQueueThreadSlot } from './slot-helper.ts'
import type { WorkspaceSlotCoordinator } from '../workspace-semaphore.ts'
import { cleanupDeletedThreadArtifacts } from './thread-cleanup.ts'
import { createDirectSessionDriver, executeDirectTurn } from './turn-executor.ts'
import type {
  CreateThreadInput, DirectSessionDriver, DirectTurnOutcome, QueuedThreadMessage, SendMessageInput, SendMessageOutcome,
  ThreadDeliveryMode, ThreadRecord, ThreadSupervisorReport, ThreadTimelineItem, ThreadTurnOrigin,
} from './types.ts'
export type { CreateThreadInput, SendMessageInput, SendMessageOutcome } from './types.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const IDLE_DRIVER_TTL_MS = 15 * 60_000

export interface DirectThreadManagerDeps {
  readonly stateDir: string; readonly sessionsDir: string; readonly memoryDir?: string; readonly store: StateStore
  readonly appender: SpineAppender; readonly bus: RuntimeEventBus; readonly providers: ProviderManager; readonly connectorProxy?: ConnectorProxyServer
  readonly rulings: RulingManager; readonly slots?: WorkspaceSlotCoordinator; readonly assetPolicy?: AssetPolicyStore; readonly skills?: SkillRegistry; readonly attachments: AttachmentStore; readonly getSettings: () => Settings
  readonly getExtraExtensions?: (ctx: { readonly mode: 'coding'; readonly taskId: string; readonly workDir: string }) => readonly InlineExtension[]
  readonly getExtraSkillPaths?: (ctx: { readonly workDir: string; readonly mode: 'coding' }) => readonly string[]
  readonly getExtraWorkerTools?: (ctx?: { readonly taskId: string; readonly workspaceId?: string }) => readonly ToolDefinition[]; readonly getRiskOracle?: () => ToolRiskOracle | undefined
  readonly getPreToolPolicy?: () => PreToolGuardPolicy | undefined; readonly getMediaStore?: () => MediaBlobStore | undefined; readonly onTurnEnded?: (rec: ThreadRecord, outcome: DirectTurnOutcome) => void
  readonly onPrepareTurn?: (rec: ThreadRecord, text: string, origin: ThreadTurnOrigin) => { readonly rec: ThreadRecord; readonly prompt: string }
  readonly onAbortThread?: (rec: ThreadRecord) => ThreadRecord | undefined; readonly onBootThreadInterrupted?: (rec: ThreadRecord) => void
  readonly createDriverOverride?: (rec: ThreadRecord) => DirectSessionDriver; readonly interruptWaitMs?: number
  readonly now?: () => Date; readonly homeDir?: string
}

export class DirectThreadManager {
  readonly threadStore: ThreadStore
  private readonly drivers = new Map<string, { driver: DirectSessionDriver; lastActiveMs: number }>()
  private readonly activeRunPromises = new Map<string, Promise<void>>()
  private readonly activeRunTokens = new Map<string, symbol>()
  private readonly prepares = new ThreadPrepareCoordinator()
  private readonly now: () => Date; private readonly idleTimer: ReturnType<typeof setInterval>; private closed = false

  constructor(private readonly deps: DirectThreadManagerDeps) {
    this.now = deps.now ?? (() => new Date())
    this.threadStore = new ThreadStore(deps.store, this.now)
    this.threadStore.reconcileRunningOnBoot()
    for (const rec of this.threadStore.consumeBootInterruptedSecretaryThreads()) this.deps.onBootThreadInterrupted?.(rec)
    this.idleTimer = setInterval(() => { void this.evictIdleDrivers() }, 60_000)
    this.idleTimer.unref?.()
  }

  list(opts?: { readonly includeArchived?: boolean; readonly workspaceId?: string; readonly limit?: number }): ThreadRecord[] { return this.threadStore.listThreads(opts) }
  get(id: string): ThreadRecord | undefined { return this.threadStore.getThread(id) }
  private mustGet(id: string): ThreadRecord { const cur = this.get(id); if (!cur) throw httpErr(404, `未找到线程: ${id}`); return cur }

  getTimeline(threadId: string, opts?: { readonly limit?: number; readonly beforeSeq?: number }) {
    this.mustGet(threadId); return this.threadStore.listItems(threadId, opts)
  }

  private resolveWorkspace(id?: string): WorkspaceDef | undefined {
    const list = this.deps.getSettings().workspaces; return id ? list.find(w => w.id === id) : list[0]
  }

  emitUpdated(rec: ThreadRecord): ThreadRecord {
    const saved = this.threadStore.upsertThread({ ...rec, updatedAt: this.now().toISOString() })
    this.deps.bus.emit('thread.updated', saved); return saved
  }

  patchReport(threadId: string, report: ThreadSupervisorReport): ThreadRecord | undefined {
    const cur = this.get(threadId); return cur ? this.emitUpdated({ ...cur, lastReport: report }) : undefined
  }

  appendAndEmit(threadId: string, item: ThreadTimelineItem): ThreadTimelineItem {
    const row = this.threadStore.appendItem(threadId, item)
    this.deps.bus.emit('thread.item', { threadId, seq: row.seq, item }); return item
  }

  async create(input: CreateThreadInput): Promise<ThreadRecord> {
    const rec = await resolveAndProvisionThread({
      input, settings: this.deps.getSettings(), stateDir: this.deps.stateDir, providers: this.deps.providers,
      appender: this.deps.appender, nowIso: this.now().toISOString(),
      onDeferPrepare: (id, args) => this.prepares.start(id, args),
    })
    return this.emitUpdated(rec)
  }

  update(id: string, patch: ThreadUpdatePatch): ThreadRecord {
    const { next, shouldReleaseDriver } = applyThreadUpdatePatch(this.mustGet(id), patch, this.now().toISOString())
    if (shouldReleaseDriver || next.archivedAt) {
      void this.releaseDriver(id)
      if (next.archivedAt) {
        this.deps.connectorProxy?.revokeByThread(id)
        this.deps.providers.gateway.revokeByThread(id)
      }
    }
    return this.emitUpdated(next)
  }

  async delete(id: string, opts?: { readonly discardUnmerged?: boolean }): Promise<boolean> {
    const cur = this.get(id)
    this.activeRunTokens.delete(id); this.prepares.abort(id); releaseThreadWorkspaceSlot(this.deps.slots, id)
    await this.releaseDriver(id)
    this.deps.connectorProxy?.revokeByThread(id)
    this.deps.providers.gateway.revokeByThread(id)
    const ok = this.threadStore.deleteThread(id)
    if (ok && cur) {
      await cleanupDeletedThreadArtifacts({
        rec: cur, stateDir: this.deps.stateDir, workspaces: this.deps.getSettings().workspaces,
        homeDir: this.deps.homeDir, discardUnmerged: opts?.discardUnmerged,
      }).catch(() => undefined)
    }
    if (ok) this.deps.bus.emit('thread.deleted', { id, ...(cur ? { workDir: cur.workDir, capabilities: cur.capabilities } : {}) })
    return ok
  }

  listImportable(opts?: { readonly workspaceId?: string; readonly provider?: 'claude' | 'codex'; readonly query?: string; readonly limit?: number }): ImportableSessionEntry[] {
    return listImportableSessions({ homeDir: this.deps.homeDir, workspaces: this.deps.getSettings().workspaces, ...opts })
  }

  async importSession(input: { readonly provider: 'claude' | 'codex'; readonly sessionId: string; readonly workspaceId?: string }): Promise<{ readonly thread: ThreadRecord; readonly importedItems: number; readonly reused: boolean }> {
    const existing = this.threadStore.findByImportedSession(input.provider, input.sessionId)
    if (existing) {
      const restored = existing.archivedAt ? this.emitUpdated({ ...existing, archivedAt: undefined }) : existing
      return { thread: restored, importedItems: 0, reused: true }
    }
    const entry = this.listImportable({ provider: input.provider, limit: 200 }).find(c => c.sessionId === input.sessionId)
    if (!entry) throw httpErr(404, `未在本机找到 ${input.provider} 会话: ${input.sessionId}`)

    const ws = this.resolveWorkspace(input.workspaceId ?? entry.workspaceId)
    const saved = this.emitUpdated(buildImportedThreadRecord({ provider: input.provider, entry, ws, nowIso: this.now().toISOString() }))
    const items = readImportableSessionTimeline(entry, 120)
    for (const item of items) this.threadStore.appendItem(saved.id, item)
    return { thread: saved, importedItems: items.length, reused: false }
  }

  private getOrCreateDriver(rec: ThreadRecord): DirectSessionDriver {
    const cached = this.drivers.get(rec.id)
    if (cached && cached.driver.harness === rec.harness) { cached.lastActiveMs = Date.now(); return cached.driver }
    if (cached) { void cached.driver.dispose(); this.drivers.delete(rec.id) }
    const driver = createDirectSessionDriver(rec, this.deps)
    this.drivers.set(rec.id, { driver, lastActiveMs: Date.now() })
    return driver
  }

  private async waitWithCap(p: Promise<void> | undefined, ms = this.deps.interruptWaitMs ?? 3000): Promise<void> {
    if (!p) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([p.catch(() => undefined), new Promise<void>(r => { timer = setTimeout(r, ms); timer.unref?.() })]).finally(() => { if (timer) clearTimeout(timer) })
  }

  async sendMessage(threadId: string, input: SendMessageInput): Promise<SendMessageOutcome> {
    const rec = this.mustGet(threadId), text = input.text.trim()
    if (!text) throw httpErr(400, '消息不能为空')

    const resolvedAtts = (input.attachmentIds ?? []).flatMap(aid => { const s = this.deps.attachments.get(aid); return s ? [s] : [] })
    const attRefs = resolvedAtts.map(a => this.deps.attachments.toRef(a)), rawFiles = (input.files ?? []).map(f => f.trim()).filter(Boolean)
    const mediaRefs = resolveMediaRefsInTurn({ files: rawFiles, text, mediaStore: this.deps.getMediaStore?.(), refKey: `thread:${threadId}` })
    const files = [...mediaRefs.cleanFiles, ...mediaRefs.resolvedRefs.map(r => `@media:${r.artifact.id}`)]
    const effectiveText = mediaRefs.promptHint ? `${mediaRefs.promptHint}\n\n${text}` : text
    const requested: ThreadDeliveryMode = input.delivery ?? 'auto', origin: ThreadTurnOrigin = input.origin ?? 'boss'
    const driver = this.getOrCreateDriver(rec), busy = driver.isBusy() || rec.status === 'running' || rec.status === 'waiting_approval'

    if (busy) {
      if (requested === 'interrupt') {
        if (this.prepares.abort(threadId)) this.activeRunTokens.delete(threadId)
        if (cancelThreadWorkspaceSlot(this.deps.slots, threadId)) this.activeRunTokens.delete(threadId)
        await driver.abort()
        const prev = this.activeRunPromises.get(threadId)
        await this.waitWithCap(prev)
        if (prev ? this.activeRunPromises.get(threadId) === prev : driver.isBusy()) {
          this.emitUpdated({ ...(this.get(threadId) ?? rec), queueHeld: true, lastError: '上轮进程尚未确认退出 (outcome unknown)，已挂起队列防止并发重入' })
          throw httpErr(409, '上轮进程尚未确认退出 (outcome unknown)，已阻断并发新回合')
        }
      } else {
        if ((requested === 'steer' || requested === 'auto') && driver.canSteer && driver.steer && await driver.steer(text)) {
          const item = this.appendAndEmit(threadId, { id: `u-${randomUUID().slice(0, 10)}`, kind: 'user_message', createdAt: this.now().toISOString(), text, origin, delivery: 'steer', ...(files.length ? { files } : {}), ...(attRefs.length ? { attachments: attRefs } : {}) })
          return { ok: true, threadId, appliedDelivery: 'steer', item }
        }
        const queued: QueuedThreadMessage = { id: `q-${randomUUID().slice(0, 8)}`, text, origin, ...(files.length ? { files } : {}), ...(attRefs.length ? { attachments: attRefs } : {}), createdAt: this.now().toISOString() }
        this.emitUpdated({ ...rec, queueHeld: false, queuedMessages: [...(rec.queuedMessages ?? []), queued] })
        const note = (requested === 'steer' || requested === 'auto') ? `${rec.harness} 当前无法回合中实时插队，已自动排入下轮队列` : undefined
        return { ok: true, threadId, appliedDelivery: 'queue', queued, ...(note ? { note } : {}) }
      }
    }

    const latestRec = this.get(threadId) ?? rec
    const userItem = this.appendAndEmit(threadId, {
      id: `u-${randomUUID().slice(0, 10)}`, kind: 'user_message', createdAt: this.now().toISOString(),
      text, origin, delivery: requested === 'interrupt' ? 'interrupt' : 'direct',
      ...(files.length ? { files } : {}), ...(attRefs.length ? { attachments: attRefs } : {}),
    })
    const nextTitle = !latestRec.race && !latestRec.swarm && (latestRec.title.includes(' · ') || latestRec.title === '新对话') && this.threadStore.listItems(threadId, { limit: 3 }).rows.length <= 1
      ? text.replace(/\s+/g, ' ').slice(0, 48) : latestRec.title
    const prep = this.deps.onPrepareTurn ? this.deps.onPrepareTurn(latestRec, effectiveText, origin) : { rec: latestRec, prompt: effectiveText }
    const runningRec = this.emitUpdated({ ...prep.rec, title: nextTitle, status: 'running', blockedPrereq: undefined, lastError: undefined, queueHeld: false })
    const runToken = Symbol(threadId); this.activeRunTokens.set(threadId, runToken)
    let runPromise!: Promise<void>
    runPromise = (async () => {
      let shouldDrain = false
      let slotRelease = () => {}
      try {
        const prepRes = await this.prepares.waitIfPending(threadId)
        if (this.closed || this.activeRunTokens.get(threadId) !== runToken) {
          if (!this.closed && this.get(threadId)?.activeRebase) this.deps.onTurnEnded?.(this.get(threadId)!, { turnId: `trn-${randomUUID().slice(0, 10)}`, origin, prompt: prep.prompt, assistantText: '', toolSummaries: [], aborted: true, endedAt: this.now().toISOString() })
          return
        }
        if (prepRes && !prepRes.ok) {
          const errMsg = prepRes.error ?? 'workspace.prepare 执行失败'
          this.appendAndEmit(threadId, { id: `e-${randomUUID().slice(0, 10)}`, kind: 'error', createdAt: this.now().toISOString(), message: errMsg })
          this.deps.onTurnEnded?.(this.emitUpdated({ ...(this.get(threadId) ?? runningRec), status: 'error', lastError: errMsg }), { turnId: `trn-${randomUUID().slice(0, 10)}`, origin, prompt: prep.prompt, assistantText: '', toolSummaries: [], error: errMsg, endedAt: this.now().toISOString() })
          return
        }
        const slot = tryAcquireOrQueueThreadSlot({ slots: this.deps.slots, rec: this.get(threadId) ?? runningRec, getSettings: this.deps.getSettings, isCancelled: () => this.closed || this.activeRunTokens.get(threadId) !== runToken })
        slotRelease = slot.release
        const slotAcquired = slot.waitPromise ? await slot.waitPromise : slot.acquired
        if (!slotAcquired || this.closed || this.activeRunTokens.get(threadId) !== runToken) {
          if (!this.closed && this.get(threadId)?.activeRebase) this.deps.onTurnEnded?.(this.get(threadId)!, { turnId: `trn-${randomUUID().slice(0, 10)}`, origin, prompt: prep.prompt, assistantText: '', toolSummaries: [], aborted: true, endedAt: this.now().toISOString() })
          return
        }
        await executeDirectTurn({ rec: runningRec, driver, input: { prompt: prep.prompt, files: mediaRefs.cleanFiles, attachments: resolvedAtts }, origin, threadStore: this.threadStore, bus: this.deps.bus, appender: this.deps.appender, now: this.now, isClosed: () => this.closed, isCurrentTurn: () => this.activeRunTokens.get(threadId) === runToken, getThread: id => this.get(id), emitUpdated: r => this.emitUpdated(r), appendAndEmit: (tid, it) => this.appendAndEmit(tid, it), onTurnEnded: this.deps.onTurnEnded, onDrainNext: () => { shouldDrain = true } })
      } finally {
        slotRelease()
        if (this.activeRunPromises.get(threadId) === runPromise) this.activeRunPromises.delete(threadId)
        if (this.activeRunTokens.get(threadId) === runToken) this.activeRunTokens.delete(threadId)
        if (shouldDrain && !this.closed) void this.drainNextQueued(threadId)
      }
    })()
    this.activeRunPromises.set(threadId, runPromise)
    return { ok: true, threadId, appliedDelivery: requested === 'interrupt' ? 'interrupt' : 'direct', item: userItem }
  }

  private async drainNextQueued(threadId: string): Promise<void> {
    const cur = this.get(threadId)
    if (!cur || cur.queueHeld || cur.activeRebase || !cur.queuedMessages?.length) return
    const [next, ...rest] = cur.queuedMessages
    this.emitUpdated({ ...cur, queuedMessages: rest })
    await this.sendMessage(threadId, { text: next!.text, delivery: 'auto', origin: next!.origin, files: next!.files, attachmentIds: next!.attachments?.map(a => a.id) })
  }

  async abort(threadId: string): Promise<boolean> {
    const cur = this.mustGet(threadId), entry = this.drivers.get(threadId), prev = this.activeRunPromises.get(threadId)
    const abortedPrepare = this.prepares.abort(threadId); if (abortedPrepare) this.activeRunTokens.delete(threadId)
    const cancelledSlot = cancelThreadWorkspaceSlot(this.deps.slots, threadId); if (cancelledSlot) this.activeRunTokens.delete(threadId)
    const stopped = (entry ? await entry.driver.abort() : false) || abortedPrepare || cancelledSlot
    await this.waitWithCap(prev)
    const wedged = prev ? this.activeRunPromises.get(threadId) === prev : Boolean(entry?.driver.isBusy())
    const patched = this.deps.onAbortThread?.(this.get(threadId)!)
    if (stopped || cur.status === 'running' || cur.status === 'waiting_approval' || patched) {
      const base = patched ?? this.get(threadId)!
      this.emitUpdated({ ...base, status: 'idle', queueHeld: wedged || Boolean(base.queuedMessages?.length), ...(wedged ? { lastError: '停止请求超时，底层子进程终态未确认 (outcome unknown)' } : {}) })
      return true
    }
    return false
  }

  async promoteQueued(threadId: string, queueId: string): Promise<SendMessageOutcome> {
    const cur = this.mustGet(threadId), list = cur.queuedMessages ?? [], target = list.find(q => q.id === queueId)
    if (!target) throw httpErr(404, `未找到排队消息: ${queueId}`)
    this.emitUpdated({ ...cur, queueHeld: false, queuedMessages: list.filter(q => q.id !== queueId) })
    try {
      return await this.sendMessage(threadId, { text: target.text, delivery: 'interrupt', origin: target.origin, files: target.files, attachmentIds: target.attachments?.map(a => a.id) })
    } catch (err) {
      const latest = this.get(threadId)
      if (latest && !(latest.queuedMessages ?? []).some(q => q.id === queueId)) {
        this.emitUpdated({ ...latest, queueHeld: true, queuedMessages: [target, ...(latest.queuedMessages ?? [])] })
      }
      throw err
    }
  }

  removeQueued(threadId: string, queueId: string): ThreadRecord {
    const cur = this.mustGet(threadId), rest = (cur.queuedMessages ?? []).filter(q => q.id !== queueId)
    return this.emitUpdated({ ...cur, queuedMessages: rest, queueHeld: rest.length > 0 ? cur.queueHeld : false })
  }

  async compactThread(threadId: string): Promise<{ readonly ok: boolean; readonly summary?: string; readonly error?: string }> {
    const cur = this.mustGet(threadId), entry = this.drivers.get(threadId)
    if (entry?.driver.isBusy() || cur.status === 'running') throw httpErr(409, '工位正在运行中，请先停止再压缩上下文')
    if (!entry?.driver.compact) return { ok: false, error: `${cur.harness} 驱动尚未连接或不支持原生上下文压缩` }
    return entry.driver.compact()
  }

  async handoff(threadId: string, targetHarness: WorkerHarnessId, note?: string): Promise<ThreadRecord> {
    const cur = this.mustGet(threadId)
    if (cur.status === 'running') throw httpErr(409, '请先停止当前回复再切换执行器交接')
    const fromHarness = cur.harness, cross = targetHarness !== fromHarness; await this.releaseDriver(threadId)
    const { rows } = this.threadStore.listItems(threadId, { limit: 60 })
    const { summary, prompt, pack } = await buildStructuredHandoffPack({ thread: cur, rows, note })
    this.appendAndEmit(threadId, { id: `ho-${randomUUID().slice(0, 8)}`, kind: 'handoff', createdAt: this.now().toISOString(), fromHarness, toHarness: targetHarness, summary, handoffPack: pack })
    const updated = this.emitUpdated({ ...cur, ...(cross ? { provider: undefined, model: undefined, profileId: undefined } : {}), harness: targetHarness, canSteer: targetHarness === 'pi' || targetHarness === 'codex', externalSessionId: undefined, sessionFile: undefined })
    if (prompt) await this.sendMessage(threadId, { text: prompt, delivery: 'auto', origin: 'handoff' })
    return this.get(threadId) ?? updated
  }

  private async releaseDriver(threadId: string): Promise<void> {
    const entry = this.drivers.get(threadId); if (!entry) return
    this.drivers.delete(threadId); await entry.driver.dispose().catch(() => undefined)
  }

  private async evictIdleDrivers(): Promise<void> {
    const cutoff = Date.now() - IDLE_DRIVER_TTL_MS
    for (const [id, entry] of this.drivers) {
      if (!entry.driver.isBusy() && entry.lastActiveMs < cutoff) { this.drivers.delete(id); await entry.driver.dispose().catch(() => undefined) }
    }
  }

  async close(): Promise<void> {
    this.closed = true; clearInterval(this.idleTimer); this.prepares.abortAll()
    const all = [...this.drivers.values()], runs = [...this.activeRunPromises.values()]
    this.drivers.clear(); await Promise.allSettled(all.map(e => e.driver.dispose()))
    if (runs.length) await this.waitWithCap(Promise.allSettled(runs).then(() => undefined), 1500)
  }
}
