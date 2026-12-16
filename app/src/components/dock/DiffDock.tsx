/** 右侧按需 Dock：直连工位 Live Diff 审查 + GitHub Issues/PR + 后台工作 L1/L2/L3 无损分诊与详情审阅。 */
import { RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { api } from '../../lib/api'
import type { ApprovalGrant, ApprovalGrantScope, HarnessProbe, MergePreflight, ProviderSummary, RulingItem, StructuredDiff, SwarmPostView, SwarmSummaryView, TaskRecord, ThreadRecord, WatchItem, WorkItemRecord, WorkflowRecipe, WorkflowRunRecord, WorkspaceDef } from '../../types'
import { DiffDockThreadPane } from './DiffDockThreadPane'
import { FocusInboxPanel } from './FocusInboxPanel'
import { GitHubTrackerPanel } from './GitHubTrackerPanel'
import { SwarmBoardPanel } from './SwarmBoardPanel'
import { TaskDetailPanel } from './TaskDetailPanel'
import { TaskListPanel } from './TaskListPanel'
import { WorkflowRunPanel } from './WorkflowRunPanel'

export type DockTabId = 'focus' | 'diff' | 'swarms' | 'tasks' | 'workflows' | 'github'

interface DiffDockProps {
  readonly open: boolean
  readonly activeTab: DockTabId
  readonly thread?: ThreadRecord
  readonly threads: readonly ThreadRecord[]
  readonly tasks: readonly TaskRecord[]
  readonly rulings: readonly RulingItem[]
  readonly grants: readonly ApprovalGrant[]
  readonly watches: readonly WatchItem[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly focusBadgeCount: number
  readonly workflowRuns: readonly WorkflowRunRecord[]
  readonly workItems: readonly WorkItemRecord[]
  readonly swarms: readonly SwarmSummaryView[]
  readonly recentSwarmPosts: readonly SwarmPostView[]
  readonly selectedSwarmId: string | null
  readonly harnesses: readonly HarnessProbe[]
  readonly providers: readonly ProviderSummary[]
  readonly selectedTaskId: string | null
  readonly onSelectTask: (id: string | null) => void
  readonly onSelectSwarm: (id: string) => void
  readonly onSwarmUpdated: (swarm: SwarmSummaryView) => void
  readonly onOpenNewSwarm?: () => void
  readonly onOpenThread: (id: string) => void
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

const clampDockW = (w: number) => Math.min(920, Math.max(360, Math.round(w)))

export function DiffDock(props: DiffDockProps) {
  const [diff, setDiff] = useState<StructuredDiff | null>(null)
  const [preflight, setPreflight] = useState<MergePreflight | null>(null)
  const [selectedPath, setSelectedPath] = useState('')
  const [loading, setLoading] = useState(false)
  const [banner, setBanner] = useState('')
  const [dragging, setDragging] = useState(false)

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

  return (
    <aside className={`right-dock${props.open ? '' : ' is-closed'}`} aria-label="Diff 审阅与后台工作">
      <button type="button" className={`dock-resizer${dragging ? ' is-dragging' : ''}`} aria-label="拖拽调整右侧栏宽度" onPointerDown={startResize} />
      <div className="dock-head">
        <div className="dock-tabs">
          <button type="button" className={`btn btn-ghost btn-xs${props.activeTab === 'focus' ? ' is-active' : ''}`} onClick={() => props.onTabChange('focus')}>
            需我关注 {props.focusBadgeCount > 0 ? `(${props.focusBadgeCount})` : ''}
          </button>
          {props.thread && (
            <button type="button" className={`btn btn-ghost btn-xs${props.activeTab === 'diff' ? ' is-active' : ''}`} onClick={() => props.onTabChange('diff')}>
              Diff 审查 {diff ? `(${diff.files.length})` : ''}
            </button>
          )}
          <button type="button" className={`btn btn-ghost btn-xs${props.activeTab === 'swarms' ? ' is-active' : ''}`} onClick={() => props.onTabChange('swarms')}>
            蜂群 {props.swarms.length > 0 ? `(${props.swarms.length})` : ''}
          </button>
          <button type="button" className={`btn btn-ghost btn-xs${props.activeTab === 'tasks' ? ' is-active' : ''}`} onClick={() => props.onTabChange('tasks')}>
            后台工作 ({props.tasks.length})
          </button>
          <button type="button" className={`btn btn-ghost btn-xs${props.activeTab === 'workflows' ? ' is-active' : ''}`} onClick={() => props.onTabChange('workflows')}>
            流水线 ({props.workflowRuns.length})
          </button>
          <button type="button" className={`btn btn-ghost btn-xs${props.activeTab === 'github' ? ' is-active' : ''}`} onClick={() => props.onTabChange('github')}>
            GitHub
          </button>
        </div>
        <div className="topbar-group">
          {props.activeTab === 'focus' && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={props.onFocusRefresh} title="刷新焦点收件箱">
              <RefreshCw size={13} />
            </button>
          )}
          {props.activeTab === 'diff' && props.thread && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => void loadDiff()} disabled={loading} title="刷新 Diff">
              <RefreshCw size={13} />
            </button>
          )}
          {props.activeTab === 'tasks' && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={props.onTaskUpdated} title="刷新后台任务">
              <RefreshCw size={13} />
            </button>
          )}
          {props.activeTab === 'workflows' && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={props.onWorkflowRefresh} title="刷新流水线">
              <RefreshCw size={13} />
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose} title="收起右侧栏">
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="dock-body">
        {banner && <div className="banner-info">{banner}</div>}

        {props.activeTab === 'focus' ? (
          <FocusInboxPanel
            rulings={props.rulings}
            grants={props.grants}
            watches={props.watches}
            threads={props.threads}
            tasks={props.tasks}
            workflowRuns={props.workflowRuns}
            workspaces={props.workspaces}
            onResolveRuling={props.onResolveRuling}
            onRevokeGrant={props.onRevokeGrant}
            onOpenThread={props.onOpenThread}
            onOpenTask={tid => { props.onSelectTask(tid); props.onTabChange('tasks') }}
            onOpenWorkflows={() => props.onTabChange('workflows')}
            onRefreshFocus={props.onFocusRefresh}
            onRefreshWorkflows={props.onWorkflowRefresh}
            onToast={props.onToast}
          />
        ) : props.activeTab === 'diff' && props.thread ? (
          <DiffDockThreadPane
            thread={props.thread}
            threads={props.threads}
            diff={diff}
            preflight={preflight}
            loading={loading}
            selectedPath={selectedPath}
            onSelectPath={setSelectedPath}
            onOpenThread={props.onOpenThread}
            onRefresh={loadDiff}
            onBanner={setBanner}
            onThreadUpdated={props.onThreadUpdated}
            onToast={props.onToast}
          />
        ) : props.activeTab === 'swarms' ? (
          <SwarmBoardPanel
            swarms={props.swarms}
            recentPosts={props.recentSwarmPosts}
            selectedSwarmId={props.selectedSwarmId}
            harnesses={props.harnesses}
            providers={props.providers}
            onSelectSwarm={props.onSelectSwarm}
            onSwarmUpdated={props.onSwarmUpdated}
            onOpenThread={props.onOpenThread}
            onOpenNewSwarm={props.onOpenNewSwarm}
            onToast={props.onToast}
          />
        ) : props.activeTab === 'github' ? (
          <GitHubTrackerPanel
            workspaces={props.workspaces}
            activeWorkspaceId={props.thread?.workspaceId}
            activeThread={props.thread}
            onSpawnedThread={props.onSpawnedThread}
            onPrefillPrompt={props.onPrefillPrompt}
            onOpenConnectors={props.onOpenConnectors}
            onToast={props.onToast}
          />
        ) : props.activeTab === 'workflows' ? (
          <WorkflowRunPanel
            runs={props.workflowRuns}
            onOpenTask={tid => { props.onSelectTask(tid); props.onTabChange('tasks') }}
            onPrecipitate={props.onPrecipitateDraft}
            onRefresh={props.onWorkflowRefresh}
            onToast={props.onToast}
          />
        ) : selectedTask ? (
          <TaskDetailPanel
            task={selectedTask}
            workItems={props.workItems}
            onBack={() => props.onSelectTask(null)}
            onTaskUpdated={props.onTaskUpdated}
            onToast={props.onToast}
          />
        ) : (
          <TaskListPanel tasks={props.tasks} onSelectTask={props.onSelectTask} />
        )}
      </div>
    </aside>
  )
}
