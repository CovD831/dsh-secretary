/** 后台任务批次聚合简报、老板拍板跟进唤醒与抢占无痕回滚调度器。 */
import { randomUUID } from 'node:crypto'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import {
  buildRulingFollowupPrompt, buildTaskBriefingPrompt, promptSessionStreaming, toSourceTasks,
} from './briefing-prompts.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingRecord } from './rulings.ts'
import type { TaskRecord } from './worker-guard.ts'

export {
  buildRulingFollowupPrompt, buildTaskBriefingPrompt, detectHallucinatedDispatch, promptSessionStreaming, SECRETARY_SYSTEM, toSourceTasks,
  type BriefingSourceTask,
} from './briefing-prompts.ts'

export interface BriefingRunnerDeps {
  readonly bus: RuntimeEventBus
  readonly now: () => Date
  readonly hasSecretaryModel: () => boolean
  readonly ensureSession: () => Promise<AgentSession>
  readonly getLeafId: () => string | null
  readonly rollbackPreempted: (prevLeafId: string | null) => Promise<void>
  readonly abortSession: () => Promise<void>
  readonly appendFeed: (entry: {
    readonly id: string
    readonly at: string
    readonly role: 'boss' | 'secretary' | 'system'
    readonly kind: 'message' | 'delivery' | 'ruling' | 'memory'
    readonly text: string
    readonly meta?: Record<string, unknown>
  }) => unknown
  readonly isClosed: () => boolean
}

/** 负责后台任务简报与老板拍板唤醒执行、被老板消息抢占时的无痕回滚及模型不可用兜底。 */
export class BriefingExecutor {
  private inFlight = false
  private preempted = false
  private activePromise?: Promise<void>

  constructor(private readonly deps: BriefingRunnerDeps) {}

  isInFlight(): boolean { return this.inFlight }

  async preempt(): Promise<void> {
    if (!this.inFlight) return
    this.preempted = true
    await this.deps.abortSession().catch(() => undefined)
    await this.activePromise?.catch(() => undefined)
  }

  private async runInternal(
    promptText: string,
    onDone: (reply: string, attemptId: string) => void,
    onError: (reason: string) => void,
  ): Promise<'done' | 'preempted' | 'skipped'> {
    if (this.deps.isClosed()) return 'skipped'
    if (!this.deps.hasSecretaryModel()) { onError('未配置秘书模型'); return 'skipped' }
    let outcome: 'done' | 'preempted' | 'skipped' = 'done'
    this.inFlight = true
    this.preempted = false
    const attemptId = `brf-${randomUUID().slice(0, 8)}`
    let prevLeafId: string | null = null
    const task = (async () => {
      try {
        const session = await this.deps.ensureSession()
        prevLeafId = this.deps.getLeafId()
        if (this.preempted || this.deps.isClosed()) { outcome = 'preempted'; return }
        this.deps.bus.emit('chat.started', { attemptId, source: 'briefing' })
        const reply = await promptSessionStreaming(session, promptText, this.deps.bus, attemptId, 'briefing', () => this.preempted || this.deps.isClosed())
        if (this.preempted || this.deps.isClosed()) {
          this.deps.bus.emit('chat.aborted', { attemptId, source: 'briefing' })
          await this.deps.rollbackPreempted(prevLeafId).catch(() => undefined)
          outcome = 'preempted'
          return
        }
        onDone(reply, attemptId)
      } catch (err) {
        this.deps.bus.emit('chat.aborted', { attemptId, source: 'briefing' })
        if (this.preempted || this.deps.isClosed()) {
          await this.deps.rollbackPreempted(prevLeafId).catch(() => undefined)
          outcome = 'preempted'
          return
        }
        onError(err instanceof Error ? err.message : String(err))
        outcome = 'skipped'
      } finally {
        this.inFlight = false; this.preempted = false; this.activePromise = undefined
      }
    })()
    this.activePromise = task
    await task
    return outcome
  }

  run(records: readonly TaskRecord[]): Promise<'done' | 'preempted' | 'skipped'> {
    if (records.length === 0) return Promise.resolve('skipped')
    return this.runInternal(
      buildTaskBriefingPrompt(records),
      (reply, attemptId) => {
        const text = reply.trim() || `后台任务已完成（${records.map(r => r.title).join('、')}），详情见原始任务。`
        this.deps.appendFeed({
          id: `brf-${randomUUID().slice(0, 10)}`, at: this.deps.now().toISOString(), role: 'secretary', kind: 'message', text,
          meta: { attemptId, briefing: true, sourceTasks: toSourceTasks(records) },
        })
      },
      reason => this.appendFallback(records, reason),
    )
  }

  runRulingFollowup(ruling: RulingRecord): Promise<'done' | 'preempted' | 'skipped'> {
    return this.runInternal(
      buildRulingFollowupPrompt(ruling),
      (reply, attemptId) => {
        const text = reply.trim()
        if (!text) return
        this.deps.appendFeed({
          id: `rlf-${randomUUID().slice(0, 10)}`, at: this.deps.now().toISOString(), role: 'secretary', kind: 'message', text,
          meta: { attemptId, rulingFollowup: true, rulingId: ruling.id },
        })
      },
      () => undefined,
    )
  }

  private appendFallback(records: readonly TaskRecord[], reason: string): void {
    const ro = records.filter(r => r.mode === 'readonly')
    if (ro.length === 0) return
    const titles = ro.map(r => `${r.title}(${r.status === 'failed' ? '失败' : '完成'})`).join('、')
    this.deps.appendFeed({
      id: `brf-fb-${randomUUID().slice(0, 8)}`, at: this.deps.now().toISOString(), role: 'system', kind: 'message',
      text: `后台只读任务已结束：${titles}（自动简报跳过：${reason}，点击下方查看原文）`,
      meta: { briefing: true, fallback: true, sourceTasks: toSourceTasks(ro) },
    })
  }
}

export interface TaskBriefingSchedulerOptions {
  readonly getTask: (id: string) => TaskRecord | undefined
  readonly isBossChatBusy: () => boolean
  readonly runBriefing: (records: readonly TaskRecord[]) => Promise<'done' | 'preempted' | 'skipped'>
  readonly runRulingFollowup?: (ruling: RulingRecord) => Promise<'done' | 'preempted' | 'skipped'>
  readonly debounceMs?: number
  readonly batchWaitMaxMs?: number
  readonly owedStore?: { readonly load: () => string[]; readonly save: (ids: readonly string[]) => void }
}

const ACTIVE_STATUSES = new Set<TaskRecord['status']>(['queued', 'running', 'waiting_approval'])

export class TaskBriefingScheduler {
  private readonly taskToBatch = new Map<string, string>()
  private readonly batchTasks = new Map<string, Set<string>>()
  private readonly taskEpoch = new Map<string, number>()
  private readonly rulingEpoch = new Map<string, number>()
  private readonly pending = new Map<string, TaskRecord>()
  private readonly pendingRulings: RulingRecord[] = []
  private readonly owedIds = new Set<string>()
  private readonly debounceMs: number
  private readonly batchWaitMaxMs: number
  private debounceTimer?: ReturnType<typeof setTimeout>
  private batchMaxTimer?: ReturnType<typeof setTimeout>
  private sessionEpoch = 0
  private draining = false
  private closed = false

  constructor(private readonly opts: TaskBriefingSchedulerOptions) {
    this.debounceMs = opts.debounceMs ?? 80
    this.batchWaitMaxMs = opts.batchWaitMaxMs ?? 15_000
    if (opts.owedStore) for (const id of opts.owedStore.load()) this.owedIds.add(id)
  }

  trackTask(taskId: string): void { this.taskEpoch.set(taskId, this.sessionEpoch) }
  trackRuling(rulingId: string): void { this.rulingEpoch.set(rulingId, this.sessionEpoch) }

  /** 会话重置时推进纪元并清空待发简报与裁决跟进队列，防止旧会话任务串单污染新上下文。 */
  resetSessionEpoch(): void {
    this.sessionEpoch += 1
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = undefined }
    if (this.batchMaxTimer) { clearTimeout(this.batchMaxTimer); this.batchMaxTimer = undefined }
    this.pending.clear(); this.pendingRulings.length = 0; this.taskToBatch.clear(); this.batchTasks.clear()
    this.owedIds.clear(); this.opts.owedStore?.save([])
  }

  registerBatchTask(batchId: string, taskId: string): void {
    this.taskEpoch.set(taskId, this.sessionEpoch)
    this.taskToBatch.set(taskId, batchId)
    const set = this.batchTasks.get(batchId) ?? new Set<string>()
    set.add(taskId)
    this.batchTasks.set(batchId, set)
  }

  onTaskFinished(record: TaskRecord): void {
    if (this.closed || (record.status !== 'completed' && record.status !== 'failed')) return
    const ep = this.taskEpoch.get(record.id)
    if (ep !== undefined && ep !== this.sessionEpoch) { this.taskEpoch.delete(record.id); return }
    this.pending.set(record.id, record)
    if (this.opts.owedStore) { this.owedIds.add(record.id); this.opts.owedStore.save([...this.owedIds]) }
    if (this.hasActiveBatchSiblings(record.id)) {
      if (!this.batchMaxTimer) {
        this.batchMaxTimer = setTimeout(() => { this.batchMaxTimer = undefined; void this.drain(true) }, this.batchWaitMaxMs)
        this.batchMaxTimer.unref()
      }
      return
    }
    this.scheduleDrain()
  }

  onRulingDecided(ruling: RulingRecord): void {
    if (this.closed || ruling.kind !== 'secretary_ask' || !this.opts.runRulingFollowup) return
    const ep = this.rulingEpoch.get(ruling.id)
    if (ep !== undefined && ep !== this.sessionEpoch) { this.rulingEpoch.delete(ruling.id); return }
    if (!this.pendingRulings.some(r => r.id === ruling.id)) this.pendingRulings.push(ruling)
    this.scheduleDrain()
  }

  onBossTurnFinished(): void {
    if (this.closed || (this.pending.size === 0 && this.pendingRulings.length === 0)) return
    this.scheduleDrain()
  }

  restoreOwed(): number {
    if (this.closed || !this.opts.owedStore) return 0
    const ids = this.opts.owedStore.load()
    let restored = 0
    this.owedIds.clear()
    for (const id of ids) {
      const rec = this.opts.getTask(id)
      if (!rec || (rec.status !== 'completed' && rec.status !== 'failed')) continue
      this.owedIds.add(id)
      if (!this.pending.has(id)) { this.pending.set(id, rec); restored += 1 }
    }
    if (this.owedIds.size !== ids.length) this.opts.owedStore.save([...this.owedIds])
    if (restored > 0) this.scheduleDrain()
    return restored
  }

  requeue(records: readonly TaskRecord[]): void {
    if (this.closed) return
    const merged = new Map<string, TaskRecord>()
    for (const r of records) merged.set(r.id, r)
    for (const [k, v] of this.pending) merged.set(k, v)
    this.pending.clear()
    for (const [k, v] of merged) this.pending.set(k, v)
  }

  private hasActiveBatchSiblings(taskId: string): boolean {
    const batchId = this.taskToBatch.get(taskId)
    if (!batchId) return false
    const siblings = this.batchTasks.get(batchId)
    if (!siblings || siblings.size <= 1) return false
    for (const sid of siblings) {
      if (sid === taskId || this.pending.has(sid)) continue
      const st = this.opts.getTask(sid)?.status
      if (st && ACTIVE_STATUSES.has(st)) return true
    }
    return false
  }

  private scheduleDrain(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => { this.debounceTimer = undefined; void this.drain(false) }, this.debounceMs)
    this.debounceTimer.unref()
  }

  private async drain(force: boolean): Promise<void> {
    if (this.closed || this.draining || this.opts.isBossChatBusy()) return
    if (this.pendingRulings.length > 0 && this.opts.runRulingFollowup) {
      const nextRuling = this.pendingRulings.shift()!
      const ep = this.sessionEpoch
      this.draining = true
      try {
        const outcome = await this.opts.runRulingFollowup(nextRuling)
        if (outcome === 'preempted' && ep === this.sessionEpoch) this.pendingRulings.unshift(nextRuling)
      } finally {
        this.draining = false
        if (!this.closed && (this.pendingRulings.length > 0 || this.pending.size > 0) && !this.opts.isBossChatBusy()) this.scheduleDrain()
      }
      return
    }
    if (this.pending.size === 0) return
    const ready: TaskRecord[] = []
    for (const rec of this.pending.values()) {
      if (force || !this.hasActiveBatchSiblings(rec.id)) ready.push(rec)
    }
    if (ready.length === 0) return
    for (const rec of ready) {
      this.pending.delete(rec.id)
      const bId = this.taskToBatch.get(rec.id)
      this.taskToBatch.delete(rec.id)
      if (bId) {
        const set = this.batchTasks.get(bId)
        set?.delete(rec.id)
        if (set && set.size === 0) this.batchTasks.delete(bId)
      }
    }
    if (this.batchMaxTimer && this.pending.size === 0) { clearTimeout(this.batchMaxTimer); this.batchMaxTimer = undefined }
    const ep = this.sessionEpoch
    this.draining = true
    try {
      const outcome = await this.opts.runBriefing(ready)
      if (outcome === 'preempted') {
        if (ep === this.sessionEpoch) this.requeue(ready)
      } else if (this.opts.owedStore) {
        for (const rec of ready) this.owedIds.delete(rec.id)
        this.opts.owedStore.save([...this.owedIds])
      }
    } finally {
      this.draining = false
      if (!this.closed && (this.pending.size > 0 || this.pendingRulings.length > 0) && !this.opts.isBossChatBusy()) this.scheduleDrain()
    }
  }

  dispose(): void {
    this.closed = true
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = undefined }
    if (this.batchMaxTimer) { clearTimeout(this.batchMaxTimer); this.batchMaxTimer = undefined }
    this.pending.clear(); this.pendingRulings.length = 0; this.taskToBatch.clear(); this.batchTasks.clear()
  }
}
