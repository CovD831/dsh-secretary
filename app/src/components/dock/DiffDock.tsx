/** 右侧按需 Dock：直连工位 Live Diff 审查 + 后台工作 L1/L2/L3 无损分诊与详情审阅。 */
import { GitMerge, GitPullRequest, RefreshCw, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { api } from '../../lib/api'
import type { ApprovalGrant, ApprovalGrantScope, MergePreflight, RulingItem, StructuredDiff, TaskRecord, ThreadRecord, WatchItem, WorkItemRecord, WorkflowRecipe, WorkflowRunRecord, WorkspaceDef } from '../../types'
import { DiffTableView, type BatchCommentInput } from './DiffTableView'
import { FocusInboxPanel } from './FocusInboxPanel'
import { TaskDetailPanel } from './TaskDetailPanel'
import { TaskListPanel } from './TaskListPanel'
import { WorkflowRunPanel } from './WorkflowRunPanel'

export type DockTabId = 'focus' | 'diff' | 'tasks' | 'workflows'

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
  readonly selectedTaskId: string | null
  readonly onSelectTask: (id: string | null) => void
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
  readonly onToast: (msg: string) => void
}

const clampDockW = (w: number) => Math.min(920, Math.max(360, Math.round(w)))
const readViewMode = (): 'unified' | 'split' => {
  try { return localStorage.getItem('dsh.diff.viewMode') === 'split' ? 'split' : 'unified' } catch { return 'unified' }
}

export function DiffDock(props: DiffDockProps) {
  const [diff, setDiff] = useState<StructuredDiff | null>(null)
  const [preflight, setPreflight] = useState<MergePreflight | null>(null)
  const [selectedPath, setSelectedPath] = useState('')
  const [viewMode, setViewMode] = useState<'unified' | 'split'>(readViewMode)
  const [loading, setLoading] = useState(false)
  const [banner, setBanner] = useState('')
  const [armedDiscard, setArmedDiscard] = useState(false)
  const [dragging, setDragging] = useState(false)

  const threadRef = useRef(props.thread)
  threadRef.current = props.thread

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
    if (props.open && props.activeTab === 'diff') void loadDiff(false)
  }, [props.open, props.activeTab, props.thread?.id, loadDiff])

  const changeViewMode = (m: 'unified' | 'split') => {
    setViewMode(m)
    try { localStorage.setItem('dsh.diff.viewMode', m) } catch { /* ignore */ }
  }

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

  const submitThreadComments = async (items: BatchCommentInput[]) => {
    if (!props.thread || items.length === 0) return
    const lines = items.map((c, i) => `${i + 1}. \`${c.path}:${c.line}\`（${c.side === 'old' ? '旧' : '新'}）：${c.comment}`)
    const text = `请按以下 Diff 行级批注修改代码：\n${lines.join('\n')}`
    try {
      await api.sendThreadMessage(props.thread.id, { text, delivery: 'auto' })
      props.onToast(`已将 ${items.length} 条 Diff 批注发回当前工位`)
      props.onThreadUpdated()
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
      throw e
    }
  }

  const selectedTask = useMemo(
    () => (props.selectedTaskId ? props.tasks.find(t => t.id === props.selectedTaskId) : undefined),
    [props.tasks, props.selectedTaskId],
  )

  const runAction = async (fn: () => Promise<string>) => {
    setBanner('')
    try { const msg = await fn(); setBanner(msg); props.onThreadUpdated(); await loadDiff(true) }
    catch (e) { setBanner(e instanceof Error ? e.message : String(e)) }
  }

  const isWorktreeLive = Boolean(props.thread?.editMode === 'worktree' && props.thread.branch && !props.thread.worktreeMergedAt && !props.thread.worktreeCleanedAt)

  return (
    <aside className={`right-dock${props.open ? '' : ' is-closed'}`} aria-label="Diff 审阅与后台工作">
      <button type="button" className={`dock-resizer${dragging ? ' is-dragging' : ''}`} aria-label="拖拽调整右侧栏宽度" onPointerDown={startResize} />
      <div className="dock-head">
        <div className="dock-tabs">
          <button
            type="button"
            className={`btn btn-ghost btn-xs${props.activeTab === 'focus' ? ' is-active' : ''}`}
            onClick={() => props.onTabChange('focus')}
          >
            需我关注 {props.focusBadgeCount > 0 ? `(${props.focusBadgeCount})` : ''}
          </button>
          {props.thread && (
            <button type="button" className={`btn btn-ghost btn-xs${props.activeTab === 'diff' ? ' is-active' : ''}`} onClick={() => props.onTabChange('diff')}>
              Diff 审查 {diff ? `(${diff.files.length})` : ''}
            </button>
          )}
          <button
            type="button"
            className={`btn btn-ghost btn-xs${props.activeTab === 'tasks' ? ' is-active' : ''}`}
            onClick={() => props.onTabChange('tasks')}
          >
            后台工作 ({props.tasks.length})
          </button>
          <button
            type="button"
            className={`btn btn-ghost btn-xs${props.activeTab === 'workflows' ? ' is-active' : ''}`}
            onClick={() => props.onTabChange('workflows')}
          >
            流水线 ({props.workflowRuns.length})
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
          <>
            {isWorktreeLive && (
              <div className="diff-toolbar">
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  disabled={preflight ? !preflight.canMerge : false}
                  onClick={() => void runAction(async () => {
                    const r = await api.mergeThread(props.thread!.id)
                    return `已合入 ${r.branch} → ${r.baseBranch} (${r.mergedCommit})`
                  })}
                >
                  <GitMerge size={12} /> 合并回主干
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => void runAction(async () => {
                    const r = await api.createThreadPr(props.thread!.id, { push: true, title: props.thread!.title })
                    return r.url ? `已创建 PR: ${r.url}` : '已创建 PR'
                  })}
                >
                  <GitPullRequest size={12} /> 建 PR
                </button>
                <button
                  type="button"
                  className={`btn btn-xs ${armedDiscard ? 'btn-danger' : 'btn-ghost'}`}
                  onClick={() => {
                    if (!armedDiscard) { setArmedDiscard(true); return }
                    setArmedDiscard(false)
                    void runAction(async () => { await api.cleanupThread(props.thread!.id, true); return '已丢弃并清理 Worktree' })
                  }}
                  onBlur={() => setArmedDiscard(false)}
                >
                  <Trash2 size={12} /> {armedDiscard ? '确认丢弃?' : '丢弃分支'}
                </button>
                {preflight && preflight.blockers.length > 0 && (
                  <span className="pill pill-rust">{preflight.blockers[0]}</span>
                )}
              </div>
            )}

            <DiffTableView
              diff={diff}
              loading={loading}
              viewMode={viewMode}
              onViewModeChange={changeViewMode}
              selectedPath={selectedPath}
              onSelectPath={setSelectedPath}
              branch={props.thread.branch}
              canRevertFile={isWorktreeLive}
              onRevertFile={path => void runAction(async () => { await api.revertThreadFile(props.thread!.id, path); return `已回滚 ${path}` })}
              canComment={true}
              onSubmitBatchComments={submitThreadComments}
              emptyText="当前工作目录干净，暂无未提交或分支改动。"
            />
          </>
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
