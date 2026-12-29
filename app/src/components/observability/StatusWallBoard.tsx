/** 四栏实态状态墙面板：Alt+1..3 非输入焦点快捷批阅（含 600ms 高危冷却与 IME 保护）、Diff 连审与两步快合。 */
import { ArrowUpRight, Check, Columns2, GitMerge, KeyRound, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import { canApproveWithEmptyEnter, isImeComposing, RULING_DOCK_COOLDOWN_MS } from '../../lib/ruling-dock'
import type { ApprovalGrantScope, ConnectorPromptMeta } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { isComposerCovered } from '../composer/useRulingDockGuard'
import type { GovTabId } from '../governance/GovernanceModal'
import { HarnessIcon } from '../HarnessIcon'
import { STATUS_WALL_COLUMNS, type StatusWallCard, type StatusWallColumnId } from './status-wall-model'

interface StatusWallBoardProps {
  readonly columns: Readonly<Record<StatusWallColumnId, readonly StatusWallCard[]>>
  readonly onOpenThread: (id: string, view?: DesktopSessionView) => void
  readonly onOpenTask?: (taskId?: string) => void
  readonly onOpenFocus: () => void
  readonly onOpenSettings?: (tab: GovTabId) => void
  readonly onConnectPrompt?: (meta: ConnectorPromptMeta) => void
  readonly onResolveRuling?: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope, selectedOptionId?: string) => Promise<void>
  readonly onThreadUpdated?: () => void
  readonly onToast?: (msg: string) => void
}

function isEditableFocus(target: EventTarget | null): boolean {
  const active = (typeof document !== 'undefined' ? document.activeElement : null) as HTMLElement | null
  const el = (target instanceof HTMLElement ? target : null) ?? active
  if (!el) return false
  return Boolean(el.isContentEditable || el.matches('input, textarea, select, [contenteditable]') || el.closest('[contenteditable]'))
}

export function StatusWallBoard(props: StatusWallBoardProps) {
  const [armedMergeId, setArmedMergeId] = useState('')
  const [busyKey, setBusyKey] = useState('')
  const [selectedId, setSelectedId] = useState<string>('')
  const shownAtRef = useRef<number>(Date.now())

  const needsYou = props.columns.needs_you
  const activeCard = needsYou.find(c => c.id === selectedId) ?? needsYou[0]

  useEffect(() => {
    shownAtRef.current = Date.now()
  }, [activeCard?.id, activeCard?.ruling?.id])

  const openCard = useCallback((card: StatusWallCard, view?: DesktopSessionView) => {
    if (card.threadId) { props.onOpenThread(card.threadId, view); return }
    if (card.taskId) { (props.onOpenTask ?? (() => props.onOpenFocus()))(card.taskId); return }
    props.onOpenFocus()
  }, [props.onOpenThread, props.onOpenTask, props.onOpenFocus])

  const handleRuling = useCallback(async (card: StatusWallCard, decision: 'approve' | 'reject') => {
    if (!card.ruling || !props.onResolveRuling || busyKey) return
    setBusyKey(`r:${card.ruling.id}`)
    try {
      await props.onResolveRuling(card.ruling.id, decision, false, 'once')
      props.onToast?.(decision === 'approve' ? '已允许该项继续' : '已拒绝并记录')
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey('') }
  }, [busyKey, props.onResolveRuling, props.onToast])

  const handleQuickMerge = async (threadId: string) => {
    if (armedMergeId !== threadId) { setArmedMergeId(threadId); return }
    setArmedMergeId(''); setBusyKey(`m:${threadId}`)
    try {
      const r = await api.mergeThread(threadId)
      props.onThreadUpdated?.()
      props.onToast?.(`已合入 ${r.branch} → ${r.baseBranch}`)
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyKey('') }
  }

  const handlePrereqAction = (card: StatusWallCard) => {
    if (card.ruling?.connectorPrompt && props.onConnectPrompt) {
      props.onConnectPrompt(card.ruling.connectorPrompt)
      return
    }
    if (card.prereqKind === 'budget_exhausted') props.onOpenSettings?.('settings')
    else if (card.prereqKind === 'rate_limited') props.onOpenSettings?.('settings')
    else props.onOpenSettings?.('connectors')
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e) || e.repeat || isComposerCovered(typeof document !== 'undefined' ? document : null)) return
      if (isEditableFocus(e.target)) return
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
      const key = e.code === 'Digit1' || e.key === '1' ? '1' : e.code === 'Digit2' || e.key === '2' ? '2' : e.code === 'Digit3' || e.key === '3' ? '3' : ''
      if (!key || !activeCard) return
      e.preventDefault()
      if (key === '3') { openCard(activeCard); return }
      if (!activeCard.ruling) return
      const isHighRisk = !canApproveWithEmptyEnter(activeCard.ruling) || activeCard.ruling.kind === 'blocked_prereq'
      if (key === '1' && isHighRisk && Date.now() - shownAtRef.current < RULING_DOCK_COOLDOWN_MS) {
        props.onToast?.('高危或单次确认项 600ms 冷却中，请稍候再按 Alt+1')
        return
      }
      void handleRuling(activeCard, key === '1' ? 'approve' : 'reject')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activeCard, handleRuling, openCard, props.onToast])

  return (
    <div className="wall-wrap" data-testid="status-wall-board">
      <div className="wall-grid">
        {STATUS_WALL_COLUMNS.map(col => {
          const items = props.columns[col.id]
          return (
            <section key={col.id} className="wall-col" data-testid={`wall-col-${col.id}`} aria-label={col.label}>
              <header className="wall-col-head">
                <span className="wall-col-title">{col.label}</span>
                <span className="pill tabular">{items.length}</span>
              </header>
              <div className="wall-col-body">
                {items.length === 0 ? (
                  <div className="wall-col-empty">暂无事项</div>
                ) : items.map(card => {
                  const isSel = activeCard?.id === card.id
                  const hasDiff = Boolean(card.diffStat && (card.diffStat.additions > 0 || card.diffStat.deletions > 0))
                  return (
                    <article key={card.id} className={`wall-card${isSel ? ' is-selected' : ''}`} data-testid={`wall-card-${card.id}`} onClick={() => setSelectedId(card.id)}>
                      <div className="wall-card-head">
                        <span className="wall-card-id">
                          {card.harness && <HarnessIcon harness={card.harness} size={13} />}
                          <strong className="wall-card-title">{card.title}</strong>
                        </span>
                        <span className={`pill ${card.column === 'needs_you' ? 'pill-rust' : card.column === 'running' ? 'pill-brass' : card.pendingReview ? 'pill-sage' : 'pill-slate'}`}>
                          {card.tag}
                        </span>
                      </div>
                      <p className="wall-card-sub">{card.subtitle}</p>
                      {(card.swarmMember || hasDiff) && (
                        <div className="wall-card-meta">
                          {card.swarmMember && <span className="pill pill-slate mono">{card.swarmMember}</span>}
                          {hasDiff && card.diffStat && (
                            <span className="diff-stat-chip mono tabular"><span className="diff-stat-add">+{card.diffStat.additions}</span><span className="diff-stat-del">-{card.diffStat.deletions}</span></span>
                          )}
                        </div>
                      )}
                      <div className="wall-card-actions">
                        {card.ruling && props.onResolveRuling && card.ruling.kind === 'blocked_prereq' && (
                          <>
                            <button type="button" className="btn btn-primary btn-xs" onClick={e => { e.stopPropagation(); handlePrereqAction(card) }}>
                              <KeyRound size={11} /> 去补件
                            </button>
                            <button type="button" className="btn btn-xs" data-testid={`wall-approve-${card.ruling.id}`} disabled={Boolean(busyKey)} onClick={e => { e.stopPropagation(); void handleRuling(card, 'approve') }}>
                              <Check size={11} /> 已补齐续跑
                            </button>
                          </>
                        )}
                        {card.ruling && props.onResolveRuling && card.ruling.kind !== 'blocked_prereq' && (
                          <>
                            <button type="button" className="btn btn-primary btn-xs" data-testid={`wall-approve-${card.ruling.id}`} disabled={Boolean(busyKey)} onClick={e => { e.stopPropagation(); void handleRuling(card, 'approve') }}>
                              <Check size={11} /> 允许
                            </button>
                            <button type="button" className="btn btn-ghost btn-xs" data-testid={`wall-reject-${card.ruling.id}`} disabled={Boolean(busyKey)} onClick={e => { e.stopPropagation(); void handleRuling(card, 'reject') }}>
                              <X size={11} /> 拒绝
                            </button>
                          </>
                        )}
                        {card.threadId && (hasDiff || card.pendingReview) && (
                          <button type="button" className="btn btn-xs" data-testid={`wall-diff-${card.threadId}`} onClick={e => { e.stopPropagation(); openCard(card, 'changes') }}>
                            <Columns2 size={11} /> 右侧审阅 Diff
                          </button>
                        )}
                        {card.canQuickMerge && card.threadId && !card.ruling && props.onThreadUpdated && (
                          <button
                            type="button" className={`btn btn-xs${armedMergeId === card.threadId ? ' btn-danger' : ' btn-ghost'}`}
                            data-testid={`wall-merge-${card.threadId}`} disabled={Boolean(busyKey)}
                            onClick={e => { e.stopPropagation(); void handleQuickMerge(card.threadId!) }}
                            onBlur={() => { if (armedMergeId === card.threadId) setArmedMergeId('') }}
                          >
                            <GitMerge size={11} /> {armedMergeId === card.threadId ? '确认合入?' : '合入'}
                          </button>
                        )}
                        <button type="button" className="btn btn-ghost btn-xs" onClick={e => { e.stopPropagation(); openCard(card) }}>
                          {card.threadId ? '去工位现场' : '查看'} <ArrowUpRight size={11} />
                        </button>
                      </div>
                    </article>
                  )
                })}
              </div>
            </section>
          )
        })}
      </div>
      <div className="wall-hotkey-hint">
        非输入态快捷批阅：Alt+1 允许 / Alt+2 拒绝 / Alt+3 进入现场（高危确认含 600ms 冷却防误触）
      </div>
    </div>
  )
}
