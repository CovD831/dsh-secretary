/** 工作台真源数据同步 Hook：启动拉取、WebSocket/SSE 增量合流、多机切换清空重置与直连线程分页。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import { apiExt, type DiscoveredSkillView, type PublicMcpServerView } from '../lib/api-ext'
import { govApi } from '../lib/api-gov'
import { WorkbenchStateLedger } from '../lib/state-ledger'
import { connectSse, type ConnState, type StreamEvent } from '../lib/sse'
import type {
  AppSettings, ApprovalGrant, ConnectorPreset, DoctorReport, DoctorTier, EvalProposalItem, FeedEntry, GuardDraftPrefill, HarnessProbe,
  MemoryAttentionView, ProviderSummary, PublicConnectorView, RulingItem, SwarmPostView, SwarmSummaryView,
  TaskRecord, ThreadRecord, ThreadTimelineItem, WatchItem, WorkItemRecord, WorkflowRecipe, WorkflowRunRecord,
} from '../types'
import { createWorkbenchBusHandler, type PatrolAlertItem } from './workbench-bus-events'
import { refreshImInbox, resetImInboxState } from './useImInbox'

import type { ApprovalGrantScope } from '../types'

export function useWorkbenchData(
  activeId: string, onSelectActiveId: (fn: (cur: string) => string) => void,
  flashToast: (msg: string) => void, enabled = true, fleetKey = '__local__',
  onPulseBusEvent?: (ev: StreamEvent) => void,
  onBrainStateChange?: (brain: { activeMode: 'fast' | 'plan'; planTopic?: string }) => void,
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
  const bossTurnInFlightRef = useRef(false)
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
  const [doctor, setDoctor] = useState<DoctorReport | null>(null)
  const [skills, setSkills] = useState<DiscoveredSkillView[]>([])
  const [mcpServers, setMcpServers] = useState<PublicMcpServerView[]>([])
  const [patrolAlerts, setPatrolAlerts] = useState<PatrolAlertItem[]>([])

  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId
  const loadEpochRef = useRef(0)
  const bootEpochRef = useRef(0)
  const loadingMoreRef = useRef(false)
  const activeAttemptIdRef = useRef<string | null>(null)
  const ledgerRef = useRef<WorkbenchStateLedger | null>(null)
  if (!ledgerRef.current) ledgerRef.current = new WorkbenchStateLedger()
  const onPulseBusEventRef = useRef(onPulseBusEvent)
  onPulseBusEventRef.current = onPulseBusEvent
  const onBrainStateChangeRef = useRef(onBrainStateChange)
  onBrainStateChangeRef.current = onBrainStateChange

  const resetAllState = useCallback(() => {
    ledgerRef.current?.reset()
    setSettings({ workspaces: [] }); setProviders([]); setHarnesses([]); setThreads([])
    setTimeline([]); setHasMore(false); setNextBeforeSeq(undefined)
    setFeed([]); setSecBusy(false); secBusyRef.current = false; bossTurnInFlightRef.current = false; activeAttemptIdRef.current = null; setSecStream(''); setSecTools([])
    setSseStartSeq(null); setTasks([]); setRulings([]); setGrants([]); setWatches([])
    setWorkflows([]); setWorkflowRuns([]); setWorkItems([]); setConnectors([]); setConnectorPresets([])
    setSwarms([]); setRecentSwarmPosts([]); setMemoryAttention([]); setEvalProposals([]); setDreamerRunning(false); setDoctor(null); setSkills([]); setMcpServers([]); setPatrolAlerts([]); resetImInboxState()
  }, [])

  const bootstrap = useCallback(async () => {
    const epoch = ++bootEpochRef.current
    const fetchStartedAt = Date.now()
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
    setSettings(st); setProviders(prov)
    setThreads(prev => ledgerRef.current!.reconcileThreads(prev, ths, fetchStartedAt))
    setFeed(prev => ledgerRef.current!.reconcileFeed(prev, fd.items, fetchStartedAt))
    setTasks(tks); setRulings(rls)
    setGrants(grs); setWatches(wts); setWorkflows(wfs); setWorkflowRuns(wfr); setWorkItems(wis)
    setConnectors(conns); setConnectorPresets(cPresets); setSwarms(swRes.swarms ?? [])
    if (memRes) { setMemoryAttention((memRes.attention ?? []).filter(a => a.status === 'pending' || a.status === 'asked')); setDreamerRunning(Boolean(memRes.dreamer?.running)) }
    if (propRes) setEvalProposals([...(propRes.proposals ?? [])])
    const inFlight = Boolean(hl.chatInFlight)
    secBusyRef.current = inFlight; bossTurnInFlightRef.current = inFlight; setSecBusy(inFlight)
    if (!inFlight) { activeAttemptIdRef.current = null; setSecStream(''); setSecTools([]) }
    if ('brain' in hl && hl.brain && (hl.brain.activeMode === 'fast' || hl.brain.activeMode === 'plan')) onBrainStateChangeRef.current?.(hl.brain)
    setSseStartSeq(prev => (prev === null ? Math.max(fd.latestSeq, hl.latestSeq) : prev))
    void api.listHarnesses().then(list => { if (bootEpochRef.current === epoch) setHarnesses(list) }).catch(() => undefined)
    void govApi.getDoctor('static').then(rep => {
      if (bootEpochRef.current === epoch && rep && Array.isArray(rep.checks)) setDoctor(rep)
    }).catch(() => undefined)
    void apiExt.listSkills().then(r => { if (bootEpochRef.current === epoch) setSkills(r.skills ?? []) }).catch(() => undefined)
    void apiExt.listMcpServers().then(r => { if (bootEpochRef.current === epoch) setMcpServers(r.servers ?? []) }).catch(() => undefined)
    void refreshImInbox()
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
    const fetchStartedAt = Date.now()
    void api.getThread(activeId).then(res => {
      if (!live || loadEpochRef.current !== epoch) return
      const loaded = res.rows.map(r => r.item)
      setTimeline(prev => ledgerRef.current!.reconcileTimeline(activeId, prev, loaded, fetchStartedAt))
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

  const handleReconnect = useCallback(() => {
    void bootstrap()
    const curId = activeIdRef.current
    if (!curId || curId === 'secretary') return
    const epoch = ++loadEpochRef.current
    const fetchStartedAt = Date.now()
    loadingMoreRef.current = false
    void api.getThread(curId).then(res => {
      if (loadEpochRef.current !== epoch || activeIdRef.current !== curId) return
      setThreads(prev => ledgerRef.current!.reconcileSingleThread(prev, res.thread, fetchStartedAt))
      setTimeline(prev => ledgerRef.current!.reconcileTimeline(curId, prev, res.rows.map(r => r.item), fetchStartedAt))
      setHasMore(res.hasMore)
      setNextBeforeSeq(res.nextBeforeSeq)
    }).catch(() => undefined)
  }, [bootstrap])

  const handlePatrolAlert = useCallback((alert: PatrolAlertItem) => {
    setPatrolAlerts(prev => [alert, ...prev.filter(x => (x.itemKey ?? x.jobId) !== (alert.itemKey ?? alert.jobId))].slice(0, 20))
  }, [])

  useEffect(() => {
    if (!enabled || sseStartSeq === null) return
    return connectSse({
      initialSeq: sseStartSeq,
      onState: setConn,
      onReconnect: handleReconnect,
      onEvent: createWorkbenchBusHandler({
        activeIdRef, activeAttemptIdRef, secBusyRef, bossTurnInFlightRef, onPulseBusEventRef, ledger: ledgerRef.current ?? undefined,
        onSelectActiveId, setSecBusy, setSecStream, setSecTools, setFeed, setThreads, setTimeline,
        setRulings, setGrants, setWatches, setTasks, setWorkflows, setWorkflowRuns, setWorkItems,
        setSettings, setConnectors, setSwarms, setRecentSwarmPosts, setProviders, onPatrolAlert: handlePatrolAlert, onBrainStateChange: b => onBrainStateChangeRef.current?.(b), refreshMemoryInbox,
      }),
    })
  }, [enabled, fleetKey, sseStartSeq, onSelectActiveId, refreshMemoryInbox, handleReconnect, handlePatrolAlert])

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

  const resolveRuling = useCallback(async (
    id: string,
    decision: 'approve' | 'reject',
    falseBlock?: boolean,
    grantScope?: ApprovalGrantScope,
    selectedOptionId?: string,
    note?: string,
  ) => {
    const res = await api.resolveRuling(id, decision, note, falseBlock, grantScope, selectedOptionId)
    if (res?.decision && res.decision !== decision) {
      flashToast(`已在另一台设备拍板：${res.decision === 'approve' ? '已允许' : '已拒绝'}`)
    }
    setRulings(prev => prev.filter(r => r.id !== id))
  }, [flashToast])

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

  const pinMemory = useCallback(async (id: string) => {
    await govApi.pinMemory(id, '老板在对话轻语中加锁常驻')
    flashToast('已加锁为常驻记忆，后台整理不会自动降权')
    void refreshMemoryInbox()
  }, [flashToast, refreshMemoryInbox])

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

  const refreshDoctor = useCallback(async (tier: DoctorTier = 'connect') => {
    const rep = await govApi.getDoctor(tier).catch(() => null)
    if (rep && Array.isArray(rep.checks)) setDoctor(rep)
  }, [])
  const refreshCapabilities = useCallback(() => {
    void Promise.all([
      apiExt.listSkills().then(r => setSkills(r.skills ?? [])),
      apiExt.listMcpServers().then(r => setMcpServers(r.servers ?? [])),
    ]).catch(() => undefined)
  }, [])

  const refreshTasks = useCallback(() => { void Promise.all([api.listTasks().then(setTasks), api.listWorkItems().then(setWorkItems)]).catch(() => undefined) }, [])
  const refreshFocus = useCallback(() => {
    const fetchAt = Date.now()
    void Promise.all([api.listRulings().then(setRulings), api.listGrants().then(setGrants), api.listWatches().then(setWatches), api.listThreads().then(ths => setThreads(prev => ledgerRef.current!.reconcileThreads(prev, ths, fetchAt))), api.listTasks().then(setTasks), refreshMemoryInbox()]).catch(() => undefined)
  }, [refreshMemoryInbox])

  return {
    ledger: ledgerRef.current,
    conn, bootstrapped: sseStartSeq !== null, settings, setSettings, providers, harnesses, threads, setThreads, timeline, hasMore,
    feed, setFeed, secBusy, setSecBusy, secBusyRef, bossTurnInFlightRef, secStream, setSecStream, secTools, setSecTools,
    tasks, setTasks, rulings, setRulings, grants, setGrants, watches, setWatches,
    workflows, setWorkflows, workflowRuns, setWorkflowRuns, workItems, connectors, setConnectors, connectorPresets,
    swarms, setSwarms, recentSwarmPosts, memoryAttention, evalProposals, dreamerRunning, doctor, skills, mcpServers, patrolAlerts,
    refreshTasks, refreshDoctor, refreshCapabilities, resolveRuling, revokeGrant, refreshFocus, refreshMemoryInbox, resolveMemoryAttention, tombstoneMemory, pinMemory, adoptProposal, bootstrap, loadMoreTimeline,
  }
}
