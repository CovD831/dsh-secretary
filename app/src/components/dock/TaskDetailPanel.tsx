/** L2/L3 无损任务审阅器：精炼简报（含逐条验收）→ 完整排版/原始底稿 → 代码 Diff（行内批注返工）→ 无损执行轨迹。 */
import { ArrowLeft, Check, Copy, Maximize2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { canMergeTaskWorktree, extractL2Brief, formatDuration, formatRelativeTime, formatTaskStatus } from '../../lib/summary-cleaner'
import type { TaskDetailTab, TaskRecord, TaskTraceEvent, WorkItemRecord } from '../../types'
import { StreamingMarkdown } from '../timeline/StreamingMarkdown'
import { TaskBriefTab } from './TaskBriefTab'
import { TaskDiffTab } from './TaskDiffTab'
import { TaskTraceView } from './TaskTraceView'

export function TaskDetailPanel(props: {
  readonly task: TaskRecord
  readonly workItems: readonly WorkItemRecord[]
  readonly initialTab?: TaskDetailTab
  readonly initialTabSeq?: number
  readonly backLabel?: string
  readonly onBack: () => void
  readonly onTaskUpdated: () => void
  readonly onToast: (msg: string) => void
}) {
  const { task } = props
  const [tab, setTab] = useState<TaskDetailTab>(props.initialTab ?? 'brief')
  const [rawReport, setRawReport] = useState(false)
  const [busyAction, setBusyAction] = useState('')
  const [copied, setCopied] = useState(false)
  const [diffPath, setDiffPath] = useState('')
  const [trace, setTrace] = useState<TaskTraceEvent[] | null>(null)
  const [traceLoading, setTraceLoading] = useState(false)
  const [diffExpanded, setDiffExpanded] = useState(false)

  useEffect(() => {
    setTab(props.initialTab ?? 'brief'); setRawReport(false); setDiffPath(''); setTrace(null); setDiffExpanded(false)
  }, [task.id, props.initialTab, props.initialTabSeq])

  useEffect(() => {
    if (!diffExpanded) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setDiffExpanded(false) } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [diffExpanded])

  const loadTrace = useCallback(async () => {
    setTraceLoading(true)
    try { setTrace((await api.getTaskTrace(task.id)).events ?? []) }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setTraceLoading(false) }
  }, [task.id, props.onToast])

  useEffect(() => { if (tab === 'trace' && !trace && !traceLoading) void loadTrace() }, [tab, trace, traceLoading, loadTrace])

  const brief = useMemo(() => extractL2Brief(task), [task])
  const workItem = useMemo(() => props.workItems.find(w => w.id === task.workItemId || w.taskIds.includes(task.id)), [props.workItems, task.id, task.workItemId])
  const st = formatTaskStatus(task.status)
  const dur = formatDuration(task.delivery?.durationMs)
  const rel = formatRelativeTime(task.endedAt ?? task.createdAt)
  const isRunning = task.status === 'running' || task.status === 'queued' || task.status === 'waiting_approval'
  const fileCount = task.delivery?.changedFiles?.length ?? 0
  const tokens = task.delivery?.tokens

  const runAction = async (key: string, fn: () => Promise<string>) => {
    setBusyAction(key)
    try { props.onToast(await fn()); props.onTaskUpdated() }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyAction('') }
  }

  const copySource = async () => {
    try {
      await navigator.clipboard.writeText(brief.rawMarkdown || task.error || '')
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch { props.onToast('复制失败，请手动选中复制') }
  }

  const tabBtn = (id: TaskDetailTab, label: string) => (
    <button type="button" role="tab" aria-selected={tab === id} className={`btn btn-ghost btn-xs${tab === id ? ' is-active' : ''}`} onClick={() => setTab(id)}>{label}</button>
  )

  return (
    <div className="task-detail-shell">
      <div className="task-detail-nav">
        <button type="button" className="btn btn-ghost btn-xs" onClick={props.onBack}><ArrowLeft size={13} /> {props.backLabel ?? '返回任务列表'}</button>
        <div className="topbar-group">
          {(tab === 'diff' || fileCount > 0) && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              data-testid="task-diff-expand-btn"
              onClick={() => { setTab('diff'); setDiffExpanded(true) }}
              title="在宽屏浮层中查看代码变更"
            >
              <Maximize2 size={12} /> 全宽审阅
            </button>
          )}
          <span className={`pill pill-${st.tone}`}>{st.label}</span>
        </div>
      </div>

      <div className="task-detail-header">
        <h3 className="task-detail-title">{task.title}</h3>
        <div className="task-row-meta">
          <span className="pill">{task.mode === 'coding' ? '编码修改' : '只读分析'}</span>
          {task.harness && <span className="pill mono">{task.harness}</span>}
          {task.workspaceId && <span className="task-meta-chip mono">{task.workspaceId}</span>}
          {dur && <span className="task-meta-chip mono">{dur}</span>}
          {tokens?.total ? <span className="task-meta-chip mono">{Math.round(tokens.total / 1000)}k tok</span> : null}
          {rel && <span className="task-meta-chip">{rel}</span>}
        </div>
      </div>

      <div className="task-subtabs" role="tablist">
        {tabBtn('brief', '精炼简报')}
        {tabBtn('report', '完整报告')}
        {tabBtn('diff', `代码变更 ${fileCount > 0 ? `(${fileCount})` : ''}`)}
        {tabBtn('trace', `无损轨迹 ${trace ? `(${trace.length})` : ''}`)}
      </div>

      {tab === 'brief' && (
        <TaskBriefTab
          task={task}
          brief={brief}
          workItem={workItem}
          isRunning={isRunning}
          canMerge={canMergeTaskWorktree(task)}
          busyAction={busyAction}
          runAction={runAction}
          onOpenFile={f => { setDiffPath(f); setTab('diff') }}
          onOpenReport={() => setTab('report')}
          onTaskUpdated={props.onTaskUpdated}
          onToast={props.onToast}
        />
      )}

      {tab === 'report' && (
        <div className="task-tab-body">
          <div className="diff-toolbar">
            <div className="topbar-group">
              <button type="button" className={`btn btn-ghost btn-xs${!rawReport ? ' is-active' : ''}`} onClick={() => setRawReport(false)}>去噪排版</button>
              <button type="button" className={`btn btn-ghost btn-xs${rawReport ? ' is-active' : ''}`} onClick={() => setRawReport(true)}>原始底稿（无损）</button>
            </div>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => void copySource()}>
              {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? '已复制' : '复制原文'}
            </button>
          </div>
          {rawReport ? (
            <pre className="tool-pre task-raw-pre">{brief.rawMarkdown || task.error || '（无原始文本输出）'}</pre>
          ) : (
            <div className="task-report-sheet"><StreamingMarkdown text={brief.cleanMarkdown || task.error || '（无文字报告输出）'} /></div>
          )}
        </div>
      )}

      {tab === 'diff' && !diffExpanded && (
        <TaskDiffTab key={task.id} task={task} path={diffPath} onPath={setDiffPath} onTaskUpdated={props.onTaskUpdated} onToast={props.onToast} />
      )}

      {tab === 'diff' && diffExpanded && (
        <div className="task-tab-body">
          <div className="banner-info">
            <span>正在全宽浮层中审阅代码变更（Esc 收回）</span>
            <button type="button" className="btn btn-xs" onClick={() => setDiffExpanded(false)}>收回侧栏</button>
          </div>
        </div>
      )}

      {diffExpanded && (
        <div className="modal-backdrop" onClick={() => setDiffExpanded(false)}>
          <div className="modal-card is-wide-diff" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="任务代码变更全宽审阅">
            <div className="modal-head">
              <div className="topbar-group">
                <strong>{task.title}</strong>
                {task.workspaceId && <span className="pill pill-slate mono">{task.workspaceId}</span>}
                {task.branch && <span className="pill mono">{task.branch}</span>}
              </div>
              <button type="button" className="btn btn-ghost btn-xs" aria-label="关闭全宽审阅" onClick={() => setDiffExpanded(false)}>
                <X size={14} /> 收回
              </button>
            </div>
            <div className="modal-body">
              <TaskDiffTab key={task.id} task={task} path={diffPath} onPath={setDiffPath} onTaskUpdated={props.onTaskUpdated} onToast={props.onToast} />
            </div>
          </div>
        </div>
      )}

      {tab === 'trace' && <TaskTraceView events={trace} loading={traceLoading} />}
    </div>
  )
}
