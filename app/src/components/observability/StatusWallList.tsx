/** 态势列表视图：紧致展示工位/任务/蜂群成员态，并支持原地审批、右侧审阅 Diff 与 Worktree 两步合入。 */
import { Check, Columns2, GitMerge, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import type { ApprovalGrantScope } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { HarnessIcon } from '../HarnessIcon'
import type { StatusWallCard } from './status-wall-model'

const DOT_CLS: Readonly<Record<string, string>> = {
  running: 'pulse-dot is-running',
  waiting_approval: 'pulse-dot is-approval',
  resting: 'pulse-dot is-resting',
  error: 'pulse-dot is-error',
}

export function StatusWallList(props: {
  readonly title?: string
  readonly items: readonly StatusWallCard[]
  readonly onOpenThread: (id: string, view?: DesktopSessionView) => void
  readonly onOpenTask?: (taskId?: string) => void
  readonly onOpenFocus: () => void
  readonly onResolveRuling?: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope) => Promise<void>
  readonly onThreadUpdated?: () => void
  readonly onToast?: (msg: string) => void
}) {
  const [armedMergeId, setArmedMergeId] = useState('')
  const [busyKey, setBusyKey] = useState('')

  if (props.items.length === 0) return null

  const approve = async (rulingId: string, decision: 'approve' | 'reject') => {
    if (!props.onResolveRuling || busyKey) return
    setBusyKey(`r:${rulingId}`)
    try {
      await props.onResolveRuling(rulingId, decision, false, 'once')
      props.onToast?.(decision === 'approve' ? '已原地同意该操作' : '已拒绝该操作')
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey('') }
  }

  const quickMerge = async (threadId: string) => {
    if (armedMergeId !== threadId) { setArmedMergeId(threadId); return }
    setArmedMergeId(''); setBusyKey(`m:${threadId}`)
    try {
      const r = await api.mergeThread(threadId)
      props.onThreadUpdated?.()
      props.onToast?.(`已合入 ${r.branch} → ${r.baseBranch}`)
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey('') }
  }

  return (
    <div className="wall-list-wrap" data-testid="status-wall-list">
      <div className="wall-list-head">{props.title ?? '实时工位与任务'}</div>
      <div className="wall-list-rows">
        {props.items.map(card => {
          const dotCls = card.pendingReview
            ? 'pulse-dot is-review'
            : card.threadStatus
              ? (DOT_CLS[card.threadStatus] ?? 'pulse-dot is-idle')
              : card.column === 'needs_you' ? 'pulse-dot is-approval' : card.column === 'running' ? 'pulse-dot is-running' : 'pulse-dot is-idle'
          const hasDiff = Boolean(card.diffStat && (card.diffStat.additions > 0 || card.diffStat.deletions > 0))
          const openRow = () => {
            if (card.taskId && !card.threadId) (props.onOpenTask ?? (() => props.onOpenFocus()))(card.taskId)
            else if (card.threadId) { if (card.pendingReview) props.onOpenThread(card.threadId, 'changes'); else props.onOpenThread(card.threadId) }
            else props.onOpenFocus()
          }
          return (
            <div key={card.id} className="wall-list-item">
              <button type="button" className="wall-list-row" onClick={openRow} title={card.ruling?.question || card.subtitle || card.title}>
                <span className={dotCls} />
                {card.harness && <HarnessIcon harness={card.harness} size={13} />}
                <span className="wall-list-title">{card.title}</span>
                {card.swarmMember && <span className="pill pill-slate mono">{card.swarmMember}</span>}
                {card.pendingReview && <span className="pill pill-brass">待验收</span>}
                {hasDiff && card.diffStat ? (
                  <span className="diff-stat-chip mono tabular"><span className="diff-stat-add">+{card.diffStat.additions}</span><span className="diff-stat-del">-{card.diffStat.deletions}</span></span>
                ) : (
                  <span className="pill">{card.tag}</span>
                )}
              </button>
              <div className="wall-list-actions">
                {card.ruling && props.onResolveRuling && (
                  <>
                    <button type="button" className="btn btn-primary btn-xs" data-testid={`wall-approve-${card.ruling.id}`} disabled={Boolean(busyKey)} onClick={e => { e.stopPropagation(); void approve(card.ruling!.id, 'approve') }}>
                      <Check size={10} /> 同意
                    </button>
                    <button type="button" className="btn btn-ghost btn-xs" data-testid={`wall-reject-${card.ruling.id}`} disabled={Boolean(busyKey)} onClick={e => { e.stopPropagation(); void approve(card.ruling!.id, 'reject') }}>
                      <X size={10} /> 拒绝
                    </button>
                  </>
                )}
                {card.threadId && (hasDiff || card.pendingReview) && (
                  <button type="button" className="btn btn-ghost btn-xs" onClick={e => { e.stopPropagation(); props.onOpenThread(card.threadId!, 'changes') }}>
                    <Columns2 size={10} /> 审阅 Diff
                  </button>
                )}
                {card.canQuickMerge && card.threadId && !card.ruling && props.onThreadUpdated && (
                  <button
                    type="button" className={`btn btn-xs${armedMergeId === card.threadId ? ' btn-danger' : ' btn-ghost'}`}
                    data-testid={`wall-merge-${card.threadId}`} disabled={Boolean(busyKey)}
                    onClick={e => { e.stopPropagation(); void quickMerge(card.threadId!) }}
                    onBlur={() => { if (armedMergeId === card.threadId) setArmedMergeId('') }}
                  >
                    <GitMerge size={10} /> {armedMergeId === card.threadId ? '确认合入?' : '合入'}
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
