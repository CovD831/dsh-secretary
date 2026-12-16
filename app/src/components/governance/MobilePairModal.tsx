/** 桌面端手机配对与设备管理弹窗：本机设备命名、三模式公网/中继/局域网接入、二维码 + PIN 与已配对设备吊销。 */
import { Check, Copy, Laptop, RefreshCw, Smartphone, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { MobileStatusView } from '../../types'
import { MobileWanControls } from './MobileWanControls'

interface MobilePairModalProps {
  readonly onClose: () => void
  readonly onToast: (msg: string) => void
}

function formatShortTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function MobilePairModal({ onClose, onToast }: MobilePairModalProps) {
  const [status, setStatus] = useState<MobileStatusView | null>(null)
  const [selectedOrigin, setSelectedOrigin] = useState('')
  const [nodeName, setNodeName] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  const syncStatus = useCallback((next: MobileStatusView) => {
    setStatus(next)
    if (next.node?.nodeName) {
      setNodeName(cur => cur || next.node?.nodeName || '')
    }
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

  const handleRenameNode = async () => {
    const clean = nodeName.trim()
    if (!clean || busy) return
    setBusy(true); setError('')
    try {
      const next = await api.renameMobileNode(clean)
      setStatus(next)
      setNodeName(next.node?.nodeName ?? clean)
      onToast(`本机名称已更新为「${next.node?.nodeName ?? clean}」`)
    } catch (e) {
      setError(e instanceof Error ? e.message : '更新设备名称失败')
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
            <strong>手机端配对与公网远程接入</strong>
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
              <div className="mobile-node-row">
                <label className="field mobile-node-field">
                  <span className="field-label"><Laptop size={12} /> 本机设备名称（手机端多机切换显示）</span>
                  <div className="mobile-pair-url-row">
                    <input
                      type="text"
                      className="input input-sm"
                      maxLength={48}
                      placeholder="例如：家里 MacBook / 公司工作站"
                      value={nodeName}
                      onChange={e => setNodeName(e.target.value)}
                      disabled={busy}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy || !nodeName.trim() || nodeName.trim() === status.node?.nodeName}
                      onClick={() => void handleRenameNode()}
                    >
                      保存名称
                    </button>
                  </div>
                </label>
              </div>

              <MobileWanControls
                status={status}
                selectedOrigin={selectedOrigin}
                busy={busy}
                onSelectOrigin={setSelectedOrigin}
                onBusyChange={setBusy}
                onError={setError}
                onStatus={syncStatus}
                onToast={onToast}
              />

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
