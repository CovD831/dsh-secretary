/** 总秘主时间线馈送：渲染总秘/系统/交付回执与流式输出，支持错误聚合与计划逐段批注。 */
import { ChevronRight } from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import { cleanSystemFeedText, digestSecretaryFeed, getDeliveryRawText, isErrorDelivery, summarizeErrorBrief } from '../../lib/feed-digest'
import { isAnnotatablePlan } from '../../lib/plan-sections'
import { extractL1Conclusion, formatDuration, formatTaskStatus } from '../../lib/summary-cleaner'
import type { ConnectorPromptMeta, FeedEntry, PublicConnectorView, RecalledMemorySummary, TaskRecord, ThreadRecord } from '../../types'
import { HarnessIcon } from '../HarnessIcon'
import { BossEntryChips } from './BossEntryChips'
import { ConnectorPromptCard } from './ConnectorPromptCard'
import { PlanAnnotator } from './PlanAnnotator'
import { StreamingMarkdown } from './StreamingMarkdown'

export interface SecretaryFeedProps {
  readonly feed: readonly FeedEntry[]
  readonly tasks?: readonly TaskRecord[]
  readonly threads?: readonly ThreadRecord[]
  readonly secretaryStreamText: string
  readonly secretaryTools: readonly { readonly toolName: string; readonly phase: string }[]
  readonly onOpenTask?: (taskId?: string) => void
  readonly onOpenThread?: (threadId: string) => void
  readonly onOpenFocus?: () => void
  readonly onSendPlanFeedback?: (text: string) => Promise<void> | void
  readonly connectors?: readonly PublicConnectorView[]
  readonly onConnectPrompt?: (prompt: ConnectorPromptMeta) => void
  readonly onOpenMemory?: () => void
  readonly onTombstoneMemory?: (id: string) => Promise<void>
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

function RawDetails({ label, raw }: { readonly label: string; readonly raw: string }) {
  return (
    <details className="feed-raw-details">
      <summary>{label}</summary>
      <pre className="tool-pre">{raw}</pre>
    </details>
  )
}

function buildDisplayTask(entry: FeedEntry, linkedTask?: TaskRecord): TaskRecord | undefined {
  const m = entry.meta
  const hasSnap = Boolean(m && ('delivery' in m || 'status' in m))
  if (!hasSnap) return linkedTask
  const snap = m as Partial<TaskRecord>
  if (!linkedTask) {
    if (!entry.taskId || String(snap.status ?? '') === 'error') return undefined
    return {
      id: entry.taskId,
      title: typeof snap.title === 'string' ? snap.title : entry.taskId,
      mode: snap.mode === 'readonly' ? 'readonly' : 'coding',
      status: typeof snap.status === 'string' ? snap.status : 'completed',
      workDir: typeof snap.workDir === 'string' ? snap.workDir : '',
      createdAt: typeof snap.createdAt === 'string' ? snap.createdAt : entry.at,
      ...snap,
    }
  }
  return {
    ...linkedTask,
    ...snap,
    title: typeof snap.title === 'string' ? snap.title : linkedTask.title,
    status: typeof snap.status === 'string' ? snap.status : linkedTask.status,
    error: 'error' in snap ? snap.error : (typeof snap.status === 'string' ? undefined : linkedTask.error),
    delivery: 'delivery' in snap ? snap.delivery : (typeof snap.status === 'string' ? undefined : linkedTask.delivery),
    workspaceId: typeof snap.workspaceId === 'string' ? snap.workspaceId : linkedTask.workspaceId,
  }
}

export const SecretaryFeed = memo(function SecretaryFeed(props: SecretaryFeedProps) {
  const taskMap = useMemo(() => new Map((props.tasks ?? []).map(t => [t.id, t])), [props.tasks])
  const threadMap = useMemo(() => new Map((props.threads ?? []).map(t => [t.id, t])), [props.threads])
  const segments = useMemo(() => digestSecretaryFeed(props.feed), [props.feed])
  const [annotatingId, setAnnotatingId] = useState<string | null>(null)
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({})
  const [openWhispers, setOpenWhispers] = useState<Record<string, boolean>>({})
  const [confirmForgetKey, setConfirmForgetKey] = useState<string | null>(null)
  const [forgottenIds, setForgottenIds] = useState<Record<string, boolean>>({})
  const [forgettingKey, setForgettingKey] = useState<string | null>(null)
  const [forgetErr, setForgetErr] = useState<{ readonly key: string; readonly msg: string } | null>(null)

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
                        <pre className="tool-pre">{getDeliveryRawText(item)}</pre>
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
          return <article key={entry.id} className="msg-user"><BossEntryChips meta={entry.meta} /><div className="msg-user-text">{entry.text}</div></article>
        }

        const linkedTask = entry.taskId ? taskMap.get(entry.taskId) : undefined
        const linkedThreadId = typeof entry.meta?.threadId === 'string' ? entry.meta.threadId : undefined
        const linkedWatchId = typeof entry.meta?.watchId === 'string' ? entry.meta.watchId : undefined

        if (entry.kind === 'delivery' && linkedWatchId) {
          const title = typeof entry.meta?.watchTitle === 'string' && entry.meta.watchTitle ? entry.meta.watchTitle : linkedWatchId
          const brief = typeof entry.meta?.brief === 'string' && entry.meta.brief ? entry.meta.brief : entry.text
          const isErr = isErrorDelivery(entry)
          return (
            <article key={entry.id} className="delivery-receipt">
              <div className="delivery-receipt-head">
                <span className="topbar-group"><span className="pill pill-rust">追踪触发</span><strong>{title}</strong></span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => (linkedThreadId ? props.onOpenThread?.(linkedThreadId) : props.onOpenFocus?.())}>
                  {linkedThreadId ? '进入现场' : '查看关注'} <ChevronRight size={13} />
                </button>
              </div>
              <div className="delivery-receipt-lead">{isErr ? summarizeErrorBrief(brief).lead : <StreamingMarkdown text={brief} />}</div>
              <div className="nav-row-meta mono">
                {typeof entry.meta?.watchKind === 'string' ? <span>{entry.meta.watchKind}</span> : null}
                {typeof entry.meta?.workspaceId === 'string' && entry.meta.workspaceId ? <span>{entry.meta.workspaceId}</span> : null}
              </div>
            </article>
          )
        }

        if (entry.kind === 'delivery' && linkedThreadId) {
          const isErr = String(entry.meta?.status ?? 'completed') === 'error'
          const needsBoss = Boolean(entry.meta?.needsBoss)
          const title = typeof entry.meta?.threadTitle === 'string' && entry.meta.threadTitle ? entry.meta.threadTitle : linkedThreadId
          const liveThread = threadMap.get(linkedThreadId)
          const liveHarness = liveThread?.harness ?? (typeof entry.meta?.harness === 'string' && entry.meta.harness ? entry.meta.harness : undefined)
          const rawBrief = getDeliveryRawText(entry)
          const errBrief = isErr ? summarizeErrorBrief(rawBrief) : null
          const diffStat = liveThread?.diffStat
          return (
            <article key={entry.id} className="delivery-receipt">
              <div className="delivery-receipt-head">
                <span className="topbar-group">
                  <span className={`pill pill-${isErr || needsBoss ? 'rust' : 'sage'}`}>{isErr ? '子会话异常' : needsBoss ? '待拍板' : '子会话汇报'}</span>
                  {(liveThread?.status === 'running' || liveThread?.status === 'waiting_approval') && (
                    <span className={`pulse-dot ${liveThread.status === 'waiting_approval' ? 'is-approval' : 'is-running'}`} />
                  )}
                  {liveHarness && <HarnessIcon harness={liveHarness} size={13} />}
                  <strong>{title}</strong>
                  {diffStat && (diffStat.additions > 0 || diffStat.deletions > 0) && (
                    <span className="diff-stat-chip mono tabular"><span className="diff-stat-add">+{diffStat.additions}</span><span className="diff-stat-del">-{diffStat.deletions}</span></span>
                  )}
                </span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread?.(linkedThreadId)}>进入现场 <ChevronRight size={13} /></button>
              </div>
              <div className="delivery-receipt-lead">{errBrief ? errBrief.lead : <StreamingMarkdown text={rawBrief} />}</div>
              {errBrief?.hasRaw && <RawDetails label="查看原始错误" raw={rawBrief} />}
              {typeof entry.meta?.workspaceId === 'string' && entry.meta.workspaceId && <div className="nav-row-meta mono"><span>{entry.meta.workspaceId}</span></div>}
            </article>
          )
        }

        const displayTask = entry.kind === 'delivery' ? buildDisplayTask(entry, linkedTask) : undefined
        if (entry.kind === 'delivery' && displayTask) {
          const st = formatTaskStatus(displayTask.status)
          const dur = formatDuration(displayTask.delivery?.durationMs)
          return (
            <article key={entry.id} className="delivery-receipt">
              <div className="delivery-receipt-head">
                <span className="topbar-group"><span className={`pill pill-${st.tone}`}>{st.label}</span><strong>{displayTask.title}</strong></span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask?.(displayTask.id)}>查看简报与原文 <ChevronRight size={13} /></button>
              </div>
              <div className="delivery-receipt-lead">{extractL1Conclusion(displayTask)}</div>
              <div className="nav-row-meta mono">
                <span>{displayTask.workspaceId ?? ''}</span>
                {displayTask.delivery?.changedFiles?.length ? <span>改动 {displayTask.delivery.changedFiles.length} 文件</span> : null}
                {dur && <span>{dur}</span>}
              </div>
            </article>
          )
        }

        if (isErrorDelivery(entry)) {
          const rawErr = getDeliveryRawText(entry)
          const { lead, hasRaw } = summarizeErrorBrief(rawErr)
          return (
            <article key={entry.id} className="delivery-receipt">
              <div className="delivery-receipt-head">
                <span className="topbar-group"><span className="pill pill-rust">执行异常</span></span>
                {entry.taskId && <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask?.(entry.taskId)}>查看详情 <ChevronRight size={12} /></button>}
              </div>
              <div className="delivery-receipt-lead">{lead}</div>
              {hasRaw && <RawDetails label="查看原始错误" raw={rawErr} />}
            </article>
          )
        }

        const isSystem = entry.role === 'system'
        const sysClean = isSystem ? cleanSystemFeedText(entry.text) : null
        const canAnnotate = Boolean(props.onSendPlanFeedback && entry.role === 'secretary' && entry.kind === 'message' && isAnnotatablePlan(entry.text))
        const isAnnotating = canAnnotate && annotatingId === entry.id
        const promptMeta = entry.meta?.connectorPrompt as ConnectorPromptMeta | undefined
        const recalled = entry.role === 'secretary' && entry.kind === 'message' ? extractRecalledMemories(entry.meta) : []
        const isWhisperOpen = Boolean(openWhispers[entry.id])
        return (
          <article key={entry.id} className="msg-assistant">
            <div className="msg-meta">
              <span className="pill pill-sage">{isSystem ? '系统' : '总秘'}</span>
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
                          ) : props.onTombstoneMemory ? (
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setForgetErr(null); setConfirmForgetKey(fKey) }}>忘掉</button>
                          ) : null}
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
