/** 统一主时间线视图：支持直连线程 Paseo 级回合折叠与总秘结构化交付卡，内置 Disclosure Hold 与回底胶囊。 */
import { ArrowDown, ArrowRightLeft, ChevronRight, FileCode2, ShieldAlert } from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import { DisclosureProvider, useTimelineScrollController } from '../../hooks/useDisclosureHold'
import { isAnnotatablePlan } from '../../lib/plan-sections'
import { extractL1Conclusion, formatDuration, formatTaskStatus } from '../../lib/summary-cleaner'
import type { ConnectorPromptMeta, FeedEntry, PublicConnectorView, TaskRecord, ThreadTimelineItem } from '../../types'
import { ConnectorPromptCard } from './ConnectorPromptCard'
import { PlanAnnotator } from './PlanAnnotator'
import { StreamingMarkdown } from './StreamingMarkdown'
import { ReasoningBlock, ToolCallCard } from './ToolCallCard'
import { groupTimelineItems, TurnCollapseGroup } from './TurnCollapseGroup'

interface TimelineListProps {
  readonly mode: 'thread' | 'secretary'
  readonly items: readonly ThreadTimelineItem[]
  readonly feed: readonly FeedEntry[]
  readonly tasks?: readonly TaskRecord[]
  readonly secretaryStreamText: string
  readonly secretaryTools: readonly { readonly toolName: string; readonly phase: string }[]
  readonly hasMore?: boolean
  readonly onLoadMore?: () => void
  readonly onStarterPick?: (prompt: string) => void
  readonly onOpenTask?: (taskId?: string) => void
  readonly onOpenThread?: (threadId: string) => void
  readonly onOpenFocus?: () => void
  readonly onSendPlanFeedback?: (text: string) => Promise<void> | void
  readonly connectors?: readonly PublicConnectorView[]
  readonly onConnectPrompt?: (prompt: ConnectorPromptMeta) => void
}

const STARTERS = [
  { label: '架构摸底', text: '先只读梳理当前工作区核心目录结构、入口文件与关键数据流。' },
  { label: '定位问题', text: '帮我检查当前仓库最近的改动与潜在边界问题，列出优先级建议。' },
  { label: '沉淀规则', text: '帮我沉淀一条工作流规则：修改核心代码前必须跑通类型检查与相关单测。' },
]

export const TimelineList = memo(function TimelineList(props: TimelineListProps) {
  const lastItem = props.items[props.items.length - 1]
  const lastFeed = props.feed[props.feed.length - 1]
  const fingerprint = props.mode === 'thread'
    ? `t:${props.items.length}:${lastItem?.id ?? ''}:${lastItem?.kind === 'assistant_message' || lastItem?.kind === 'reasoning' ? lastItem.text.length : ''}`
    : `s:${props.feed.length}:${lastFeed?.id ?? ''}:${props.secretaryStreamText.length}:${props.secretaryTools.length}`

  const { containerRef, handleScroll, holdTrigger, isPinnedBottom, scrollToBottom } = useTimelineScrollController(fingerprint)
  const isEmpty = props.mode === 'thread' ? props.items.length === 0 : (props.feed.length === 0 && !props.secretaryStreamText)

  const segments = useMemo(() => (props.mode === 'thread' ? groupTimelineItems(props.items) : []), [props.mode, props.items])
  const taskMap = useMemo(() => new Map((props.tasks ?? []).map(t => [t.id, t])), [props.tasks])
  const [annotatingId, setAnnotatingId] = useState<string | null>(null)

  return (
    <DisclosureProvider value={{ holdTrigger, isPinnedBottom, scrollToBottom }}>
      <div className="timeline-wrap">
        <div ref={containerRef} className="timeline-viewport" onScroll={handleScroll}>
        <div className="timeline-inner">
          {props.mode === 'thread' && props.hasMore && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={props.onLoadMore}>
              加载更早记录
            </button>
          )}

          {isEmpty && (
            <div className="empty-stage">
              <h2>{props.mode === 'secretary' ? '总秘频道已就绪' : '直连工位已就绪'}</h2>
              <p>
                {props.mode === 'secretary'
                  ? '这里用于统筹跨仓库任务、沉淀 Guard / Playbook 规则、管理 M1–M6 长期记忆；高频写代码请直接使用左侧直连工位零延迟对话。'
                  : '直连当前工作区与所选执行器，零总秘传话延迟；支持 @ 引用文件、粘贴截图、/ 快捷命令与 # 切换执行器，后台仍受 Seatbelt 与 Diff 复核保护。'}
              </p>
              <div className="starter-grid">
                {STARTERS.map(s => (
                  <button key={s.label} type="button" className="btn btn-sm" onClick={() => props.onStarterPick?.(s.text)}>
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {props.mode === 'thread' && segments.map(seg => {
            if (seg.kind === 'collapsed_run') {
              return <TurnCollapseGroup key={seg.id} items={seg.items} />
            }
            const item = seg.item
            if (item.kind === 'user_message') {
              return (
                <article key={item.id} className="msg-user">
                  <div className="msg-user-text">{item.text}</div>
                  {item.files && item.files.length > 0 && (
                    <div className="msg-chips">
                      {item.files.map(f => (
                        <span key={f} className="pill pill-slate mono"><FileCode2 size={12} />{f}</span>
                      ))}
                    </div>
                  )}
                  {item.attachments && item.attachments.length > 0 && (
                    <div className="msg-att-grid">
                      {item.attachments.map(att => (
                        <img key={att.id} className="msg-att-img" src={att.url} alt={att.name} />
                      ))}
                    </div>
                  )}
                  {(item.origin === 'secretary' || item.origin === 'persistent' || item.origin === 'swarm' || (item.delivery && item.delivery !== 'direct')) && (
                    <div className="msg-meta">
                      {item.origin === 'secretary' && <span className="pill pill-sage">总秘派发</span>}
                      {item.origin === 'persistent' && <span className="pill pill-slate">持续自驱</span>}
                      {item.origin === 'swarm' && <span className="pill pill-brass">蜂群看板</span>}
                      {item.delivery && item.delivery !== 'direct' && (
                        <span className="pill pill-brass">{item.delivery === 'steer' ? '实时插队' : item.delivery === 'interrupt' ? '打断切入' : '队列发送'}</span>
                      )}
                    </div>
                  )}
                </article>
              )
            }
            if (item.kind === 'reasoning') return <ReasoningBlock key={item.id} text={item.text} streaming={item.streaming} />
            if (item.kind === 'tool_call') {
              return (
                <ToolCallCard
                  key={item.id}
                  name={item.name}
                  category={item.category}
                  status={item.status}
                  summary={item.summary}
                  inputPreview={item.inputPreview}
                  outputPreview={item.outputPreview}
                  diffPreview={item.diffPreview}
                  durationMs={item.durationMs}
                />
              )
            }
            if (item.kind === 'assistant_message') {
              const canAnnotate = Boolean(!item.streaming && props.onSendPlanFeedback && isAnnotatablePlan(item.text))
              const isAnnotating = canAnnotate && annotatingId === item.id
              return (
                <article key={item.id} className="msg-assistant">
                  <div className="msg-meta">
                    <span className="pill">{item.harness ?? 'agent'}</span>
                    {item.model && <span className="mono">{item.model}</span>}
                    {item.streaming && <span className="pill pill-brass">输出中…</span>}
                    {canAnnotate && (
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => setAnnotatingId(isAnnotating ? null : item.id)}>
                        {isAnnotating ? '退出批注' : '逐段批注'}
                      </button>
                    )}
                  </div>
                  {isAnnotating
                    ? <PlanAnnotator text={item.text} onSubmitFeedback={props.onSendPlanFeedback!} onClose={() => setAnnotatingId(null)} />
                    : <StreamingMarkdown text={item.text} streaming={Boolean(item.streaming)} />}
                </article>
              )
            }
            if (item.kind === 'handoff') {
              return (
                <div key={item.id} className="handoff-divider">
                  <ArrowRightLeft size={14} />
                  <span>交接：{item.fromHarness} → {item.toHarness} · {item.summary}</span>
                  {item.handoffPack && (
                    <span className="pill pill-slate mono tabular">改动 {item.handoffPack.changedFiles.length} 文件 · +{item.handoffPack.additions}/-{item.handoffPack.deletions}</span>
                  )}
                </div>
              )
            }
            if (item.kind === 'error') return <div key={item.id} className="banner-err">{item.message}</div>
            if (item.kind === 'notification') return <div key={item.id} className="banner-info">{item.message}</div>
            return <div key={item.id} className="banner-info"><ShieldAlert size={14} /> {item.question}</div>
          })}

          {props.mode === 'secretary' && props.feed.map(entry => {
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

          {props.mode === 'secretary' && (props.secretaryStreamText || props.secretaryTools.length > 0) && (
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
        </div>
      </div>

      {!isPinnedBottom && (
        <button type="button" className="scroll-end-pill" onClick={scrollToBottom}>
          <ArrowDown size={13} /> 回到底部
        </button>
      )}
      </div>
    </DisclosureProvider>
  )
})
