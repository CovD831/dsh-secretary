/** 总秘主时间线馈送：渲染总秘/系统/交付回执与流式输出，支持计划逐段批注。 */
import { ChevronRight } from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import { isAnnotatablePlan } from '../../lib/plan-sections'
import { extractL1Conclusion, formatDuration, formatTaskStatus } from '../../lib/summary-cleaner'
import type { ConnectorPromptMeta, FeedEntry, PublicConnectorView, TaskRecord } from '../../types'
import { ConnectorPromptCard } from './ConnectorPromptCard'
import { PlanAnnotator } from './PlanAnnotator'
import { StreamingMarkdown } from './StreamingMarkdown'

export interface SecretaryFeedProps {
  readonly feed: readonly FeedEntry[]
  readonly tasks?: readonly TaskRecord[]
  readonly secretaryStreamText: string
  readonly secretaryTools: readonly { readonly toolName: string; readonly phase: string }[]
  readonly onOpenTask?: (taskId?: string) => void
  readonly onOpenThread?: (threadId: string) => void
  readonly onOpenFocus?: () => void
  readonly onSendPlanFeedback?: (text: string) => Promise<void> | void
  readonly connectors?: readonly PublicConnectorView[]
  readonly onConnectPrompt?: (prompt: ConnectorPromptMeta) => void
}

export const SecretaryFeed = memo(function SecretaryFeed(props: SecretaryFeedProps) {
  const taskMap = useMemo(() => new Map((props.tasks ?? []).map(t => [t.id, t])), [props.tasks])
  const [annotatingId, setAnnotatingId] = useState<string | null>(null)

  return (
    <>
      {props.feed.map(entry => {
        if (entry.role === 'boss') {
          return (
            <article key={entry.id} className="msg-user">
              <div className="msg-user-text">{entry.text}</div>
            </article>
          )
        }
        const linkedTask = entry.taskId ? taskMap.get(entry.taskId) : undefined
        const linkedThreadId = typeof entry.meta?.threadId === 'string' ? entry.meta.threadId : undefined
        const linkedWatchId = typeof entry.meta?.watchId === 'string' ? entry.meta.watchId : undefined
        if (entry.kind === 'delivery' && linkedWatchId) {
          const title = typeof entry.meta?.watchTitle === 'string' && entry.meta.watchTitle ? entry.meta.watchTitle : linkedWatchId
          const brief = typeof entry.meta?.brief === 'string' && entry.meta.brief ? entry.meta.brief : entry.text
          return (
            <article key={entry.id} className="delivery-receipt">
              <div className="delivery-receipt-head">
                <span className="topbar-group">
                  <span className="pill pill-rust">追踪触发</span>
                  <strong>{title}</strong>
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => (linkedThreadId ? props.onOpenThread?.(linkedThreadId) : props.onOpenFocus?.())}
                >
                  {linkedThreadId ? '进入子会话' : '查看关注'} <ChevronRight size={13} />
                </button>
              </div>
              <div className="delivery-receipt-lead">{brief}</div>
              <div className="nav-row-meta mono">
                {typeof entry.meta?.watchKind === 'string' ? <span>{entry.meta.watchKind}</span> : null}
                {typeof entry.meta?.workspaceId === 'string' && entry.meta.workspaceId ? <span>{entry.meta.workspaceId}</span> : null}
              </div>
            </article>
          )
        }
        if (entry.kind === 'delivery' && linkedThreadId) {
          const repStatus = String(entry.meta?.status ?? 'completed')
          const needsBoss = Boolean(entry.meta?.needsBoss)
          const tone = repStatus === 'error' || needsBoss ? 'rust' : 'sage'
          const label = repStatus === 'error' ? '子会话异常' : needsBoss ? '待拍板' : '子会话汇报'
          const title = typeof entry.meta?.threadTitle === 'string' && entry.meta.threadTitle ? entry.meta.threadTitle : linkedThreadId
          const brief = typeof entry.meta?.brief === 'string' && entry.meta.brief ? entry.meta.brief : entry.text
          return (
            <article key={entry.id} className="delivery-receipt">
              <div className="delivery-receipt-head">
                <span className="topbar-group">
                  <span className={`pill pill-${tone}`}>{label}</span>
                  <strong>{title}</strong>
                </span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread?.(linkedThreadId)}>
                  进入子会话 <ChevronRight size={13} />
                </button>
              </div>
              <div className="delivery-receipt-lead">{brief}</div>
              <div className="nav-row-meta mono">
                {typeof entry.meta?.workspaceId === 'string' && entry.meta.workspaceId ? <span>{entry.meta.workspaceId}</span> : null}
                {typeof entry.meta?.harness === 'string' && entry.meta.harness ? <span>{entry.meta.harness}</span> : null}
              </div>
            </article>
          )
        }
        if (entry.kind === 'delivery' && linkedTask) {
          const st = formatTaskStatus(linkedTask.status)
          const dur = formatDuration(linkedTask.delivery?.durationMs)
          return (
            <article key={entry.id} className="delivery-receipt">
              <div className="delivery-receipt-head">
                <span className="topbar-group">
                  <span className={`pill pill-${st.tone}`}>{st.label}</span>
                  <strong>{linkedTask.title}</strong>
                </span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask?.(linkedTask.id)}>
                  查看简报与原文 <ChevronRight size={13} />
                </button>
              </div>
              <div className="delivery-receipt-lead">{extractL1Conclusion(linkedTask)}</div>
              <div className="nav-row-meta mono">
                <span>{linkedTask.workspaceId ?? ''}</span>
                {linkedTask.delivery?.changedFiles?.length ? <span>改动 {linkedTask.delivery.changedFiles.length} 文件</span> : null}
                {dur && <span>{dur}</span>}
              </div>
            </article>
          )
        }
        const canAnnotate = Boolean(props.onSendPlanFeedback && isAnnotatablePlan(entry.text))
        const isAnnotating = canAnnotate && annotatingId === entry.id
        const promptMeta = entry.meta?.connectorPrompt as ConnectorPromptMeta | undefined
        return (
          <article key={entry.id} className="msg-assistant">
            <div className="msg-meta">
              <span className="pill pill-sage">{entry.role === 'system' ? '系统' : '总秘'}</span>
              {entry.kind === 'delivery' && (
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask?.(entry.taskId)}>
                  查看交付 <ChevronRight size={12} />
                </button>
              )}
              {canAnnotate && (
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setAnnotatingId(isAnnotating ? null : entry.id)}>
                  {isAnnotating ? '退出批注' : '逐段批注'}
                </button>
              )}
            </div>
            {isAnnotating
              ? <PlanAnnotator text={entry.text} onSubmitFeedback={props.onSendPlanFeedback!} onClose={() => setAnnotatingId(null)} />
              : <StreamingMarkdown text={entry.text} />}
            {promptMeta && props.onConnectPrompt && (
              <ConnectorPromptCard prompt={promptMeta} connectors={props.connectors ?? []} onConnect={props.onConnectPrompt} />
            )}
          </article>
        )
      })}

      {(props.secretaryStreamText || props.secretaryTools.length > 0) && (
        <article className="msg-assistant">
          <div className="msg-meta">
            <span className="pill pill-brass">总秘回复中…</span>
            {props.secretaryTools.slice(-3).map((t, idx) => (
              <span key={`${t.toolName}-${idx}`} className="pill mono">{t.toolName}</span>
            ))}
          </div>
          {props.secretaryStreamText && <StreamingMarkdown text={props.secretaryStreamText} streaming />}
        </article>
      )}
    </>
  )
})
