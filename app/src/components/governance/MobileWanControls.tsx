/** 桌面端手机配对三模式接入控制：公网穿透 (Quick/Named Tunnel)、多设备中继 (Relay Hub) 与局域网/Tailscale。 */
import { Check, Copy, Globe, Network, QrCode, Server, Wifi } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { MobileReachableEndpoint, MobileStatusView } from '../../types'
import { TailscaleGuideCard } from './TailscaleGuideCard'

export type WanTabId = 'tunnel' | 'relay' | 'lan'

interface MobileWanControlsProps {
  readonly status: MobileStatusView
  readonly selectedOrigin: string
  readonly busy: boolean
  readonly onSelectOrigin: (origin: string) => void
  readonly onBusyChange: (busy: boolean) => void
  readonly onError: (msg: string) => void
  readonly onStatus: (next: MobileStatusView) => void
  readonly onToast: (msg: string) => void
}

const RELAY_SELFHOST_CMD = 'npx tsx src/cli.ts relay --port=8780'

function formatEndpointLabel(ep: MobileReachableEndpoint): string {
  const map: Record<MobileReachableEndpoint['kind'], string> = {
    tunnel: '公网隧道', relay: '中继入口', tailscale: 'Tailscale 跨网', lan: '局域网 Wi-Fi',
  }
  return `${map[ep.kind]} · ${ep.origin} (${ep.iface})`
}

export function MobileWanControls(props: MobileWanControlsProps) {
  const { status, busy } = props
  const [tab, setTab] = useState<WanTabId>('tunnel')
  const [tunnelPending, setTunnelPending] = useState(false)
  const [namedOrigin, setNamedOrigin] = useState(status.tunnel?.namedPublicOrigin ?? '')
  const [namedToken, setNamedToken] = useState('')
  const [relayUrl, setRelayUrl] = useState(status.relay?.relayUrl ?? '')
  const [relayKey, setRelayKey] = useState('')
  const [copiedCmd, setCopiedCmd] = useState(false)

  useEffect(() => {
    if (status.tunnel?.namedPublicOrigin && !namedOrigin) setNamedOrigin(status.tunnel.namedPublicOrigin)
    if (status.relay?.relayUrl && !relayUrl) setRelayUrl(status.relay.relayUrl)
  }, [namedOrigin, relayUrl, status.relay?.relayUrl, status.tunnel?.namedPublicOrigin])

  const runAction = async (fn: () => Promise<MobileStatusView>, isTunnel = false) => {
    props.onBusyChange(true)
    if (isTunnel) setTunnelPending(true)
    props.onError('')
    try { props.onStatus(await fn()) }
    catch (e) { props.onError(e instanceof Error ? e.message : '操作失败') }
    finally { props.onBusyChange(false); if (isTunnel) setTunnelPending(false) }
  }

  const lanOpen = status.bindHost === '0.0.0.0'

  const handleToggleLan = () => runAction(async () => {
    const next = await api.toggleMobileAccess(!lanOpen)
    props.onToast(
      next.bindHost === '0.0.0.0'
        ? `已开启局域网监听 ${next.bindHost}:${next.port}`
        : `已关闭远程接入，仅监听 ${next.bindHost}:${next.port}`,
    )
    return next
  })

  const handleCopyCmd = async () => {
    try {
      await navigator.clipboard.writeText(RELAY_SELFHOST_CMD)
      setCopiedCmd(true); props.onToast('已复制 Relay Hub 启动命令')
      setTimeout(() => setCopiedCmd(false), 2000)
    } catch { props.onError('复制命令失败，请手动选中复制') }
  }

  const { tunnel, relay } = status
  const selectedEp = status.endpoints.find(ep => ep.origin === props.selectedOrigin)

  return (
    <div className="wan-controls">
      <div className="wan-tabs" role="tablist" aria-label="远程接入模式">
        <button type="button" role="tab" aria-selected={tab === 'tunnel'} className={`btn btn-sm wan-tab-btn${tab === 'tunnel' ? ' is-active' : ' btn-ghost'}`} onClick={() => setTab('tunnel')}>
          <Globe size={13} /> 公网穿透 (4G/5G 免服务器)
        </button>
        <button type="button" role="tab" aria-selected={tab === 'relay'} className={`btn btn-sm wan-tab-btn${tab === 'relay' ? ' is-active' : ' btn-ghost'}`} onClick={() => setTab('relay')}>
          <Server size={13} /> 多设备中继
        </button>
        <button type="button" role="tab" aria-selected={tab === 'lan'} className={`btn btn-sm wan-tab-btn${tab === 'lan' ? ' is-active' : ' btn-ghost'}`} onClick={() => setTab('lan')}>
          <Wifi size={13} /> 局域网 / Tailscale
        </button>
      </div>

      {tab === 'tunnel' && (
        <div className="wan-panel">
          {tunnel && !tunnel.binaryAvailable && (
            <div className="banner-info">未检测到 cloudflared，请先安装：<span className="mono">brew install cloudflared</span></div>
          )}
          {tunnel?.error && <div className="banner-err">{tunnel.error}</div>}
          {tunnel?.state === 'running' && tunnel.publicOrigin && (
            <div className="wan-status-row">
              <span className="pill pill-sage mono">{tunnel.publicOrigin}</span>
              <span className="muted wan-status-note">{tunnel.mode === 'named' ? '固定域名隧道运行中' : 'Cloudflare Quick Tunnel 运行中'}</span>
            </div>
          )}
          <div className="mobile-pair-gen-actions">
            <button type="button" className="btn btn-brass btn-sm" disabled={busy || (tunnel ? !tunnel.binaryAvailable : false)} onClick={() => void runAction(() => api.configureMobileTunnel({ mode: 'quick', autoPair: true }), true)}>
              <QrCode size={14} /> {tunnelPending ? '正在建立 Cloudflare HTTP/2 加密隧道 (约 3-5 秒)…' : '一键生成 4G/5G 公网二维码'}
            </button>
            {tunnel && tunnel.mode !== 'off' && (
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void runAction(() => api.configureMobileTunnel({ mode: 'off' }))}>关闭公网隧道</button>
            )}
          </div>
          <details className="gov-details">
            <summary>固定域名隧道</summary>
            <div className="gov-details-body">
              <label className="field">
                <span className="field-label">固定公网 HTTPS 地址</span>
                <input type="url" className="input input-sm mono" placeholder="https://desk.example.com" value={namedOrigin} onChange={e => setNamedOrigin(e.target.value)} disabled={busy} />
              </label>
              <label className="field">
                <span className="field-label">Cloudflare Tunnel Token</span>
                <input type="password" className="input input-sm mono" placeholder={tunnel?.hasNamedToken ? '已加密存入保险箱（留空保留原 Token）' : 'eyJhIjoi...'} value={namedToken} onChange={e => setNamedToken(e.target.value)} disabled={busy} />
              </label>
              <div className="mobile-pair-gen-actions">
                <button type="button" className="btn btn-primary btn-sm" disabled={busy || !namedOrigin.trim() || (!namedToken.trim() && !tunnel?.hasNamedToken)} onClick={() => void runAction(() => api.configureMobileTunnel({ mode: 'named', publicOrigin: namedOrigin.trim(), ...(namedToken.trim() ? { token: namedToken.trim() } : {}), autoPair: true }), true)}>
                  启动固定域名并生成二维码
                </button>
                {tunnel?.hasNamedToken && (
                  <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={() => void runAction(() => api.configureMobileTunnel({ mode: 'off', clearToken: true }))}>清除 Token</button>
                )}
              </div>
            </div>
          </details>
        </div>
      )}

      {tab === 'relay' && (
        <div className="wan-panel">
          {relay?.error && <div className="banner-err">{relay.error}</div>}
          {relay?.state === 'connected' && relay.publicOrigin && (
            <div className="wan-status-row">
              <span className="pill pill-sage mono">{relay.publicOrigin}{status.node ? `/d/${status.node.nodeId}` : ''}</span>
              <span className="muted wan-status-note">已连接 · 零知识端到端加密已启用</span>
            </div>
          )}
          <div className="field-row">
            <label className="field">
              <span className="field-label">中继服务地址</span>
              <input type="text" className="input input-sm mono" placeholder="https://relay.example.com" value={relayUrl} onChange={e => setRelayUrl(e.target.value)} disabled={busy} />
            </label>
            <label className="field">
              <span className="field-label">接入密钥（可选）</span>
              <input type="password" className="input input-sm mono" placeholder={relay?.hasRelayKey ? '已加密保存（留空保留原密钥）' : '可选 enrollKey'} value={relayKey} onChange={e => setRelayKey(e.target.value)} disabled={busy} />
            </label>
          </div>
          <div className="mobile-pair-gen-actions">
            <button type="button" className="btn btn-brass btn-sm" disabled={busy || !relayUrl.trim()} onClick={() => void runAction(() => api.configureMobileRelay({ enabled: true, relayUrl: relayUrl.trim(), ...(relayKey.trim() ? { relayKey: relayKey.trim() } : {}), autoPair: true }))}>
              <Network size={14} /> 连接中继并生成二维码
            </button>
            <button type="button" role="switch" aria-checked={Boolean(relay?.e2eOnly)} className={`btn btn-sm ${relay?.e2eOnly ? 'btn-primary' : 'btn-ghost'}`} disabled={busy || (!relay?.enabled && !relayUrl.trim())} onClick={() => void runAction(() => api.configureMobileRelay({ enabled: Boolean(relay?.enabled), ...(relayUrl.trim() ? { relayUrl: relayUrl.trim() } : {}), e2eOnly: !relay?.e2eOnly }))}>
              {relay?.e2eOnly ? '已开启：强制端到端加密' : '仅允许端到端加密'}
            </button>
            {relay?.enabled && (
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void runAction(() => api.configureMobileRelay({ enabled: false }))}>断开中继</button>
            )}
          </div>
          <div className="wan-cmd-box">
            <span className="field-label">自建轻量中继命令（任意云主机一行启动）：</span>
            <div className="mobile-pair-url-row">
              <input type="text" className="input input-sm mono" readOnly value={RELAY_SELFHOST_CMD} aria-label="Relay Hub 启动命令" />
              <button type="button" className="btn btn-sm" onClick={() => void handleCopyCmd()}>
                {copiedCmd ? <Check size={13} /> : <Copy size={13} />} {copiedCmd ? '已复制' : '复制'}
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === 'lan' && (
        <div className="wan-panel">
          <div className="mobile-pair-toggle-row">
            <div className="mobile-pair-toggle-meta">
              <div className="mobile-pair-toggle-title"><Wifi size={14} /> 局域网 / Tailscale 监听</div>
              <div className="mobile-pair-toggle-sub">
                {lanOpen
                  ? <span className="pill pill-sage mono tabular">已开启远程配对监听 {status.bindHost}:{status.port}</span>
                  : <span className="pill mono tabular">当前仅监听 {status.bindHost}:{status.port}</span>}
              </div>
            </div>
            <button type="button" role="switch" aria-checked={lanOpen} className={`btn btn-sm ${lanOpen ? 'btn-primary' : ''}`} disabled={busy} onClick={() => void handleToggleLan()}>
              {lanOpen ? '已开启 · 点击关闭' : '开启手机接入'}
            </button>
          </div>
          <label className="field">
            <span className="field-label">可达网络入口</span>
            <select className="select" value={props.selectedOrigin} onChange={e => props.onSelectOrigin(e.target.value)} disabled={busy || status.endpoints.length === 0}>
              {status.endpoints.length === 0
                ? <option value="">未检测到局域网或 Tailscale IP</option>
                : status.endpoints.map(ep => <option key={ep.origin} value={ep.origin}>{formatEndpointLabel(ep)}</option>)}
            </select>
          </label>
          {selectedEp?.kind === 'lan' && (
            <div className="banner-info">局域网 IP 仅限同一未隔离 Wi-Fi 内访问；如需在 4G/5G 户外或跨网控制，请使用上方「公网穿透」或「多设备中继」。</div>
          )}
          <div className="mobile-pair-gen-actions">
            <button type="button" className="btn btn-brass btn-sm" disabled={busy} onClick={() => void runAction(() => api.startMobilePairing(props.selectedOrigin || undefined))}>
              <QrCode size={14} /> 生成配对二维码
            </button>
            {!lanOpen && <span className="muted mobile-pair-hint">生成时将自动开启局域网 0.0.0.0 监听</span>}
          </div>
          <TailscaleGuideCard localPort={status.port} busy={busy} onToast={props.onToast} onError={props.onError} />
        </div>
      )}
    </div>
  )
}
