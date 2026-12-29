/** 总秘主时间线馈送：渲染总秘/系统/交付回执与流式输出，支持错误聚合与计划逐段批注。 */
import { ChevronRight, Pin } from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import { extractTurnTelemetry } from '../../lib/context-telemetry'
import { cleanSystemFeedText, digestSecretaryFeed, getDeliveryRawText, scrubErrorDetailText } from '../../lib/feed-digest'
import { isSecretaryPlanMessage } from '../../lib/plan-sections'
import { resolveSecretaryDispatchBatches, type ParallelPulseLike } from '../../lib/secretary-dispatch'
import type { ConnectorPromptMeta, FeedEntry, PublicConnectorView, RecalledMemorySummary, RulingItem, TaskDetailTab, TaskRecord, ThreadRecord } from '../../types'
import { BossEntryChips } from './BossEntryChips'
import { ConnectorPromptCard } from './ConnectorPromptCard'
import { canRenderDeliveryReceipt, DeliveryReceiptCard, RawDetails } from './DeliveryReceiptCard'
import { InboundSignalCard, isInboundFeedEntry } from './InboundSignalCard'
import { MessageTelemetryFooter } from './MessageTelemetryFooter'
import { isOpsDraftFeedEntry, OpsDraftCard } from './OpsDraftCard'
import { PlanAnnotator } from './PlanAnnotator'
import { SecretaryDeliveryBar } from './SecretaryDeliveryBar'
import { SecretaryParallelCard } from './SecretaryParallelCard'
import { StreamingMarkdown } from './StreamingMarkdown'
import { CollapsibleUserText } from './TurnCollapseGroup'
import type { DesktopSessionView } from '../DesktopSessionStage'

export interface SecretaryFeedProps {
  readonly feed: readonly FeedEntry[]
  readonly tasks?: readonly TaskRecord[]
  readonly threads?: readonly ThreadRecord[]
  readonly rulings?: readonly RulingItem[]
  readonly livePulseItems?: readonly ParallelPulseLike[]
  readonly secretaryStreamText: string
  readonly secretaryTools: readonly { readonly toolName: string; readonly phase: string }[]
  readonly onOpenTask?: (taskId?: string, tab?: TaskDetailTab) => void
  readonly onOpenThread?: (threadId: string, view?: DesktopSessionView) => void
  readonly onOpenFocus?: () => void
  readonly onSendPlanFeedback?: (text: string) => Promise<void> | void
  readonly connectors?: readonly PublicConnectorView[]
  readonly onConnectPrompt?: (prompt: ConnectorPromptMeta) => void
  readonly onOpenMemory?: () => void
  readonly onTombstoneMemory?: (id: string) => Promise<void>
  readonly onPinMemory?: (id: string) => Promise<void>
  readonly onTaskUpdated?: () => void
  readonly onThreadUpdated?: () => void
  readonly onToast?: (msg: string) => void
}

const WHISPER_LAYER_LABELS: Record<string, string> = { m1: '事实与背景', m2: '习惯偏好', m3: '项目档案', m4: '经验规律' }
const SEC_TOOL_LABELS: Record<string, string> = {
  run_readonly: '正在查看项目', run_task: '安排处理中', thread_dispatch: '开启工位中', task_status: '查看进度中',
  memory_recall: '回忆习惯中', memory_write: '记下偏好中', web_search: '联网查证中', web_fetch: '读取网页中', ask_boss: '准备确认项', watch_create: '设置提醒中',
}

function extractRecalledMemories(meta?: Record<string, unknown>): readonly RecalledMemorySummary[] {
  const raw = meta?.recalledMemories
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is RecalledMemorySummary =>
    Boolean(item && typeof item === 'object' && typeof (item as RecalledMemorySummary).id === 'string' && typeof (item as RecalledMemorySummary).statement === 'string'),
  )
}

function formatBrainSourceLabel(meta?: Record<string, unknown>): string | null {
  const raw = typeof meta?.sourceBrain === 'string' ? meta.sourceBrain.trim() : ''
  const isPlan = meta?.brainMode === 'plan' || Boolean(raw)
  if (!isPlan) return null
  if (raw === 'agy') return '深谋 · agy'
  if (raw === 'flagship' || raw === 'pi-flagship') return '深谋 · 旗舰'
  return raw ? `深谋 · ${raw}` : '深谋'
}

export const SecretaryFeed = memo(function SecretaryFeed(props: SecretaryFeedProps) {
  const taskMap = useMemo(() => new Map((props.tasks ?? []).map(t => [t.id, t])), [props.tasks])
  const threadMap = useMemo(() => new Map((props.threads ?? []).map(t => [t.id, t])), [props.threads])
  const segments = useMemo(() => digestSecretaryFeed(props.feed), [props.feed])
  const dispatchBatches = useMemo(() => resolveSecretaryDispatchBatches({
    feed: props.feed, tasks: props.tasks ?? [], threads: props.threads ?? [], rulings: props.rulings, pulseItems: props.livePulseItems,
  }), [props.feed, props.tasks, props.threads, props.rulings, props.livePulseItems])
  const [annotatingId, setAnnotatingId] = useState<string | null>(null)
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({})
  const [openWhispers, setOpenWhispers] = useState<Record<string, boolean>>({})
  const [confirmForgetKey, setConfirmForgetKey] = useState<string | null>(null)
  const [forgottenIds, setForgottenIds] = useState<Record<string, boolean>>({})
  const [forgettingKey, setForgettingKey] = useState<string | null>(null)
  const [forgetErr, setForgetErr] = useState<{ readonly key: string; readonly msg: string } | null>(null)
  const [pinnedIds, setPinnedIds] = useState<Record<string, boolean>>({})
  const [pinningKey, setPinningKey] = useState<string | null>(null)

  return (
    <>
      {segments.map(seg => {
        if (seg.kind === 'error_group') {
          const isOpen = Boolean(openGroups[seg.groupKey])
          return (
            <article key={seg.groupKey} className="feed-digest-card">
              <div className="feed-digest-head">
                <span className="topbar-group"><span className="pill pill-rust">异常汇总</span><strong>{seg.entries.length} 个子会话中断 · {seg.reason}</strong></span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setOpenGroups(prev => ({ ...prev, [seg.groupKey]: !prev[seg.groupKey] }))}>{isOpen ? '收起' : '展开详情'}</button>
              </div>
              {isOpen && (
                <div className="feed-digest-list">
                  {seg.entries.map(item => {
                    const tid = typeof item.meta?.threadId === 'string' ? item.meta.threadId : undefined
                    const title = typeof item.meta?.threadTitle === 'string' && item.meta.threadTitle ? item.meta.threadTitle : (tid ?? item.taskId ?? '子会话')
                    return (
                      <div key={item.id} className="feed-digest-item">
                        <div className="delivery-receipt-head">
                          <strong className="feed-digest-item-title">{title}</strong>
                          {(tid || item.taskId) && (
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => (tid ? props.onOpenThread?.(tid) : props.onOpenTask?.(item.taskId))}>进入现场 <ChevronRight size={12} /></button>
                          )}
                        </div>
                        <pre className="tool-pre">{scrubErrorDetailText(getDeliveryRawText(item))}</pre>
                      </div>
                    )
                  })}
                </div>
              )}
            </article>
          )
        }

        const entry = seg.entry
        if (entry.role === 'boss') {
          const bossKey = typeof entry.meta?.clientMsgId === 'string' ? entry.meta.clientMsgId : entry.id
          return <article key={bossKey} className="msg-user"><BossEntryChips meta={entry.meta} /><CollapsibleUserText text={entry.text} /></article>
        }

        if (isInboundFeedEntry(entry)) {
          return <InboundSignalCard key={entry.id} entry={entry} onFollowUp={props.onSendPlanFeedback} onOpenFocus={props.onOpenFocus} />
        }
        if (isOpsDraftFeedEntry(entry)) {
          return <OpsDraftCard key={entry.id} entry={entry} onFollowUp={props.onSendPlanFeedback} onOpenFocus={props.onOpenFocus} />
        }

        const linkedTask = entry.taskId ? taskMap.get(entry.taskId) : undefined
        if (canRenderDeliveryReceipt(entry, linkedTask)) {
          return (
            <DeliveryReceiptCard
              key={entry.id} entry={entry} linkedTask={linkedTask} threadMap={threadMap}
              onOpenTask={props.onOpenTask} onOpenThread={props.onOpenThread} onOpenFocus={props.onOpenFocus}
            />
          )
        }

        const isSystem = entry.role === 'system'
        const sysClean = isSystem ? cleanSystemFeedText(entry.text) : null
        const canAnnotate = Boolean(props.onSendPlanFeedback && entry.role === 'secretary' && entry.kind === 'message' && isSecretaryPlanMessage(entry.text, entry.meta))
        const isAnnotating = canAnnotate && annotatingId === entry.id
        const promptMeta = entry.meta?.connectorPrompt as ConnectorPromptMeta | undefined
        const recalled = entry.role === 'secretary' && entry.kind === 'message' ? extractRecalledMemories(entry.meta) : []
        const isWhisperOpen = Boolean(openWhispers[entry.id])
        const hasDeliveryBar = Boolean(
          seg.attachedDeliveries?.length
          || (Array.isArray(entry.meta?.sourceTasks) && entry.meta.sourceTasks.length > 0)
          || (Array.isArray(entry.meta?.sourceThreads) && entry.meta.sourceThreads.length > 0),
        )
        const parallelBatch = entry.role === 'secretary' && entry.kind === 'message' && !hasDeliveryBar
          ? dispatchBatches.get(entry.id)
          : undefined
        const brainSourceLabel = !isSystem ? formatBrainSourceLabel(entry.meta) : null
        return (
          <article key={entry.id} className="msg-assistant">
            <div className="msg-meta">
              <span className="pill pill-sage">{isSystem ? '系统' : '总秘'}</span>
              {brainSourceLabel && <span className="pill pill-slate" data-testid="sec-brain-source">{brainSourceLabel}</span>}
              {entry.kind === 'delivery' && <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask?.(entry.taskId)}>查看交付 <ChevronRight size={12} /></button>}
              {canAnnotate && <button type="button" className="btn btn-ghost btn-xs" onClick={() => setAnnotatingId(isAnnotating ? null : entry.id)}>{isAnnotating ? '退出批注' : '逐段批注'}</button>}
            </div>
            {isAnnotating
              ? <PlanAnnotator text={entry.text} onSubmitFeedback={props.onSendPlanFeedback!} onClose={() => setAnnotatingId(null)} />
              : <StreamingMarkdown text={sysClean ? sysClean.summary : entry.text} />}
            {sysClean?.hasRawDetail && <RawDetails label="查看原始记录" raw={entry.text} />}
            {promptMeta && props.onConnectPrompt && <ConnectorPromptCard prompt={promptMeta} connectors={props.connectors ?? []} onConnect={props.onConnectPrompt} />}
            {recalled.length > 0 && (
              <div className="memory-whisper">
                <button
                  type="button" className="memory-whisper-trigger"
                  onClick={() => setOpenWhispers(prev => ({ ...prev, [entry.id]: !prev[entry.id] }))}
                >
                  本轮参考了 {recalled.length} 条记忆 · {isWhisperOpen ? '收起' : '查看'}
                </button>
                {isWhisperOpen && (
                  <div className="memory-whisper-list">
                    {recalled.map(m => {
                      const fKey = `${entry.id}:${m.id}`
                      const isForgotten = Boolean(forgottenIds[m.id])
                      const isConfirm = confirmForgetKey === fKey
                      return (
                        <div key={m.id} className="memory-whisper-row">
                          <span className="pill" title={m.layer}>{WHISPER_LAYER_LABELS[m.layer] ?? m.layer.toUpperCase()}</span>
                          <span className={`memory-whisper-stmt${isForgotten ? ' is-forgotten' : ''}`}>{m.statement}</span>
                          {isForgotten ? (
                            <span className="muted">已忘掉</span>
                          ) : isConfirm ? (
                            <span className="topbar-group">
                              <button
                                type="button" className="btn btn-danger btn-xs" disabled={forgettingKey === fKey}
                                onClick={async () => {
                                  setForgettingKey(fKey); setForgetErr(null)
                                  try { await props.onTombstoneMemory?.(m.id); setForgottenIds(prev => ({ ...prev, [m.id]: true })); setConfirmForgetKey(null) }
                                  catch (err) { setForgetErr({ key: fKey, msg: err instanceof Error ? err.message : String(err) }) }
                                  finally { setForgettingKey(null) }
                                }}
                              >
                                确认忘掉
                              </button>
                              <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setConfirmForgetKey(null); setForgetErr(null) }}>取消</button>
                              {forgetErr?.key === fKey && <span className="pill pill-rust">忘掉失败：{forgetErr.msg}</span>}
                            </span>
                          ) : (
                            <span className="topbar-group">
                              {pinnedIds[m.id] ? (
                                <span className="pill pill-sage">已加锁</span>
                              ) : props.onPinMemory ? (
                                <button
                                  type="button" className="btn btn-ghost btn-xs" data-testid={`memory-pin-${m.id}`}
                                  disabled={pinningKey === fKey} title="加锁为常驻记忆，后台整理不会降权"
                                  onClick={async () => {
                                    setPinningKey(fKey); setForgetErr(null)
                                    try { await props.onPinMemory?.(m.id); setPinnedIds(prev => ({ ...prev, [m.id]: true })) }
                                    catch (err) { setForgetErr({ key: fKey, msg: err instanceof Error ? err.message : String(err) }) }
                                    finally { setPinningKey(null) }
                                  }}
                                >
                                  <Pin size={11} /> {pinningKey === fKey ? '加锁中…' : '加锁'}
                                </button>
                              ) : null}
                              {props.onTombstoneMemory && (
                                <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setForgetErr(null); setConfirmForgetKey(fKey) }}>忘掉</button>
                              )}
                              {forgetErr?.key === fKey && <span className="pill pill-rust">{forgetErr.msg}</span>}
                            </span>
                          )}
                        </div>
                      )
                    })}
                    {props.onOpenMemory && (
                      <div className="memory-whisper-foot">
                        <button type="button" className="btn btn-ghost btn-xs" onClick={props.onOpenMemory}>查看全部记忆</button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            {parallelBatch && (
              <SecretaryParallelCard batch={parallelBatch} onOpenTask={props.onOpenTask} onOpenThread={props.onOpenThread} />
            )}
            {hasDeliveryBar && (
              <SecretaryDeliveryBar
                entry={entry} attachedDeliveries={seg.attachedDeliveries} taskMap={taskMap} threadMap={threadMap}
                onOpenTask={props.onOpenTask} onOpenThread={props.onOpenThread}
                onTaskUpdated={props.onTaskUpdated} onThreadUpdated={props.onThreadUpdated} onToast={props.onToast}
              />
            )}
            {!isSystem && entry.kind === 'message' && (
              <MessageTelemetryFooter text={entry.text} telemetry={extractTurnTelemetry(entry.meta)} onToast={props.onToast} />
            )}
          </article>
        )
      })}

      {(props.secretaryStreamText || props.secretaryTools.length > 0) && (
        <article className="msg-assistant">
          <div className="msg-meta">
            <span className="pill pill-brass">总秘回复中…</span>
            {props.secretaryTools.slice(-3).map((t, idx) => <span key={`${t.toolName}-${idx}`} className="pill">{SEC_TOOL_LABELS[t.toolName] ?? '处理中'}</span>)}
          </div>
          {props.secretaryStreamText && <StreamingMarkdown text={props.secretaryStreamText} streaming />}
        </article>
      )}
    </>
  )
})
