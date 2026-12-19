/** 后台任务简报与老板拍板跟进执行器（支持被老板新消息抢占时的无痕树回滚与模型不可用兜底）。 */
import { randomUUID } from 'node:crypto'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import {
  buildRulingFollowupPrompt, buildTaskBriefingPrompt, promptSessionStreaming, toSourceTasks,
} from './briefing-prompts.ts'
import { buildThreadBriefingPrompt, toSourceThreads } from './briefing-thread-prompts.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingRecord } from './rulings.ts'
import type { OwedThreadBriefingItem } from './task-briefing.ts'
import type { TaskRecord } from './worker-guard.ts'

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

  protected async runInternal(
    promptText: string,
    onDone: (reply: string, attemptId: string) => void,
    onError: (reason: string) => void,
    hideToolNames?: readonly string[],
  ): Promise<'done' | 'preempted' | 'skipped'> {
    if (this.deps.isClosed()) return 'skipped'
    if (!this.deps.hasSecretaryModel()) { onError('未配置秘书模型'); return 'skipped' }
    let outcome: 'done' | 'preempted' | 'skipped' = 'done'
    this.inFlight = true
    this.preempted = false
    const attemptId = `brf-${randomUUID().slice(0, 8)}`
    let prevLeafId: string | null = null
    let sessionRef: AgentSession | undefined
    let prevTools: string[] | undefined
    const task = (async () => {
      try {
        const session = await this.deps.ensureSession()
        sessionRef = session
        if (hideToolNames?.length && typeof session.getActiveToolNames === 'function' && typeof session.setActiveToolsByName === 'function') {
          prevTools = session.getActiveToolNames()
          session.setActiveToolsByName(prevTools.filter(n => !hideToolNames.includes(n)))
        }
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
        if (prevTools && sessionRef && typeof sessionRef.setActiveToolsByName === 'function') {
          try { sessionRef.setActiveToolsByName(prevTools) } catch { /* ignore */ }
        }
        this.inFlight = false
        this.preempted = false
        this.activePromise = undefined
      }
    })()
    this.activePromise = task
    await task
    return outcome
  }

  run(records: readonly TaskRecord[], foldsFeedIds?: readonly string[]): Promise<'done' | 'preempted' | 'skipped'> {
    if (records.length === 0) return Promise.resolve('skipped')
    const folds = foldsFeedIds?.filter(Boolean)
    return this.runInternal(
      buildTaskBriefingPrompt(records),
      (reply, attemptId) => {
        const text = reply.trim() || `后台任务已完成（${records.map(r => r.title).join('、')}），详情见原始任务。`
        this.deps.appendFeed({
          id: `brf-${randomUUID().slice(0, 10)}`, at: this.deps.now().toISOString(), role: 'secretary', kind: 'message', text,
          meta: {
            attemptId, briefing: true, sourceTasks: toSourceTasks(records),
            ...(folds && folds.length > 0 ? { foldsFeedIds: folds } : {}),
          },
        })
      },
      reason => this.appendFallback(records, reason),
      ['task_status'],
    )
  }

  runThreads(items: readonly OwedThreadBriefingItem[]): Promise<'done' | 'preempted' | 'skipped'> {
    if (items.length === 0) return Promise.resolve('skipped')
    return this.runInternal(
      buildThreadBriefingPrompt(items),
      (reply, attemptId) => {
        const text = reply.trim() || `子会话已完成（${items.map(i => i.title).join('、')}），详情见子会话回执。`
        this.deps.appendFeed({
          id: `brf-${randomUUID().slice(0, 10)}`, at: this.deps.now().toISOString(), role: 'secretary', kind: 'message', text,
          meta: {
            attemptId, briefing: true, sourceThreads: toSourceThreads(items),
            foldsFeedIds: items.map(i => i.deliveryFeedId),
          },
        })
      },
      reason => this.appendThreadFallback(items, reason),
      ['task_status'],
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

  private appendThreadFallback(items: readonly OwedThreadBriefingItem[], reason: string): void {
    const titles = items.map(i => `${i.title}(${i.status === 'error' ? '异常' : '完成'})`).join('、')
    this.deps.appendFeed({
      id: `brf-fb-${randomUUID().slice(0, 8)}`, at: this.deps.now().toISOString(), role: 'system', kind: 'message',
      text: `子会话已结束：${titles}（自动简报跳过：${reason}，点击回执查看详情）`,
      meta: { briefing: true, fallback: true, sourceThreads: toSourceThreads(items) },
    })
  }
}
