/** dsh-secretary v9.0 主指挥台组合根：单一可折叠左栏、壳框圆角画布、底部状态条、全页态势与设置。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SecretaryBrainMode } from './components/composer/types'
import { DesktopSessionStage, type DesktopSessionView } from './components/DesktopSessionStage'
import { DiffDock, type DockTabId } from './components/dock/DiffDock'
import { type GovTabId } from './components/governance/GovernanceModal'
import { MobileFleetDrawer } from './components/MobileFleetDrawer'
import { MobileLockScreen } from './components/MobileLockScreen'
import { MobileWorkbenchShell, type MobileL1Tab } from './components/mobile/MobileWorkbenchShell'
import { ObservabilityPage } from './components/observability/ObservabilityPage'
import { ThreadSidebar } from './components/sidebar/ThreadSidebar'
import { Topbar } from './components/Topbar'
import { WorkbenchModals } from './components/WorkbenchModals'
import { useComposerWorkspace } from './hooks/useComposerWorkspace'
import { useImInbox } from './hooks/useImInbox'
import { useIsMobile } from './hooks/useIsMobile'
import { useLiveActivityPulse } from './hooks/useLiveActivityPulse'
import { useMobileAccess } from './hooks/useMobileAccess'
import { usePersistentChoice, usePersistentFlag } from './hooks/usePersistentFlag'
import { useSecretarySend } from './hooks/useSecretarySend'
import { useThreadReviewState } from './hooks/useThreadReviewState'
import { buildWorkbenchActions } from './hooks/useWorkbenchActions'
import { useWorkbenchData } from './hooks/useWorkbenchData'
import { useWorkbenchHotkeys } from './hooks/useWorkbenchHotkeys'
import { api } from './lib/api'
import type { StreamEvent } from './lib/sse'
import { isLoopbackHostname, removeFleetKey, selectFleetKey, upsertFleetEntry } from './lib/fleet-store'
import { computeInboxTotalBadge, countUnruledAttentionTasks } from './lib/focus-count'
import { isThreadPendingReview } from './lib/thread-review-state'
import { applyUiPrefsToDom, resolveEffectiveTheme, usePrefersDark, useUiPrefs } from './lib/ui-prefs'
import type { ConnectorPromptMeta, SwarmSummaryView, TaskDetailTab, WorkflowRecipe } from './types'

const THEME_MODES = ['dark', 'light'] as const
const BRAIN_MODES = ['fast', 'plan'] as const

export function App() {
  const isMobile = useIsMobile()
  const [theme, setTheme] = usePersistentChoice<'dark' | 'light'>('dsh_theme', THEME_MODES, 'dark')
  const [secretaryMode, setSecretaryMode] = usePersistentChoice<SecretaryBrainMode>('dsh.secretary.mode', BRAIN_MODES, 'fast')
  const [brainPlanTopic, setBrainPlanTopic] = useState<string | undefined>(undefined)
  const uiPrefs = useUiPrefs(); const prefersDark = usePrefersDark()
  const effectiveTheme = resolveEffectiveTheme(uiPrefs.prefs.themeMode, prefersDark)
  const [sidebarCollapsed, setSidebarCollapsed] = usePersistentFlag('dsh.sidebar.collapsed', () => typeof window !== 'undefined' && window.innerWidth < 1024)
  const [advancedMode, setAdvancedMode] = usePersistentFlag('dsh.ui.advanced', false)
  const [appPage, setAppPage] = useState<'workspace' | 'observability'>('workspace')
  const [dockOpen, setDockOpen] = useState<boolean>(false)
  const [dockTab, setDockTab] = useState<DockTabId>('focus')
  const [desktopView, setDesktopView] = useState<DesktopSessionView>('chat')
  const [mobileL1Tab, setMobileL1Tab] = useState<MobileL1Tab>('agents')
  const [mobileSessionOpen, setMobileSessionOpen] = useState(false)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null); const [taskDetailTabReq, setTaskDetailTabReq] = useState<{ tab: TaskDetailTab; seq: number }>({ tab: 'brief', seq: 0 })
  const [activeId, setActiveId] = useState<string>(() => localStorage.getItem('dsh.activeThreadId') || 'secretary')
  const [drafts, setDrafts] = useState<Record<string, string>>({}); const [toast, setToast] = useState('')
  const [showNew, setShowNew] = useState(false); const [creatingThread, setCreatingThread] = useState(false); const [newWsId, setNewWsId] = useState<string | undefined>(undefined)
  const [showImport, setShowImport] = useState(false); const [showRace, setShowRace] = useState(false); const [racePrefillPrompt, setRacePrefillPrompt] = useState('')
  const [showSwarm, setShowSwarm] = useState(false); const [swarmPrefillGoal, setSwarmPrefillGoal] = useState(''); const [selectedSwarmId, setSelectedSwarmId] = useState<string | null>(null)
  const [showCmdK, setShowCmdK] = useState(false); const [showMobilePair, setShowMobilePair] = useState(false); const [showFleetDrawer, setShowFleetDrawer] = useState(false)
  const [govTab, setGovTab] = useState<GovTabId | null>(null); const [draftRecipe, setDraftRecipe] = useState<WorkflowRecipe | null>(null); const [connectPrompt, setConnectPrompt] = useState<ConnectorPromptMeta | null>(null)
  const activeIdRef = useRef(activeId); activeIdRef.current = activeId; const creatingThreadRef = useRef(false)
  const autoClosedDockRef = useRef(false); const shellBgRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { applyUiPrefsToDom(uiPrefs.prefs, effectiveTheme); if (theme !== effectiveTheme) setTheme(effectiveTheme) }, [uiPrefs.prefs, effectiveTheme, theme, setTheme])
  useEffect(() => { if (shellBgRef.current) shellBgRef.current.inert = Boolean(govTab) }, [govTab])
  useEffect(() => { if (!advancedMode && dockTab === 'screen') setDockTab('focus') }, [advancedMode, dockTab])
  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth < 1024) setDockOpen(open => { if (open) autoClosedDockRef.current = true; return false })
      else if (window.innerWidth >= 1024 && autoClosedDockRef.current) { autoClosedDockRef.current = false; setDockOpen(true) }
    }
    window.addEventListener('resize', onResize); return () => window.removeEventListener('resize', onResize)
  }, [])
  useEffect(() => { if (activeId === 'secretary') setDesktopView('chat') }, [activeId])

  const flashToast = useCallback((msg: string) => { setToast(msg); setTimeout(() => setToast(cur => (cur === msg ? '' : cur)), 3200) }, [])
  const mobile = useMobileAccess()
  const pulseHandlerRef = useRef<((ev: StreamEvent) => void) | undefined>(undefined)
  const onBrainStateChange = useCallback((b: { activeMode: 'fast' | 'plan'; planTopic?: string }) => { setSecretaryMode(b.activeMode); setBrainPlanTopic(b.planTopic) }, [setSecretaryMode])
  const handleSecretaryModeChange = useCallback((next: SecretaryBrainMode) => { setSecretaryMode(next); void api.setBrainMode(next).catch(() => undefined) }, [setSecretaryMode])
  const wb = useWorkbenchData(activeId, setActiveId, flashToast, !mobile.locked && !mobile.checking, mobile.fleet.activeKey, ev => pulseHandlerRef.current?.(ev), onBrainStateChange)
  const livePulse = useLiveActivityPulse(wb.tasks, wb.threads)
  pulseHandlerRef.current = livePulse.onBusEvent
  const reviewedThreads = useThreadReviewState(wb.threads, activeId, desktopView, dockOpen, dockTab)
  const prevFleetKeyRef = useRef(mobile.fleet.activeKey)
  useEffect(() => { if (prevFleetKeyRef.current !== mobile.fleet.activeKey) { prevFleetKeyRef.current = mobile.fleet.activeKey; setActiveId('secretary') } }, [mobile.fleet.activeKey])
  useEffect(() => { localStorage.setItem('dsh.activeThreadId', activeId) }, [activeId])
  useEffect(() => { if (wb.bootstrapped && activeId !== 'secretary' && !wb.threads.some(t => t.id === activeId)) setActiveId('secretary') }, [wb.bootstrapped, wb.threads, activeId])

  const dockHotkeyRef = useRef<() => void>(() => {})
  useWorkbenchHotkeys({ cmdK: () => setShowCmdK(v => !v), sidebar: () => setSidebarCollapsed(v => !v), dock: () => dockHotkeyRef.current(), settings: () => setGovTab(v => (v ? null : 'settings')) })

  const activeThread = useMemo(() => wb.threads.find(t => t.id === activeId), [wb.threads, activeId])
  const imInbox = useImInbox(false)
  const attentionTasks = useMemo(() => countUnruledAttentionTasks(wb.tasks, wb.rulings), [wb.tasks, wb.rulings])
  const activeSwarmsCount = useMemo(() => wb.swarms.filter(s => s.status === 'active').length, [wb.swarms])
  const activeAgentsCount = useMemo(() => wb.threads.filter(t => t.status === 'running' || t.status === 'waiting_approval').length + wb.tasks.filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval' || t.status === 'waiting_quota').length, [wb.threads, wb.tasks])
  const totalFocusBadge = useMemo(() => computeInboxTotalBadge({ rulings: wb.rulings, watches: wb.watches, threads: wb.threads, runs: wb.workflowRuns, attentionTasks, memoryAttention: wb.memoryAttention, evalProposals: wb.evalProposals, secBusy: wb.secBusy, imUnreadCount: imInbox.unreadCount }), [wb.rulings, wb.watches, wb.threads, wb.workflowRuns, attentionTasks, wb.memoryAttention, wb.evalProposals, wb.secBusy, imInbox.unreadCount])
  const pendingReviewThreads = useMemo(() => wb.threads.filter(t => isThreadPendingReview(t, reviewedThreads)), [wb.threads, reviewedThreads])
  const planTopic = useMemo(() => brainPlanTopic ?? [...wb.feed].reverse().find(e => e.role === 'boss')?.text, [brainPlanTopic, wb.feed])

  const concedeLeftForDock = useCallback(() => { if (typeof window !== 'undefined' && window.innerWidth < 1280) setSidebarCollapsed(true) }, [setSidebarCollapsed])
  const openObservability = useCallback(() => { setGovTab(null); setAppPage('observability') }, [])
  const selectChannel = useCallback((id: string, view?: DesktopSessionView) => {
    setAppPage('workspace'); setActiveId(id); setDesktopView(id === 'secretary' ? 'chat' : (view ?? 'chat')); setMobileSessionOpen(true)
  }, [])
  const openDockPane = useCallback((tab: DockTabId) => {
    autoClosedDockRef.current = false; concedeLeftForDock(); setDockTab(tab); setDockOpen(true)
    if (tab === 'swarms') { setMobileL1Tab('swarms'); setMobileSessionOpen(false) }
    else if (tab === 'focus' || tab === 'tasks' || tab === 'workflows') { setMobileL1Tab('focus'); setMobileSessionOpen(false) }
  }, [concedeLeftForDock])
  const toggleDockTab = useCallback((tab: DockTabId) => {
    autoClosedDockRef.current = false; const willOpen = !(dockOpen && dockTab === tab)
    if (willOpen) concedeLeftForDock(); setDockOpen(willOpen); setDockTab(tab)
  }, [concedeLeftForDock, dockOpen, dockTab])
  dockHotkeyRef.current = () => { setAppPage('workspace'); toggleDockTab(activeIdRef.current === 'secretary' ? 'focus' : 'diff') }
  const toggleVisualViewport = useCallback(() => {
    autoClosedDockRef.current = false
    const willOpen = !(dockOpen && dockTab === 'screen')
    if (willOpen) concedeLeftForDock(); setDockOpen(willOpen); if (willOpen) setDockTab('screen')
  }, [concedeLeftForDock, dockOpen, dockTab])
  const toggleInboxDock = useCallback(() => {
    autoClosedDockRef.current = false; const willOpen = !(dockOpen && dockTab === 'focus')
    if (willOpen) concedeLeftForDock(); setDockOpen(willOpen); if (willOpen) setDockTab('focus')
  }, [concedeLeftForDock, dockOpen, dockTab])
  const handleDockTabChange = useCallback((tab: DockTabId) => { setDockTab(tab) }, [])
  const handleCloseDock = useCallback(() => { autoClosedDockRef.current = false; setDockOpen(false) }, [])
  const openTaskInspector = useCallback((taskId?: string, tab: TaskDetailTab = 'brief') => {
    setAppPage('workspace'); setSelectedTaskId(taskId ?? null); setTaskDetailTabReq(prev => ({ tab, seq: prev.seq + 1 })); openDockPane('tasks')
  }, [openDockPane])
  const handleSelectTask = useCallback((id: string | null) => {
    setSelectedTaskId(id); setTaskDetailTabReq(prev => ({ tab: 'brief', seq: prev.seq + 1 }))
  }, [])
  const handleToggleSidebar = useCallback(() => { setSidebarCollapsed(v => !v) }, [])
  const handleSwarmUpdated = useCallback((sw: SwarmSummaryView) => { wb.setSwarms(prev => [sw, ...prev.filter(x => x.id !== sw.id)]) }, [wb.setSwarms])
  const handleWorkflowUpdated = useCallback((wf: WorkflowRecipe) => { wb.setWorkflows(prev => prev.map(x => (x.id === wf.id ? wf : x))) }, [wb.setWorkflows])

  useEffect(() => {
    const prefix = wb.rulings.length > 0 ? `[待裁 ${wb.rulings.length}] ` : ''
    document.title = `${prefix}${activeThread ? activeThread.title : '总秘'} · dsh-secretary`
  }, [wb.rulings.length, activeThread])

  const fleetLabel = mobile.node?.nodeName || mobile.fleet.activeEntry?.nodeName || (mobile.isLoopback ? '本机' : '工作台')
  const fleetCount = mobile.fleet.entries.length + (isLoopbackHostname() ? 1 : 0)
  const composerContext = useComposerWorkspace({ workspaces: wb.settings.workspaces, fleetKey: mobile.fleet.activeKey, bootstrapped: wb.bootstrapped, conn: wb.conn, fleetLabel, isLoopback: mobile.isLoopback, fleetEntries: mobile.fleet.entries, relayNodes: mobile.relayNodes, onSelectFleetKey: selectFleetKey, onSelectRelayNode: mobile.selectRelayNode, onOpenFleet: () => setShowFleetDrawer(true), onOpenMobilePair: () => setShowMobilePair(true), onUpdateWorkspaces: next => wb.setSettings(s => ({ ...s, workspaces: next })), onToast: flashToast })
  const composerCaps = useMemo(() => ({ skills: wb.skills, mcpServers: wb.mcpServers, grants: wb.grants, onRevokeGrant: wb.revokeGrant, onSettingsChange: wb.setSettings, onOpenGov: setGovTab, onRefreshCapabilities: wb.refreshCapabilities }), [wb.skills, wb.mcpServers, wb.grants, wb.revokeGrant, wb.setSettings, wb.refreshCapabilities])

  const handleSend = useSecretarySend({
    activeThread, selectedWorkspaceId: composerContext.selectedWorkspaceId,
    secBusyRef: wb.secBusyRef, bossTurnInFlightRef: wb.bossTurnInFlightRef,
    setSecBusy: wb.setSecBusy, setSecStream: wb.setSecStream, setSecTools: wb.setSecTools, setFeed: wb.setFeed, ledger: wb.ledger ?? undefined, flashToast,
  })

  const { handleSlash, openPrecipitatedDraft, handleAdoptProposal, handlePrecipitateActiveThread, handleHashSwitch } = buildWorkbenchActions({
    activeThread, workspaces: wb.settings.workspaces, workflows: wb.workflows,
    setDockTab: handleDockTabChange, setDockOpen, setWorkflowRuns: wb.setWorkflowRuns,
    setDraftRecipe, setGovTab, setRacePrefillPrompt, setShowRace, setSwarmPrefillGoal, setShowSwarm,
    selectChannel, adoptProposal: wb.adoptProposal, flashToast,
  })
  const insertFileRef = useCallback((filePath: string) => {
    const token = `@${filePath}`
    setDrafts(prev => {
      const cur = prev[activeIdRef.current] ?? ''
      if (cur.includes(token)) return prev
      const sep = cur.length > 0 && !/\s$/.test(cur) ? ' ' : ''
      return { ...prev, [activeIdRef.current]: `${cur}${sep}${token} ` }
    })
    setDesktopView('chat')
    flashToast(`已引用 ${token}`)
  }, [flashToast])

  const fleetDrawer = showFleetDrawer && (
    <MobileFleetDrawer
      isLoopback={mobile.isLoopback} activeKey={mobile.fleet.activeKey} currentNode={mobile.node}
      entries={mobile.fleet.entries} relayNodes={mobile.relayNodes} onClose={() => setShowFleetDrawer(false)}
      onSelectKey={selectFleetKey} onSelectRelayNode={mobile.selectRelayNode} onRemoveKey={removeFleetKey}
      onAddEntry={entry => upsertFleetEntry(entry, true)} onToast={flashToast}
    />
  )

  if (mobile.checking) return <div className="mobile-lock-shell"><div className="mobile-lock-card muted">正在验证访问权限…</div></div>
  if (mobile.locked) return <>
    <MobileLockScreen claiming={mobile.claiming} claimError={mobile.claimError} node={mobile.node} isRelayHub={mobile.isRelayHub} relayNodes={mobile.relayNodes} fleetCount={mobile.fleet.entries.length} onSelectRelayNode={mobile.selectRelayNode} onClaimPin={mobile.claimWithPin} onClaimPairUrl={mobile.claimWithPairUrl} onOpenFleetDrawer={() => setShowFleetDrawer(true)} />
    {fleetDrawer}
  </>

  const archiveThread = (id: string) => { void api.updateThread(id, { archived: true }).then(() => { if (activeId === id) setActiveId('secretary') }) }; const renameThread = (id: string, title: string) => { void api.updateThread(id, { title }).then(th => { wb.setThreads(prev => prev.map(x => x.id === id ? { ...x, title: th.title } : x)); flashToast('已重命名工位') }) }
  const deleteThread = (id: string) => { void api.deleteThread(id) }; const openCustomNewThread = (wsId?: string) => { setNewWsId(wsId); setShowNew(true) }
  const handleThreadUpdated = (updated?: typeof activeThread) => { if (updated) wb.setThreads(prev => prev.map(x => (x.id === updated.id ? updated : x))); else void api.listThreads().then(wb.setThreads) }
  const openRaceModal = (prefill = '') => { setRacePrefillPrompt(prefill); setShowRace(true) }; const openSwarmModal = (prefill = '') => { setSwarmPrefillGoal(prefill); setShowSwarm(true) }
  const toggleTheme = () => { const next = effectiveTheme === 'dark' ? 'light' : 'dark'; setTheme(next); uiPrefs.patchPrefs({ themeMode: next }) }; const setActiveDraft = (val: string) => setDrafts(prev => ({ ...prev, [activeId]: val }))
  const handleDispatchPlan = () => { handleSecretaryModeChange('fast'); void handleSend({ text: '请按上面确认的方案派发工位开始执行并验收。', delivery: 'auto', files: [], attachmentIds: [], secretaryMode: 'fast', workspaceId: composerContext.selectedWorkspaceId }) }
  const handleOpenReviewDiff = () => { const t = pendingReviewThreads[0]; if (t) { selectChannel(t.id, 'chat'); openDockPane('diff') } }
  const handleAbort = async () => { if (activeThread) await api.abortThread(activeThread.id); else await api.abortSecretaryChat() }
  const loadMore = () => { if (activeThread) void wb.loadMoreTimeline(activeThread.id) }; const refreshWorkflows = () => void api.listWorkflowRuns().then(wb.setWorkflowRuns).catch(() => undefined)
  const quickCreateThread = (wsId?: string) => {
    if (creatingThreadRef.current) return
    const targetWsId = wsId ?? activeThread?.workspaceId ?? wb.settings.workspaces[0]?.id
    if (!targetWsId) { flashToast('请先在设置中配置工作区'); setGovTab('settings'); return }
    creatingThreadRef.current = true; setCreatingThread(true); flashToast('正在准备工作区…')
    void api.createThread({ workspaceId: targetWsId }).then(th => { wb.setThreads(prev => [th, ...prev.filter(x => x.id !== th.id)]); selectChannel(th.id) }).catch(e => flashToast(e instanceof Error ? e.message : String(e))).finally(() => { creatingThreadRef.current = false; setCreatingThread(false) })
  }

  return (
    <div className="app-shell">
      <div ref={shellBgRef} className="app-shell-bg" aria-hidden={govTab ? 'true' : undefined}>
      {isMobile ? (
        <MobileWorkbenchShell
          l1Tab={mobileL1Tab} sessionOpen={mobileSessionOpen} conn={wb.conn} theme={effectiveTheme} toast={toast} advancedMode={advancedMode}
          fleetLabel={fleetLabel} isLoopback={mobile.isLoopback} activeFleetKey={mobile.fleet.activeKey}
          currentNode={mobile.node} fleetEntries={mobile.fleet.entries} relayNodes={mobile.relayNodes}
          activeThread={activeThread} threads={wb.threads} timeline={wb.timeline} hasMore={wb.hasMore}
          feed={wb.feed} secBusy={wb.secBusy} secStream={wb.secStream} secTools={wb.secTools}
          tasks={wb.tasks} rulings={wb.rulings} grants={wb.grants} watches={wb.watches} workItems={wb.workItems}
          workflowRuns={wb.workflowRuns} workflows={wb.workflows} workspaces={wb.settings.workspaces}
          swarms={wb.swarms} recentSwarmPosts={wb.recentSwarmPosts} selectedSwarmId={selectedSwarmId}
          selectedTaskId={selectedTaskId} harnesses={wb.harnesses} providers={wb.providers} connectors={wb.connectors}
          focusBadgeCount={totalFocusBadge} activeSwarmsCount={activeSwarmsCount} draftValue={drafts[activeId] ?? ''} secretaryMode={secretaryMode} onSecretaryModeChange={handleSecretaryModeChange} composerContext={composerContext}
          memoryAttention={wb.memoryAttention} evalProposals={wb.evalProposals} livePulseItems={livePulse.items}
          onResolveMemoryAttention={wb.resolveMemoryAttention} onAdoptProposal={handleAdoptProposal} onOpenModules={() => setGovTab('modules')}
          onSelectL1Tab={setMobileL1Tab} onOpenSession={selectChannel} onCloseSession={() => setMobileSessionOpen(false)}
          onDraftChange={setActiveDraft} onLoadMore={loadMore} onSend={handleSend} onAbort={handleAbort}
          onSlashAction={handleSlash} onResolveRuling={wb.resolveRuling} onRevokeGrant={wb.revokeGrant}
          onSelectTask={handleSelectTask} onSelectSwarm={setSelectedSwarmId} onSwarmUpdated={handleSwarmUpdated}
          onThreadUpdated={handleThreadUpdated} onTaskUpdated={wb.refreshTasks} onFocusRefresh={wb.refreshFocus}
          onWorkflowRefresh={refreshWorkflows} onPrecipitateDraft={openPrecipitatedDraft} onConnectPrompt={setConnectPrompt}
          onOpenFleet={() => setShowFleetDrawer(true)} onSelectFleetKey={selectFleetKey} onSelectRelayNode={mobile.selectRelayNode}
          onRemoveFleetKey={removeFleetKey} onAddFleetEntry={e => upsertFleetEntry(e, true)} onOpenNew={quickCreateThread}
          onOpenRace={() => openRaceModal()} onOpenSwarm={() => openSwarmModal()} onOpenImport={() => setShowImport(true)}
          onOpenCmdK={() => setShowCmdK(true)} onOpenMobilePair={() => setShowMobilePair(true)} onOpenGov={setGovTab}
          onToggleTheme={toggleTheme} onLogout={() => void mobile.logout()} onArchiveThread={archiveThread}
          onRenameThread={renameThread} onDeleteThread={deleteThread}
          onWorkflowUpdated={handleWorkflowUpdated} onOpenWorkflowRecipe={openPrecipitatedDraft} onToast={flashToast}
        />
      ) : (
        <div className="desktop-frame">
          <div className="desktop-body">
            <ThreadSidebar
              collapsed={sidebarCollapsed} activeId={activeId} appPage={appPage} settingsOpen={Boolean(govTab)} dockOpen={dockOpen} dockTab={dockTab}
              theme={effectiveTheme} advancedMode={advancedMode} conn={wb.conn} fleetLabel={fleetLabel} fleetCount={fleetCount}
              threads={wb.threads} reviewedThreads={reviewedThreads} workspaces={wb.settings.workspaces}
              pendingRulingsCount={wb.rulings.length} focusBadgeCount={totalFocusBadge} attentionTasksCount={attentionTasks}
              activeSwarmsCount={activeSwarmsCount} activeAgentsCount={activeAgentsCount} secretaryBusy={wb.secBusy} creatingThread={creatingThread}
              isLoopback={mobile.isLoopback} onOpenMobilePair={() => setShowMobilePair(true)} onMobileLogout={() => void mobile.logout()}
              onOpenFleet={() => setShowFleetDrawer(true)} onSelect={selectChannel} onSelectObservability={openObservability} onToggleCollapse={handleToggleSidebar}
              onOpenFocus={() => { setAppPage('workspace'); toggleInboxDock() }} onOpenNew={quickCreateThread} onOpenCustomNew={openCustomNewThread}
              onOpenRace={() => openRaceModal()} onOpenSwarm={() => openSwarmModal()} onOpenImport={() => setShowImport(true)}
              onOpenGov={setGovTab} onOpenCmdK={() => setShowCmdK(true)} onToggleTheme={toggleTheme}
              onArchive={archiveThread} onRename={renameThread} onDelete={deleteThread}
            />
            <div className="desktop-canvas-wrap">
              <div className="desktop-canvas">
                {appPage === 'observability' ? (
                  <ObservabilityPage theme={effectiveTheme} threads={wb.threads} reviewedThreads={reviewedThreads} tasks={wb.tasks} rulings={wb.rulings} watches={wb.watches} swarms={wb.swarms} recentSwarmPosts={wb.recentSwarmPosts} selectedSwarmId={selectedSwarmId} harnesses={wb.harnesses} providers={wb.providers} settings={wb.settings} secBusy={wb.secBusy} focusBadgeCount={totalFocusBadge} dreamerRunning={wb.dreamerRunning} onSelectSwarm={setSelectedSwarmId} onSwarmUpdated={handleSwarmUpdated} onOpenNewSwarm={() => openSwarmModal()} onInsertFileRef={insertFileRef} onConnectPrompt={setConnectPrompt} onOpenThread={selectChannel} onOpenTask={id => openTaskInspector(id)} onOpenFocus={() => { setAppPage('workspace'); openDockPane('focus') }} onResolveRuling={wb.resolveRuling} onThreadUpdated={() => handleThreadUpdated()} onBackToWorkspace={() => setAppPage('workspace')} onOpenSettings={setGovTab} onToast={flashToast} />
                ) : (
                  <Topbar hideRailActions activeThread={activeThread} toast={toast} desktopView={desktopView} dockOpen={dockOpen} dockTab={dockTab} theme={effectiveTheme} focusBadgeCount={totalFocusBadge} advancedMode={advancedMode} sidebarCollapsed={sidebarCollapsed} secretaryMode={secretaryMode} planTopic={planTopic} pendingReviewCount={pendingReviewThreads.length} onToggleViewport={toggleVisualViewport} onToggleSidebar={handleToggleSidebar} onChangeDesktopView={setDesktopView} onToggleInspector={() => toggleDockTab(activeThread ? 'diff' : 'focus')} onOpenSwarms={() => openDockPane('swarms')} onOpenRace={() => openRaceModal()} onOpenPersist={() => setDesktopView('persist')} onOpenObservability={openObservability} onOpenReviewDiff={handleOpenReviewDiff} onDispatchPlan={handleDispatchPlan} onExitPlan={() => handleSecretaryModeChange('fast')} onToggleTheme={toggleTheme} onOpenGov={setGovTab} onBackToSecretary={() => selectChannel('secretary')} onPrecipitateThread={activeThread ? () => void handlePrecipitateActiveThread() : undefined} onToast={flashToast} rulings={wb.rulings} threads={wb.threads} tasks={wb.tasks} workflowRuns={wb.workflowRuns} livePulseItems={livePulse.items} imSignals={imInbox.signals} onResolveRuling={wb.resolveRuling} onOpenFocusDock={toggleInboxDock} onOpenThread={selectChannel} onOpenTask={openTaskInspector} onOpenWorkflows={() => openDockPane('workflows')} onWorkflowRefresh={refreshWorkflows} onFocusRefresh={wb.refreshFocus} />
                )}
                <div className={`workspace-body${appPage === 'observability' ? ' is-hidden' : ''}`}>
                  <DesktopSessionStage hideInlineDoctor desktopView={desktopView} activeThread={activeThread} threads={wb.threads} timeline={wb.timeline} feed={wb.feed} tasks={wb.tasks} secBusy={wb.secBusy} secStream={wb.secStream} secTools={wb.secTools} hasMore={wb.hasMore} rulings={wb.rulings} workflows={wb.workflows} connectors={wb.connectors} composerContext={composerContext} harnesses={wb.harnesses} providers={wb.providers} settings={wb.settings} capabilities={composerCaps} draftValue={drafts[activeId] ?? ''} secretaryMode={secretaryMode} suppressRulingDock={appPage === 'observability'} onSecretaryModeChange={handleSecretaryModeChange} onDraftChange={setActiveDraft} onLoadMore={loadMore} onSend={handleSend} onAbort={handleAbort} onPromoteQueue={async qid => { if (activeThread) await api.promoteQueued(activeThread.id, qid) }} onRemoveQueue={async qid => { if (activeThread) await api.removeQueued(activeThread.id, qid) }} onSlashAction={handleSlash} onHashSwitch={handleHashSwitch} onResolveRuling={wb.resolveRuling} onOpenTask={openTaskInspector} onOpenThread={selectChannel} onOpenFocus={() => openDockPane('focus')} onConnectPrompt={setConnectPrompt} onTaskUpdated={wb.refreshTasks} onThreadUpdated={handleThreadUpdated} onOpenSettings={() => setGovTab('settings')} onOpenObservability={openObservability} onInsertFileRef={insertFileRef} onOpenMemory={() => setGovTab('memory')} onTombstoneMemory={wb.tombstoneMemory} onPinMemory={wb.pinMemory} memoryAttention={wb.memoryAttention} onResolveMemoryAttention={wb.resolveMemoryAttention} livePulseItems={livePulse.items} doctor={wb.doctor} onRefreshDoctor={wb.refreshDoctor} onWorkflowUpdated={handleWorkflowUpdated} onOpenWorkflowRecipe={openPrecipitatedDraft} onToast={flashToast} />
                  <DiffDock open={dockOpen} activeTab={dockTab} theme={effectiveTheme} advancedMode={advancedMode} dreamerRunning={wb.dreamerRunning} thread={activeThread} threads={wb.threads} reviewedThreads={reviewedThreads} tasks={wb.tasks} rulings={wb.rulings} grants={wb.grants} watches={wb.watches} workspaces={wb.settings.workspaces} focusBadgeCount={totalFocusBadge} memoryAttention={wb.memoryAttention} evalProposals={wb.evalProposals} secBusy={wb.secBusy} onResolveMemoryAttention={wb.resolveMemoryAttention} onAdoptProposal={handleAdoptProposal} onOpenModules={() => setGovTab('modules')} workflowRuns={wb.workflowRuns} workItems={wb.workItems} swarms={wb.swarms} recentSwarmPosts={wb.recentSwarmPosts} selectedSwarmId={selectedSwarmId} harnesses={wb.harnesses} providers={wb.providers} selectedTaskId={selectedTaskId} taskDetailTab={taskDetailTabReq.tab} taskDetailTabSeq={taskDetailTabReq.seq} onSelectTask={handleSelectTask} onSelectSwarm={setSelectedSwarmId} onSwarmUpdated={handleSwarmUpdated} onOpenNewSwarm={() => openSwarmModal()} onOpenThread={selectChannel} onResolveRuling={wb.resolveRuling} onRevokeGrant={wb.revokeGrant} onTabChange={handleDockTabChange} onClose={handleCloseDock} onThreadUpdated={() => handleThreadUpdated()} onTaskUpdated={wb.refreshTasks} onFocusRefresh={wb.refreshFocus} onWorkflowRefresh={refreshWorkflows} onPrecipitateDraft={openPrecipitatedDraft} onConnectPrompt={setConnectPrompt} onOpenGov={setGovTab} onToast={flashToast} />
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
      </div>

      <WorkbenchModals
        activeThread={activeThread} threads={wb.threads} settings={wb.settings} harnesses={wb.harnesses} rulings={wb.rulings} skills={wb.skills} mcpServers={wb.mcpServers} doctor={wb.doctor}
        providers={wb.providers} workflows={wb.workflows} connectors={wb.connectors} connectorPresets={wb.connectorPresets}
        advancedMode={advancedMode} onToggleAdvanced={() => setAdvancedMode(v => !v)}
        showNew={showNew} newWsId={newWsId} showImport={showImport} showRace={showRace} racePrefillPrompt={racePrefillPrompt}
        showSwarm={showSwarm} swarmPrefillGoal={swarmPrefillGoal} showCmdK={showCmdK} govTab={govTab} focusBadgeCount={totalFocusBadge} draftRecipe={draftRecipe}
        connectPrompt={connectPrompt} showMobilePair={showMobilePair} onCloseNew={() => setShowNew(false)}
        onCloseImport={() => setShowImport(false)} onCloseRace={() => setShowRace(false)} onCloseSwarm={() => setShowSwarm(false)}
        onCloseCmdK={() => setShowCmdK(false)} onCloseGov={() => setGovTab(null)} onCloseConnect={() => setConnectPrompt(null)}
        onCloseMobilePair={() => setShowMobilePair(false)} onConsumeDraft={() => setDraftRecipe(null)} onSetThreads={wb.setThreads}
        onSetSwarms={wb.setSwarms} onSetConnectors={wb.setConnectors} onSelectActiveId={selectChannel} onOpenDockTab={openDockPane}
        onToggleDockTab={toggleDockTab} onToggleTheme={toggleTheme} onOpenNew={() => quickCreateThread()} onOpenImport={() => setShowImport(true)}
        onOpenGov={setGovTab} onSelectSwarm={setSelectedSwarmId} onRefreshBootstrap={() => void wb.bootstrap()} flashToast={flashToast}
      />
      {fleetDrawer}
    </div>
  )
}
