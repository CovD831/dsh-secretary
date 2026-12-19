/** 工作台真源数据同步 Hook：启动拉取、WebSocket/SSE 增量合流、多机切换清空重置与直连线程分页。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import { govApi } from '../lib/api-gov'
import { mergeFeedEntry } from '../lib/feed-reducer'
import { connectSse, type ConnState, type StreamEvent } from '../lib/sse'
import type {
  AppSettings, ApprovalGrant, ApprovalGrantScope, ConnectorPreset, EvalProposalItem, FeedEntry, GuardDraftPrefill, HarnessProbe,
  MemoryAttentionView, ProviderSummary, PublicConnectorView, RulingItem, SwarmPostView, SwarmSummaryView,
  TaskRecord, ThreadRecord, ThreadTimelineItem, WatchItem, WorkItemRecord, WorkflowRecipe, WorkflowRunRecord,
} from '../types'

export function useWorkbenchData(
  activeId: string, onSelectActiveId: (fn: (cur: string) => string) => void,
  flashToast: (msg: string) => void, enabled = true, fleetKey = '__local__',
) {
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
  const [swarms, setSwarms] = useState<SwarmSummaryView[]>([])
  const [recentSwarmPosts, setRecentSwarmPosts] = useState<SwarmPostView[]>([])
  const [memoryAttention, setMemoryAttention] = useState<MemoryAttentionView[]>([])
  const [evalProposals, setEvalProposals] = useState<EvalProposalItem[]>([])
  const [dreamerRunning, setDreamerRunning] = useState(false)

  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId
  const loadEpochRef = useRef(0)
  const bootEpochRef = useRef(0)
  const loadingMoreRef = useRef(false)

  const resetAllState = useCallback(() => {
    setSettings({ workspaces: [] }); setProviders([]); setHarnesses([]); setThreads([])
    setTimeline([]); setHasMore(false); setNextBeforeSeq(undefined)
    setFeed([]); setSecBusy(false); secBusyRef.current = false; setSecStream(''); setSecTools([])
    setSseStartSeq(null); setTasks([]); setRulings([]); setGrants([]); setWatches([])
    setWorkflows([]); setWorkflowRuns([]); setWorkItems([]); setConnectors([]); setConnectorPresets([])
    setSwarms([]); setRecentSwarmPosts([]); setMemoryAttention([]); setEvalProposals([]); setDreamerRunning(false)
  }, [])

  const bootstrap = useCallback(async () => {
    const epoch = ++bootEpochRef.current
    const [st, prov, ths, fd, tks, rls, grs, wts, hl, wfs, wfr, wis, conns, cPresets, swRes, memRes, propRes] = await Promise.all([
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
      api.listSwarms().catch(() => ({ swarms: [] as SwarmSummaryView[] })),
      govApi.listMemory(false).catch(() => null),
      govApi.evalProposals(1).catch(() => null),
    ])
    if (bootEpochRef.current !== epoch) return
    setSettings(st); setProviders(prov); setThreads(ths); setFeed(fd.items); setTasks(tks); setRulings(rls)
    setGrants(grs); setWatches(wts); setWorkflows(wfs); setWorkflowRuns(wfr); setWorkItems(wis)
    setConnectors(conns); setConnectorPresets(cPresets); setSwarms(swRes.swarms ?? [])
    if (memRes) { setMemoryAttention((memRes.attention ?? []).filter(a => a.status === 'pending' || a.status === 'asked')); setDreamerRunning(Boolean(memRes.dreamer?.running)) }
    if (propRes) setEvalProposals([...(propRes.proposals ?? [])])
    secBusyRef.current = Boolean(hl.chatInFlight)
    setSecBusy(Boolean(hl.chatInFlight))
    setSseStartSeq(prev => (prev === null ? Math.max(fd.latestSeq, hl.latestSeq) : prev))
    void api.listHarnesses().then(list => { if (bootEpochRef.current === epoch) setHarnesses(list) }).catch(() => undefined)
  }, [])

  useEffect(() => {
    resetAllState()
    if (enabled) void bootstrap()
  }, [bootstrap, enabled, fleetKey, resetAllState])

  useEffect(() => {
    const epoch = ++loadEpochRef.current
    loadingMoreRef.current = false
    setTimeline([]); setHasMore(false); setNextBeforeSeq(undefined)
    if (!enabled || activeId === 'secretary') return
    let live = true
    void api.getThread(activeId).then(res => {
      if (!live || loadEpochRef.current !== epoch) return
      const loaded = res.rows.map(r => r.item)
      setTimeline(prev => {
        if (prev.length === 0) return loaded
        const byId = new Map(loaded.map(it => [it.id, it]))
        const extra: ThreadTimelineItem[] = []
        for (const it of prev) {
          if (byId.has(it.id)) byId.set(it.id, it)
          else extra.push(it)
        }
        return [...loaded.map(it => byId.get(it.id)!), ...extra]
      })
      setHasMore(res.hasMore)
      setNextBeforeSeq(res.nextBeforeSeq)
    }).catch(err => { if (live && loadEpochRef.current === epoch) flashToast(err instanceof Error ? err.message : String(err)) })
    return () => { live = false }
  }, [activeId, enabled, fleetKey, flashToast])

  const refreshMemoryInbox = useCallback(async () => {
    const [memRes, propRes] = await Promise.all([
      govApi.listMemory(false).catch(() => null),
      govApi.evalProposals(1).catch(() => null),
    ])
    if (memRes) { setMemoryAttention((memRes.attention ?? []).filter(a => a.status === 'pending' || a.status === 'asked')); setDreamerRunning(Boolean(memRes.dreamer?.running)) }
    if (propRes) setEvalProposals([...(propRes.proposals ?? [])])
  }, [])

  useEffect(() => {
    if (!enabled || sseStartSeq === null) return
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
          setFeed(prev => mergeFeedEntry(prev, entry))
          if (entry.role === 'secretary') { secBusyRef.current = false; setSecBusy(false); setSecStream(''); setSecTools([]) }
        } else if (ev.type === 'chat.started') { secBusyRef.current = true; setSecBusy(true); setSecStream(''); setSecTools([]) }
        else if (ev.type === 'chat.delta') { setSecStream(s => s + String(d.delta ?? '')) }
        else if (ev.type === 'chat.tool') {
          const name = String(d.toolName ?? ''), phase = String(d.phase ?? '')
          if (name && phase === 'start') setSecTools(prev => prev.some(x => x.toolName === name) ? prev : [...prev.slice(-2), { toolName: name, phase }])
        }
        else if (ev.type === 'chat.done' || ev.type === 'chat.error' || ev.type === 'chat.aborted') { secBusyRef.current = false; setSecBusy(false); setSecStream(''); setSecTools([]) }
        else if (ev.type === 'ruling.queued' || ev.type === 'ruling.decided' || ev.type === 'ruling.cancelled') { void api.listRulings().then(setRulings).catch(() => undefined) }
        else if (ev.type === 'grants.updated') {
          const items = d.items as ApprovalGrant[] | undefined
          if (Array.isArray(items)) setGrants(items)
          else void api.listGrants().then(setGrants).catch(() => undefined)
        }
        else if (ev.type === 'watch.updated') {
          const w = ev.data as WatchItem
          setWatches(prev => {
            const rest = prev.filter(x => x.id !== w.id)
            return (w.status === 'done' || w.status === 'cancelled') ? rest : [w, ...rest]
          })
        }
        else if (ev.type === 'task.started' || ev.type === 'task.updated' || ev.type === 'task.completed' || ev.type === 'task.failed' || ev.type === 'task.cancelled') {
          if (d.id && (typeof d.prompt === 'string' || typeof d.mode === 'string')) {
            const rec = ev.data as TaskRecord
            setTasks(prev => {
              const idx = prev.findIndex(t => t.id === rec.id)
              if (idx >= 0) { const copy = [...prev]; copy[idx] = rec; return copy }
              return [rec, ...prev]
            })
          } else {
            void api.listTasks().then(setTasks).catch(() => undefined)
          }
        }
        else if (ev.type === 'task.text' || ev.type === 'task.tool' || ev.type === 'task.phase' || ev.type === 'task.usage') { /* 增量事件不触发全量列表重拉 */ }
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
        else if (ev.type === 'swarm.updated') {
          const sw = (d.swarm ?? ev.data) as SwarmSummaryView | undefined
          if (sw?.id) setSwarms(prev => [sw, ...prev.filter(x => x.id !== sw.id)])
        }
        else if (ev.type === 'swarm.posted') {
          const post = (d.post ?? ev.data) as SwarmPostView | undefined
          const sw = d.swarm as SwarmSummaryView | undefined
          if (sw?.id) setSwarms(prev => [sw, ...prev.filter(x => x.id !== sw.id)])
          else if (post?.swarmId) setSwarms(prev => prev.map(x => x.id === post.swarmId ? { ...x, headSeq: Math.max(x.headSeq, post.seq) } : x))
          if (post?.swarmId && typeof post.seq === 'number') setRecentSwarmPosts(prev => [...prev.slice(-39), post])
        } else if (ev.type === 'memory.updated' || ev.type === 'memory.dream.completed' || ev.type === 'memory.attention.updated') {
          void refreshMemoryInbox()
        }
      },
    })
  }, [enabled, fleetKey, sseStartSeq, onSelectActiveId, refreshMemoryInbox])

  const loadMoreTimeline = useCallback(async (threadId: string) => {
    if (!nextBeforeSeq || loadingMoreRef.current) return
    const epoch = loadEpochRef.current
    loadingMoreRef.current = true
    try {
      const page = await api.getThreadTimeline(threadId, nextBeforeSeq)
      if (loadEpochRef.current !== epoch || activeIdRef.current !== threadId) return
      setTimeline(prev => {
        const seen = new Set(prev.map(it => it.id))
        return [...page.rows.map(r => r.item).filter(it => !seen.has(it.id)), ...prev]
      })
      setHasMore(page.hasMore); setNextBeforeSeq(page.nextBeforeSeq)
    } finally {
      if (loadEpochRef.current === epoch) loadingMoreRef.current = false
    }
  }, [nextBeforeSeq])

  const resolveRuling = useCallback(async (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope, selectedOptionId?: string) => {
    await api.resolveRuling(id, decision, undefined, falseBlock, grantScope, selectedOptionId)
    setRulings(prev => prev.filter(r => r.id !== id))
  }, [])

  const revokeGrant = useCallback(async (id: string) => {
    const res = await api.revokeGrant(id)
    setGrants(res.items)
    flashToast('已撤销快捷授权')
  }, [flashToast])

  const resolveMemoryAttention = useCallback(async (id: string, action: 'approve' | 'dismiss') => {
    await govApi.memoryAttention(id, action)
    setMemoryAttention(prev => prev.filter(a => a.id !== id))
    flashToast(action === 'approve' ? '已确认并记住该记忆' : '已忽略该提示')
  }, [flashToast])

  const tombstoneMemory = useCallback(async (id: string) => {
    await govApi.tombstoneMemory(id, '老板在对话轻语中忘掉')
    flashToast('已忘掉该记忆，可随时在「记忆历史」中回滚恢复')
  }, [flashToast])

  const adoptProposal = useCallback(async (item: EvalProposalItem): Promise<GuardDraftPrefill | undefined> => {
    let draft: GuardDraftPrefill | undefined
    if (item.kind === 'promote_module' && item.moduleId && item.suggestedStage) {
      await govApi.setModuleStage(item.moduleId, item.suggestedStage)
      flashToast(`已将护栏 ${item.moduleId} 调整为 ${item.suggestedStage}`)
    } else {
      const res = await govApi.draftGuardFromProposal({
        key: item.key, rootKind: item.rootKind, category: item.category,
        loci: item.loci, sharedLoci: item.sharedLoci, summary: item.summary,
      })
      draft = res.draft
      flashToast('已生成护栏试跑草案')
    }
    const propRes = await govApi.evalProposals(1).catch(() => null)
    if (propRes) setEvalProposals([...(propRes.proposals ?? [])])
    return draft
  }, [flashToast])

  const refreshTasks = useCallback(() => { void Promise.all([api.listTasks().then(setTasks), api.listWorkItems().then(setWorkItems)]).catch(() => undefined) }, [])
  const refreshFocus = useCallback(() => {
    void Promise.all([api.listRulings().then(setRulings), api.listGrants().then(setGrants), api.listWatches().then(setWatches), api.listThreads().then(setThreads), api.listTasks().then(setTasks), refreshMemoryInbox()]).catch(() => undefined)
  }, [refreshMemoryInbox])

  return {
    conn, bootstrapped: sseStartSeq !== null, settings, setSettings, providers, harnesses, threads, setThreads, timeline, hasMore,
    feed, secBusy, setSecBusy, secBusyRef, secStream, setSecStream, secTools, setSecTools,
    tasks, setTasks, rulings, setRulings, grants, setGrants, watches, setWatches,
    workflows, setWorkflows, workflowRuns, setWorkflowRuns, workItems, connectors, setConnectors, connectorPresets,
    swarms, setSwarms, recentSwarmPosts, memoryAttention, evalProposals, dreamerRunning,
    refreshTasks, resolveRuling, revokeGrant, refreshFocus, refreshMemoryInbox, resolveMemoryAttention, tombstoneMemory, adoptProposal, bootstrap, loadMoreTimeline,
  }
}
