/** 群聊监控配置面板：严格遵循 DESIGN.md Inset Grouped 与即改即存规范（零框套框、零手动保存按钮墙）。 */
import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, Sparkles } from 'lucide-react'
import {
  imMonitorApi,
  inboundSignalsApi,
  type ImActiveChatView,
  type ImChatTier,
  type ImDeliveryMode,
  type ImMonitorConfigPatch,
  type ImMonitorConfigView,
  type ImMonitorStatusView,
  type InboundSignalsOverview,
  type MacDesktopHostStatusView,
  type UsernotedProbeResultView,
} from '../../lib/api-inbound-signals'
import { ImMonitorChatsSection } from './ImMonitorChatsSection'
import { ImMonitorFdaGuide } from './ImMonitorFdaGuide'
import { ImMonitorRulesSection } from './ImMonitorRulesSection'
import { InboundRemoteWebhookDrawer } from './InboundRemoteWebhookDrawer'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const DELIVERY_OPTIONS: readonly SegmentedOption<ImDeliveryMode>[] = [
  { value: 'inbox', label: '收件箱归集' },
  { value: 'inbox_notify', label: '紧急系统通知' },
  { value: 'feed', label: '直推对话流' },
]
const PRIORITY_OPTIONS: readonly SegmentedOption<'P0' | 'P1'>[] = [
  { value: 'P0', label: '仅紧急消息' },
  { value: 'P1', label: '紧急与重点' },
]
const MERGE_OPTIONS: readonly SegmentedOption<'0' | '12' | '30'>[] = [
  { value: '0', label: '单条即发' },
  { value: '12', label: '12 秒合并' },
  { value: '30', label: '30 秒合并' },
]

export function SettingsInboundSignalsCard(props: { readonly onMessage: (msg: string) => void }) {
  const [cfg, setCfg] = useState<ImMonitorConfigView | null>(null)
  const [status, setStatus] = useState<ImMonitorStatusView | null>(null)
  const [overview, setOverview] = useState<InboundSignalsOverview | null>(null)
  const [probe, setProbe] = useState<UsernotedProbeResultView | null>(null)
  const [macHost, setMacHost] = useState<MacDesktopHostStatusView | null>(null)
  const [chats, setChats] = useState<readonly ImActiveChatView[]>([])
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    const [monRes, ovRes, chatsRes] = await Promise.all([
      imMonitorApi.getStatus().catch(() => null),
      inboundSignalsApi.getOverview().catch(() => null),
      imMonitorApi.listChats({ sinceHours: 72, limit: 20 }).catch(() => null),
    ])
    if (monRes?.config && monRes?.status) { setCfg(monRes.config); setStatus(monRes.status) }
    if (monRes?.probe) setProbe(monRes.probe)
    if (monRes?.macHost) setMacHost(monRes.macHost)
    if (ovRes?.config) setOverview(ovRes)
    if (Array.isArray(chatsRes?.items)) setChats(chatsRes.items)
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  useEffect(() => {
    if (!probe?.needsFda) return
    const onFocus = () => {
      void imMonitorApi.probeUsernoted(cfg?.usernoted.dbPath).then(setProbe).catch(() => undefined)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [probe?.needsFda, cfg?.usernoted?.dbPath])

  const savePatch = async (patch: ImMonitorConfigPatch, toast: string): Promise<boolean> => {
    setBusy(true)
    try {
      const res = await imMonitorApi.saveConfig(patch)
      setCfg(res.config); setStatus(res.status)
      props.onMessage(toast)
      return true
    } catch (err) {
      props.onMessage(err instanceof Error ? err.message : '保存监控配置失败')
      return false
    } finally { setBusy(false) }
  }

  const runDigestNow = async () => {
    setBusy(true)
    try {
      const res = await imMonitorApi.digestNow()
      await refresh()
      const okMsg = cfg?.deliveryMode === 'feed' ? '已生成最新群聊摘要并推入对话流' : '已生成最新群聊摘要并汇入待处理收件箱'
      props.onMessage(res.digest ? okMsg : '暂无未消化的新增有效群消息')
    } catch (err) { props.onMessage(err instanceof Error ? err.message : '生成摘要失败') }
    finally { setBusy(false) }
  }

  const changeChatTier = async (chatKey: string, tier: ImChatTier) => {
    setBusy(true)
    try {
      const res = await imMonitorApi.setChatTier(chatKey, tier)
      if (res.config?.usernoted) setCfg(res.config)
      if (Array.isArray(res.items)) setChats(res.items)
      props.onMessage('已更新该群监控档位')
    } catch (err) { props.onMessage(err instanceof Error ? err.message : '更新群档位失败') }
    finally { setBusy(false) }
  }

  const stats = status?.stats ?? { messages_total: 0, messages_24h: 0, undigested_signal_messages: 0, signals_total: 0, digests_total: 0, by_platform: {} }
  const isRunning = Boolean(status?.running)
  const mergeKey: '0' | '12' | '30' = !cfg || (cfg.mergeWindowSeconds ?? 12) <= 0 ? '0' : ((cfg.mergeWindowSeconds ?? 12) >= 25 ? '30' : '12')

  return (
    <div className="gov-section" data-setting-id="ops-inbound-signals">
      <section className="gov-section">
        <div className="gov-section-head">
          <div className="topbar-group">
            <h3 className="gov-section-title">本机群聊监控</h3>
            <span className={`pill ${isRunning ? 'pill-sage' : 'pill-slate'}`}>{isRunning ? '实时监控中' : '未启动'}</span>
            <span className="gov-row-sub tabular">{`累计 ${stats.messages_total} · 24h ${stats.messages_24h} · 待摘要 ${stats.undigested_signal_messages} · 告警 ${stats.signals_total}`}</span>
          </div>
          <div className="topbar-group">
            <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={() => void refresh()}>
              <RefreshCw size={12} /> 刷新状态
            </button>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void runDigestNow()}>
              <Sparkles size={12} /> 立即生成摘要
            </button>
          </div>
        </div>

        <div className="gov-pref-list">
          <label className="gov-pref-row">
            <div className="gov-pref-copy">
              <div className="gov-pref-title">启用内置群聊监控</div>
              <div className="gov-pref-desc">随工作台自动常驻，直读系统通知库与本地协议消息，按词表 0 Token 筛选高优信号。</div>
            </div>
            <div className="gov-pref-ctrl">
              <input type="checkbox" aria-label="启用内置群聊监控" checked={Boolean(cfg?.enabled)} disabled={busy || !cfg}
                onChange={e => void savePatch({ enabled: e.target.checked }, e.target.checked ? '已开启内置群聊监控' : '已暂停内置群聊监控')} />
            </div>
          </label>

          {cfg && <ImMonitorFdaGuide probe={probe} macHost={macHost} busy={busy} onRefresh={refresh} onMessage={props.onMessage} />}

          {cfg && (
            <>
              <div className="gov-pref-row">
                <div className="gov-pref-copy">
                  <div className="gov-pref-title">信号投递方式</div>
                  <div className="gov-pref-desc">默认不打断主聊天框，高优信号与时段摘要静默归入顶栏铃铛与「待处理」收件箱。</div>
                </div>
                <div className="gov-pref-ctrl">
                  <SegmentedControl size="xs" ariaLabel="信号投递方式" options={DELIVERY_OPTIONS} value={cfg.deliveryMode ?? 'inbox'}
                    disabled={busy} onChange={v => void savePatch({ deliveryMode: v }, '已更新信号投递方式')} />
                </div>
              </div>

              <div className="gov-pref-row">
                <div className="gov-pref-copy">
                  <div className="gov-pref-title">信号触发门槛</div>
                  <div className="gov-pref-desc">控制多高优先级才推入未读收件箱；其余普通消息仍全量入库供随时检索。</div>
                </div>
                <div className="gov-pref-ctrl">
                  <SegmentedControl size="xs" ariaLabel="直推优先级" options={PRIORITY_OPTIONS} value={cfg.minPushPriority}
                    disabled={busy} onChange={v => void savePatch({ minPushPriority: v }, '已更新信号触发门槛')} />
                </div>
              </div>

              <div className="gov-pref-row">
                <div className="gov-pref-copy">
                  <div className="gov-pref-title">同群连发聚合</div>
                  <div className="gov-pref-desc">同一群短时连续发言自动合并进同一张待阅事件卡，避免刷屏。</div>
                </div>
                <div className="gov-pref-ctrl">
                  <SegmentedControl size="xs" ariaLabel="同群连发聚合" options={MERGE_OPTIONS} value={mergeKey}
                    disabled={busy} onChange={v => void savePatch({ mergeWindowSeconds: Number(v) }, '已更新同群连发聚合窗口')} />
                </div>
              </div>

              <label className="gov-pref-row">
                <div className="gov-pref-copy">
                  <div className="gov-pref-title">仅采集群聊消息</div>
                  <div className="gov-pref-desc">开启后忽略一对一私聊通知，专注跟踪多人群聊动态。</div>
                </div>
                <div className="gov-pref-ctrl">
                  <input type="checkbox" aria-label="仅监控群聊消息" checked={cfg.usernoted.groupsOnly} disabled={busy}
                    onChange={e => void savePatch({ usernoted: { groupsOnly: e.target.checked }, onebot: { groupsOnly: e.target.checked } }, '已更新群聊过滤策略')} />
                </div>
              </label>

              <label className="gov-pref-row">
                <div className="gov-pref-copy">
                  <div className="gov-pref-title">智能提炼告警标题</div>
                  <div className="gov-pref-desc">命中高优规则后调用轻量模型提炼标题与结论；关闭则零模型消耗直出原文摘录。</div>
                </div>
                <div className="gov-pref-ctrl">
                  <input type="checkbox" aria-label="启用 AI 智能提炼" checked={cfg.aiEnabled} disabled={busy}
                    onChange={e => void savePatch({ aiEnabled: e.target.checked }, '已更新智能提炼开关')} />
                </div>
              </label>

              <div className="gov-pref-row">
                <div className="gov-pref-copy">
                  <div className="gov-pref-title">归属跟进事项</div>
                  <div className="gov-pref-desc">可选将命中的群聊情报自动关联到指定工作事项。</div>
                </div>
                <div className="gov-pref-ctrl">
                  <select className="select select-sm" aria-label="监控绑定事项" value={cfg.workItemId ?? ''} disabled={busy}
                    onChange={e => void savePatch({ workItemId: e.target.value || null }, '已更新归属事项')}>
                    <option value="">不绑定特定事项</option>
                    {(overview?.matters ?? []).map(m => <option key={m.id} value={m.id}>{m.title}</option>)}
                  </select>
                </div>
              </div>
            </>
          )}
        </div>
      </section>

      <div className="banner-info">
        采集技巧与边界：微信内保持重要群通知开启，在 macOS「系统设置 → 通知 → 微信」关闭横幅与提示音、仅保留「通知中心」即可零打扰静默抓群；系统通知超约 190 字节或含图片/文件时，卡片会诚实提示回原群查看。
      </div>

      {cfg && <ImMonitorChatsSection chats={chats} busy={busy} onChangeTier={changeChatTier} />}

      {cfg && (
        <ImMonitorRulesSection
          cfg={cfg} busy={busy} onSavePatch={savePatch}
          onProbeResult={setProbe} onStatusUpdate={setStatus} onMessage={props.onMessage}
        />
      )}

      <details className="gov-details">
        <summary>跨机局域网接入与外部推送令牌（可选）</summary>
        <div className="gov-details-body">
          <InboundRemoteWebhookDrawer overview={overview} loading={false} onRefresh={refresh} onMessage={props.onMessage} />
        </div>
      </details>
    </div>
  )
}
