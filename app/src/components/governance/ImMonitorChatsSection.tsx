/** 已捕获群聊分群盯防档位设置区块：按会话粒度设置跟随全局 / 核心盯防 / 仅收摘要 / 忽略此群。 */
import type { ImActiveChatView, ImChatTier } from '../../lib/api-inbound-signals'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const PLAT_ZH: Record<string, string> = { wechat: '微信', qq: 'QQ', telegram: 'Telegram', custom: '外部源' }

const TIER_OPTIONS: readonly SegmentedOption<ImChatTier>[] = [
  { value: 'default', label: '跟随全局' },
  { value: 'watch', label: '核心盯防' },
  { value: 'digest_only', label: '仅收摘要' },
  { value: 'ignore', label: '忽略' },
]

export function ImMonitorChatsSection(props: {
  readonly chats: readonly ImActiveChatView[]
  readonly busy: boolean
  readonly onChangeTier: (chatKey: string, tier: ImChatTier) => Promise<void>
}) {
  return (
    <section className="gov-section" data-testid="im-monitor-chats-section">
      <div className="gov-section-head">
        <h3 className="gov-section-title">分群盯防档位</h3>
        <span className="gov-row-sub">按最近活跃群聊单独指定分流档位</span>
      </div>
      {props.chats.length === 0 ? (
        <div className="banner-info">暂无近期捕获的群聊记录；收到真实群消息或模拟自测后，可在此单独设置每个群的监控档位。</div>
      ) : (
        <div className="gov-pref-list">
          {props.chats.slice(0, 12).map(ch => {
            const name = ch.chat_name || ch.chat_id
            const plat = PLAT_ZH[ch.platform] ?? ch.platform
            return (
              <div key={ch.chat_key} className="gov-pref-row" data-testid={`im-chat-tier-${ch.chat_key}`}>
                <div className="gov-pref-copy">
                  <div className="gov-pref-title">{name}</div>
                  <div className="gov-pref-desc tabular">{plat} · 累计 {ch.total_messages} 条 · 有效 {ch.signal_messages} 条</div>
                </div>
                <div className="gov-pref-ctrl">
                  <SegmentedControl
                    size="xs"
                    ariaLabel={`分群档位 ${name}`}
                    options={TIER_OPTIONS}
                    value={ch.tier}
                    disabled={props.busy}
                    onChange={v => void props.onChangeTier(ch.chat_key, v)}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}