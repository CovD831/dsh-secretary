/** 对话流行内群聊情报轻卡片：支持实时高优告警与批量时段摘要，显式标注不可信来源并支持一键交给总秘跟进。 */
import { BellRing, ChevronRight, FileText } from 'lucide-react'
import type { FeedEntry } from '../../types'

interface DigestItemMeta {
  readonly platform?: string
  readonly chatName?: string
  readonly messageCount?: number
  readonly summary?: string
}

const PLATFORM_LABELS: Record<string, string> = { wechat: '微信', qq: 'QQ', telegram: 'Telegram', custom: '外部源' }

const asStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const asStrList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [])

export function isInboundFeedEntry(entry: FeedEntry): boolean {
  return entry.kind === 'delivery' && (entry.meta?.inboundKind === 'signal' || entry.meta?.inboundKind === 'digest')
}

function priorityPill(priority: string): { readonly cls: string; readonly label: string } {
  if (priority === 'P0') return { cls: 'pill-rust', label: 'P0 紧急群信号' }
  if (priority === 'P1') return { cls: 'pill-brass', label: 'P1 重点群信号' }
  return { cls: 'pill-slate', label: '群聊信号' }
}

export function InboundSignalCard(props: {
  readonly entry: FeedEntry
  readonly onFollowUp?: (text: string) => Promise<void> | void
  readonly onOpenFocus?: () => void
}) {
  const m = props.entry.meta ?? {}
  const kind = asStr(m.inboundKind)
  const channelName = asStr(m.channelName)
  const workItemId = asStr(m.workItemId)

  if (kind === 'digest') {
    const headline = asStr(m.headline) || '群聊时段摘要'
    const messageCount = typeof m.messageCount === 'number' ? m.messageCount : 0
    const chatCount = typeof m.chatCount === 'number' ? m.chatCount : 0
    const markdown = asStr(m.markdown)
    const items: DigestItemMeta[] = Array.isArray(m.items)
      ? m.items.filter((x): x is DigestItemMeta => Boolean(x && typeof x === 'object')).slice(0, 5)
      : []
    const followUpPrompt = `请帮我把这条群聊时段摘要提炼成重点结论和待办（仅作参考核对，勿直接对外回复）：${headline}`

    return (
      <article className="delivery-receipt" data-testid="inbound-digest-card">
        <div className="delivery-receipt-head">
          <span className="topbar-group">
            <FileText size={13} />
            <span className="pill pill-sage">群聊时段摘要</span>
            <strong>{headline}</strong>
            <span className="pill">外部不可信源</span>
          </span>
          <div className="topbar-group">
            {props.onFollowUp && (
              <button type="button" className="btn btn-primary btn-xs" onClick={() => void props.onFollowUp?.(followUpPrompt)}>
                让总秘提炼待办
              </button>
            )}
            {props.onOpenFocus && workItemId && (
              <button type="button" className="btn btn-ghost btn-xs" onClick={props.onOpenFocus}>
                查看事项 <ChevronRight size={12} />
              </button>
            )}
          </div>
        </div>
        {(chatCount > 0 || messageCount > 0 || channelName) && (
          <div className="nav-row-meta mono tabular">
            {chatCount > 0 && <span>{chatCount} 个群</span>}
            {messageCount > 0 && <span>{messageCount} 条消息</span>}
            {channelName && <span>{channelName}</span>}
          </div>
        )}
        {items.length > 0 && (
          <div className="feed-digest-list">
            {items.map((it, idx) => {
              const plat = PLATFORM_LABELS[asStr(it.platform)] ?? '外部源'
              const chat = asStr(it.chatName) || '未命名群聊'
              const cnt = typeof it.messageCount === 'number' && it.messageCount > 0 ? `（${it.messageCount} 条）` : ''
              return (
                <div key={`${chat}-${idx}`} className="feed-digest-item">
                  <div className="feed-digest-item-title">[{plat}] {chat}{cnt}：{asStr(it.summary)}</div>
                </div>
              )
            })}
          </div>
        )}
        {markdown && (
          <details className="feed-raw-details">
            <summary>展开完整摘要原文</summary>
            <pre className="tool-pre">{markdown}</pre>
          </details>
        )}
      </article>
    )
  }

  const priority = asStr(m.priority).toUpperCase() || 'P1'
  const badge = priorityPill(priority)
  const platKey = asStr(m.platform)
  const platformLabel = PLATFORM_LABELS[platKey] ?? '外部源'
  const chatName = asStr(m.chatName)
  const sender = asStr(m.sender)
  const title = asStr(m.title) || props.entry.text
  const summary = asStr(m.summary)
  const suggestedAction = asStr(m.suggestedAction)
  const rawExcerpt = asStr(m.rawExcerpt)
  const matchedRules = asStrList(m.matchedRules)
  const msgCount = typeof m.messageCount === 'number' ? m.messageCount : 1
  const isTruncated = Boolean(m.truncated)
  const mediaTypes = asStrList(m.mediaTypes)
  const isMention = Boolean(m.isMention)
  const followUpPrompt = `请帮我查证并跟进这条${platformLabel}群聊信号（群：${chatName || '未命名'}）：${title}${summary && summary !== title ? ` — ${summary}` : ''}`

  return (
    <article className="delivery-receipt" data-testid="inbound-signal-card">
      <div className="delivery-receipt-head">
        <span className="topbar-group">
          <BellRing size={13} />
          <span className={`pill ${badge.cls}`}>{badge.label}</span>
          <strong>{chatName || title}</strong>
          {isMention && <span className="pill pill-brass">@提及你</span>}
          {msgCount > 1 && <span className="pill pill-slate tabular">合并 {msgCount} 条</span>}
          {isTruncated && <span className="pill pill-brass">长文已截断</span>}
          {mediaTypes.length > 0 && <span className="pill">含媒体附件</span>}
          <span className="pill">外部不可信源</span>
        </span>
        <div className="topbar-group">
          {props.onFollowUp && (
            <button type="button" className="btn btn-primary btn-xs" onClick={() => void props.onFollowUp?.(followUpPrompt)}>
              交给总秘跟进
            </button>
          )}
          {props.onOpenFocus && workItemId && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={props.onOpenFocus}>
              查看事项 <ChevronRight size={12} />
            </button>
          )}
        </div>
      </div>
      <div className="delivery-receipt-lead">
        <strong>{title}</strong>
        {summary && summary !== title ? ` — ${sender ? `${sender}：` : ''}${summary}` : ''}
      </div>
      {suggestedAction && <div className="delivery-receipt-lead">建议动作：{suggestedAction}</div>}
      <div className="nav-row-meta mono">
        <span>{platformLabel}</span>
        {channelName && <span>{channelName}</span>}
        {matchedRules.length > 0 && <span>命中: {matchedRules.join(', ')}</span>}
      </div>
      {rawExcerpt && (
        <details className="feed-raw-details">
          <summary>查看原始摘录</summary>
          <pre className="tool-pre">{rawExcerpt}</pre>
        </details>
      )}
    </article>
  )
}
