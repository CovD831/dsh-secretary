/** 工作台真源数据同步 Hook：启动拉取、SSE 增量合流与直连线程分页时间线加载。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import { connectSse, type ConnState, type StreamEvent } from '../lib/sse'
import type {
  AppSettings, ApprovalGrant, ApprovalGrantScope, ConnectorPreset, FeedEntry, HarnessProbe, ProviderSummary,
  PublicConnectorView, RulingItem, TaskRecord, ThreadRecord, ThreadTimelineItem, WatchItem, WorkItemRecord,
  WorkflowRecipe, WorkflowRunRecord,
} from '../types'

export function useWorkbenchData(activeId: string, onSelectActiveId: (fn: (cur: string) => string) => void, flashToast: (msg: string) => void) {
  const [conn, setConn] = useState<ConnState>('connecting')
  const [settings, setSettings] = useState<AppSettings>({ workspaces: [] })
  const [providers, setProviders] = useState<ProviderSummary[]>([])
  const [harnesses, setHarnesses] = useState<HarnessProbe[]>([])
  const [threads, setThreads] = useState<ThreadRecord[]>([])
  const [timeline, setTimeline] = useState<ThreadTimelineItem[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [nextBeforeSeq, setNextBeforeSeq] = useState<number | undefined>(undefined)

  const [feed, setFeed] = useState<FeedEntry[]>([])
  const [secBusy, setSecBusy] = useState(false)
  const secBusyRef = useRef(false)
  const [secStream, setSecStream] = useState('')
  const [secTools, setSecTools] = useState<Array<{ toolName: string; phase: string }>>([])
  const [sseStartSeq, setSseStartSeq] = useState<number | null>(null)
  const [tasks, setTasks] = useState<TaskRecord[]>([])
  const [rulings, setRulings] = useState<RulingItem[]>([])
  const [grants, setGrants] = useState<ApprovalGrant[]>([])
  const [watches, setWatches] = useState<WatchItem[]>([])
  const [workflows, setWorkflows] = useState<WorkflowRecipe[]>([])
  const [workflowRuns, setWorkflowRuns] = useState<WorkflowRunRecord[]>([])
  const [workItems, setWorkItems] = useState<WorkItemRecord[]>([])
  const [connectors, setConnectors] = useState<PublicConnectorView[]>([])
  const [connectorPresets, setConnectorPresets] = useState<ConnectorPreset[]>([])

  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId

  const bootstrap = useCallback(async () => {
    const [st, prov, ths, fd, tks, rls, grs, wts, hl, wfs, wfr, wis, conns, cPresets] = await Promise.all([
      api.getSettings().catch(() => ({ workspaces: [] } as AppSettings)),
      api.listProviders().catch(() => []),
      api.listThreads().catch(() => []),
      api.getFeed().catch(() => ({ items: [] as FeedEntry[], latestSeq: 0 })),
      api.listTasks().catch(() => []),
      api.listRulings().catch(() => []),
      api.listGrants().catch(() => []),
      api.listWatches().catch(() => []),
      api.health().catch(() => ({ ok: true, latestSeq: 0, chatInFlight: false })),
      api.listWorkflows().catch(() => []),
      api.listWorkflowRuns().catch(() => []),
      api.listWorkItems().catch(() => []),
      api.listConnectors().catch(() => []),
      api.listConnectorPresets().catch(() => []),
    ])
    setSettings(st); setProviders(prov); setThreads(ths); setFeed(fd.items); setTasks(tks); setRulings(rls)
    setGrants(grs); setWatches(wts); setWorkflows(wfs); setWorkflowRuns(wfr); setWorkItems(wis)
    setConnectors(conns); setConnectorPresets(cPresets)
    secBusyRef.current = Boolean(hl.chatInFlight)
    setSecBusy(Boolean(hl.chatInFlight))
    setSseStartSeq(prev => (prev === null ? Math.max(fd.latestSeq, hl.latestSeq) : prev))
    void api.listHarnesses().then(setHarnesses).catch(() => undefined)
  }, [])

  useEffect(() => { void bootstrap() }, [bootstrap])

  useEffect(() => {
    if (activeId === 'secretary') { setTimeline([]); setHasMore(false); setNextBeforeSeq(undefined); return }
    let live = true
    void api.getThread(activeId).then(res => {
      if (!live) return
      setTimeline(res.rows.map(r => r.item))
      setHasMore(res.hasMore)
      setNextBeforeSeq(res.nextBeforeSeq)
    }).catch(err => { if (live) flashToast(err instanceof Error ? err.message : String(err)) })
    return () => { live = false }
  }, [activeId, flashToast])

  useEffect(() => {
    if (sseStartSeq === null) return
    return connectSse({
      initialSeq: sseStartSeq,
      onState: setConn,
      onEvent: (ev: StreamEvent) => {
        const d = (ev.data ?? {}) as Record<string, unknown>
        if (ev.type === 'thread.updated') {
          const th = ev.data as ThreadRecord
          setThreads(prev => {
            const existing = prev.find(x => x.id === th.id)
            const merged: ThreadRecord = th.diffStat ? th : (existing?.diffStat ? { ...th, diffStat: existing.diffStat } : th)
            const rest = prev.filter(x => x.id !== th.id)
            return merged.archivedAt ? rest : [merged, ...rest]
          })
        } else if (ev.type === 'thread.deleted') {
          const id = String(d.id ?? '')
          setThreads(prev => prev.filter(x => x.id !== id))
          onSelectActiveId(cur => (cur === id ? 'secretary' : cur))
        } else if (ev.type === 'thread.item' && d.threadId === activeIdRef.current && d.item) {
          const item = d.item as ThreadTimelineItem
          setTimeline(prev => {
            const idx = prev.findIndex(x => x.id === item.id)
            if (idx >= 0) { const copy = [...prev]; copy[idx] = item; return copy }
            return [...prev, item]
          })
        } else if (ev.type === 'thread.delta' && d.threadId === activeIdRef.current) {
          const itemId = String(d.itemId ?? ''), delta = String(d.delta ?? '')
          setTimeline(prev => prev.map(it => (it.id === itemId && (it.kind === 'assistant_message' || it.kind === 'reasoning') ? { ...it, text: it.text + delta } : it)))
        } else if (ev.type === 'feed.appended') {
          const entry = ev.data as FeedEntry
          setFeed(prev => (prev.some(e => e.id === entry.id) ? prev : [...prev, entry]))
          if (entry.role === 'secretary') { secBusyRef.current = false; setSecBusy(false); setSecStream(''); setSecTools([]) }
        } else if (ev.type === 'chat.started') { secBusyRef.current = true; setSecBusy(true); setSecStream(''); setSecTools([]) }
        else if (ev.type === 'chat.delta') { setSecStream(s => s + String(d.delta ?? '')) }
        else if (ev.type === 'chat.tool') { setSecTools(prev => [...prev.slice(-5), { toolName: String(d.toolName ?? ''), phase: String(d.phase ?? '') }]) }
        else if (ev.type === 'chat.done' || ev.type === 'chat.error' || ev.type === 'chat.aborted') { secBusyRef.current = false; setSecBusy(false); setSecStream(''); setSecTools([]) }
        else if (ev.type === 'ruling.queued' || ev.type === 'ruling.decided' || ev.type === 'ruling.cancelled') { void api.listRulings().then(setRulings).catch(() => undefined) }
        else if (ev.type === 'grants.updated') { void api.listGrants().then(setGrants).catch(() => undefined) }
        else if (ev.type === 'watch.updated') {
          const w = ev.data as WatchItem
          setWatches(prev => {
            const rest = prev.filter(x => x.id !== w.id)
            return (w.status === 'done' || w.status === 'cancelled') ? rest : [w, ...rest]
          })
        }
        else if (ev.type.startsWith('task.')) { void api.listTasks().then(setTasks).catch(() => undefined) }
        else if (ev.type === 'workflow.updated') {
          const run = ev.data as WorkflowRunRecord
          setWorkflowRuns(prev => [run, ...prev.filter(r => r.id !== run.id)].slice(0, 60))
        }
        else if (ev.type === 'workitem.updated') {
          const wi = (d.workItem ?? ev.data) as WorkItemRecord
          if (wi?.id) setWorkItems(prev => [wi, ...prev.filter(x => x.id !== wi.id)])
        }
        else if (ev.type === 'settings.updated') { setSettings(ev.data as AppSettings) }
        else if (ev.type === 'connectors.updated') {
          const items = (d.items ?? ev.data) as PublicConnectorView[] | undefined
          if (Array.isArray(items)) setConnectors(items)
          else void api.listConnectors().then(setConnectors).catch(() => undefined)
        }
      },
    })
  }, [sseStartSeq, onSelectActiveId])

  const loadMoreTimeline = useCallback(async (threadId: string) => {
    if (!nextBeforeSeq) return
    const page = await api.getThreadTimeline(threadId, nextBeforeSeq)
    setTimeline(prev => [...page.rows.map(r => r.item), ...prev])
    setHasMore(page.hasMore); setNextBeforeSeq(page.nextBeforeSeq)
  }, [nextBeforeSeq])

  const resolveRuling = useCallback(async (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope) => {
    await api.resolveRuling(id, decision, undefined, falseBlock, grantScope)
    void Promise.all([api.listRulings().then(setRulings), api.listGrants().then(setGrants)]).catch(() => undefined)
  }, [])

  const revokeGrant = useCallback(async (id: string) => {
    const res = await api.revokeGrant(id)
    setGrants(res.items)
    flashToast('已撤销快捷授权')
  }, [flashToast])

  const refreshTasks = useCallback(() => {
    void Promise.all([api.listTasks().then(setTasks), api.listWorkItems().then(setWorkItems)]).catch(() => undefined)
  }, [])

  const refreshFocus = useCallback(() => {
    void Promise.all([
      api.listRulings().then(setRulings), api.listGrants().then(setGrants),
      api.listWatches().then(setWatches), api.listThreads().then(setThreads), api.listTasks().then(setTasks),
    ]).catch(() => undefined)
  }, [])

  return {
    conn, settings, providers, harnesses, threads, setThreads, timeline, hasMore,
    feed, secBusy, setSecBusy, secBusyRef, secStream, setSecStream, secTools, setSecTools,
    tasks, setTasks, rulings, setRulings, grants, setGrants, watches, setWatches,
    workflows, setWorkflows, workflowRuns, setWorkflowRuns, workItems, connectors, setConnectors, connectorPresets,
    refreshTasks, resolveRuling, revokeGrant, refreshFocus, bootstrap, loadMoreTimeline,
  }
}
