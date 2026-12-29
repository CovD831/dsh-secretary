/** 「远程接入与监控」分区：手机配对、隧道/中继/VPS 边缘信箱、显式勾选群聊监控与通知推送。 */
import { Smartphone } from 'lucide-react'
import { useState } from 'react'
import { MobilePairModal } from './MobilePairModal'
import { MuseRemoteSection } from './MuseRemoteSection'
import { SettingsInboundSignalsCard } from './SettingsInboundSignalsCard'
import { SettingsNotificationsPanel } from './SettingsNotificationsPanel'

export function SettingsRemotePanel(props: { readonly onMessage: (msg: string) => void }) {
  const [showPairModal, setShowPairModal] = useState(false)

  return (
    <div className="gov-section">
      <section className="gov-section" data-setting-id="ops-remote-access" data-testid="settings-remote-access-card">
        <div className="gov-section-head">
          <h3 className="gov-section-title">手机配对、隧道与 VPS 边缘信箱</h3>
          <button type="button" className="btn btn-xs" onClick={() => setShowPairModal(true)}>
            <Smartphone size={12} /> 打开配对与组网
          </button>
        </div>
        <div className="gov-row-sub">
          过渡期支持 Mac 常开 + cloudflared 隧道与 Tailscale 跨机接入；目标态由公网 VPS 中继持久化边缘信箱承接 Mac 合盖期的移动端与 Muse 入站。
        </div>
      </section>

      <section className="gov-section" data-setting-id="ops-muse-remote">
        <MuseRemoteSection onMessage={props.onMessage} />
      </section>

      <SettingsInboundSignalsCard onMessage={props.onMessage} />

      <details className="gov-details">
        <summary>外部推送通知渠道（飞书 / Telegram / Webhook）</summary>
        <div className="gov-details-body">
          <SettingsNotificationsPanel onMessage={props.onMessage} />
        </div>
      </details>

      {showPairModal && <MobilePairModal onClose={() => setShowPairModal(false)} onToast={props.onMessage} />}
    </div>
  )
}
