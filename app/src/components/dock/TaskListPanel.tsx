/** L1 后台任务扫描列表：按紧急度分组、去噪单句结论先行、支持筛选搜索，点击任一项无损进入 L2/L3 详情。 */
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Clock, Code2, Eye, GitBranch, Search, Sparkles } from 'lucide-react'
import { useMemo, useState } from 'react'
import { compactAcceptance } from '../../lib/acceptance-format'
import {
  classifyTaskGroups, extractL1Conclusion, formatDuration, formatRelativeTime, formatTaskStatus,
} from '../../lib/summary-cleaner'
import type { TaskRecord } from '../../types'

type TaskFilter = 'all' | 'attention' | 'coding' | 'readonly'

const COMPLETED_PREVIEW_LIMIT = 6

export function TaskListPanel(props: {
  readonly tasks: readonly TaskRecord[]
  readonly onSelectTask: (taskId: string) => void
}) {
  const [filter, setFilter] = useState<TaskFilter>('all')
  const [query, setQuery] = useState('')
  const [showAllCompleted, setShowAllCompleted] = useState(false)

  const groups = useMemo(() => classifyTaskGroups(props.tasks), [props.tasks])

  const filteredTasks = useMemo(() => {
    const q = query.trim().toLowerCase()
    return props.tasks.filter(t => {
      if (filter === 'attention' && !['failed', 'error', 'waiting_approval', 'waiting_quota'].includes(t.status)) return false
      if (filter === 'coding' && t.mode !== 'coding') return false
      if (filter === 'readonly' && t.mode !== 'readonly') return false
      if (!q) return true
      const hay = `${t.title} ${t.workspaceId ?? ''} ${extractL1Conclusion(t)}`.toLowerCase()
      return hay.includes(q)
    })
  }, [props.tasks, filter, query])

  const filteredGroups = useMemo(() => classifyTaskGroups(filteredTasks), [filteredTasks])
  const codingCount = useMemo(() => props.tasks.filter(t => t.mode === 'coding').length, [props.tasks])
  const readonlyCount = props.tasks.length - codingCount

  const renderTaskRow = (t: TaskRecord) => {
    const st = formatTaskStatus(t.status)
    const conclusion = extractL1Conclusion(t)
    const dur = formatDuration(t.delivery?.durationMs)
    const rel = formatRelativeTime(t.endedAt ?? t.createdAt)
    const filesCount = t.delivery?.changedFiles?.length ?? 0
    const verifyList = t.delivery?.verifyResults ?? []
    const verifyPassed = verifyList.filter(v => v.exitCode === 0).length
    const acc = t.delivery?.acceptanceReport ? compactAcceptance(t.delivery.acceptanceReport) : null
    const hasAiBrief = t.delivery?.briefStatus === 'ready' && Boolean(t.delivery?.brief?.trim())

    return (
      <button key={t.id} type="button" className="task-row" onClick={() => props.onSelectTask(t.id)}>
        <div className="task-row-head">
          <span className="task-row-title-wrap">
            <span className={`task-dot is-${st.tone}`} />
            <span className="task-row-title">{t.title}</span>
          </span>
          <span className="topbar-group">
            {rel && <span className="task-row-time muted">{rel}</span>}
            <ChevronRight size={13} className="muted" />
          </span>
        </div>

        <p className="task-row-conclusion">{conclusion}</p>

        <div className="task-row-meta">
          <span className={`pill pill-${st.tone}`}>{st.label}</span>
          <span className="task-meta-chip">
            {t.mode === 'coding' ? <Code2 size={11} /> : <Eye size={11} />}
            {t.mode === 'coding' ? '编码' : '只读'}
          </span>
          {t.workspaceId && <span className="task-meta-chip mono">{t.workspaceId}</span>}
          {filesCount > 0 && <span className="task-meta-chip mono">{filesCount} 文件</span>}
          {verifyList.length > 0 && (
            <span className={`pill ${verifyPassed === verifyList.length ? 'pill-sage' : 'pill-rust'} mono`}>
              验证 {verifyPassed}/{verifyList.length}
            </span>
          )}
          {acc && <span className={`pill pill-${acc.tone} mono`} title="确定性命令与独立模型核验分开计数">{acc.text}</span>}
          {acc?.halt && <span className={`pill pill-${acc.halt.tone}`}>{acc.halt.label}</span>}
          {dur && <span className="task-meta-chip mono"><Clock size={10} /> {dur}</span>}
          {hasAiBrief && <span className="task-meta-chip" title="已由提炼器生成结构化简报"><Sparkles size={10} /> 简报</span>}
        </div>
      </button>
    )
  }

  const completedVisible = showAllCompleted || query.trim().length > 0
    ? filteredGroups.completed
    : filteredGroups.completed.slice(0, COMPLETED_PREVIEW_LIMIT)
  const hiddenCompleted = filteredGroups.completed.length - completedVisible.length

  if (props.tasks.length === 0) {
    return <div className="muted">暂无总秘派发的后台任务。向总秘派发只读扫描或编码任务后，精炼简报与无损轨迹会呈现在这里。</div>
  }

  return (
    <div className="task-list-shell">
      <div className="task-filter-bar">
        <button type="button" className={`btn btn-ghost btn-xs${filter === 'all' ? ' is-active' : ''}`} onClick={() => setFilter('all')}>
          全部 {props.tasks.length}
        </button>
        {groups.attention.length > 0 && (
          <button type="button" className={`btn btn-ghost btn-xs${filter === 'attention' ? ' is-active' : ''}`} onClick={() => setFilter('attention')}>
            需处理 {groups.attention.length}
          </button>
        )}
        <button type="button" className={`btn btn-ghost btn-xs${filter === 'coding' ? ' is-active' : ''}`} onClick={() => setFilter('coding')}>
          编码 {codingCount}
        </button>
        <button type="button" className={`btn btn-ghost btn-xs${filter === 'readonly' ? ' is-active' : ''}`} onClick={() => setFilter('readonly')}>
          只读 {readonlyCount}
        </button>
      </div>

      <div className="task-search-wrap">
        <Search size={13} className="muted" />
        <input
          className="task-search-input"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="搜索任务标题、工作区或结论…"
        />
      </div>

      {filteredTasks.length === 0 && (
        <div className="muted">当前筛选条件下没有匹配任务。</div>
      )}

      {filteredGroups.attention.length > 0 && (
        <section className="task-section">
          <div className="task-section-head">
            <span className="topbar-group"><AlertCircle size={12} /> 需你处理</span>
            <span className="mono">{filteredGroups.attention.length}</span>
          </div>
          <div className="task-section-list">{filteredGroups.attention.map(renderTaskRow)}</div>
        </section>
      )}

      {filteredGroups.running.length > 0 && (
        <section className="task-section">
          <div className="task-section-head">
            <span className="topbar-group"><Clock size={12} /> 正在推进</span>
            <span className="mono">{filteredGroups.running.length}</span>
          </div>
          <div className="task-section-list">{filteredGroups.running.map(renderTaskRow)}</div>
        </section>
      )}

      {filteredGroups.review.length > 0 && (
        <section className="task-section">
          <div className="task-section-head">
            <span className="topbar-group"><GitBranch size={12} /> 待审与合并</span>
            <span className="mono">{filteredGroups.review.length}</span>
          </div>
          <div className="task-section-list">{filteredGroups.review.map(renderTaskRow)}</div>
        </section>
      )}

      {filteredGroups.completed.length > 0 && (
        <section className="task-section">
          <div className="task-section-head">
            <span className="topbar-group"><CheckCircle2 size={12} /> 已完成归档</span>
            <span className="mono">{filteredGroups.completed.length}</span>
          </div>
          <div className="task-section-list">{completedVisible.map(renderTaskRow)}</div>
          {hiddenCompleted > 0 && (
            <button type="button" className="btn btn-ghost btn-xs task-more-btn" onClick={() => setShowAllCompleted(true)}>
              <ChevronDown size={13} /> 展开其余 {hiddenCompleted} 项历史任务
            </button>
          )}
        </section>
      )}
    </div>
  )
}
