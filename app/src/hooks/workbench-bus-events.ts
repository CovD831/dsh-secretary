/** 工作台 WebSocket/SSE 增量事件归约器（将 bus 事件投递至本地只读状态并维护总秘忙态与主动简报通道区分）。 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import { api } from '../lib/api'
import { refreshImInbox } from './useImInbox'
import { mergeFeedEntry, shouldClearSecBusyOnChatTerminal, shouldClearSecBusyOnFeed, shouldIgnoreBriefingTerminalDuringBossSend } from '../lib/feed-reducer'
import type { WorkbenchStateLedger } from '../lib/state-ledger'
import type { StreamEvent } from '../lib/sse'
import type {
  AppSettings, ApprovalGrant, FeedEntry, ProviderSummary, PublicConnectorView, RulingItem, SwarmPostView,
  SwarmSummaryView, TaskRecord, ThreadRecord, ThreadSupervisorReport, ThreadTimelineItem, WatchItem, WorkItemRecord, WorkflowRecipe, WorkflowRunRecord,
} from '../types'

export interface PatrolAlertItem {
  readonly jobId: string
  readonly at: string
  readonly itemKey?: string
  readonly ticketId?: string
  readonly staleMinutes?: number
  readonly name?: string
  readonly workspaceId?: string
  readonly exitCode?: number
  readonly output?: string
  readonly removed?: number
}

export interface WorkbenchBusDeps {
  readonly activeIdRef: MutableRefObject<string>
  readonly activeAttemptIdRef: MutableRefObject<string | null>
  readonly secBusyRef: MutableRefObject<boolean>
  readonly bossTurnInFlightRef: MutableRefObject<boolean>
  readonly onPulseBusEventRef: MutableRefObject<((ev: StreamEvent) => void) | undefined>
  readonly ledger?: WorkbenchStateLedger
  readonly onSelectActiveId: (fn: (cur: string) => string) => void
  readonly setSecBusy: Dispatch<SetStateAction<boolean>>
  readonly setSecStream: Dispatch<SetStateAction<string>>
  readonly setSecTools: Dispatch<SetStateAction<Array<{ toolName: string; phase: string }>>>
  readonly setFeed: Dispatch<SetStateAction<FeedEntry[]>>
  readonly setThreads: Dispatch<SetStateAction<ThreadRecord[]>>
  readonly setTimeline: Dispatch<SetStateAction<ThreadTimelineItem[]>>
  readonly setRulings: Dispatch<SetStateAction<RulingItem[]>>
  readonly setGrants: Dispatch<SetStateAction<ApprovalGrant[]>>
  readonly setWatches: Dispatch<SetStateAction<WatchItem[]>>
  readonly setTasks: Dispatch<SetStateAction<TaskRecord[]>>
  readonly setWorkflows: Dispatch<SetStateAction<WorkflowRecipe[]>>
  readonly setWorkflowRuns: Dispatch<SetStateAction<WorkflowRunRecord[]>>
  readonly setWorkItems: Dispatch<SetStateAction<WorkItemRecord[]>>
  readonly setSettings: Dispatch<SetStateAction<AppSettings>>
  readonly setConnectors: Dispatch<SetStateAction<PublicConnectorView[]>>
  readonly setSwarms: Dispatch<SetStateAction<SwarmSummaryView[]>>
  readonly setRecentSwarmPosts: Dispatch<SetStateAction<SwarmPostView[]>>
  readonly setProviders?: Dispatch<SetStateAction<ProviderSummary[]>>
  readonly onPatrolAlert?: (alert: PatrolAlertItem) => void
  readonly onBrainStateChange?: (brain: { activeMode: 'fast' | 'plan'; planTopic?: string }) => void
  readonly refreshMemoryInbox: () => Promise<void>
}

export function createWorkbenchBusHandler(deps: WorkbenchBusDeps): (ev: StreamEvent) => void {
  return (ev: StreamEvent) => {
    const d = (ev.data ?? {}) as Record<string, unknown>
    if (ev.type === 'thread.updated') {
      deps.onPulseBusEventRef.current?.(ev)
      const th = ev.data as ThreadRecord
      deps.ledger?.markThreadMetaWrite(th.id)
      deps.setThreads(prev => {
        const existing = prev.find(x => x.id === th.id)
        const merged: ThreadRecord = th.diffStat ? th : (existing?.diffStat ? { ...th, diffStat: existing.diffStat } : th)
        const rest = prev.filter(x => x.id !== th.id)
        return merged.archivedAt ? rest : [merged, ...rest]
      })
    } else if (ev.type === 'thread.deleted') {
      const id = String(d.id ?? '')
      deps.ledger?.markThreadDeleted(id)
      deps.setThreads(prev => prev.filter(x => x.id !== id))
      deps.onSelectActiveId(cur => (cur === id ? 'secretary' : cur))
    } else if (ev.type === 'thread.item') {
      deps.onPulseBusEventRef.current?.(ev)
      if (d.threadId && d.item) {
        const item = d.item as ThreadTimelineItem
        deps.ledger?.markTimelineLiveWrite(String(d.threadId), item.id)
        if (d.threadId === deps.activeIdRef.current) {
          deps.setTimeline(prev => {
            const idx = prev.findIndex(x => x.id === item.id)
            if (idx >= 0) { const copy = [...prev]; copy[idx] = item; return copy }
            return [...prev, item]
          })
        }
      }
    } else if (ev.type === 'thread.delta') {
      deps.onPulseBusEventRef.current?.(ev)
      if (d.threadId && d.itemId) {
        const itemId = String(d.itemId), delta = String(d.delta ?? '')
        deps.ledger?.markTimelineLiveWrite(String(d.threadId), itemId)
        if (d.threadId === deps.activeIdRef.current) {
          deps.setTimeline(prev => prev.map(it => (it.id === itemId && (it.kind === 'assistant_message' || it.kind === 'reasoning') ? { ...it, text: it.text + delta } : it)))
        }
      }
    } else if (ev.type === 'feed.appended') {
      const entry = ev.data as FeedEntry
      deps.ledger?.markFeedLiveWrite(entry.id)
      deps.setFeed(prev => mergeFeedEntry(prev, entry))
      if (shouldClearSecBusyOnFeed(entry) && !(entry.meta?.briefing && deps.bossTurnInFlightRef.current)) {
        deps.activeAttemptIdRef.current = null
        deps.secBusyRef.current = false
        deps.bossTurnInFlightRef.current = false
        deps.setSecBusy(false); deps.setSecStream(''); deps.setSecTools([])
      }
    } else if (ev.type === 'chat.started') {
      deps.activeAttemptIdRef.current = typeof d.attemptId === 'string' ? d.attemptId : null
      deps.bossTurnInFlightRef.current = d.source !== 'briefing'
      deps.secBusyRef.current = true
      deps.setSecBusy(true); deps.setSecStream(''); deps.setSecTools([])
    } else if (ev.type === 'chat.delta') {
      deps.setSecStream(s => s + String(d.delta ?? ''))
    } else if (ev.type === 'chat.tool') {
      const name = String(d.toolName ?? ''), phase = String(d.phase ?? '')
      if (name && phase === 'start') deps.setSecTools(prev => prev.some(x => x.toolName === name) ? prev : [...prev.slice(-2), { toolName: name, phase }])
    } else if (ev.type === 'chat.done' || ev.type === 'chat.error' || ev.type === 'chat.aborted') {
      if (shouldIgnoreBriefingTerminalDuringBossSend(deps.bossTurnInFlightRef.current, d, deps.activeAttemptIdRef.current)) return
      if (shouldClearSecBusyOnChatTerminal(deps.activeAttemptIdRef.current, d)) {
        deps.activeAttemptIdRef.current = null
        deps.secBusyRef.current = false
        deps.bossTurnInFlightRef.current = false
        deps.setSecBusy(false); deps.setSecStream(''); deps.setSecTools([])
      }
    } else if (ev.type === 'ruling.queued' || ev.type === 'ruling.decided' || ev.type === 'ruling.cancelled') {
      void api.listRulings().then(deps.setRulings).catch(() => undefined)
    } else if (ev.type === 'grants.updated') {
      const items = d.items as ApprovalGrant[] | undefined
      if (Array.isArray(items)) deps.setGrants(items)
      else void api.listGrants().then(deps.setGrants).catch(() => undefined)
    } else if (ev.type === 'watch.updated') {
      const w = ev.data as WatchItem
      deps.setWatches(prev => {
        const rest = prev.filter(x => x.id !== w.id)
        return (w.status === 'done' || w.status === 'cancelled') ? rest : [w, ...rest]
      })
    } else if (ev.type === 'task.started' || ev.type === 'task.updated' || ev.type === 'task.completed' || ev.type === 'task.failed' || ev.type === 'task.cancelled') {
      if (ev.type === 'task.started') deps.onPulseBusEventRef.current?.(ev)
      if (d.id && (typeof d.prompt === 'string' || typeof d.mode === 'string')) {
        const rec = ev.data as TaskRecord
        deps.setTasks(prev => {
          const idx = prev.findIndex(t => t.id === rec.id)
          if (idx >= 0) { const copy = [...prev]; copy[idx] = rec; return copy }
          return [rec, ...prev]
        })
      } else {
        void api.listTasks().then(deps.setTasks).catch(() => undefined)
      }
    } else if (ev.type === 'task.phase' || ev.type === 'task.tool' || ev.type === 'task.text' || ev.type === 'task.usage') {
      deps.onPulseBusEventRef.current?.(ev)
    } else if (ev.type === 'workflow.updated') {
      const run = ev.data as WorkflowRunRecord
      deps.setWorkflowRuns(prev => [run, ...prev.filter(r => r.id !== run.id)].slice(0, 60))
    } else if (ev.type === 'workflow.recipes.updated') {
      const recipes = d.recipes as WorkflowRecipe[] | undefined
      if (Array.isArray(recipes)) deps.setWorkflows(recipes)
      else void api.listWorkflows().then(deps.setWorkflows).catch(() => undefined)
    } else if (ev.type === 'workitem.updated') {
      const wi = (d.workItem ?? ev.data) as WorkItemRecord
      if (wi?.id) deps.setWorkItems(prev => [wi, ...prev.filter(x => x.id !== wi.id)])
    } else if (ev.type === 'settings.updated') {
      deps.setSettings(ev.data as AppSettings)
    } else if (ev.type === 'connectors.updated') {
      const items = (d.items ?? ev.data) as PublicConnectorView[] | undefined
      if (Array.isArray(items)) deps.setConnectors(items)
      else void api.listConnectors().then(deps.setConnectors).catch(() => undefined)
    } else if (ev.type === 'swarm.updated') {
      const sw = (d.swarm ?? ev.data) as SwarmSummaryView | undefined
      if (sw?.id) deps.setSwarms(prev => [sw, ...prev.filter(x => x.id !== sw.id)])
    } else if (ev.type === 'swarm.posted') {
      const post = (d.post ?? ev.data) as SwarmPostView | undefined
      const sw = d.swarm as SwarmSummaryView | undefined
      if (sw?.id) deps.setSwarms(prev => [sw, ...prev.filter(x => x.id !== sw.id)])
      else if (post?.swarmId) deps.setSwarms(prev => prev.map(x => x.id === post.swarmId ? { ...x, headSeq: Math.max(x.headSeq, post.seq) } : x))
      if (post?.swarmId && typeof post.seq === 'number') deps.setRecentSwarmPosts(prev => [...prev.slice(-39), post])
    } else if (ev.type === 'thread.report_ready') {
      deps.onPulseBusEventRef.current?.(ev)
      const report = d.report as ThreadSupervisorReport | undefined
      if (typeof d.threadId === 'string' && d.threadId && report && typeof report === 'object') {
        const tid = d.threadId
        deps.ledger?.markThreadMetaWrite(tid)
        deps.setThreads(prev => prev.map(th => (th.id === tid
          ? { ...th, lastReport: report, ...(typeof report.at === 'string' ? { updatedAt: report.at } : {}) }
          : th)))
      }
    } else if (ev.type === 'patrol.alert') {
      deps.onPulseBusEventRef.current?.(ev)
      if (typeof d.jobId === 'string' && d.jobId) {
        deps.onPatrolAlert?.({ ...(d as unknown as PatrolAlertItem), jobId: d.jobId, at: typeof d.at === 'string' ? d.at : ev.at })
      }
    } else if (ev.type === 'providers.updated') {
      if (deps.setProviders) void api.listProviders().then(deps.setProviders).catch(() => undefined)
    } else if (ev.type === 'memory.updated' || ev.type === 'memory.dream.completed' || ev.type === 'memory.attention.updated') {
      void deps.refreshMemoryInbox()
    } else if (ev.type === 'brain.mode_changed') {
      if (d.activeMode === 'fast' || d.activeMode === 'plan') {
        deps.onBrainStateChange?.({ activeMode: d.activeMode, ...(typeof d.planTopic === 'string' && d.planTopic ? { planTopic: d.planTopic } : {}) })
      }
    } else if (ev.type === 'inbound.signal' || ev.type === 'inbound.digest' || ev.type === 'im.inbox.updated') {
      void refreshImInbox()
    } else if (ev.type === 'media.job.updated' || ev.type === 'media.artifact.created' || ev.type === 'muse.updated' || ev.type === 'budget.updated') {
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('dsh:phase4-event', { detail: ev }))
    }
  }
}
