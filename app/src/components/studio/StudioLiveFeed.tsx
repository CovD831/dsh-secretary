/** 像素工坊下方「现场动态」列表：展示工位/任务/蜂群成员态，并支持原地轻量审批与 Worktree 两步合入。 */
import { Check, GitMerge, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { HarnessIcon } from '../HarnessIcon'
import type { StudioFeedItem, StudioResolveRulingFn } from './project-threads'

const DOT_CLS: Readonly<Record<string, string>> = {
  running: 'pulse-dot is-running', working: 'pulse-dot is-running',
  waiting_approval: 'pulse-dot is-approval', needsDecision: 'pulse-dot is-approval',
  resting: 'pulse-dot is-resting', error: 'pulse-dot is-error',
}

export function StudioLiveFeed(props: {
  readonly title?: string
  readonly items: readonly StudioFeedItem[]
  readonly onOpenThread: (id: string, view?: DesktopSessionView) => void
  readonly onOpenTask?: (taskId?: string) => void
  readonly onOpenFocus: () => void
  readonly onResolveRuling?: StudioResolveRulingFn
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
    setArmedMergeId('')
    setBusyKey(`m:${threadId}`)
    try {
      const r = await api.mergeThread(threadId)
      props.onThreadUpdated?.()
      props.onToast?.(`已合入 ${r.branch} → ${r.baseBranch}`)
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey('') }
  }

  return (
    <div className="studio-shortcuts">
      <div className="studio-shortcuts-head">{props.title ?? '现场动态'}</div>
      <div className="studio-shortcut-list">
        {props.items.map(entry => {
          const w = entry.worker
          const dotCls = entry.pendingReview
            ? 'pulse-dot is-review'
            : entry.threadStatus
              ? (DOT_CLS[entry.threadStatus] ?? 'pulse-dot is-idle')
              : w.tag === '异常' ? 'pulse-dot is-error' : (DOT_CLS[w.status] ?? 'pulse-dot is-idle')
          const hasDiff = Boolean(entry.diffStat && (entry.diffStat.additions > 0 || entry.diffStat.deletions > 0))
          const openRow = () => {
            if (w.actionType === 'open-task') (props.onOpenTask ?? (() => props.onOpenFocus()))(w.id)
            else props.onOpenThread(w.id, entry.pendingReview ? 'changes' : undefined)
          }
          const hasActions = Boolean((entry.rulingId && props.onResolveRuling) || (entry.canQuickMerge && !entry.rulingId && props.onThreadUpdated))
          return (
            <div key={`${entry.source}:${w.id}`} className="studio-shortcut-item">
              <button type="button" className="studio-shortcut-row" onClick={openRow} title={entry.rulingSummary || w.subtitle || w.title}>
                <span className={dotCls} /><HarnessIcon harness={w.harness} size={13} />
                <span className="studio-shortcut-title">{w.title || w.id}</span>
                {entry.swarmMember && <span className="pill pill-slate mono">{entry.swarmMember}</span>}
                {entry.pendingReview && <span className="pill pill-brass">待验收</span>}
                {hasDiff && entry.diffStat ? (
                  <span className="diff-stat-chip mono"><span className="diff-stat-add">+{entry.diffStat.additions}</span><span className="diff-stat-del">-{entry.diffStat.deletions}</span></span>
                ) : w.tag ? (
                  <span className="pill studio-shortcut-tag">{w.tag}</span>
                ) : null}
              </button>
              {hasActions && (
                <div className="studio-inline-actions">
                  {entry.rulingId && props.onResolveRuling && (
                    <>
                      <button
                        type="button" className="btn btn-primary btn-xs"
                        data-testid={`studio-approve-${entry.rulingId}`} disabled={Boolean(busyKey)}
                        onClick={e => { e.stopPropagation(); void approve(entry.rulingId!, 'approve') }}
                      >
                        <Check size={10} /> 同意
                      </button>
                      <button
                        type="button" className="btn btn-ghost btn-xs"
                        data-testid={`studio-reject-${entry.rulingId}`} disabled={Boolean(busyKey)}
                        onClick={e => { e.stopPropagation(); void approve(entry.rulingId!, 'reject') }}
                      >
                        <X size={10} /> 拒绝
                      </button>
                    </>
                  )}
                  {entry.canQuickMerge && !entry.rulingId && props.onThreadUpdated && (
                    <button
                      type="button" className={`btn btn-xs${armedMergeId === w.id ? ' btn-danger' : ' btn-ghost'}`}
                      data-testid={`studio-merge-${w.id}`} disabled={Boolean(busyKey)}
                      onClick={e => { e.stopPropagation(); void quickMerge(w.id) }}
                      onBlur={() => { if (armedMergeId === w.id) setArmedMergeId('') }}
                    >
                      <GitMerge size={10} /> {armedMergeId === w.id ? '确认合入?' : '合入'}
                    </button>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
