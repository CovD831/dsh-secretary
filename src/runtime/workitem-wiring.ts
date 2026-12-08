/** WorkItem 事件总线同步、静默回合边界上下文同步与持久 owedBriefing 存储接线。 */
import type { BriefingMode } from '../policy.ts'
import type { StateStore } from '../storage/state-store.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingManager, RulingRecord } from './rulings.ts'
import type { TaskBriefingScheduler } from './task-briefing.ts'
import type { TaskRecord } from './worker-guard.ts'
import type { WorkItemManager } from './work-items.ts'

const KV_OWED_BRIEFINGS = 'v3-owed-briefings'
const KV_PENDING_CONTEXT = 'v3-pending-task-context'
const MAX_PENDING_CONTEXT = 12
const MAX_DIGEST_SUMMARY = 600

export function createOwedBriefingStore(store: StateStore): {
  readonly load: () => string[]
  readonly save: (ids: readonly string[]) => void
} {
  return {
    load: () => store.getRaw<string[]>(KV_OWED_BRIEFINGS) ?? [],
    save: ids => store.setRaw(KV_OWED_BRIEFINGS, [...ids]),
  }
}

export function enqueuePendingTaskContext(store: StateStore, taskId: string): void {
  const cur = (store.getRaw<string[]>(KV_PENDING_CONTEXT) ?? []).filter(id => id !== taskId)
  cur.push(taskId)
  store.setRaw(KV_PENDING_CONTEXT, cur.slice(-MAX_PENDING_CONTEXT))
}

export function removePendingTaskContext(store: StateStore, taskId: string): void {
  const cur = store.getRaw<string[]>(KV_PENDING_CONTEXT) ?? []
  if (cur.includes(taskId)) store.setRaw(KV_PENDING_CONTEXT, cur.filter(id => id !== taskId))
}

export function clearPendingTaskContext(store: StateStore): void {
  store.setRaw(KV_PENDING_CONTEXT, [])
}

/** 在老板下一轮发言边界静默消费已完工后台任务摘要并注入秘书上下文（零打断、不主动刷屏）。 */
export function consumePendingTaskContextPrompt(
  store: StateStore,
  tasks: { get(id: string): TaskRecord | undefined },
): string {
  const ids = store.getRaw<string[]>(KV_PENDING_CONTEXT) ?? []
  if (ids.length === 0) return ''
  store.setRaw(KV_PENDING_CONTEXT, [])
  const lines: string[] = []
  for (const id of ids) {
    const rec = tasks.get(id)
    if (!rec || (rec.status !== 'completed' && rec.status !== 'failed')) continue
    const modeTag = rec.mode === 'readonly' ? '只读' : '编码'
    const stTag = rec.status === 'completed' ? '已完成' : '失败'
    const files = rec.delivery?.changedFiles?.length ? ` · 改动: ${rec.delivery.changedFiles.join(', ')}` : ''
    const raw = (rec.status === 'failed' ? (rec.error || rec.delivery?.summary || '') : (rec.delivery?.summary || '')).trim()
    const summary = raw.length > MAX_DIGEST_SUMMARY ? `${raw.slice(0, MAX_DIGEST_SUMMARY)}…` : raw
    lines.push(`- [${modeTag}·${stTag}] ${rec.title} (${rec.id})${files}${summary ? `：${summary}` : ''}`)
  }
  if (lines.length === 0) return ''
  return `[后台刚完成任务（系统已静默同步结果并向老板发送精简回执卡片；无需主动长篇复述，仅当老板问起或与本轮直接相关时自然引用）]\n${lines.join('\n')}`
}

export interface HostEventWiringDeps {
  readonly bus: RuntimeEventBus
  readonly tasks: { list(): TaskRecord[] }
  readonly rulings: Pick<RulingManager, 'list'>
  readonly workItems: WorkItemManager
  readonly briefing: TaskBriefingScheduler
  readonly getBriefingMode?: () => BriefingMode
  readonly onReceiptContext?: (taskId: string) => void
  readonly appendFeed: (entry: {
    readonly id: string
    readonly at: string
    readonly role: 'boss' | 'secretary' | 'system'
    readonly kind: 'message' | 'delivery' | 'ruling' | 'memory'
    readonly text: string
    readonly taskId?: string
    readonly meta?: Record<string, unknown>
  }) => unknown
}

const SYNC_EVENTS = new Set([
  'task.started',
  'task.updated',
  'task.completed',
  'task.failed',
  'task.cancelled',
  'ruling.queued',
  'ruling.decided',
  'ruling.cancelled',
])

export function attachHostEventWiring(deps: HostEventWiringDeps): () => void {
  return deps.bus.subscribe(ev => {
    if (ev.type === 'task.started') {
      const rec = ev.data as TaskRecord
      deps.briefing.trackTask(rec.id)
      const isWt = rec.editMode === 'worktree'
      const linked = rec.workItemId ? deps.workItems.linkTask(rec.workItemId, rec.id, isWt) : undefined
      if (!linked && rec.mode === 'coding' && !deps.workItems.findByTask(rec.id)) {
        const wi = deps.workItems.create({
          title: rec.title,
          ...(rec.workspaceId ? { workspaceId: rec.workspaceId } : {}),
          taskId: rec.id,
        })
        if (isWt) deps.workItems.linkTask(wi.id, rec.id, true)
      }
    } else if (ev.type === 'ruling.queued') {
      const ruling = ev.data as RulingRecord
      deps.briefing.trackRuling(ruling.id)
      if (ruling.taskId) {
        const wi = deps.workItems.findByTask(ruling.taskId)
        if (wi) deps.workItems.linkRuling(wi.id, ruling.id)
      }
    } else if (ev.type === 'ruling.decided') {
      deps.briefing.onRulingDecided(ev.data as RulingRecord)
    } else if (ev.type === 'task.completed' || ev.type === 'task.failed') {
      const rec = ev.data as TaskRecord
      const mode = deps.getBriefingMode?.() ?? 'receipt'
      if (mode === 'receipt' || rec.mode === 'coding') {
        const label = ev.type === 'task.completed' ? (rec.mode === 'readonly' ? '完成' : '交付') : '失败'
        const text = ev.type === 'task.completed'
          ? `【${label}】${rec.title || rec.id}：${rec.delivery?.summary ?? '已完成'}${rec.delivery?.changedFiles?.length ? `（改动 ${rec.delivery.changedFiles.length} 个文件）` : ''}`
          : `【失败】${rec.title || rec.id}：${rec.error ?? '未知错误'}`
        deps.appendFeed({
          id: `deliv-${rec.id}-${ev.seq}`,
          at: ev.at,
          role: 'system',
          kind: 'delivery',
          text,
          taskId: rec.id,
          meta: rec as unknown as Record<string, unknown>,
        })
      }
      if (mode === 'auto') deps.briefing.onTaskFinished(rec)
      else deps.onReceiptContext?.(rec.id)
    }

    if (SYNC_EVENTS.has(ev.type)) {
      deps.workItems.syncFromState(deps.tasks.list(), deps.rulings.list())
    }
  })
}
