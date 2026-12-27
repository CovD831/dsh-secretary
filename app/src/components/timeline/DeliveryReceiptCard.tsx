/** 独立交付/异常回执卡渲染（支持追踪触发、子会话汇报、任务交付与统一错误摘要）。 */
import { ChevronRight } from 'lucide-react'
import { getDeliveryRawText, isErrorDelivery, scrubErrorDetailText, summarizeErrorBrief } from '../../lib/feed-digest'
import { extractL1Conclusion, formatDuration, formatTaskStatus } from '../../lib/summary-cleaner'
import type { FeedEntry, TaskRecord, ThreadRecord } from '../../types'
import { HarnessIcon } from '../HarnessIcon'
import { StreamingMarkdown } from './StreamingMarkdown'

export function RawDetails({ label, raw }: { readonly label: string; readonly raw: string }) {
  return (
    <details className="feed-raw-details">
      <summary>{label}</summary>
      <pre className="tool-pre">{scrubErrorDetailText(raw)}</pre>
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
      title: typeof snap.title === 'string' && snap.title ? snap.title : '后台任务',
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

export function canRenderDeliveryReceipt(entry: FeedEntry, linkedTask?: TaskRecord): boolean {
  if (entry.kind !== 'delivery') return false
  if (typeof entry.meta?.inboundKind === 'string') return false
  if (entry.meta?.opsDraft) return false
  if (typeof entry.meta?.watchId === 'string' || typeof entry.meta?.threadId === 'string') return true
  if (buildDisplayTask(entry, linkedTask)) return true
  return isErrorDelivery(entry)
}

export function DeliveryReceiptCard(props: {
  readonly entry: FeedEntry
  readonly linkedTask?: TaskRecord
  readonly threadMap: ReadonlyMap<string, ThreadRecord>
  readonly onOpenTask?: (taskId?: string) => void
  readonly onOpenThread?: (threadId: string) => void
  readonly onOpenFocus?: () => void
}): React.ReactElement | null {
  const { entry } = props
  const linkedThreadId = typeof entry.meta?.threadId === 'string' ? entry.meta.threadId : undefined
  const linkedWatchId = typeof entry.meta?.watchId === 'string' ? entry.meta.watchId : undefined

  if (entry.kind === 'delivery' && linkedWatchId) {
    const title = typeof entry.meta?.watchTitle === 'string' && entry.meta.watchTitle ? entry.meta.watchTitle : '追踪提醒'
    const brief = typeof entry.meta?.brief === 'string' && entry.meta.brief ? entry.meta.brief : entry.text
    const isErr = isErrorDelivery(entry)
    return (
      <article className="delivery-receipt">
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
    const title = typeof entry.meta?.threadTitle === 'string' && entry.meta.threadTitle ? entry.meta.threadTitle : '子会话'
    const liveThread = props.threadMap.get(linkedThreadId)
    const liveHarness = liveThread?.harness ?? (typeof entry.meta?.harness === 'string' && entry.meta.harness ? entry.meta.harness : undefined)
    const rawBrief = getDeliveryRawText(entry)
    const errBrief = isErr ? summarizeErrorBrief(rawBrief) : null
    const diffStat = liveThread?.diffStat
    return (
      <article className="delivery-receipt">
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

  const displayTask = entry.kind === 'delivery' ? buildDisplayTask(entry, props.linkedTask) : undefined
  if (entry.kind === 'delivery' && displayTask) {
    const st = formatTaskStatus(displayTask.status)
    const dur = formatDuration(displayTask.delivery?.durationMs)
    return (
      <article className="delivery-receipt">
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
      <article className="delivery-receipt">
        <div className="delivery-receipt-head">
          <span className="topbar-group"><span className="pill pill-rust">执行异常</span></span>
          {entry.taskId && <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask?.(entry.taskId)}>查看详情 <ChevronRight size={12} /></button>}
        </div>
        <div className="delivery-receipt-lead">{lead}</div>
        {hasRaw && <RawDetails label="查看原始错误" raw={rawErr} />}
      </article>
    )
  }

  return null
}
