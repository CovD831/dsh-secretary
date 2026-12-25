/** WorkItem 事件总线同步、静默回合边界上下文同步与持久 owedBriefing 存储接线。 */
import type { BriefingMode } from '../policy.ts'
import type { StateStore } from '../storage/state-store.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingManager, RulingRecord } from './rulings.ts'
import type { OwedThreadBriefingItem, TaskBriefingScheduler } from './task-briefing.ts'
import { buildFallbackBrief } from './task-distiller.ts'
import type { TaskRecord } from './worker-guard.ts'
import type { WorkItemManager } from './work-items.ts'

const KV_OWED_BRIEFINGS = 'v3-owed-briefings'
const KV_OWED_THREAD_BRIEFINGS = 'v7.8-owed-thread-briefings'
const KV_PENDING_CONTEXT = 'v3-pending-task-context'
const MAX_PENDING_CONTEXT = 12

export function createOwedBriefingStore(store: StateStore): {
  readonly load: () => string[]
  readonly save: (ids: readonly string[]) => void
} {
  return {
    load: () => store.getRaw<string[]>(KV_OWED_BRIEFINGS) ?? [],
    save: ids => store.setRaw(KV_OWED_BRIEFINGS, [...ids]),
  }
}

export function createOwedThreadBriefingStore(store: StateStore): {
  readonly load: () => OwedThreadBriefingItem[]
  readonly save: (items: readonly OwedThreadBriefingItem[]) => void
} {
  return {
    load: () => store.getRaw<OwedThreadBriefingItem[]>(KV_OWED_THREAD_BRIEFINGS) ?? [],
    save: items => store.setRaw(KV_OWED_THREAD_BRIEFINGS, [...items]),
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

export function peekPendingTaskContext(store: StateStore): string[] {
  return store.getRaw<string[]>(KV_PENDING_CONTEXT) ?? []
}

export async function consumePendingTaskContextAsync(
  store: StateStore,
  tasks: { get(id: string): TaskRecord | undefined },
  waitForPending: (ids: readonly string[], maxWaitMs?: number) => Promise<void>,
  maxWaitMs = 2500,
): Promise<string> {
  const ids = peekPendingTaskContext(store)
  if (ids.length === 0) return ''
  await waitForPending(ids, maxWaitMs)
  return consumePendingTaskContextPrompt(store, tasks)
}

/** 在老板下一轮发言边界静默消费已完工后台任务的提炼简报并注入秘书上下文（零打断、不塞整篇原文）。 */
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
    const brief = rec.status === 'completed'
      ? (rec.delivery?.brief?.trim() || buildFallbackBrief(rec))
      : buildFallbackBrief(rec)
    lines.push(`- [${modeTag}·${stTag}] ${rec.title} (${rec.id})${files}\n${brief}`)
  }
  if (lines.length === 0) return ''
  return `[后台刚完成任务（提炼简报已同步至右侧汇报台；无需主动复述，仅当老板问起或与本轮直接相关时自然引用；如需完整原始表格或代码细节，请调 task_status(taskId) 查底稿）]\n${lines.join('\n\n')}`
}

export interface WatchSyncSource {
  list(opts?: { readonly includeClosed?: boolean }): readonly {
    readonly id: string; readonly status: string; readonly workItemId?: string
    readonly title?: string; readonly lastObservation?: string; readonly lastTriggeredAt?: string
  }[]
  closeByWorkItem(workItemId: string, action?: 'done' | 'cancel'): number
}

export interface HostEventWiringDeps {
  readonly bus: RuntimeEventBus
  readonly tasks: { list(): TaskRecord[] }
  readonly rulings: Pick<RulingManager, 'list'>
  readonly workItems: WorkItemManager
  readonly getWatches?: () => WatchSyncSource | undefined
  readonly briefing: TaskBriefingScheduler
  readonly getBriefingMode?: () => BriefingMode
  readonly onTaskDistill?: (task: TaskRecord) => void
  readonly onTaskDream?: (task: TaskRecord) => void
  readonly onReceiptContext?: (taskId: string) => void
  readonly isInlineDelivered?: (taskId: string) => boolean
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
  'watch.updated',
])

function resolveRootTaskId(taskId: string, tasks: readonly TaskRecord[]): string {
  const byId = new Map(tasks.map(t => [t.id, t]))
  let cur = taskId
  for (let i = 0; i < 5; i++) {
    const parent = byId.get(cur)?.parentTaskId
    if (!parent) break
    cur = parent
  }
  return cur
}

export function attachHostEventWiring(deps: HostEventWiringDeps): () => void {
  return deps.bus.subscribe(ev => {
    if (ev.type === 'task.started') {
      const rec = ev.data as TaskRecord
      if (rec.parentTaskId) return
      deps.briefing.trackTask(rec.id)
      const isWt = rec.editMode === 'worktree'
      const linked = rec.workItemId ? deps.workItems.linkTask(rec.workItemId, rec.id, isWt) : undefined
      if (!linked && rec.mode === 'coding' && !deps.workItems.findByTask(rec.id)) {
        const isGen = rec.spaceKind === 'general'
        const wi = deps.workItems.create({
          title: rec.title,
          ...(isGen ? { kind: 'matter' as const, spaceKind: 'general' as const } : {}),
          ...(rec.workspaceId ? { workspaceId: rec.workspaceId } : {}),
          taskId: rec.id,
        })
        if (isWt) deps.workItems.linkTask(wi.id, rec.id, true)
      }
    } else if (ev.type === 'watch.updated') {
      const w = ev.data as { id?: string; workItemId?: string; status?: string; title?: string; lastObservation?: string; lastTriggeredAt?: string } | undefined
      if (w?.id && w.workItemId) {
        deps.workItems.linkWatch(w.workItemId, w.id)
        if (w.status === 'triggered' && w.lastTriggeredAt && w.lastObservation) {
          deps.workItems.appendNote(w.workItemId, {
            source: 'watch', watchId: w.id, text: `${w.title ?? '追踪'}：${w.lastObservation}`, at: w.lastTriggeredAt,
          })
        }
      }
    } else if (ev.type === 'workitem.updated') {
      const wi = ev.data as { id?: string; status?: string } | undefined
      if (wi?.id && (wi.status === 'done' || wi.status === 'cancelled')) {
        deps.getWatches?.()?.closeByWorkItem(wi.id, wi.status === 'done' ? 'done' : 'cancel')
      }
    } else if (ev.type === 'ruling.queued') {
      const ruling = ev.data as RulingRecord
      deps.briefing.trackRuling(ruling.id)
      if (ruling.taskId) {
        const rootTaskId = resolveRootTaskId(ruling.taskId, deps.tasks.list())
        const wi = deps.workItems.findByTask(rootTaskId)
        if (wi) deps.workItems.linkRuling(wi.id, ruling.id)
      }
    } else if (ev.type === 'ruling.decided') {
      deps.briefing.onRulingDecided(ev.data as RulingRecord)
    } else if (ev.type === 'task.completed' || ev.type === 'task.failed' || (ev.type === 'task.cancelled' && (ev.data as TaskRecord)?.error?.includes('中断'))) {
      const rec = ev.data as TaskRecord
      if (rec.parentTaskId) return
      if (ev.type === 'task.completed') {
        deps.onTaskDistill?.(rec)
        if (rec.mode === 'coding' && rec.sessionId) deps.onTaskDream?.(rec)
      }
      const mode = deps.getBriefingMode?.() ?? 'receipt'
      const makeDeliveryText = () => ev.type === 'task.completed'
        ? `${rec.title || rec.id}：${buildFallbackBrief(rec)}`
        : ev.type === 'task.cancelled'
          ? `【中断】${rec.title || rec.id}：${rec.error}`
          : `【失败】${rec.title || rec.id}：${rec.error ?? '执行失败'}`
      const emitDeliveryCard = () => deps.appendFeed({
        id: `deliv-${rec.id}-${ev.seq}`, at: ev.at, role: 'system', kind: 'delivery',
        text: makeDeliveryText(), taskId: rec.id, meta: rec as unknown as Record<string, unknown>,
      })
      if (ev.type === 'task.cancelled') {
        emitDeliveryCard()
      } else if (mode === 'auto') {
        const deliveryFeedId = rec.mode === 'coding' ? `deliv-${rec.id}-${ev.seq}` : undefined
        if (deliveryFeedId) emitDeliveryCard()
        deps.briefing.onTaskFinished(rec, deliveryFeedId)
      } else {
        deps.onReceiptContext?.(rec.id)
        if (!deps.isInlineDelivered?.(rec.id)) emitDeliveryCard()
      }
    }

    if (SYNC_EVENTS.has(ev.type)) {
      deps.workItems.syncFromState(deps.tasks.list(), deps.rulings.list(), deps.getWatches?.()?.list({ includeClosed: true }))
    }
  })
}
