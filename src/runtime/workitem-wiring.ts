/** WorkItem 事件总线同步与持久 owedBriefing 存储接线。 */
import type { StateStore } from '../storage/state-store.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingManager, RulingRecord } from './rulings.ts'
import type { TaskBriefingScheduler } from './task-briefing.ts'
import type { TaskRecord } from './worker-guard.ts'
import type { WorkItemManager } from './work-items.ts'

const KV_OWED_BRIEFINGS = 'v3-owed-briefings'

export function createOwedBriefingStore(store: StateStore): {
  readonly load: () => string[]
  readonly save: (ids: readonly string[]) => void
} {
  return {
    load: () => store.getRaw<string[]>(KV_OWED_BRIEFINGS) ?? [],
    save: ids => store.setRaw(KV_OWED_BRIEFINGS, [...ids]),
  }
}

export interface HostEventWiringDeps {
  readonly bus: RuntimeEventBus
  readonly tasks: { list(): TaskRecord[] }
  readonly rulings: Pick<RulingManager, 'list'>
  readonly workItems: WorkItemManager
  readonly briefing: TaskBriefingScheduler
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
      if (rec.mode === 'coding') {
        const text = ev.type === 'task.completed'
          ? `【交付】${rec.title || rec.id}：${rec.delivery?.summary ?? '已完成'}${rec.delivery?.changedFiles?.length ? `（改动 ${rec.delivery.changedFiles.length} 个文件）` : ''}`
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
      deps.briefing.onTaskFinished(rec)
    }

    if (SYNC_EVENTS.has(ev.type)) {
      deps.workItems.syncFromState(deps.tasks.list(), deps.rulings.list())
    }
  })
}
