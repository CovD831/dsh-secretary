/** 桌面端手机配对与设备管理弹窗：局域网/Tailscale 开关、一次性二维码 + 6 位 PIN、已配对设备吊销。 */
import { Check, Copy, QrCode, RefreshCw, Smartphone, Trash2, Wifi, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { MobileReachableEndpoint, MobileStatusView } from '../../types'

interface MobilePairModalProps {
  readonly onClose: () => void
  readonly onToast: (msg: string) => void
}

function formatEndpointLabel(ep: MobileReachableEndpoint): string {
  const kindLabel = ep.kind === 'tailscale' ? 'Tailscale (推荐 · 跨网加密)' : '局域网 Wi-Fi'
  return `${kindLabel} · ${ep.origin} (${ep.iface})`
}

function formatShortTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function MobilePairModal({ onClose, onToast }: MobilePairModalProps) {
  const [status, setStatus] = useState<MobileStatusView | null>(null)
  const [selectedOrigin, setSelectedOrigin] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  const syncStatus = useCallback((next: MobileStatusView) => {
    setStatus(next)
    setSelectedOrigin(cur => {
      if (cur && next.endpoints.some(ep => ep.origin === cur)) return cur
      return next.endpoints.find(ep => ep.recommended)?.origin ?? next.endpoints[0]?.origin ?? ''
    })
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      syncStatus(await api.getMobileStatus())
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载手机接入状态失败')
    } finally {
      setLoading(false)
    }
  }, [syncStatus])

  useEffect(() => { void load() }, [load])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const handleToggle = async () => {
    if (!status || busy) return
    setBusy(true); setError('')
    try {
      const next = await api.toggleMobileAccess(!status.enabled)
      syncStatus(next)
      onToast(next.enabled ? `已开启远程配对监听 0.0.0.0:${next.port}` : '已关闭远程接入，仅监听 127.0.0.1')
    } catch (e) {
      setError(e instanceof Error ? e.message : '切换手机接入状态失败')
    } finally { setBusy(false) }
  }

  const handleStartPairing = async () => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const next = await api.startMobilePairing(selectedOrigin || undefined)
      syncStatus(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : '生成配对二维码失败')
    } finally { setBusy(false) }
  }

  const handleRevoke = async (id: string) => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const next = await api.revokeMobileDevice(id)
      syncStatus(next)
      onToast(id === 'all' ? '已将全部手机设备踢下线' : '已吊销该手机设备会话')
    } catch (e) {
      setError(e instanceof Error ? e.message : '吊销设备失败')
    } finally { setBusy(false) }
  }

  const handleCopyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      onToast('已复制一次性配对链接')
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setError('剪贴板复制失败，请手动复制下方链接')
    }
  }

  const pairing = status?.activePairing ?? null

  return (
    <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal-card mobile-pair-modal" role="dialog" aria-modal="true" aria-label="手机端配对与设备管理">
        <div className="modal-head">
          <span className="topbar-group">
            <Smartphone size={16} />
            <strong>手机端配对与远程接入</strong>
          </span>
          <span className="topbar-group">
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => void load()} disabled={loading || busy} title="刷新状态">
              <RefreshCw size={13} />
            </button>
            <button type="button" className="btn btn-ghost btn-xs" onClick={onClose} title="关闭 (Esc)">
              <X size={15} />
            </button>
          </span>
        </div>

        <div className="modal-body">
          {error && <div className="banner-err">{error}</div>}
          {loading && !status ? (
            <div className="muted">正在检测网络接口与设备会话…</div>
          ) : status ? (
            <>
              <div className="mobile-pair-toggle-row">
                <div className="mobile-pair-toggle-meta">
                  <div className="mobile-pair-toggle-title">
                    <Wifi size={14} /> 局域网 / Tailscale 手机接入
                  </div>
                  <div className="mobile-pair-toggle-sub">
                    {status.enabled ? (
                      <span className="pill pill-sage mono tabular">已开启远程配对监听 0.0.0.0:{status.port}</span>
                    ) : (
                      <span className="pill mono tabular">当前仅监听 127.0.0.1</span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={status.enabled}
                  className={`btn btn-sm ${status.enabled ? 'btn-primary' : ''}`}
                  disabled={busy}
                  onClick={() => void handleToggle()}
                >
                  {status.enabled ? '已开启 · 点击关闭' : '开启手机接入'}
                </button>
              </div>

              <div className="mobile-pair-gen-box">
                <label className="field">
                  <span className="field-label">可达网络入口（Origin）</span>
                  <select
                    className="select"
                    value={selectedOrigin}
                    onChange={e => setSelectedOrigin(e.target.value)}
                    disabled={busy || status.endpoints.length === 0}
                  >
                    {status.endpoints.length === 0 ? (
                      <option value="">未检测到局域网或 Tailscale IP</option>
                    ) : (
                      status.endpoints.map(ep => (
                        <option key={ep.origin} value={ep.origin}>{formatEndpointLabel(ep)}</option>
                      ))
                    )}
                  </select>
                </label>

                <div className="mobile-pair-gen-actions">
                  <button
                    type="button"
                    className="btn btn-brass btn-sm"
                    disabled={busy || !status.enabled}
                    onClick={() => void handleStartPairing()}
                  >
                    <QrCode size={14} /> 生成一次性配对二维码
                  </button>
                  {!status.enabled && <span className="muted mobile-pair-hint">请先开启上方远程接入开关</span>}
                </div>
              </div>

              {pairing && (
                <div className="mobile-qr-card">
                  <img className="mobile-qr-img" src={pairing.qrSvgDataUrl} alt="扫码配对" />
                  <div className="mobile-qr-info">
                    <div className="field-label">6 位一次性配对码</div>
                    <div className="mobile-pin-code mono tabular">{pairing.pin}</div>
                    <div className="mobile-qr-exp muted tabular">有效期至 {formatShortTime(pairing.expiresAt)}</div>
                    <div className="mobile-pair-url-row">
                      <input type="text" className="input input-sm mono" readOnly value={pairing.pairUrl} aria-label="配对链接" />
                      <button type="button" className="btn btn-sm" onClick={() => void handleCopyUrl(pairing.pairUrl)}>
                        {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? '已复制' : '复制'}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              <div className="mobile-devices-sec">
                <div className="mobile-devices-head">
                  <span className="field-label">已配对手机设备 ({status.devices.length})</span>
                  {status.devices.length > 0 && (
                    <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={() => void handleRevoke('all')}>
                      全部踢下线
                    </button>
                  )}
                </div>
                {status.devices.length === 0 ? (
                  <div className="sidebar-empty-hint">暂无已配对手机设备</div>
                ) : (
                  <div className="gov-list">
                    {status.devices.map(d => (
                      <div key={d.id} className="gov-row">
                        <div className="gov-row-main">
                          <div className="gov-row-title">{d.name || '未命名手机'}</div>
                          <div className="gov-row-sub mono tabular">
                            {d.lastIp} · 最近活跃 {formatShortTime(d.lastSeenAt)}
                          </div>
                        </div>
                        <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={() => void handleRevoke(d.id)}>
                          <Trash2 size={12} /> 吊销
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}
