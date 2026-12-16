/** dsh-secretary v4 主指挥台组合根：双轨频道、多机 Fleet 切换、移动端单手布局、快捷键与按需右栏。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RichComposer } from './components/composer/RichComposer'
import { DiffDock, type DockTabId } from './components/dock/DiffDock'
import { type GovTabId } from './components/governance/GovernanceModal'
import { MobileFleetDrawer } from './components/MobileFleetDrawer'
import { MobileLockScreen } from './components/MobileLockScreen'
import { MobileTabBar, type MobilePane } from './components/MobileTabBar'
import { ThreadSidebar } from './components/sidebar/ThreadSidebar'
import { TimelineList } from './components/timeline/TimelineList'
import { Topbar } from './components/Topbar'
import { WorkbenchModals } from './components/WorkbenchModals'
import { useMobileAccess } from './hooks/useMobileAccess'
import { useWorkbenchData } from './hooks/useWorkbenchData'
import { useWorkbenchHotkeys } from './hooks/useWorkbenchHotkeys'
import { api } from './lib/api'
import { isLoopbackHostname, removeFleetKey, selectFleetKey, upsertFleetEntry } from './lib/fleet-store'
import { computeFocusBadge } from './lib/focus-count'
import { runSlashCommand } from './lib/slash-actions'
import { classifyTaskGroups } from './lib/summary-cleaner'
import type { ConnectorPromptMeta, SwarmSummaryView, WorkerHarnessId, WorkflowRecipe } from './types'

const paneForDockTab = (tab: DockTabId): MobilePane => (tab === 'focus' ? 'focus' : tab === 'swarms' ? 'swarms' : 'diff')

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => (localStorage.getItem('dsh_theme') === 'dark' ? 'dark' : 'light'))
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [dockOpen, setDockOpen] = useState(false)
  const [dockTab, setDockTab] = useState<DockTabId>('tasks')
  const [mobilePane, setMobilePane] = useState<MobilePane>('chat')
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [activeId, setActiveId] = useState<string>(() => localStorage.getItem('dsh.activeThreadId') || 'secretary')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [toast, setToast] = useState('')
  const [showNew, setShowNew] = useState(false)
  const [newWsId, setNewWsId] = useState<string | undefined>(undefined)
  const [showImport, setShowImport] = useState(false)
  const [showRace, setShowRace] = useState(false)
  const [racePrefillPrompt, setRacePrefillPrompt] = useState('')
  const [showSwarm, setShowSwarm] = useState(false)
  const [swarmPrefillGoal, setSwarmPrefillGoal] = useState('')
  const [selectedSwarmId, setSelectedSwarmId] = useState<string | null>(null)
  const [showCmdK, setShowCmdK] = useState(false)
  const [showMobilePair, setShowMobilePair] = useState(false)
  const [showFleetDrawer, setShowFleetDrawer] = useState(false)
  const [govTab, setGovTab] = useState<GovTabId | null>(null)
  const [draftRecipe, setDraftRecipe] = useState<WorkflowRecipe | null>(null)
  const [connectPrompt, setConnectPrompt] = useState<ConnectorPromptMeta | null>(null)

  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('dsh_theme', theme)
  }, [theme])

  const flashToast = useCallback((msg: string) => { setToast(msg); setTimeout(() => setToast(cur => (cur === msg ? '' : cur)), 3200) }, [])
  const mobile = useMobileAccess()
  const wb = useWorkbenchData(activeId, setActiveId, flashToast, !mobile.locked && !mobile.checking, mobile.fleet.activeKey)
  const prevFleetKeyRef = useRef(mobile.fleet.activeKey)
  useEffect(() => {
    if (prevFleetKeyRef.current !== mobile.fleet.activeKey) { prevFleetKeyRef.current = mobile.fleet.activeKey; setActiveId('secretary') }
  }, [mobile.fleet.activeKey])

  useEffect(() => { localStorage.setItem('dsh.activeThreadId', activeId) }, [activeId])
  useEffect(() => {
    if (wb.bootstrapped && activeId !== 'secretary' && !wb.threads.some(t => t.id === activeId)) setActiveId('secretary')
  }, [wb.bootstrapped, wb.threads, activeId])

  useWorkbenchHotkeys({
    cmdK: () => setShowCmdK(v => !v),
    sidebar: () => setSidebarCollapsed(v => !v),
    dock: () => { setDockTab(activeIdRef.current === 'secretary' ? 'tasks' : 'diff'); setDockOpen(v => !v) },
  })

  const activeThread = useMemo(() => wb.threads.find(t => t.id === activeId), [wb.threads, activeId])
  const taskGroups = useMemo(() => classifyTaskGroups(wb.tasks), [wb.tasks])
  const attentionTasks = taskGroups.attention.length
  const queuedTasks = useMemo(() => wb.tasks.filter(t => t.status === 'queued').length, [wb.tasks])
  const runningTasks = Math.max(0, taskGroups.running.length - queuedTasks)
  const activeWorkflowsCount = useMemo(() => wb.workflowRuns.filter(r => r.status === 'running' || r.status === 'waiting_gate').length, [wb.workflowRuns])
  const activeSwarmsCount = useMemo(() => wb.swarms.filter(s => s.status === 'active').length, [wb.swarms])
  const focusBadgeCount = useMemo(
    () => computeFocusBadge({ rulings: wb.rulings, watches: wb.watches, threads: wb.threads, runs: wb.workflowRuns, attentionTasks }),
    [wb.rulings, wb.watches, wb.threads, wb.workflowRuns, attentionTasks],
  )

  const selectChannel = useCallback((id: string) => { setActiveId(id); setMobilePane('chat') }, [])
  const openDockPane = useCallback((tab: DockTabId) => { setDockTab(tab); setDockOpen(true); setMobilePane(paneForDockTab(tab)) }, [])
  const toggleDockTab = useCallback((tab: DockTabId) => {
    setDockOpen(open => (open && dockTab === tab ? false : true))
    setDockTab(tab)
    setMobilePane(paneForDockTab(tab))
  }, [dockTab])
  const handleDockTabChange = useCallback((tab: DockTabId) => { setDockTab(tab); setMobilePane(paneForDockTab(tab)) }, [])
  const handleCloseDock = useCallback(() => { setDockOpen(false); setMobilePane(p => (p === 'chat' || p === 'threads' ? p : 'chat')) }, [])
  const openTaskInspector = useCallback((taskId?: string) => { setSelectedTaskId(taskId ?? null); openDockPane('tasks') }, [openDockPane])
  const handleMobilePane = useCallback((pane: MobilePane) => {
    setMobilePane(pane)
    if (pane === 'threads') setSidebarCollapsed(false)
    else if (pane === 'diff') { setDockOpen(true); setDockTab(activeIdRef.current === 'secretary' ? 'tasks' : 'diff') }
    else if (pane === 'swarms') { setDockOpen(true); setDockTab('swarms') }
    else if (pane === 'focus') { setDockOpen(true); setDockTab('focus') }
  }, [])
  const handleToggleSidebar = useCallback(() => {
    if (window.innerWidth <= 768) { setMobilePane(p => (p === 'threads' ? 'chat' : 'threads')); setSidebarCollapsed(false) }
    else setSidebarCollapsed(v => !v)
  }, [])
  const handleSwarmUpdated = useCallback((sw: SwarmSummaryView) => {
    wb.setSwarms(prev => [sw, ...prev.filter(x => x.id !== sw.id)])
  }, [wb.setSwarms])

  useEffect(() => {
    const prefix = wb.rulings.length > 0 ? `[待裁 ${wb.rulings.length}] ` : ''
    document.title = `${prefix}${activeThread ? activeThread.title : '总秘频道'} · dsh-secretary`
  }, [wb.rulings.length, activeThread])

  const handleSend = async (payload: { text: string; delivery: 'auto' | 'steer' | 'queue' | 'interrupt'; files: string[]; attachmentIds: string[] }) => {
    if (activeThread) {
      const res = await api.sendThreadMessage(activeThread.id, payload)
      if (res.note) flashToast(res.note)
    } else if (wb.secBusyRef.current) {
      await api.steerSecretaryChat(payload.text, payload.delivery === 'queue' ? 'followUp' : 'steer')
    } else {
      wb.secBusyRef.current = true
      wb.setSecBusy(true)
      try { await api.sendSecretaryChat(payload.text) }
      finally { wb.secBusyRef.current = false; wb.setSecBusy(false); wb.setSecStream(''); wb.setSecTools([]) }
    }
  }

  const handleSlash = (cmd: string, arg: string) => runSlashCommand(cmd, arg, {
    activeThread, defaultWorkspaceId: wb.settings.workspaces[0]?.id, workflows: wb.workflows,
    setDockTab: handleDockTabChange, setDockOpen, setWorkflowRuns: wb.setWorkflowRuns,
    openRaceModal: prefill => { setRacePrefillPrompt(prefill); setShowRace(true) },
    openSwarmModal: prefill => { setSwarmPrefillGoal(prefill); setShowSwarm(true) },
    flashToast,
  })

  const openPrecipitatedDraft = (draft: WorkflowRecipe) => { setDraftRecipe(draft); setGovTab('recipes') }
  const handlePrecipitateActiveThread = async () => {
    if (!activeThread) return
    try { openPrecipitatedDraft((await api.precipitateWorkflow({ threadId: activeThread.id })).draft) }
    catch (e) { flashToast(e instanceof Error ? e.message : String(e)) }
  }
  const handleHashSwitch = async (target: string) => {
    if (target === 'secretary') { selectChannel('secretary'); return }
    if (activeThread) {
      await api.updateThread(activeThread.id, { harness: target as WorkerHarnessId })
      flashToast(`当前工位执行器已切换为 ${target}`)
    }
  }

  const fleetLabel = mobile.node?.nodeName || mobile.fleet.activeEntry?.nodeName || (mobile.isLoopback ? '本机' : '工作台')
  const fleetCount = mobile.fleet.entries.length + (isLoopbackHostname() ? 1 : 0)
  const fleetDrawer = showFleetDrawer && (
    <MobileFleetDrawer
      isLoopback={mobile.isLoopback} activeKey={mobile.fleet.activeKey} currentNode={mobile.node}
      entries={mobile.fleet.entries} relayNodes={mobile.relayNodes}
      onClose={() => setShowFleetDrawer(false)} onSelectKey={selectFleetKey}
      onSelectRelayNode={mobile.selectRelayNode} onRemoveKey={removeFleetKey}
      onAddEntry={entry => upsertFleetEntry(entry, true)} onToast={flashToast}
    />
  )

  if (mobile.checking) return <div className="mobile-lock-shell"><div className="mobile-lock-card muted">正在验证访问权限…</div></div>
  if (mobile.locked) return (
    <>
      <MobileLockScreen
        claiming={mobile.claiming} claimError={mobile.claimError} node={mobile.node}
        isRelayHub={mobile.isRelayHub} relayNodes={mobile.relayNodes} fleetCount={mobile.fleet.entries.length}
        onSelectRelayNode={mobile.selectRelayNode} onClaimPin={mobile.claimWithPin}
        onClaimPairUrl={mobile.claimWithPairUrl} onOpenFleetDrawer={() => setShowFleetDrawer(true)}
      />
      {fleetDrawer}
    </>
  )

  return (
    <div className="app-shell" data-mobile-pane={mobilePane}>
      <Topbar
        conn={wb.conn} activeThread={activeThread} toast={toast} dockOpen={dockOpen} dockTab={dockTab}
        attentionTasksCount={attentionTasks} runningTasksCount={runningTasks} queuedTasksCount={queuedTasks}
        totalTasksCount={wb.tasks.length} focusBadgeCount={focusBadgeCount}
        activeWorkflowsCount={activeWorkflowsCount} activeSwarmsCount={activeSwarmsCount}
        fleetLabel={fleetLabel} fleetCount={fleetCount} onOpenFleet={() => setShowFleetDrawer(true)}
        onToggleSidebar={handleToggleSidebar} onOpenDock={toggleDockTab}
        onPrecipitateThread={activeThread ? () => void handlePrecipitateActiveThread() : undefined}
        onToast={flashToast}
      />

      <div className="workspace-body">
        <ThreadSidebar
          collapsed={sidebarCollapsed} activeId={activeId} dockOpen={dockOpen} dockTab={dockTab} theme={theme}
          threads={wb.threads} workspaces={wb.settings.workspaces} pendingRulingsCount={wb.rulings.length}
          focusBadgeCount={focusBadgeCount} attentionTasksCount={attentionTasks} runningTasksCount={runningTasks}
          queuedTasksCount={queuedTasks} totalTasksCount={wb.tasks.length} secretaryBusy={wb.secBusy}
          isLoopback={mobile.isLoopback} onOpenMobilePair={() => setShowMobilePair(true)}
          onMobileLogout={() => void mobile.logout()} onSelect={selectChannel}
          onOpenFocus={() => toggleDockTab('focus')} onOpenTasks={() => toggleDockTab('tasks')}
          onOpenNew={wsId => { setNewWsId(wsId); setShowNew(true) }}
          onOpenRace={() => { setRacePrefillPrompt(''); setShowRace(true) }}
          onOpenSwarm={() => { setSwarmPrefillGoal(''); setShowSwarm(true) }}
          onOpenImport={() => setShowImport(true)} onOpenGov={setGovTab} onOpenCmdK={() => setShowCmdK(true)}
          onToggleTheme={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
          onArchive={id => { void api.updateThread(id, { archived: true }).then(() => { if (activeId === id) setActiveId('secretary') }) }}
          onRename={(id, title) => { void api.updateThread(id, { title }).then(th => { wb.setThreads(prev => prev.map(x => x.id === id ? { ...x, title: th.title } : x)); flashToast('已重命名工位') }) }}
          onDelete={id => { void api.deleteThread(id) }}
        />

        <main className="main-stage">
          <TimelineList
            mode={activeThread ? 'thread' : 'secretary'} items={wb.timeline} feed={wb.feed} tasks={wb.tasks}
            secretaryStreamText={wb.secStream} secretaryTools={wb.secTools} hasMore={wb.hasMore}
            onLoadMore={() => { if (activeThread) void wb.loadMoreTimeline(activeThread.id) }}
            onStarterPick={text => setDrafts(prev => ({ ...prev, [activeId]: text }))}
            onOpenTask={openTaskInspector} onOpenThread={selectChannel} onOpenFocus={() => openDockPane('focus')}
            onSendPlanFeedback={text => handleSend({ text, delivery: 'auto', files: [], attachmentIds: [] })}
            connectors={wb.connectors} onConnectPrompt={setConnectPrompt}
          />
          <RichComposer
            mode={activeThread ? 'thread' : 'secretary'} threadId={activeThread?.id}
            workspaceId={activeThread?.workspaceId ?? wb.settings.workspaces[0]?.id}
            harnessLabel={activeThread ? `${activeThread.harness} · ${activeThread.editMode}` : '总秘 (零执行)'}
            busy={activeThread ? (activeThread.status === 'running' || activeThread.status === 'waiting_approval') : wb.secBusy}
            canSteer={activeThread ? activeThread.canSteer : true}
            queuedMessages={activeThread?.queuedMessages ?? []} queueHeld={activeThread?.queueHeld}
            pendingRulings={wb.rulings} workflows={wb.workflows} draftValue={drafts[activeId] ?? ''}
            onDraftChange={val => setDrafts(prev => ({ ...prev, [activeId]: val }))}
            onSend={handleSend}
            onAbort={async () => { if (activeThread) await api.abortThread(activeThread.id); else await api.abortSecretaryChat() }}
            onPromoteQueue={async qid => { if (activeThread) await api.promoteQueued(activeThread.id, qid) }}
            onRemoveQueue={async qid => { if (activeThread) await api.removeQueued(activeThread.id, qid) }}
            onSlashAction={handleSlash} onHashSwitch={handleHashSwitch} onResolveRuling={wb.resolveRuling}
          />
        </main>

        <DiffDock
          open={dockOpen} activeTab={dockTab} thread={activeThread} threads={wb.threads} tasks={wb.tasks}
          rulings={wb.rulings} grants={wb.grants} watches={wb.watches} workspaces={wb.settings.workspaces}
          focusBadgeCount={focusBadgeCount} workflowRuns={wb.workflowRuns} workItems={wb.workItems}
          swarms={wb.swarms} recentSwarmPosts={wb.recentSwarmPosts} selectedSwarmId={selectedSwarmId}
          harnesses={wb.harnesses} providers={wb.providers} selectedTaskId={selectedTaskId}
          onSelectTask={setSelectedTaskId} onSelectSwarm={setSelectedSwarmId} onSwarmUpdated={handleSwarmUpdated}
          onOpenNewSwarm={() => { setSwarmPrefillGoal(''); setShowSwarm(true) }}
          onOpenThread={selectChannel} onResolveRuling={wb.resolveRuling} onRevokeGrant={wb.revokeGrant}
          onTabChange={handleDockTabChange} onClose={handleCloseDock}
          onThreadUpdated={() => void api.listThreads().then(wb.setThreads)}
          onTaskUpdated={wb.refreshTasks} onFocusRefresh={wb.refreshFocus}
          onWorkflowRefresh={() => void api.listWorkflowRuns().then(wb.setWorkflowRuns)}
          onPrecipitateDraft={openPrecipitatedDraft} onOpenConnectors={() => setGovTab('connectors')}
          onSpawnedThread={(th, prompt) => { wb.setThreads(prev => [th, ...prev.filter(x => x.id !== th.id)]); selectChannel(th.id); setDrafts(prev => ({ ...prev, [th.id]: prompt })) }}
          onPrefillPrompt={prompt => setDrafts(prev => ({ ...prev, [activeId]: prompt }))} onToast={flashToast}
        />
      </div>

      <MobileTabBar
        activePane={mobilePane} hasActiveThread={Boolean(activeThread)}
        focusBadgeCount={focusBadgeCount} activeSwarmsCount={activeSwarmsCount} onSelectPane={handleMobilePane}
      />

      <WorkbenchModals
        activeThread={activeThread} threads={wb.threads} settings={wb.settings} harnesses={wb.harnesses}
        providers={wb.providers} workflows={wb.workflows} connectors={wb.connectors} connectorPresets={wb.connectorPresets}
        showNew={showNew} newWsId={newWsId} showImport={showImport} showRace={showRace} racePrefillPrompt={racePrefillPrompt}
        showSwarm={showSwarm} swarmPrefillGoal={swarmPrefillGoal} showCmdK={showCmdK} govTab={govTab}
        draftRecipe={draftRecipe} connectPrompt={connectPrompt} showMobilePair={showMobilePair}
        onCloseNew={() => setShowNew(false)} onCloseImport={() => setShowImport(false)}
        onCloseRace={() => setShowRace(false)} onCloseSwarm={() => setShowSwarm(false)}
        onCloseCmdK={() => setShowCmdK(false)} onCloseGov={() => setGovTab(null)}
        onCloseConnect={() => setConnectPrompt(null)} onCloseMobilePair={() => setShowMobilePair(false)}
        onConsumeDraft={() => setDraftRecipe(null)} onSetThreads={wb.setThreads}
        onSetSwarms={wb.setSwarms} onSetConnectors={wb.setConnectors} onSelectActiveId={selectChannel}
        onOpenDockTab={openDockPane} onToggleDockTab={toggleDockTab}
        onToggleTheme={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
        onOpenNew={() => { setNewWsId(undefined); setShowNew(true) }} onOpenImport={() => setShowImport(true)}
        onOpenGov={setGovTab} onSelectSwarm={setSelectedSwarmId}
        onRefreshBootstrap={() => void wb.bootstrap()} flashToast={flashToast}
      />
      {fleetDrawer}
    </div>
  )
}
