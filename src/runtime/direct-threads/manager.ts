/** 直连工位线程总控：统一多 Harness 长会话、Worktree 隔离、Queue/Steer/Interrupt 状态机、历史接管与空闲回收。 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { InlineExtension, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { PreToolGuardPolicy } from '../../modules/flywheel.ts'
import type { CapabilityId, Settings } from '../../policy.ts'
import type { SpineAppender } from '../../spine/types.ts'
import type { StateStore } from '../../storage/state-store.ts'
import { ThreadStore } from '../../storage/thread-store.ts'
import { resolveWorkspaceForText, type WorkspaceDef } from '../../workspaces/index.ts'
import type { WorkerHarnessId } from '../cli-adapters/types.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import { resolveAgentProfile } from '../profiles.ts'
import type { ProviderManager } from '../providers.ts'
import type { RulingManager } from '../rulings.ts'
import { listImportableSessions, readImportableSessionTimeline, type ImportableSessionEntry } from '../session-discovery.ts'
import type { ToolRiskOracle } from '../worker-guard.ts'
import type { AttachmentStore } from '../workspace-files.ts'
import { buildStructuredHandoffPack } from './handoff-pack.ts'
import { provisionThreadWorktree, ThreadPrepareCoordinator } from './provision-helper.ts'
import { createDirectSessionDriver, executeDirectTurn } from './turn-executor.ts'
import type {
  CreateThreadInput, DirectSessionDriver, DirectTurnOutcome, QueuedThreadMessage, SendMessageInput, SendMessageOutcome,
  ThreadDeliveryMode, ThreadEditMode, ThreadRecord, ThreadSupervisorReport, ThreadTimelineItem, ThreadTurnOrigin,
} from './types.ts'
export type { CreateThreadInput, SendMessageInput, SendMessageOutcome } from './types.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const IDLE_DRIVER_TTL_MS = 15 * 60_000

export interface DirectThreadManagerDeps {
  readonly stateDir: string; readonly sessionsDir: string; readonly store: StateStore
  readonly appender: SpineAppender; readonly bus: RuntimeEventBus; readonly providers: ProviderManager
  readonly rulings: RulingManager; readonly attachments: AttachmentStore; readonly getSettings: () => Settings
  readonly getExtraExtensions?: (ctx: { readonly mode: 'coding'; readonly taskId: string; readonly workDir: string }) => readonly InlineExtension[]
  readonly getExtraSkillPaths?: (ctx: { readonly workDir: string; readonly mode: 'coding' }) => readonly string[]
  readonly getExtraWorkerTools?: (ctx?: { readonly taskId: string; readonly workspaceId?: string }) => readonly ToolDefinition[]; readonly getRiskOracle?: () => ToolRiskOracle | undefined
  readonly getPreToolPolicy?: () => PreToolGuardPolicy | undefined; readonly onTurnEnded?: (rec: ThreadRecord, outcome: DirectTurnOutcome) => void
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
    const settings = this.deps.getSettings()
    if (input.workspaceId && !this.resolveWorkspace(input.workspaceId)) throw httpErr(400, `找不到工作区: ${input.workspaceId}`)
    const ws = resolveWorkspaceForText(settings.workspaces, { explicitId: input.workspaceId, cwd: input.cwd, title: input.title, prompt: input.promptHint })
    const baseDir = input.cwd ?? ws?.repository
    if (!baseDir) throw httpErr(400, '未指定工作目录且尚未配置工作区')

    const id = `th-${randomUUID().slice(0, 10)}`, editMode: ThreadEditMode = input.editMode ?? ws?.editMode ?? 'in-place'
    const profile = input.profileId ? resolveAgentProfile(input.profileId, settings, { mode: 'coding', providers: this.deps.providers }) : undefined
    const harness: WorkerHarnessId = input.harness ?? profile?.harness ?? settings.harnesses?.defaults?.coding ?? 'pi'
    const provider = input.provider ?? profile?.provider, model = input.model ?? profile?.model, effort = input.effort ?? profile?.effort
    const capabilities = input.capabilities ?? (profile?.capabilities.length ? profile.capabilities : undefined)
    const strictIsolation = input.strictIsolation ?? profile?.strictIsolation
    let workDir = baseDir, branch: string | undefined

    if (editMode === 'worktree') {
      const deferPrepare = Boolean(input.deferPrepare && ws?.prepare?.trim())
      const prov = await provisionThreadWorktree({ id, stateDir: this.deps.stateDir, ws, appender: this.deps.appender, ...(deferPrepare ? { skipPrepare: true } : {}) })
      workDir = prov.workDir; branch = prov.branch
      if (deferPrepare && ws?.prepare?.trim()) this.prepares.start(id, { workDir, prepare: ws.prepare, stateDir: this.deps.stateDir })
    }

    const nowIso = this.now().toISOString()
    return this.emitUpdated({
      id, title: input.title?.trim() || (ws ? `${ws.id} · 新对话` : `新对话 · ${profile?.label ?? harness}`),
      ...(ws ? { workspaceId: ws.id, baseBranch: ws.baseBranch } : {}), harness,
      ...(input.profileId ? { profileId: input.profileId } : {}), ...(provider ? { provider } : {}),
      ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      ...(capabilities?.length ? { capabilities: [...capabilities] } : {}),
      ...(strictIsolation !== undefined ? { strictIsolation } : {}),
      editMode, workDir, ...(branch ? { branch } : {}), status: 'idle', canSteer: harness === 'pi' || harness === 'codex',
      ...(input.race ? { race: input.race } : {}), ...(input.swarm ? { swarm: input.swarm } : {}), createdAt: nowIso, updatedAt: nowIso,
    })
  }

  update(id: string, patch: {
    readonly title?: string; readonly archived?: boolean; readonly profileId?: string; readonly provider?: string
    readonly model?: string; readonly effort?: string; readonly harness?: WorkerHarnessId
    readonly capabilities?: readonly CapabilityId[]; readonly strictIsolation?: boolean
  }): ThreadRecord {
    const cur = this.mustGet(id)
    const cross = patch.harness !== undefined && patch.harness !== cur.harness
    const next: ThreadRecord = {
      ...cur,
      ...(cross ? { provider: undefined, model: undefined, profileId: undefined } : {}),
      ...(patch.title !== undefined && patch.title.trim() ? { title: patch.title.trim().slice(0, 120) } : {}),
      ...(patch.archived !== undefined ? { archivedAt: patch.archived ? this.now().toISOString() : undefined } : {}),
      ...(patch.profileId !== undefined ? { profileId: patch.profileId || undefined } : {}),
      ...(patch.provider !== undefined ? { provider: patch.provider || undefined } : {}),
      ...(patch.model !== undefined ? { model: patch.model || undefined } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort || undefined } : {}),
      ...(patch.capabilities !== undefined ? { capabilities: patch.capabilities.length ? [...patch.capabilities] : undefined } : {}),
      ...(patch.strictIsolation !== undefined ? { strictIsolation: patch.strictIsolation } : {}),
      ...(patch.harness !== undefined ? { harness: patch.harness, canSteer: patch.harness === 'pi' || patch.harness === 'codex' } : {}),
    }
    if ((patch.harness && patch.harness !== cur.harness) || (patch.provider !== undefined && patch.provider !== cur.provider) || (patch.model !== undefined && patch.model !== cur.model) || (patch.strictIsolation !== undefined && patch.strictIsolation !== cur.strictIsolation)) {
      void this.releaseDriver(id)
    }
    return this.emitUpdated(next)
  }

  async delete(id: string): Promise<boolean> {
    await this.releaseDriver(id); const ok = this.threadStore.deleteThread(id)
    if (ok) this.deps.bus.emit('thread.deleted', { id }); return ok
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
    const workDir = (entry.cwd && existsSync(entry.cwd)) ? entry.cwd : ws?.repository
    if (!workDir) throw httpErr(400, '该历史会话原目录不存在且未匹配到已配置工作区')

    const nowIso = this.now().toISOString(), id = `th-${randomUUID().slice(0, 10)}`
    const saved = this.emitUpdated({
      id, title: entry.title, ...(ws ? { workspaceId: ws.id, baseBranch: ws.baseBranch } : {}),
      harness: input.provider, ...(entry.model ? { model: entry.model } : {}),
      editMode: 'in-place', workDir, status: 'idle', canSteer: input.provider === 'codex', externalSessionId: entry.sessionId,
      importedFrom: { provider: input.provider, sessionId: entry.sessionId, importedAt: nowIso },
      createdAt: nowIso, updatedAt: nowIso,
    })
    const items = readImportableSessionTimeline(entry, 120)
    for (const item of items) this.threadStore.appendItem(id, item)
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
    const attRefs = resolvedAtts.map(a => this.deps.attachments.toRef(a)), files = (input.files ?? []).map(f => f.trim()).filter(Boolean)
    const requested: ThreadDeliveryMode = input.delivery ?? 'auto', origin: ThreadTurnOrigin = input.origin ?? 'boss'
    const driver = this.getOrCreateDriver(rec), busy = driver.isBusy() || rec.status === 'running' || rec.status === 'waiting_approval'

    if (busy) {
      if (requested === 'interrupt') {
        if (this.prepares.abort(threadId)) this.activeRunTokens.delete(threadId)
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
    const prep = this.deps.onPrepareTurn ? this.deps.onPrepareTurn(latestRec, text, origin) : { rec: latestRec, prompt: text }
    const runningRec = this.emitUpdated({ ...prep.rec, title: nextTitle, status: 'running', lastError: undefined, queueHeld: false })
    const runToken = Symbol(threadId); this.activeRunTokens.set(threadId, runToken)
    const runPromise = (async () => {
      const prepRes = await this.prepares.waitIfPending(threadId)
      if (this.closed || this.activeRunTokens.get(threadId) !== runToken) return
      if (prepRes && !prepRes.ok) {
        const errMsg = prepRes.error ?? 'workspace.prepare 执行失败'
        this.appendAndEmit(threadId, { id: `e-${randomUUID().slice(0, 10)}`, kind: 'error', createdAt: this.now().toISOString(), message: errMsg })
        this.deps.onTurnEnded?.(this.emitUpdated({ ...(this.get(threadId) ?? runningRec), status: 'error', lastError: errMsg }), { turnId: `trn-${randomUUID().slice(0, 10)}`, origin, prompt: prep.prompt, assistantText: '', toolSummaries: [], error: errMsg, endedAt: this.now().toISOString() })
        return
      }
      await executeDirectTurn({ rec: runningRec, driver, input: { prompt: prep.prompt, files, attachments: resolvedAtts }, origin, threadStore: this.threadStore, bus: this.deps.bus, appender: this.deps.appender, now: this.now, isClosed: () => this.closed, isCurrentTurn: () => this.activeRunTokens.get(threadId) === runToken, getThread: id => this.get(id), emitUpdated: r => this.emitUpdated(r), appendAndEmit: (tid, it) => this.appendAndEmit(tid, it), onTurnEnded: this.deps.onTurnEnded, onDrainNext: tid => { void this.drainNextQueued(tid) } })
    })().finally(() => { if (this.activeRunPromises.get(threadId) === runPromise) this.activeRunPromises.delete(threadId); if (this.activeRunTokens.get(threadId) === runToken) this.activeRunTokens.delete(threadId) })
    this.activeRunPromises.set(threadId, runPromise)
    return { ok: true, threadId, appliedDelivery: requested === 'interrupt' ? 'interrupt' : 'direct', item: userItem }
  }

  private async drainNextQueued(threadId: string): Promise<void> {
    const cur = this.get(threadId)
    if (!cur || cur.queueHeld || !cur.queuedMessages?.length) return
    const [next, ...rest] = cur.queuedMessages
    this.emitUpdated({ ...cur, queuedMessages: rest })
    await this.sendMessage(threadId, { text: next!.text, delivery: 'auto', origin: next!.origin, files: next!.files, attachmentIds: next!.attachments?.map(a => a.id) })
  }

  async abort(threadId: string): Promise<boolean> {
    const cur = this.mustGet(threadId), entry = this.drivers.get(threadId), prev = this.activeRunPromises.get(threadId)
    const abortedPrepare = this.prepares.abort(threadId); if (abortedPrepare) this.activeRunTokens.delete(threadId)
    const stopped = (entry ? await entry.driver.abort() : false) || abortedPrepare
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
