/** 总秘派工后的行内并发工位进度卡：五态排序、脉冲指示与简报接管折叠。 */
import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import type { ParallelRowState, SecretaryDispatchBatch } from '../../lib/secretary-dispatch'
import type { TaskDetailTab } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { HarnessIcon } from '../HarnessIcon'

export interface SecretaryParallelCardProps {
  readonly batch: SecretaryDispatchBatch
  readonly onOpenTask?: (taskId?: string, tab?: TaskDetailTab) => void
  readonly onOpenThread?: (threadId: string, view?: DesktopSessionView) => void
}

const DOT_CLASS: Record<ParallelRowState, string> = {
  needs_you: 'is-approval',
  stalled: 'is-review',
  running: 'is-running',
  error: 'is-error',
  done: 'is-idle',
}

const PILL_CLASS: Record<ParallelRowState, string> = {
  needs_you: 'pill pill-brass',
  stalled: 'pill pill-brass',
  running: 'mono tabular muted',
  error: 'pill pill-rust',
  done: 'pill pill-sage',
}

export function SecretaryParallelCard(props: SecretaryParallelCardProps) {
  const [expanded, setExpanded] = useState(false)
  const { entryId, rows, supersededByBriefing } = props.batch

  if (supersededByBriefing && !expanded) {
    return (
      <section className="sec-parallel-card" data-testid={`sec-parallel-card-${entryId}`} aria-label="本轮并行工位进度">
        <button
          type="button"
          className="sec-parallel-fold"
          data-testid={`sec-parallel-fold-${entryId}`}
          onClick={() => setExpanded(true)}
        >
          已派发 {rows.length} 个工位 · 结果已汇总至下方简报（展开查看）
        </button>
      </section>
    )
  }

  const doneCount = rows.filter(r => r.state === 'done').length
  const needsCount = rows.filter(r => r.state === 'needs_you').length
  const errCount = rows.filter(r => r.state === 'error').length
  const summaryPill = needsCount > 0
    ? <span className="pill pill-brass">{needsCount} 项待拍板</span>
    : errCount > 0
      ? <span className="pill pill-rust">{errCount} 项异常</span>
      : doneCount === rows.length
        ? <span className="pill pill-sage">全部完成</span>
        : <span className="pill pill-brass">进行中</span>

  return (
    <section className="sec-parallel-card" data-testid={`sec-parallel-card-${entryId}`} aria-label="本轮并行工位进度">
      <div className="sec-parallel-head">
        <span className="topbar-group">
          <span>并行派工 · {doneCount}/{rows.length} 完成</span>
          {summaryPill}
        </span>
        {supersededByBriefing && (
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setExpanded(false)}>收起</button>
        )}
      </div>
      <div className="sec-parallel-list">
        {rows.map(row => (
          <button
            key={`${row.kind}:${row.id}`}
            type="button"
            className={`sec-parallel-row is-${row.state}`}
            data-testid={`sec-parallel-row-${row.id}`}
            onClick={() => (row.kind === 'thread' ? props.onOpenThread?.(row.id) : props.onOpenTask?.(row.id))}
          >
            <span className={`pulse-dot ${DOT_CLASS[row.state]}`} />
            <HarnessIcon harness={row.harness ?? 'pi'} size={12} />
            <strong className="sec-parallel-title">{row.title}</strong>
            <span className="sec-parallel-act">{row.activity}</span>
            <span className={PILL_CLASS[row.state]}>{row.badge}</span>
            <ChevronRight size={12} />
          </button>
        ))}
      </div>
    </section>
  )
}
