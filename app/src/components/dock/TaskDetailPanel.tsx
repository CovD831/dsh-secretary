/** L2/L3 无损任务审阅器：精炼简报（L2）→ 完整排版/原始底稿（L3）→ 代码 Diff（L3）→ 无损执行轨迹（L3）与全套操作。 */
import {
  ArrowLeft, Check, Copy, FileCode2, GitMerge,
  MessageSquareText, RotateCcw, Sparkles, Square, Trash2, Terminal,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import {
  extractL2Brief, formatDuration, formatRelativeTime, formatTaskStatus, isTaskUnmergedWorktree,
} from '../../lib/summary-cleaner'
import type { StructuredDiff, TaskRecord, TaskTraceEvent } from '../../types'
import { StreamingMarkdown } from '../timeline/StreamingMarkdown'
import { DiffTableView } from './DiffTableView'
import { TaskTraceView } from './TaskTraceView'

type DetailTab = 'brief' | 'report' | 'diff' | 'trace'

export function TaskDetailPanel(props: {
  readonly task: TaskRecord
  readonly onBack: () => void
  readonly onTaskUpdated: () => void
  readonly onToast: (msg: string) => void
}) {
  const [tab, setTab] = useState<DetailTab>('brief')
  const [rawReport, setRawReport] = useState(false)
  const [busyAction, setBusyAction] = useState('')
  const [armedClean, setArmedClean] = useState(false)
  const [copied, setCopied] = useState(false)

  const [diff, setDiff] = useState<StructuredDiff | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffPath, setDiffPath] = useState('')
  const [diffMode, setDiffMode] = useState<'unified' | 'split'>('unified')

  const [trace, setTrace] = useState<TaskTraceEvent[] | null>(null)
  const [traceLoading, setTraceLoading] = useState(false)

  useEffect(() => {
    setTab('brief'); setRawReport(false)
    setDiff(null); setDiffPath(''); setTrace(null); setArmedClean(false)
  }, [props.task.id])

  const loadDiff = useCallback(async () => {
    setDiffLoading(true)
    try {
      const d = await api.getTaskDiff(props.task.id)
      setDiff(d)
      setDiffPath(prev => (d.files.some(f => f.path === prev) ? prev : (d.files[0]?.path ?? '')))
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally { setDiffLoading(false) }
  }, [props.task.id, props.onToast])

  const loadTrace = useCallback(async () => {
    setTraceLoading(true)
    try {
      const res = await api.getTaskTrace(props.task.id)
      setTrace(res.events ?? [])
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally { setTraceLoading(false) }
  }, [props.task.id, props.onToast])

  useEffect(() => {
    if (tab === 'diff' && !diff && !diffLoading) void loadDiff()
    if (tab === 'trace' && !trace && !traceLoading) void loadTrace()
  }, [tab, diff, diffLoading, trace, traceLoading, loadDiff, loadTrace])

  const brief = useMemo(() => extractL2Brief(props.task), [props.task])
  const st = formatTaskStatus(props.task.status)
  const dur = formatDuration(props.task.delivery?.durationMs)
  const rel = formatRelativeTime(props.task.endedAt ?? props.task.createdAt)
  const canMerge = isTaskUnmergedWorktree(props.task)
  const isRunning = props.task.status === 'running' || props.task.status === 'queued' || props.task.status === 'waiting_approval'
  const files = props.task.delivery?.changedFiles ?? []
  const verifyResults = props.task.delivery?.verifyResults ?? []
  const tokens = props.task.delivery?.tokens

  const runAction = async (key: string, fn: () => Promise<string>) => {
    setBusyAction(key)
    try {
      const msg = await fn()
      props.onToast(msg)
      props.onTaskUpdated()
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally { setBusyAction('') }
  }

  const copySource = async () => {
    try {
      await navigator.clipboard.writeText(brief.rawMarkdown || props.task.error || '')
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch { props.onToast('复制失败，请手动选中复制') }
  }

  return (
    <div className="task-detail-shell">
      <div className="task-detail-nav">
        <button type="button" className="btn btn-ghost btn-xs" onClick={props.onBack}>
          <ArrowLeft size={13} /> 返回任务列表
        </button>
        <span className={`pill pill-${st.tone}`}>{st.label}</span>
      </div>

      <div className="task-detail-header">
        <h3 className="task-detail-title">{props.task.title}</h3>
        <div className="task-row-meta">
          <span className="pill">{props.task.mode === 'coding' ? '编码修改' : '只读分析'}</span>
          {props.task.harness && <span className="pill mono">{props.task.harness}</span>}
          {props.task.workspaceId && <span className="task-meta-chip mono">{props.task.workspaceId}</span>}
          {dur && <span className="task-meta-chip mono">{dur}</span>}
          {tokens?.total ? <span className="task-meta-chip mono">{Math.round(tokens.total / 1000)}k tok</span> : null}
          {rel && <span className="task-meta-chip">{rel}</span>}
        </div>
      </div>

      <div className="task-subtabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'brief'} className={`btn btn-ghost btn-xs${tab === 'brief' ? ' is-active' : ''}`} onClick={() => setTab('brief')}>
          精炼简报
        </button>
        <button type="button" role="tab" aria-selected={tab === 'report'} className={`btn btn-ghost btn-xs${tab === 'report' ? ' is-active' : ''}`} onClick={() => setTab('report')}>
          完整报告
        </button>
        <button type="button" role="tab" aria-selected={tab === 'diff'} className={`btn btn-ghost btn-xs${tab === 'diff' ? ' is-active' : ''}`} onClick={() => setTab('diff')}>
          代码变更 {files.length > 0 ? `(${files.length})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'trace'} className={`btn btn-ghost btn-xs${tab === 'trace' ? ' is-active' : ''}`} onClick={() => setTab('trace')}>
          无损轨迹 {trace ? `(${trace.length})` : ''}
        </button>
      </div>

      {tab === 'brief' && (
        <div className="task-tab-body">
          <div className={`task-brief-card${brief.source === 'error' ? ' is-err' : ''}`}>
            <div className="task-brief-head">
              <span className={`pill ${brief.source === 'distilled' ? 'pill-sage' : brief.source === 'error' ? 'pill-rust' : 'pill-slate'}`}>
                {brief.source === 'distilled' ? 'AI 提炼简报' : brief.source === 'error' ? '失败归因' : '结构化提炼'}
              </span>
              {brief.hasFullReport && (
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setTab('report')}>
                  阅读完整报告 →
                </button>
              )}
            </div>
            <p className="task-brief-headline">{brief.headline}</p>
            {brief.bullets.length > 0 && (
              <ul className="task-brief-bullets">
                {brief.bullets.map((b, i) => (
                  <li key={i}><StreamingMarkdown text={b} /></li>
                ))}
              </ul>
            )}
          </div>

          {brief.caveat && <div className="banner-info">{brief.caveat}</div>}

          {verifyResults.length > 0 && (
            <div className="task-evidence-box">
              <div className="task-evidence-title"><Terminal size={12} /> 验证命令结果</div>
              {verifyResults.map((v, i) => (
                <div key={i} className="task-verify-row">
                  <span className={`pill ${v.exitCode === 0 ? 'pill-sage' : 'pill-rust'} mono`}>
                    {v.exitCode === 0 ? 'PASS' : `EXIT ${v.exitCode ?? '?'}`}
                  </span>
                  <code className="mono task-verify-cmd">{v.command}</code>
                </div>
              ))}
            </div>
          )}

          {files.length > 0 && (
            <div className="task-evidence-box">
              <div className="task-evidence-title"><FileCode2 size={12} /> 涉及文件 ({files.length})</div>
              <div className="msg-chips">
                {files.map(f => (
                  <button
                    key={f}
                    type="button"
                    className="pill pill-slate mono task-file-chip"
                    onClick={() => { setDiffPath(f); setTab('diff') }}
                  >
                    {f}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="task-action-bar">
            {props.task.status === 'completed' && (
              <button
                type="button"
                className="btn btn-xs"
                disabled={Boolean(busyAction)}
                onClick={() => void runAction('distill', async () => { await api.distillTask(props.task.id, true); return '已用模型重新提炼简报' })}
              >
                <Sparkles size={12} /> {busyAction === 'distill' ? '提炼中…' : (brief.source === 'distilled' ? '重新提炼' : 'AI 深度提炼')}
              </button>
            )}
            <button
              type="button"
              className="btn btn-xs"
              disabled={Boolean(busyAction)}
              onClick={() => void runAction('brief', async () => { await api.briefTask(props.task.id); return '已请总秘在主频道为你解读此任务' })}
            >
              <MessageSquareText size={12} /> 让秘书解读
            </button>
            {isRunning ? (
              <button
                type="button"
                className="btn btn-danger btn-xs"
                disabled={Boolean(busyAction)}
                onClick={() => void runAction('cancel', async () => { await api.cancelTask(props.task.id); return '已取消任务' })}
              >
                <Square size={11} /> 取消任务
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                disabled={Boolean(busyAction)}
                onClick={() => void runAction('retry', async () => { await api.retryTask(props.task.id); return '已发起任务重试' })}
              >
                <RotateCcw size={12} /> 重试
              </button>
            )}
            {canMerge && (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runAction('merge', async () => { const r = await api.mergeTask(props.task.id); return `已合入 ${r.branch ?? '分支'}` })}
                >
                  <GitMerge size={12} /> 合并回主干
                </button>
                <button
                  type="button"
                  className={`btn btn-xs ${armedClean ? 'btn-danger' : 'btn-ghost'}`}
                  disabled={Boolean(busyAction)}
                  onClick={() => {
                    if (!armedClean) { setArmedClean(true); return }
                    setArmedClean(false)
                    void runAction('clean', async () => { await api.cleanupTask(props.task.id, true); return '已清理 Worktree 分支' })
                  }}
                  onBlur={() => setArmedClean(false)}
                >
                  <Trash2 size={12} /> {armedClean ? '确认丢弃?' : '清理分支'}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {tab === 'report' && (
        <div className="task-tab-body">
          <div className="diff-toolbar">
            <div className="topbar-group">
              <button type="button" className={`btn btn-ghost btn-xs${!rawReport ? ' is-active' : ''}`} onClick={() => setRawReport(false)}>
                去噪排版
              </button>
              <button type="button" className={`btn btn-ghost btn-xs${rawReport ? ' is-active' : ''}`} onClick={() => setRawReport(true)}>
                原始底稿（无损）
              </button>
            </div>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => void copySource()}>
              {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? '已复制' : '复制原文'}
            </button>
          </div>
          {rawReport ? (
            <pre className="tool-pre task-raw-pre">{brief.rawMarkdown || props.task.error || '（无原始文本输出）'}</pre>
          ) : (
            <div className="task-report-sheet">
              <StreamingMarkdown text={brief.cleanMarkdown || props.task.error || '（无文字报告输出）'} />
            </div>
          )}
        </div>
      )}

      {tab === 'diff' && (
        <div className="task-tab-body">
          <DiffTableView
            diff={diff}
            loading={diffLoading}
            viewMode={diffMode}
            onViewModeChange={setDiffMode}
            selectedPath={diffPath}
            onSelectPath={setDiffPath}
            branch={props.task.branch}
            emptyText={props.task.mode === 'readonly' ? '只读分析任务不产生代码改动。' : '该任务暂无可展示的 Diff 补丁。'}
          />
        </div>
      )}

      {tab === 'trace' && <TaskTraceView events={trace} loading={traceLoading} />}
    </div>
  )
}
