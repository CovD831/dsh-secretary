/** dsh-secretary v4 主指挥台组合根：双轨频道状态机（总秘 + 直连工位）、快捷键、弹窗与按需右栏。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CmdKModal } from './components/CmdKModal'
import { RichComposer } from './components/composer/RichComposer'
import { DiffDock, type DockTabId } from './components/dock/DiffDock'
import { ConnectorConnectModal } from './components/governance/ConnectorConnectModal'
import { GovernanceModal, type GovTabId } from './components/governance/GovernanceModal'
import { ImportSessionModal, NewThreadModal } from './components/sidebar/NewThreadModal'
import { ThreadSidebar } from './components/sidebar/ThreadSidebar'
import { TimelineList } from './components/timeline/TimelineList'
import { Topbar } from './components/Topbar'
import { useWorkbenchData } from './hooks/useWorkbenchData'
import { useWorkbenchHotkeys } from './hooks/useWorkbenchHotkeys'
import { api } from './lib/api'
import { computeFocusBadge } from './lib/focus-count'
import { classifyTaskGroups } from './lib/summary-cleaner'
import type { ConnectorPromptMeta, WorkerHarnessId, WorkflowRecipe } from './types'

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => (localStorage.getItem('dsh_theme') === 'dark' ? 'dark' : 'light'))
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [dockOpen, setDockOpen] = useState(false)
  const [dockTab, setDockTab] = useState<DockTabId>('tasks')
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [activeId, setActiveId] = useState<string>(() => localStorage.getItem('dsh.activeThreadId') || 'secretary')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [toast, setToast] = useState('')
  const [showNew, setShowNew] = useState(false)
  const [newWsId, setNewWsId] = useState<string | undefined>(undefined)
  const [showImport, setShowImport] = useState(false)
  const [showCmdK, setShowCmdK] = useState(false)
  const [govTab, setGovTab] = useState<GovTabId | null>(null)
  const [draftRecipe, setDraftRecipe] = useState<WorkflowRecipe | null>(null)
  const [connectPrompt, setConnectPrompt] = useState<ConnectorPromptMeta | null>(null)

  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('dsh_theme', theme)
  }, [theme])

  const flashToast = useCallback((msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(cur => (cur === msg ? '' : cur)), 3200)
  }, [])

  const wb = useWorkbenchData(activeId, setActiveId, flashToast)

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
  const focusBadgeCount = useMemo(
    () => computeFocusBadge({ rulings: wb.rulings, watches: wb.watches, threads: wb.threads, runs: wb.workflowRuns, attentionTasks }),
    [wb.rulings, wb.watches, wb.threads, wb.workflowRuns, attentionTasks],
  )

  const toggleDockTab = useCallback((tab: DockTabId) => { setDockOpen(open => (open && dockTab === tab ? false : true)); setDockTab(tab) }, [dockTab])
  const openTaskInspector = useCallback((taskId?: string) => { setSelectedTaskId(taskId ?? null); setDockTab('tasks'); setDockOpen(true) }, [])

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

  const handleSlash = async (cmd: string, arg: string): Promise<boolean> => {
    if (cmd === '/diff' || cmd === '/persist') {
      if (cmd === '/persist' && !activeThread) { flashToast('请先进入直连工位再配置持续交付'); return true }
      setDockTab(activeThread ? 'diff' : 'tasks'); setDockOpen(true); return true
    }
    if (cmd === '/clear' && !activeThread) { await api.resetSecretaryChat(); flashToast('总秘上下文已归档重置'); return true }
    if (cmd === '/handoff' && activeThread) {
      const target = (arg.trim().split(/\s+/)[0] || 'claude') as WorkerHarnessId
      await api.handoffThread(activeThread.id, target, arg.trim().slice(target.length).trim() || undefined)
      flashToast(`已交接给 ${target}`)
      return true
    }
    if (cmd === '/review' && activeThread) {
      await api.sendThreadMessage(activeThread.id, { text: '请先审阅当前工作区全部改动，指出潜在边界 Bug、安全风险与测试缺口。', delivery: 'auto' })
      return true
    }
    const recipe = wb.workflows.find(r => `/${r.id}` === cmd)
    if (recipe) {
      if (!arg.trim()) { flashToast(`请在 ${cmd} 后补充具体任务描述`); return true }
      const wsId = activeThread?.workspaceId ?? wb.settings.workspaces[0]?.id
      const run = await api.runWorkflow(recipe.id, { input: arg.trim(), ...(wsId ? { workspaceId: wsId } : {}) })
      wb.setWorkflowRuns(prev => [run, ...prev.filter(r => r.id !== run.id)])
      setDockTab('workflows'); setDockOpen(true)
      flashToast(`已启动协同工作流 /${recipe.id}`)
      return true
    }
    return false
  }

  const openPrecipitatedDraft = (draft: WorkflowRecipe) => { setDraftRecipe(draft); setGovTab('recipes') }
  const handlePrecipitateActiveThread = async () => {
    if (!activeThread) return
    try { openPrecipitatedDraft((await api.precipitateWorkflow({ threadId: activeThread.id })).draft) }
    catch (e) { flashToast(e instanceof Error ? e.message : String(e)) }
  }

  const handleHashSwitch = async (target: string) => {
    if (target === 'secretary') { setActiveId('secretary'); return }
    if (activeThread) {
      await api.updateThread(activeThread.id, { harness: target as WorkerHarnessId })
      flashToast(`当前工位执行器已切换为 ${target}`)
    }
  }

  return (
    <div className="app-shell">
      <Topbar
        conn={wb.conn}
        activeThread={activeThread}
        toast={toast}
        dockOpen={dockOpen}
        dockTab={dockTab}
        attentionTasksCount={attentionTasks}
        runningTasksCount={runningTasks}
        queuedTasksCount={queuedTasks}
        totalTasksCount={wb.tasks.length}
        focusBadgeCount={focusBadgeCount}
        activeWorkflowsCount={activeWorkflowsCount}
        onToggleSidebar={() => setSidebarCollapsed(v => !v)}
        onOpenDock={toggleDockTab}
        onPrecipitateThread={activeThread ? () => void handlePrecipitateActiveThread() : undefined}
        onToast={flashToast}
      />

      <div className="workspace-body">
        <ThreadSidebar
          collapsed={sidebarCollapsed}
          activeId={activeId}
          dockOpen={dockOpen}
          dockTab={dockTab}
          theme={theme}
          threads={wb.threads}
          workspaces={wb.settings.workspaces}
          pendingRulingsCount={wb.rulings.length}
          focusBadgeCount={focusBadgeCount}
          attentionTasksCount={attentionTasks}
          runningTasksCount={runningTasks}
          queuedTasksCount={queuedTasks}
          totalTasksCount={wb.tasks.length}
          secretaryBusy={wb.secBusy}
          onSelect={setActiveId}
          onOpenFocus={() => toggleDockTab('focus')}
          onOpenTasks={() => toggleDockTab('tasks')}
          onOpenNew={wsId => { setNewWsId(wsId); setShowNew(true) }}
          onOpenImport={() => setShowImport(true)}
          onOpenGov={setGovTab}
          onOpenCmdK={() => setShowCmdK(true)}
          onToggleTheme={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
          onArchive={id => { void api.updateThread(id, { archived: true }).then(() => { if (activeId === id) setActiveId('secretary') }) }}
          onRename={(id, title) => { void api.updateThread(id, { title }).then(th => { wb.setThreads(prev => prev.map(x => x.id === id ? { ...x, title: th.title } : x)); flashToast('已重命名工位') }) }}
          onDelete={id => { void api.deleteThread(id) }}
        />

        <main className="main-stage">
          <TimelineList
            mode={activeThread ? 'thread' : 'secretary'}
            items={wb.timeline}
            feed={wb.feed}
            tasks={wb.tasks}
            secretaryStreamText={wb.secStream}
            secretaryTools={wb.secTools}
            hasMore={wb.hasMore}
            onLoadMore={() => { if (activeThread) void wb.loadMoreTimeline(activeThread.id) }}
            onStarterPick={text => setDrafts(prev => ({ ...prev, [activeId]: text }))}
            onOpenTask={openTaskInspector}
            onOpenThread={setActiveId}
            onOpenFocus={() => { setDockTab('focus'); setDockOpen(true) }}
            onSendPlanFeedback={text => handleSend({ text, delivery: 'auto', files: [], attachmentIds: [] })}
            connectors={wb.connectors} onConnectPrompt={setConnectPrompt}
          />

          <RichComposer
            mode={activeThread ? 'thread' : 'secretary'}
            threadId={activeThread?.id}
            workspaceId={activeThread?.workspaceId ?? wb.settings.workspaces[0]?.id}
            harnessLabel={activeThread ? `${activeThread.harness} · ${activeThread.editMode}` : '总秘 (零执行)'}
            busy={activeThread ? (activeThread.status === 'running' || activeThread.status === 'waiting_approval') : wb.secBusy}
            canSteer={activeThread ? activeThread.canSteer : true}
            queuedMessages={activeThread?.queuedMessages ?? []}
            queueHeld={activeThread?.queueHeld}
            pendingRulings={wb.rulings}
            workflows={wb.workflows}
            draftValue={drafts[activeId] ?? ''}
            onDraftChange={val => setDrafts(prev => ({ ...prev, [activeId]: val }))}
            onSend={handleSend}
            onAbort={async () => { if (activeThread) await api.abortThread(activeThread.id); else await api.abortSecretaryChat() }}
            onPromoteQueue={async qid => { if (activeThread) await api.promoteQueued(activeThread.id, qid) }}
            onRemoveQueue={async qid => { if (activeThread) await api.removeQueued(activeThread.id, qid) }}
            onSlashAction={handleSlash}
            onHashSwitch={handleHashSwitch}
            onResolveRuling={wb.resolveRuling}
          />
        </main>

        <DiffDock
          open={dockOpen}
          activeTab={dockTab}
          thread={activeThread}
          threads={wb.threads}
          tasks={wb.tasks}
          rulings={wb.rulings}
          grants={wb.grants}
          watches={wb.watches}
          workspaces={wb.settings.workspaces}
          focusBadgeCount={focusBadgeCount}
          workflowRuns={wb.workflowRuns}
          workItems={wb.workItems}
          selectedTaskId={selectedTaskId}
          onSelectTask={setSelectedTaskId}
          onOpenThread={setActiveId}
          onResolveRuling={wb.resolveRuling}
          onRevokeGrant={wb.revokeGrant}
          onTabChange={setDockTab}
          onClose={() => setDockOpen(false)}
          onThreadUpdated={() => void api.listThreads().then(wb.setThreads)}
          onTaskUpdated={wb.refreshTasks}
          onFocusRefresh={wb.refreshFocus}
          onWorkflowRefresh={() => void api.listWorkflowRuns().then(wb.setWorkflowRuns)}
          onPrecipitateDraft={openPrecipitatedDraft}
          onOpenConnectors={() => setGovTab('connectors')}
          onSpawnedThread={(th, prompt) => { wb.setThreads(prev => [th, ...prev.filter(x => x.id !== th.id)]); setActiveId(th.id); setDrafts(prev => ({ ...prev, [th.id]: prompt })) }}
          onPrefillPrompt={prompt => setDrafts(prev => ({ ...prev, [activeId]: prompt }))}
          onToast={flashToast}
        />
      </div>

      {showNew && (
        <NewThreadModal
          workspaces={wb.settings.workspaces}
          harnesses={wb.harnesses}
          providers={wb.providers}
          profiles={wb.settings.profiles}
          defaultHarness={wb.settings.harnesses?.defaults?.coding ?? 'pi'}
          initialWorkspaceId={newWsId}
          onClose={() => setShowNew(false)}
          onCreated={th => { wb.setThreads(prev => [th, ...prev.filter(x => x.id !== th.id)]); setActiveId(th.id) }}
        />
      )}
      {showImport && (
        <ImportSessionModal
          onClose={() => setShowImport(false)}
          onImported={th => { wb.setThreads(prev => [th, ...prev.filter(x => x.id !== th.id)]); setActiveId(th.id); flashToast('已接管本机历史会话') }}
        />
      )}
      {govTab && (
        <GovernanceModal
          initialTab={govTab}
          settings={wb.settings}
          providers={wb.providers}
          harnesses={wb.harnesses}
          workflows={wb.workflows}
          draftRecipe={draftRecipe}
          onConsumeDraft={() => setDraftRecipe(null)}
          onStartedWorkflow={() => { setDockTab('workflows'); setDockOpen(true) }}
          onClose={() => setGovTab(null)}
          onRefresh={() => void wb.bootstrap()}
        />
      )}
      {showCmdK && (
        <CmdKModal
          threads={wb.threads}
          onClose={() => setShowCmdK(false)}
          onSelectChannel={setActiveId}
          onNewThread={() => { setNewWsId(undefined); setShowNew(true) }}
          onImportSession={() => setShowImport(true)}
          onToggleDiff={() => toggleDockTab(activeThread ? 'diff' : 'tasks')}
          onToggleTheme={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
          onOpenGov={setGovTab}
        />
      )}
      {connectPrompt && (
        <ConnectorConnectModal
          initial={{ mode: 'prompt', prompt: connectPrompt, existing: wb.connectors.find(c => c.id === connectPrompt.id || (connectPrompt.preset !== 'custom' && c.preset === connectPrompt.preset)) }}
          presets={wb.connectorPresets} onClose={() => setConnectPrompt(null)}
          onConnected={(_c, items, msg) => { wb.setConnectors(items); setConnectPrompt(null); flashToast(msg) }}
        />
      )}
    </div>
  )
}
