/** 右侧按需 Dock：直连工位 Live Diff 审查 + GitHub Issues/PR + 后台工作 L1/L2/L3 无损分诊与详情审阅。 */
import { Bell, RefreshCw, X } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { api } from '../../lib/api'
import { canShowSwarmSurface, canShowWorkflowSurface } from '../../lib/calm-surface'
import type { ApprovalGrant, ApprovalGrantScope, EvalProposalItem, HarnessProbe, MemoryAttentionView, MergePreflight, ProviderSummary, RulingItem, StructuredDiff, SwarmPostView, SwarmSummaryView, TaskDetailTab, TaskRecord, ThreadRecord, WatchItem, WorkItemRecord, WorkflowRecipe, WorkflowRunRecord, WorkspaceDef } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { DiffDockThreadPane } from './DiffDockThreadPane'
import { FocusInboxPanel } from './FocusInboxPanel'
import { GitHubTrackerPanel } from './GitHubTrackerPanel'
import { RemoteScreenPane } from './RemoteScreenPane'
import { SwarmBoardPanel } from './SwarmBoardPanel'
import { TaskDetailPanel } from './TaskDetailPanel'
import { TaskListPanel } from './TaskListPanel'
import { WorkflowRunPanel } from './WorkflowRunPanel'

const PixelStudioPane = lazy(() => import('../studio/PixelStudioPane'))

export type DockTabId = 'focus' | 'diff' | 'swarms' | 'tasks' | 'workflows' | 'github' | 'studio' | 'screen'
type BgTabId = 'swarms' | 'tasks' | 'workflows' | 'github'
const BG_TABS: ReadonlyArray<{ readonly id: BgTabId; readonly label: string }> = [
  { id: 'swarms', label: '蜂群' },
  { id: 'tasks', label: '任务' },
  { id: 'workflows', label: '流水线' },
  { id: 'github', label: 'GitHub' },
]
const isBgTab = (t: DockTabId): t is BgTabId => t === 'swarms' || t === 'tasks' || t === 'workflows' || t === 'github'

interface DiffDockProps {
  readonly open: boolean
  readonly activeTab: DockTabId
  readonly theme: 'light' | 'dark'
  readonly advancedMode?: boolean
  readonly thread?: ThreadRecord
  readonly threads: readonly ThreadRecord[]
  readonly reviewedThreads?: Readonly<Record<string, string>>
  readonly tasks: readonly TaskRecord[]
  readonly rulings: readonly RulingItem[]
  readonly grants: readonly ApprovalGrant[]
  readonly watches: readonly WatchItem[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly focusBadgeCount: number
  readonly dreamerRunning?: boolean
  readonly memoryAttention?: readonly MemoryAttentionView[]
  readonly evalProposals?: readonly EvalProposalItem[]
  readonly secBusy?: boolean
  readonly onResolveMemoryAttention?: (id: string, action: 'approve' | 'dismiss') => Promise<void>
  readonly onAdoptProposal?: (item: EvalProposalItem) => Promise<void>
  readonly onOpenModules?: () => void
  readonly workflowRuns: readonly WorkflowRunRecord[]
  readonly workItems: readonly WorkItemRecord[]
  readonly swarms: readonly SwarmSummaryView[]
  readonly recentSwarmPosts: readonly SwarmPostView[]
  readonly selectedSwarmId: string | null
  readonly harnesses: readonly HarnessProbe[]
  readonly providers: readonly ProviderSummary[]
  readonly selectedTaskId: string | null
  readonly taskDetailTab?: TaskDetailTab
  readonly taskDetailTabSeq?: number
  readonly onSelectTask: (id: string | null) => void
  readonly onSelectSwarm: (id: string) => void
  readonly onSwarmUpdated: (swarm: SwarmSummaryView) => void
  readonly onOpenNewSwarm?: () => void
  readonly onOpenThread: (id: string, view?: DesktopSessionView) => void
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope) => Promise<void>
  readonly onRevokeGrant: (id: string) => Promise<void>
  readonly onTabChange: (t: DockTabId) => void
  readonly onClose: () => void
  readonly onThreadUpdated: () => void
  readonly onTaskUpdated: () => void
  readonly onFocusRefresh: () => void
  readonly onWorkflowRefresh: () => void
  readonly onPrecipitateDraft: (draft: WorkflowRecipe) => void
  readonly onOpenConnectors?: () => void
  readonly onSpawnedThread?: (thread: ThreadRecord, prefillPrompt: string) => void
  readonly onPrefillPrompt?: (prompt: string) => void
  readonly onToast: (msg: string) => void
}

const clampDockW = (w: number) => Math.min(920, Math.max(300, Math.round(w)))

export function DiffDock(props: DiffDockProps) {
  const [diff, setDiff] = useState<StructuredDiff | null>(null)
  const [preflight, setPreflight] = useState<MergePreflight | null>(null)
  const [selectedPath, setSelectedPath] = useState('')
  const [loading, setLoading] = useState(false)
  const [banner, setBanner] = useState('')
  const [dragging, setDragging] = useState(false)
  const [rememberedBgTab, setRememberedBgTab] = useState<BgTabId | null>(null)
  const showSwarms = canShowSwarmSurface(props.advancedMode, props.swarms)
  const showWorkflows = canShowWorkflowSurface(props.advancedMode, props.workflowRuns)
  const isHiddenBg = (t: DockTabId) => (t === 'swarms' && !showSwarms) || (t === 'workflows' && !showWorkflows)

  useEffect(() => {
    if (isHiddenBg(props.activeTab)) {
      props.onTabChange('tasks')
      setRememberedBgTab(prev => (prev && isHiddenBg(prev) ? 'tasks' : prev))
      return
    }
    setRememberedBgTab(prev => (prev && isHiddenBg(prev) ? null : (isBgTab(props.activeTab) ? props.activeTab : prev)))
  }, [showSwarms, showWorkflows, props.activeTab, props.onTabChange])

  const threadRef = useRef(props.thread)
  threadRef.current = props.thread
  const prevStatusRef = useRef<{ id?: string; status?: ThreadRecord['status'] }>({})
  const diffStatKey = props.thread?.diffStat
    ? `${props.thread.diffStat.files}:${props.thread.diffStat.additions}:${props.thread.diffStat.deletions}`
    : ''
  const prevDiffKeyRef = useRef<{ id?: string; key: string }>({ key: '' })

  const loadDiff = useCallback(async (preserveBanner = false) => {
    const th = threadRef.current
    if (!th) { setDiff(null); setPreflight(null); return }
    setLoading(true)
    if (!preserveBanner) setBanner('')
    try {
      const d = await api.getThreadDiff(th.id)
      setDiff(d)
      setSelectedPath(prev => (d.files.some(f => f.path === prev) ? prev : (d.files[0]?.path ?? '')))
      if (th.editMode === 'worktree' && th.branch && !th.worktreeMergedAt && !th.worktreeCleanedAt) {
        const pf = await api.getThreadPreflight(th.id).catch(() => null)
        setPreflight(pf)
      } else setPreflight(null)
    } catch (e) {
      setBanner(e instanceof Error ? e.message : String(e))
    } finally { setLoading(false) }
  }, [])

  useEffect(() => {
    try {
      const raw = Number(localStorage.getItem('dsh.dock.width'))
      if (Number.isFinite(raw) && raw > 0) document.documentElement.style.setProperty('--dock-w', `${clampDockW(raw)}px`)
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    setBanner('')
  }, [props.thread?.id, props.activeTab])

  useEffect(() => {
    if (props.open && props.activeTab === 'diff') void loadDiff(false)
  }, [props.open, props.activeTab, props.thread?.id, loadDiff])

  useEffect(() => {
    const curId = props.thread?.id
    const curStatus = props.thread?.status
    const prev = prevStatusRef.current
    const prevDiff = prevDiffKeyRef.current
    prevStatusRef.current = { id: curId, status: curStatus }
    prevDiffKeyRef.current = { id: curId, key: diffStatKey }
    if (!props.open || props.activeTab !== 'diff' || !curId || prev.id !== curId) return
    const settled = prev.status === 'running' && (curStatus === 'idle' || curStatus === 'resting' || curStatus === 'error')
    const diffStatChanged = prevDiff.id === curId && prevDiff.key !== diffStatKey
    if (settled || diffStatChanged) void loadDiff(true)
  }, [props.open, props.activeTab, props.thread?.id, props.thread?.status, diffStatKey, loadDiff])

  const startResize = (e: ReactPointerEvent<HTMLButtonElement>) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = e.currentTarget.parentElement?.getBoundingClientRect().width || 520
    let lastW = clampDockW(startW)
    setDragging(true)
    const onMove = (ev: PointerEvent) => {
      lastW = clampDockW(startW + (startX - ev.clientX))
      document.documentElement.style.setProperty('--dock-w', `${lastW}px`)
    }
    const onUp = () => {
      setDragging(false)
      try { localStorage.setItem('dsh.dock.width', String(lastW)) } catch { /* ignore */ }
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const selectedTask = useMemo(
    () => (props.selectedTaskId ? props.tasks.find(t => t.id === props.selectedTaskId) : undefined),
    [props.tasks, props.selectedTaskId],
  )
  const activeSwarmsCount = useMemo(() => props.swarms.filter(s => s.status === 'active').length, [props.swarms])
  const isDiffMode = props.activeTab === 'diff' && Boolean(props.thread)
  const isViewportMode = props.activeTab === 'studio' || props.activeTab === 'screen'
  const bgActive = isBgTab(props.activeTab)
  const focusActive = !isDiffMode && !isViewportMode && !bgActive
  const visibleBgTabs = useMemo(() => BG_TABS.filter(t => (t.id === 'swarms' ? showSwarms : t.id === 'workflows' ? showWorkflows : true)), [showSwarms, showWorkflows])
  const openBgPanel = () => {
    const fallback: BgTabId = showSwarms && activeSwarmsCount > 0 ? 'swarms' : 'tasks'
    props.onTabChange(rememberedBgTab && !isHiddenBg(rememberedBgTab) ? rememberedBgTab : fallback)
  }
  const refreshInfo: { readonly title: string; readonly onClick: () => void } | null = isDiffMode
    ? { title: '刷新 Diff', onClick: () => void loadDiff() }
    : focusActive ? { title: '刷新待你处理', onClick: props.onFocusRefresh }
    : props.activeTab === 'tasks' ? { title: '刷新后台任务', onClick: props.onTaskUpdated }
    : showWorkflows && props.activeTab === 'workflows' ? { title: '刷新流水线', onClick: props.onWorkflowRefresh }
    : null

  return (
    <aside className={`right-dock${props.open ? '' : ' is-closed'}`} aria-label="Diff 审阅、实景视口与后台工作">
      <button type="button" className={`dock-resizer${dragging ? ' is-dragging' : ''}`} aria-label="拖拽调整右侧栏宽度" onPointerDown={startResize} />
      <div className="dock-head">
        <div className="dock-tabs">
          {isDiffMode ? (
            <span className="dock-diff-title">变更审阅{diff ? ` (${diff.files.length} 文件)` : ''}</span>
          ) : isViewportMode ? (
            props.advancedMode ? (
              <>
                <button type="button" className={`dock-tab${props.activeTab === 'studio' ? ' is-active' : ''}`} onClick={() => props.onTabChange('studio')}>像素工作室</button>
                <button type="button" className={`dock-tab${props.activeTab === 'screen' ? ' is-active' : ''}`} onClick={() => props.onTabChange('screen')}>远程屏幕</button>
              </>
            ) : (
              <span className="dock-diff-title">像素工坊</span>
            )
          ) : (
            <>
              <button type="button" className={`dock-tab${focusActive ? ' is-active' : ''}`} onClick={() => props.onTabChange('focus')}>
                待你处理{props.focusBadgeCount > 0 && <span className="pill pill-rust tabular">{props.focusBadgeCount}</span>}
              </button>
              <button type="button" className={`dock-tab${bgActive ? ' is-active' : ''}`} onClick={openBgPanel}>后台动态</button>
            </>
          )}
        </div>
        <div className="topbar-group">
          {refreshInfo && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={refreshInfo.onClick} disabled={isDiffMode && loading} title={refreshInfo.title}>
              <RefreshCw size={13} />
            </button>
          )}
          {(isDiffMode || (isViewportMode && props.focusBadgeCount > 0)) && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onTabChange('focus')} title="切换到待你处理">
              <Bell size={13} />{props.focusBadgeCount > 0 && <span className="pill pill-rust tabular">{props.focusBadgeCount}</span>}
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose} title="收起右侧栏"><X size={14} /></button>
        </div>
      </div>
      {bgActive && (
        <div className="dock-subpills" role="tablist" aria-label="后台动态分类">
          {visibleBgTabs.map(t => {
            const count = t.id === 'swarms' ? activeSwarmsCount : t.id === 'tasks' ? props.tasks.length : t.id === 'workflows' ? props.workflowRuns.length : 0
            return (
              <button key={t.id} type="button" role="tab" aria-selected={props.activeTab === t.id} className={`dock-subpill${props.activeTab === t.id ? ' is-active' : ''}`} onClick={() => props.onTabChange(t.id)}>
                {t.label}{count > 0 ? ` ${count}` : ''}
              </button>
            )
          })}
        </div>
      )}

      <div className="dock-body">
        {banner && <div className="banner-info">{banner}</div>}

        {focusActive ? (
          <FocusInboxPanel
            rulings={props.rulings} grants={props.grants} watches={props.watches} workItems={props.workItems} threads={props.threads}
            tasks={props.tasks} workflowRuns={props.workflowRuns} workspaces={props.workspaces}
            memoryAttention={props.memoryAttention} evalProposals={props.evalProposals} secBusy={props.secBusy}
            onResolveMemoryAttention={props.onResolveMemoryAttention} onAdoptProposal={props.onAdoptProposal} onOpenModules={props.onOpenModules}
            onResolveRuling={props.onResolveRuling} onRevokeGrant={props.onRevokeGrant} onOpenThread={props.onOpenThread}
            onOpenTask={tid => { props.onSelectTask(tid); props.onTabChange('tasks') }} onOpenWorkflows={() => props.onTabChange('workflows')}
            onRefreshFocus={props.onFocusRefresh} onRefreshWorkflows={props.onWorkflowRefresh} onToast={props.onToast}
          />
        ) : props.activeTab === 'studio' ? (
          <Suspense fallback={<div className="muted">正在加载工作室…</div>}>
            <PixelStudioPane
              theme={props.theme} threads={props.threads} reviewedThreads={props.reviewedThreads} tasks={props.tasks} rulings={props.rulings}
              secBusy={Boolean(props.secBusy)} focusBadgeCount={props.focusBadgeCount}
              dreamerRunning={props.dreamerRunning} onOpenThread={props.onOpenThread}
              onResolveRuling={props.onResolveRuling} onThreadUpdated={props.onThreadUpdated} onToast={props.onToast}
              onOpenTask={id => { props.onSelectTask(id ?? null); props.onTabChange('tasks') }}
              onOpenFocus={() => props.onTabChange('focus')}
            />
          </Suspense>
        ) : props.activeTab === 'screen' ? (
          <RemoteScreenPane onToast={props.onToast} />
        ) : props.activeTab === 'diff' && props.thread ? (
          <DiffDockThreadPane
            thread={props.thread} threads={props.threads} diff={diff} preflight={preflight} loading={loading}
            selectedPath={selectedPath} onSelectPath={setSelectedPath} onOpenThread={props.onOpenThread}
            onRefresh={loadDiff} onBanner={setBanner} onThreadUpdated={props.onThreadUpdated} onToast={props.onToast}
          />
        ) : showSwarms && props.activeTab === 'swarms' ? (
          <SwarmBoardPanel
            swarms={props.swarms} recentPosts={props.recentSwarmPosts} selectedSwarmId={props.selectedSwarmId} threads={props.threads}
            harnesses={props.harnesses} providers={props.providers} onSelectSwarm={props.onSelectSwarm}
            onSwarmUpdated={props.onSwarmUpdated} onOpenThread={props.onOpenThread} onThreadUpdated={props.onThreadUpdated}
            onOpenNewSwarm={() => props.onOpenNewSwarm?.()} onToast={props.onToast}
          />
        ) : props.activeTab === 'github' ? (
          <GitHubTrackerPanel
            workspaces={props.workspaces} activeWorkspaceId={props.thread?.workspaceId} activeThread={props.thread}
            onSpawnedThread={props.onSpawnedThread} onPrefillPrompt={props.onPrefillPrompt}
            onOpenConnectors={props.onOpenConnectors} onToast={props.onToast}
          />
        ) : showWorkflows && props.activeTab === 'workflows' ? (
          <WorkflowRunPanel
            runs={props.workflowRuns} onOpenTask={tid => { props.onSelectTask(tid); props.onTabChange('tasks') }}
            onPrecipitate={props.onPrecipitateDraft} onRefresh={props.onWorkflowRefresh} onToast={props.onToast}
          />
        ) : selectedTask ? (
          <TaskDetailPanel
            task={selectedTask} workItems={props.workItems} initialTab={props.taskDetailTab}
            initialTabSeq={props.taskDetailTabSeq} onBack={() => props.onSelectTask(null)}
            onTaskUpdated={props.onTaskUpdated} onToast={props.onToast}
          />
        ) : (
          <TaskListPanel tasks={props.tasks} onSelectTask={props.onSelectTask} />
        )}
      </div>
    </aside>
  )
}
