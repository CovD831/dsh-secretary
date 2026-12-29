/** 统一主时间线视图：支持直连线程 Paseo 级回合折叠与总秘结构化交付卡，内置 Disclosure Hold 与回底胶囊。 */
import { ArrowDown, ArrowRightLeft, FileCode2, ShieldAlert } from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import type { LivePulseItem } from '../../hooks/useLiveActivityPulse'
import { DisclosureProvider, useTimelineScrollController } from '../../hooks/useDisclosureHold'
import { formatHumanError } from '../../lib/feed-digest'
import { isAnnotatablePlan } from '../../lib/plan-sections'
import type { ConnectorPromptMeta, FeedEntry, PublicConnectorView, RulingItem, TaskDetailTab, TaskRecord, ThreadRecord, ThreadTimelineItem } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { HarnessIcon, harnessDisplayName } from '../HarnessIcon'
import { ConnectorPromptCard } from './ConnectorPromptCard'
import { EmptyStageCards } from './EmptyStageCards'
import { MessageTelemetryFooter } from './MessageTelemetryFooter'
import { PlanAnnotator } from './PlanAnnotator'
import { SecretaryFeed } from './SecretaryFeed'
import { StreamingMarkdown } from './StreamingMarkdown'
import { ThreadLiveStatusStrip } from './ThreadLiveStatusStrip'
import { ReasoningBlock, ToolCallCard } from './ToolCallCard'
import { CollapsibleUserText, groupTimelineItems, TurnCollapseGroup } from './TurnCollapseGroup'

interface TimelineListProps {
  readonly mode: 'thread' | 'secretary'
  readonly thread?: ThreadRecord
  readonly sessionKey?: string
  readonly scrollNonce?: number
  readonly items: readonly ThreadTimelineItem[]
  readonly feed: readonly FeedEntry[]
  readonly tasks?: readonly TaskRecord[]
  readonly threads?: readonly ThreadRecord[]
  readonly rulings?: readonly RulingItem[]
  readonly livePulseItems?: readonly LivePulseItem[]
  readonly secretaryStreamText: string
  readonly secretaryTools: readonly { readonly toolName: string; readonly phase: string }[]
  readonly hasMore?: boolean
  readonly onLoadMore?: () => void
  readonly onStarterPick?: (prompt: string) => void
  readonly onStarterSend?: (prompt: string) => void | Promise<void>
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

export const TimelineList = memo(function TimelineList(props: TimelineListProps) {
  const lastItem = props.items[props.items.length - 1]
  const lastFeed = props.feed[props.feed.length - 1]
  const fingerprint = props.mode === 'thread'
    ? `t:${props.items.length}:${lastItem?.id ?? ''}:${lastItem?.kind === 'assistant_message' || lastItem?.kind === 'reasoning' ? lastItem.text.length : ''}`
    : `s:${props.feed.length}:${lastFeed?.id ?? ''}:${props.secretaryStreamText.length}:${props.secretaryTools.length}`

  const { containerRef, handleScroll, holdTrigger, isPinnedBottom, scrollToBottom } = useTimelineScrollController(
    fingerprint,
    props.sessionKey,
    props.scrollNonce,
  )
  const isEmpty = props.mode === 'thread' ? props.items.length === 0 : (props.feed.length === 0 && !props.secretaryStreamText)

  const segments = useMemo(() => (props.mode === 'thread' ? groupTimelineItems(props.items) : []), [props.mode, props.items])
  const [annotatingId, setAnnotatingId] = useState<string | null>(null)
  const idleErr = props.mode === 'thread' && props.thread?.status === 'idle' ? props.thread.lastError?.trim() : ''
  const bootPrefix = '服务重启，上轮执行已中断'
  const showIdleErr = Boolean(idleErr && !props.items.some(it => it.kind === 'error'
    && (it.message.includes(idleErr) || (idleErr.startsWith(bootPrefix) && it.message.startsWith(bootPrefix)))))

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
              <h2>{props.mode === 'secretary' ? '有什么想推进的？' : '开始这段对话'}</h2>
              <p>
                {props.mode === 'secretary'
                  ? '直接说目标，总秘自动派发工位，完工主动向你汇报。'
                  : '首条消息自动命名会话，支持 @ 引用文件、贴图与 / 命令。'}
              </p>
              <EmptyStageCards mode={props.mode} onStarterPick={props.onStarterPick} onStarterSend={props.onStarterSend} />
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
                  <CollapsibleUserText text={item.text} />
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
              if (!item.streaming && !item.text.trim()) return null
              const canAnnotate = Boolean(!item.streaming && props.onSendPlanFeedback && isAnnotatablePlan(item.text))
              const isAnnotating = canAnnotate && annotatingId === item.id
              return (
                <article key={item.id} className="msg-assistant">
                  <div className="msg-meta">
                    <span className="msg-harness">
                      <HarnessIcon harness={item.harness ?? 'pi'} size={13} />
                      <span>{harnessDisplayName(item.harness ?? 'pi')}</span>
                    </span>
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
                  {!item.streaming && (
                    <MessageTelemetryFooter text={item.text} telemetry={item.telemetry} model={item.model} onToast={props.onToast} />
                  )}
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
            if (item.kind === 'error') return <div key={item.id} className="banner-err">{formatHumanError(item.message)}</div>
            if (item.kind === 'notification') return <div key={item.id} className="banner-info">{item.message}</div>
            if (item.kind === 'connector_prompt') {
              return props.onConnectPrompt
                ? <ConnectorPromptCard key={item.id} prompt={item.prompt} connectors={props.connectors ?? []} onConnect={props.onConnectPrompt} />
                : <div key={item.id} className="banner-info">{item.text}</div>
            }
            return <div key={item.id} className="banner-info"><ShieldAlert size={14} /> {item.question}</div>
          })}

          {props.mode === 'thread' && showIdleErr && (
            <div className="handoff-divider" role="status"><ShieldAlert size={14} /><span>{formatHumanError(idleErr ?? '')}</span></div>
          )}

          {props.mode === 'secretary' && (
            <SecretaryFeed
              feed={props.feed}
              tasks={props.tasks}
              threads={props.threads}
              rulings={props.rulings}
              livePulseItems={props.livePulseItems}
              secretaryStreamText={props.secretaryStreamText}
              secretaryTools={props.secretaryTools}
              onOpenTask={props.onOpenTask}
              onOpenThread={props.onOpenThread}
              onOpenFocus={props.onOpenFocus}
              onSendPlanFeedback={props.onSendPlanFeedback}
              connectors={props.connectors}
              onConnectPrompt={props.onConnectPrompt}
              onOpenMemory={props.onOpenMemory}
              onTombstoneMemory={props.onTombstoneMemory}
              onPinMemory={props.onPinMemory}
              onTaskUpdated={props.onTaskUpdated}
              onThreadUpdated={props.onThreadUpdated}
              onToast={props.onToast}
            />
          )}
        </div>
      </div>
      {!isPinnedBottom && (
        <button type="button" className="scroll-end-pill" onClick={scrollToBottom}>
          <ArrowDown size={13} /> 回到底部
        </button>
      )}
      </div>
      {props.mode === 'thread' && (
        <ThreadLiveStatusStrip thread={props.thread} items={props.items} pulseItems={props.livePulseItems} />
      )}
    </DisclosureProvider>
  )
})
