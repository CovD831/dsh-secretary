/** 吸底拍板裁决条与排队消息条（无 Hook 纯视图，支持 1/N 队列切换、折叠详情、键盘提示与驳回理由）。 */
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { QueuedMessage, ResolveRulingFn, RulingItem, WorkflowRunRecord } from '../../types'
import { stripInlineMarkdown } from '../../lib/summary-cleaner'
import { RulingOptions } from './RulingOptions'

export interface RulingDockProps {
  readonly pendingRulings: readonly RulingItem[]
  readonly queuedMessages: readonly QueuedMessage[]
  readonly workflowRuns?: readonly WorkflowRunRecord[]
  readonly queueHeld?: boolean
  readonly suppressed?: boolean
  readonly activeIndex?: number
  readonly onSelectIndex?: (idx: number) => void
  readonly hintText?: string
  readonly announceText?: string
  readonly rejectReason?: string
  readonly allowEmptyEnter?: boolean
  readonly onResolveRuling: ResolveRulingFn
  readonly onPromoteQueue?: (qid: string) => Promise<void>
  readonly onRemoveQueue?: (qid: string) => Promise<void>
  readonly onRecallQueue?: (q: QueuedMessage) => Promise<void> | void
}

function cleanGateSummary(raw: string): string {
  const stripped = stripInlineMarkdown(raw).replace(/\*\*/g, '').replace(/`/g, '')
  return stripped.replace(/[,\s，、;；]+.{0,6}$/, s => (raw.includes('...') || raw.endsWith('…') ? '' : s)).replace(/\.\.\.$/, '…').trim()
}

function findReworkableGate(runs: readonly WorkflowRunRecord[] | undefined, rulingId: string | undefined): boolean {
  if (!runs || !rulingId) return false
  return runs.some(run => run.status === 'waiting_gate' && run.steps.some(
    s => s.status === 'waiting_gate' && s.rulingId === rulingId && Boolean(s.reworkToStep) && (s.reworkCount ?? 0) < (s.maxReworks ?? 1),
  ))
}

export function RulingDock(props: RulingDockProps) {
  if (props.suppressed) return null
  const total = props.pendingRulings.length
  const safeIdx = total > 0 ? Math.min(Math.max(0, props.activeIndex ?? 0), total - 1) : 0
  const topRuling = props.pendingRulings[safeIdx]
  if (!topRuling && props.queuedMessages.length === 0) return null
  const isWorkflowGate = topRuling?.toolName === 'workflow.gate'
  const isPrereq = topRuling?.kind === 'blocked_prereq'
  const canRework = Boolean(isWorkflowGate && (topRuling?.canRework ?? findReworkableGate(props.workflowRuns, topRuling?.id)))
  const summaryText = topRuling?.inputSummary
    ? (isWorkflowGate ? cleanGateSummary(topRuling.inputSummary) : topRuling.inputSummary)
    : ''
  const collapseSummary = Boolean(summaryText && (total >= 2 || summaryText.length > 120))
  const rejectNote = props.rejectReason?.trim() || undefined
  const rejectAction = () => void props.onResolveRuling(topRuling!.id, 'reject', false, undefined, undefined, rejectNote)
  return (
    <>
      {topRuling && (
        <div className="ruling-dock">
          <div className="ruling-dock-top">
            <span>待拍板 ({total}) · {topRuling.question}</span>
            <span className="topbar-group">
              {total >= 2 && props.onSelectIndex && (
                <span className="topbar-group">
                  <button type="button" className="btn btn-ghost btn-xs" data-testid="ruling-dock-prev" aria-label="上一条待拍板" onClick={() => props.onSelectIndex!((safeIdx - 1 + total) % total)}><ChevronLeft size={12} /></button>
                  <span className="mono tabular">{safeIdx + 1}/{total}</span>
                  <button type="button" className="btn btn-ghost btn-xs" data-testid="ruling-dock-next" aria-label="下一条待拍板" onClick={() => props.onSelectIndex!((safeIdx + 1) % total)}><ChevronRight size={12} /></button>
                </span>
              )}
              {isWorkflowGate
                ? <span className="pill pill-brass">工作流门禁</span>
                : isPrereq ? <span className="pill pill-rust">缺件阻塞</span>
                : topRuling.toolName && <span className="pill mono">{topRuling.toolName}</span>}
            </span>
          </div>
          {summaryText && (isWorkflowGate
            ? <div className="ruling-gate-summary">{summaryText}</div>
            : collapseSummary
              ? <details className="ruling-summary-fold"><summary>展开详情</summary><pre className="tool-pre">{summaryText}</pre></details>
              : <pre className="tool-pre">{summaryText}</pre>)}
          {isPrereq ? (
            <div className="ruling-dock-actions">
              <button type="button" className="btn btn-primary btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'approve')}>已补齐续跑</button>
              <button type="button" className="btn btn-danger btn-xs" onClick={rejectAction}>取消</button>
            </div>
          ) : topRuling.kind !== 'tool_approval' && topRuling.options && topRuling.options.length > 0 ? (
            <>
              <RulingOptions options={topRuling.options.slice(0, 3)} onSelect={optId => void (rejectNote ? props.onResolveRuling(topRuling.id, 'approve', false, undefined, optId, rejectNote) : props.onResolveRuling(topRuling.id, 'approve', false, undefined, optId))} />
              {rejectNote && <div className="ruling-dock-hint">附带备注：{rejectNote}</div>}
            </>
          ) : isWorkflowGate ? (
            <div className="ruling-dock-actions">
              <button type="button" className="btn btn-primary btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'approve')}>拍板放行</button>
              <button type="button" className="btn btn-danger btn-xs" onClick={rejectAction}>{canRework ? (rejectNote ? '带意见打回' : '打回返工') : (rejectNote ? '带理由中止' : '中止流水线')}</button>
            </div>
          ) : (
            <div className="ruling-dock-actions">
              <button type="button" className="btn btn-primary btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'approve', false, 'once')}>{props.allowEmptyEnter ? '允许本次 ↵' : '允许本次'}</button>
              {(topRuling.maxGrantScope === 'thread' || topRuling.maxGrantScope === 'persistent') && <button type="button" className="btn btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'approve', false, 'thread')}>本会话允许</button>}
              {topRuling.maxGrantScope === 'persistent' && <button type="button" className="btn btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'approve', false, 'persistent')}>本工作区永久</button>}
              <button type="button" className="btn btn-danger btn-xs" onClick={rejectAction}>{rejectNote ? '带理由拒绝' : '拒绝'}</button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'approve', true, 'once')}>记误拦</button>
            </div>
          )}
          {props.hintText && <div className="ruling-dock-hint">{props.hintText}</div>}
          {props.announceText && <span className="sr-only" aria-live="polite">{props.announceText}</span>}
        </div>
      )}
      {props.queuedMessages.length > 0 && (
        <div className="queue-strip">
          {props.queueHeld && (
            <div className="queue-held-hint">队列已暂停（上轮中断或异常）· 可撤回编辑或点「立即切入」继续</div>
          )}
          {props.queuedMessages.map(q => (
            <div key={q.id} className="queue-row">
              <span className="queue-text"><span className={`pill ${props.queueHeld ? 'pill-rust' : 'pill-brass'}`}>{props.queueHeld ? '已挂起' : '排队中'}</span> {q.text}</span>
              <span className="topbar-group">
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onPromoteQueue?.(q.id)}>立即切入</button>
                {props.onRecallQueue ? (
                  <>
                    <button type="button" className="btn btn-ghost btn-xs" data-testid={`queue-recall-${q.id}`} onClick={() => void props.onRecallQueue!(q)}>撤回编辑</button>
                    <button type="button" className="btn btn-ghost btn-xs" data-testid={`queue-drop-${q.id}`} onClick={() => void props.onRemoveQueue?.(q.id)}>丢弃</button>
                  </>
                ) : (
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onRemoveQueue?.(q.id)}>撤回</button>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  )
}
