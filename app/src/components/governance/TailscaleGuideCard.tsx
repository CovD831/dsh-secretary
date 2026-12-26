/** Tailscale 跨机生态引导与只读节点联动卡片：仅做状态感知、安装引导与一键写入 SSH/A2A（绝不代下安装或改写路由）。 */
import { Check, Copy, ExternalLink, Network, RefreshCw, Terminal } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { interconnectApi } from '../../lib/api-interconnect'
import type { TailscalePeerView, TailscaleStatusView } from '../../types'

interface TailscaleGuideCardProps {
  readonly localPort: number
  readonly busy: boolean
  readonly onToast: (msg: string) => void
  readonly onError: (msg: string) => void
}

const BREW_CMD = 'brew install --cask tailscale'
const STATE_LABELS: Record<TailscaleStatusView['state'], { readonly label: string; readonly cls: string }> = {
  running: { label: '运行中', cls: 'pill-sage' },
  needs_login: { label: '待登录', cls: 'pill-brass' },
  stopped: { label: '未启动', cls: 'pill-brass' },
  not_installed: { label: '未安装', cls: 'pill' },
  error: { label: '探测异常', cls: 'pill-rust' },
}

function toSafeSlug(hostName: string, prefix: string, maxLen: number): string {
  const cleaned = hostName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  const raw = `${prefix}-${cleaned || 'node'}`.replace(/-+/g, '-').slice(0, maxLen).replace(/-+$/g, '')
  return raw.length >= 2 ? raw : `${prefix}-node`
}

export function TailscaleGuideCard({ localPort, busy, onToast, onError }: TailscaleGuideCardProps) {
  const [ts, setTs] = useState<TailscaleStatusView | null>(null)
  const [loading, setLoading] = useState(false)
  const [copiedCmd, setCopiedCmd] = useState(false)
  const [onlineOnly, setOnlineOnly] = useState(true)
  const [actionMode, setActionMode] = useState<{ readonly peerId: string; readonly kind: 'ssh' | 'a2a' } | null>(null)
  const [sshUser, setSshUser] = useState('root')
  const [sshPort, setSshPort] = useState('22')
  const [a2aPort, setA2aPort] = useState(() => String(localPort || 4170))
  const [saving, setSaving] = useState(false)

  const probe = useCallback(async () => {
    setLoading(true)
    try {
      setTs(await api.getTailscaleStatus())
    } catch (e) {
      onError(e instanceof Error ? e.message : '探测 Tailscale 状态失败')
    } finally {
      setLoading(false)
    }
  }, [onError])

  useEffect(() => { void probe() }, [probe])
  useEffect(() => { if (localPort > 0) setA2aPort(String(localPort)) }, [localPort])

  const handleCopyBrew = async () => {
    try {
      await navigator.clipboard.writeText(BREW_CMD)
      setCopiedCmd(true)
      onToast('已复制 Homebrew 安装命令')
      setTimeout(() => setCopiedCmd(false), 2000)
    } catch {
      onError('剪贴板复制失败，请手动选中复制')
    }
  }

  const openAction = (peer: TailscalePeerView, kind: 'ssh' | 'a2a') => {
    if (actionMode?.peerId === peer.id && actionMode.kind === kind) {
      setActionMode(null)
      return
    }
    setActionMode({ peerId: peer.id, kind })
  }

  const submitSsh = async (peer: TailscalePeerView) => {
    const primaryIp = peer.ips[0]
    if (!primaryIp || saving) return
    const portNum = Number(sshPort.trim() || '22')
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      onError('SSH 端口须为 1–65535 整数')
      return
    }
    setSaving(true)
    onError('')
    try {
      const slug = toSafeSlug(peer.hostName, 'ts', 32)
      await api.saveConnector(slug, {
        kind: 'ssh',
        name: `Tailscale · ${peer.hostName}`,
        sshHost: primaryIp,
        sshUser: sshUser.trim() || 'root',
        sshPort: portNum,
        sshAuthType: 'private_key',
        allowPrivateHost: true,
      })
      setActionMode(null)
      onToast('已写入 SSH 连接器，请前往「连接器」补充私钥并测试')
    } catch (e) {
      onError(e instanceof Error ? e.message : '写入 SSH 连接器失败')
    } finally {
      setSaving(false)
    }
  }

  const submitA2a = async (peer: TailscalePeerView) => {
    const primaryIp = peer.ips[0]
    if (!primaryIp || saving) return
    const portNum = Number(a2aPort.trim() || String(localPort || 4170))
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      onError('远端端口须为 1–65535 整数')
      return
    }
    const hostUrl = primaryIp.includes(':') ? `[${primaryIp}]` : primaryIp
    const base = `http://${hostUrl}:${portNum}`
    setSaving(true)
    onError('')
    try {
      const slug = toSafeSlug(peer.hostName, 'ts', 44)
      await interconnectApi.upsertPeer(slug, {
        name: peer.hostName,
        cardUrl: `${base}/.well-known/agent-card.json`,
        envoyUrl: `${base}/a2a`,
        allowPrivateHost: true,
      })
      setActionMode(null)
      onToast('已加入互联出站节点，请前往「互联」填入对方授权令牌')
    } catch (e) {
      onError(e instanceof Error ? e.message : '加入互联出站节点失败')
    } finally {
      setSaving(false)
    }
  }

  const stateMeta = ts ? STATE_LABELS[ts.state] : null
  const peers = ts?.peers ?? []
  const shownPeers = onlineOnly ? peers.filter(p => p.online) : peers

  return (
    <div className="ts-guide-box" data-testid="tailscale-guide-card">
      <div className="ts-guide-head">
        <span className="topbar-group">
          <Network size={13} />
          <strong>Tailscale 跨机组网</strong>
          {stateMeta && <span className={`pill ${stateMeta.cls}`}>{stateMeta.label}</span>}
          {ts?.tailnetName && <span className="pill mono">{ts.tailnetName}</span>}
        </span>
        <button type="button" className="btn btn-ghost btn-xs" disabled={loading || busy} onClick={() => void probe()}>
          <RefreshCw size={12} /> {loading ? '探测中…' : '刷新探测'}
        </button>
      </div>

      {ts?.state === 'running' ? (
        <>
          {ts.self && (
            <div className="ts-guide-self mono">
              本机：{ts.self.hostName}{ts.self.ips[0] ? ` · ${ts.self.ips[0]}` : ''}{ts.self.dnsName ? ` · ${ts.self.dnsName}` : ''}
            </div>
          )}
          <div className="ts-guide-toolbar">
            <span className="muted">同网设备 ({shownPeers.length}/{peers.length})</span>
            {peers.length > 0 && (
              <label className="check-label">
                <input type="checkbox" checked={onlineOnly} onChange={e => setOnlineOnly(e.target.checked)} />
                <span>仅看在线</span>
              </label>
            )}
          </div>
          {shownPeers.length === 0 ? (
            <div className="sidebar-empty-hint">暂无匹配的同网设备（请确认其他主机已登录同一 Tailnet）</div>
          ) : (
            <div className="gov-list">
              {shownPeers.map(peer => {
                const isSshOpen = actionMode?.peerId === peer.id && actionMode.kind === 'ssh'
                const isA2aOpen = actionMode?.peerId === peer.id && actionMode.kind === 'a2a'
                return (
                  <div key={peer.id} className="ts-peer-item">
                    <div className="gov-row">
                      <div className="gov-row-main">
                        <div className="gov-row-title">
                          <span>{peer.hostName}</span>
                          <span className={`pill ${peer.online ? 'pill-sage' : ''}`}>{peer.online ? '在线' : '离线'}</span>
                        </div>
                        <div className="gov-row-sub mono">
                          {peer.ips[0] ?? '无 IP'}{peer.os ? ` · ${peer.os}` : ''}{peer.dnsName ? ` · ${peer.dnsName}` : ''}
                        </div>
                      </div>
                      <div className="gov-row-actions">
                        <button type="button" className="btn btn-xs" disabled={busy || saving} onClick={() => openAction(peer, 'ssh')}>
                          <Terminal size={11} /> 存为 SSH
                        </button>
                        <button type="button" className="btn btn-xs" disabled={busy || saving} onClick={() => openAction(peer, 'a2a')}>
                          <Network size={11} /> 加为 A2A
                        </button>
                      </div>
                    </div>

                    {isSshOpen && (
                      <div className="ts-peer-inline-form">
                        <input type="text" className="input input-sm mono" aria-label="SSH 用户名" value={sshUser} onChange={e => setSshUser(e.target.value)} placeholder="用户名 (root)" disabled={saving} />
                        <input type="number" className="input input-sm mono" aria-label="SSH 端口" value={sshPort} onChange={e => setSshPort(e.target.value)} placeholder="22" disabled={saving} />
                        <button type="button" className="btn btn-primary btn-xs" disabled={saving} onClick={() => void submitSsh(peer)}>确认写入 SSH</button>
                      </div>
                    )}

                    {isA2aOpen && (
                      <div className="ts-peer-inline-form">
                        <input type="number" className="input input-sm mono" aria-label="A2A 远端端口" value={a2aPort} onChange={e => setA2aPort(e.target.value)} placeholder={String(localPort || 4170)} disabled={saving} />
                        <button type="button" className="btn btn-primary btn-xs" disabled={saving} onClick={() => void submitA2a(peer)}>确认加入 A2A</button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </>
      ) : (
        <div className="ts-guide-empty">
          {ts?.error && <div className="banner-err">{ts.error}</div>}
          <div className="ts-guide-copy">
            多台电脑安装同一账号 Tailscale 后无需公网 IP 即可组私网，适合跨机 SSH 运维与多节点互联；多机共享主力机代理建议打开代理局域网端口并走 100.x 地址，避免双虚拟网卡冲突。手机户外控制仍推荐上方「公网穿透」或「多设备中继」。
          </div>
          <div className="ts-guide-actions">
            <a className="btn btn-sm" href="https://tailscale.com/download" target="_blank" rel="noopener noreferrer">
              <ExternalLink size={12} /> 前往官网下载
            </a>
            <button type="button" className="btn btn-sm" onClick={() => void handleCopyBrew()}>
              {copiedCmd ? <Check size={12} /> : <Copy size={12} />} {copiedCmd ? '已复制命令' : `复制 ${BREW_CMD}`}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
