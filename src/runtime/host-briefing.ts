/** SecretaryHost 简报执行器、批次调度器、提炼器与事件总线的纯组合装配工厂。 */
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import type { BriefingMode } from '../policy.ts'
import type { StateStore } from '../storage/state-store.ts'
import { BriefingExecutor } from './briefing-executor.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { ProviderManager } from './providers.ts'
import type { RulingManager } from './rulings.ts'
import { appendDistillUsageEvent } from './secretary-context.ts'
import type { FeedEntry } from './secretary-host.ts'
import { TaskBriefingScheduler } from './task-briefing.ts'
import { TaskBriefDistiller } from './task-distiller.ts'
import type { WorkItemManager } from './work-items.ts'
import type { TaskRecord } from './worker-guard.ts'
import type { TaskRunner } from './workers.ts'
import { attachHostEventWiring, createOwedBriefingStore, createOwedThreadBriefingStore, enqueuePendingTaskContext, type WatchSyncSource } from './workitem-wiring.ts'

export interface HostBriefingSubsystemDeps {
  readonly store: StateStore
  readonly bus: RuntimeEventBus
  readonly appender: Parameters<typeof appendDistillUsageEvent>[0]
  readonly providers: ProviderManager
  readonly tasks: TaskRunner
  readonly rulings: RulingManager
  readonly workItems: WorkItemManager
  readonly now: () => Date
  readonly isClosed: () => boolean
  readonly getSettings: () => { readonly paused: boolean; readonly briefingMode: BriefingMode }
  readonly getBriefingSettings: () => Parameters<ProviderManager['resolveRoleModel']>[1]
  readonly isBossChatBusy: () => boolean
  readonly isInlineDelivered: (taskId: string) => boolean
  readonly consumeInlineDelivered: (taskId: string) => boolean
  readonly ensureSession: () => Promise<AgentSession>
  readonly getLeafId: () => string | null
  readonly rollbackPreempted: (prevLeafId: string | null) => Promise<void>
  readonly abortSession: () => Promise<void>
  readonly appendFeed: (entry: FeedEntry) => unknown
  readonly onTaskDream: (rec: TaskRecord) => void
  readonly onThreadBriefed?: (threadId: string, turnId: string) => void
  readonly getWatches?: () => WatchSyncSource | undefined
}

export function createHostBriefingSubsystem(deps: HostBriefingSubsystemDeps): {
  readonly briefingExec: BriefingExecutor
  readonly briefing: TaskBriefingScheduler
  readonly distiller: TaskBriefDistiller
} {
  const briefingExec = new BriefingExecutor({
    bus: deps.bus,
    now: deps.now,
    isClosed: deps.isClosed,
    hasSecretaryModel: () => Boolean(deps.providers.resolveRoleModel('secretary', deps.getBriefingSettings())),
    ensureSession: deps.ensureSession,
    getLeafId: deps.getLeafId,
    rollbackPreempted: deps.rollbackPreempted,
    abortSession: deps.abortSession,
    appendFeed: deps.appendFeed,
  })

  const briefing = new TaskBriefingScheduler({
    getTask: id => deps.tasks.get(id),
    isBossChatBusy: deps.isBossChatBusy,
    runBriefing: (records, foldsFeedIds) => {
      const kept: TaskRecord[] = []
      const dropped = new Set<string>()
      for (const r of records) {
        if (deps.consumeInlineDelivered(r.id)) dropped.add(r.id)
        else kept.push(r)
      }
      if (!kept.length) return Promise.resolve('skipped')
      const folds = dropped.size === 0 ? foldsFeedIds : foldsFeedIds?.filter(fid => ![...dropped].some(id => fid.startsWith(`deliv-${id}-`)))
      return briefingExec.run(kept, folds)
    },
    runThreadBriefing: items => briefingExec.runThreads(items),
    onThreadBriefed: item => deps.onThreadBriefed?.(item.threadId, item.turnId),
    runRulingFollowup: ruling => briefingExec.runRulingFollowup(ruling),
    owedStore: createOwedBriefingStore(deps.store),
    threadOwedStore: createOwedThreadBriefingStore(deps.store),
  })

  const distiller = new TaskBriefDistiller({
    complete: deps.providers.createTextCompletionFn(deps.getBriefingSettings, 'fastWorker'),
    getTask: id => deps.tasks.get(id),
    patchTask: (id, p) => deps.tasks.patchRecord(id, p),
    isClosed: deps.isClosed,
    onUsage: ev => appendDistillUsageEvent(deps.appender, ev, deps.tasks.get(ev.taskId), deps.now().toISOString()),
  })

  attachHostEventWiring({
    bus: deps.bus,
    tasks: deps.tasks,
    rulings: deps.rulings,
    workItems: deps.workItems,
    ...(deps.getWatches ? { getWatches: deps.getWatches } : {}),
    briefing,
    getBriefingMode: () => deps.getSettings().briefingMode,
    onTaskDistill: rec => { void distiller.distill(rec) },
    onTaskDream: deps.onTaskDream,
    onReceiptContext: id => enqueuePendingTaskContext(deps.store, id),
    isInlineDelivered: deps.isInlineDelivered,
    appendFeed: deps.appendFeed,
  })

  deps.bus.subscribe(ev => {
    if (deps.isClosed() || ev.type !== 'thread.item') return
    const d = ev.data as { threadId?: string; item?: { kind?: string; origin?: string } } | undefined
    if (d?.threadId && d.item?.kind === 'user_message' && d.item.origin === 'secretary') briefing.trackThread(d.threadId)
  })

  return { briefingExec, briefing, distiller }
}
