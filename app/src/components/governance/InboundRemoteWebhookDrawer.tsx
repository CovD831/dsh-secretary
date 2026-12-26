/** 可选跨机入站 Webhook 与外部查群桥接抽屉（平铺 .gov-pref-list + .gov-list，严格零框套框）。 */
import { useState } from 'react'
import { Check, Copy, Link2, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react'
import {
  inboundSignalsApi,
  type ImGatewayProbeResult,
  type InboundSignalsOverview,
  type IssuedInboundChannelResponse,
} from '../../lib/api-inbound-signals'

export function InboundRemoteWebhookDrawer(props: {
  readonly overview: InboundSignalsOverview | null
  readonly loading: boolean
  readonly onRefresh: () => Promise<void>
  readonly onMessage: (msg: string) => void
}) {
  const { overview, loading } = props
  const [mcpUrl, setMcpUrl] = useState(overview?.imGatewayMcp?.url || 'http://127.0.0.1:8765/mcp')
  const [mcpToken, setMcpToken] = useState('')
  const [probe, setProbe] = useState<ImGatewayProbeResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [chName, setChName] = useState('')
  const [chMatterId, setChMatterId] = useState('')
  const [chLimit, setChLimit] = useState('200')
  const [issued, setIssued] = useState<IssuedInboundChannelResponse | null>(null)
  const [copiedKey, setCopiedKey] = useState('')
  const [confirmDelId, setConfirmDelId] = useState<string | null>(null)

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true)
    try { await fn() }
    catch (err) { props.onMessage(err instanceof Error ? err.message : '操作失败') }
    finally { setBusy(false) }
  }

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(k => (k === key ? '' : k)), 1600)
    } catch { props.onMessage('复制失败，请手动选中复制') }
  }

  const allowRemote = Boolean(overview?.config?.allowRemote)
  const lanOrigin = overview?.lanOrigins?.[0] ?? overview?.loopbackBase ?? 'http://127.0.0.1:3829'

  return (
    <div className="gov-section">
      <div className="gov-pref-list">
        <label className="gov-pref-row">
          <div className="gov-pref-copy">
            <div className="gov-pref-title">
              <span className="topbar-group">
                <span>允许局域网设备推送群聊信号</span>
                <span className={`pill ${allowRemote ? 'pill-sage' : 'pill-slate'}`}>{allowRemote ? '局域网开放' : '仅本机回环'}</span>
              </span>
            </div>
            <div className="gov-pref-desc">当微信或 QQ 运行在另一台设备时开启，仅开放信号入站端点并强校验通道令牌。</div>
          </div>
          <div className="gov-pref-ctrl">
            <input
              type="checkbox"
              aria-label="允许局域网设备推送群聊信号"
              checked={allowRemote}
              disabled={busy || loading || !overview}
              onChange={e => void runAction(async () => {
                await inboundSignalsApi.updateConfig({ allowRemote: e.target.checked })
                await props.onRefresh()
                props.onMessage(e.target.checked ? '已开启跨机群聊信号入站接收' : '已关闭跨机入站，恢复仅本机回环')
              })}
            />
          </div>
        </label>

        <div className="gov-pref-row">
          <div className="gov-pref-copy">
            <div className="gov-pref-title">
              <span className="topbar-group">
                <span>外部群聊查群桥接</span>
                <span className={`pill ${overview?.imGatewayMcp?.configured ? 'pill-sage' : 'pill-slate'}`}>
                  {overview?.imGatewayMcp?.configured ? '已挂载' : '未接入'}
                </span>
                {probe && (
                  <span className={`pill ${probe.ok ? 'pill-sage' : 'pill-rust'}`}>
                    {probe.ok ? `已连通 ${probe.latencyMs}ms` : probe.error || '连接失败'}
                  </span>
                )}
              </span>
            </div>
            <div className="gov-pref-desc">可选接入远端 HTTP 查群网关，测通后一键挂载到工具面板。</div>
          </div>
          <div className="gov-pref-ctrl">
            <div className="gov-inline-bar">
              <input className="input input-sm mono gov-pref-input" aria-label="外部群聊桥接地址" value={mcpUrl} onChange={e => setMcpUrl(e.target.value)} placeholder="http://127.0.0.1:8765/mcp" />
              <input className="input input-sm mono gov-pref-input" type="password" aria-label="外部桥接访问令牌" value={mcpToken} onChange={e => setMcpToken(e.target.value)} placeholder="访问令牌，无则留空" />
              <button
                type="button" className="btn btn-sm" disabled={busy || !mcpUrl.trim()}
                onClick={() => void runAction(async () => {
                  const res = await inboundSignalsApi.probeImGateway({ url: mcpUrl.trim(), ...(mcpToken.trim() ? { bearerToken: mcpToken.trim() } : {}) })
                  setProbe(res)
                })}
              >
                <RefreshCw size={12} /> 测连通
              </button>
              <button
                type="button" className="btn btn-primary btn-sm" disabled={busy || !mcpUrl.trim()}
                onClick={() => void runAction(async () => {
                  await inboundSignalsApi.setupImGatewayMcp({ url: mcpUrl.trim(), ...(mcpToken.trim() ? { bearerToken: mcpToken.trim() } : {}), enabled: true })
                  setMcpToken('')
                  await props.onRefresh()
                  props.onMessage('已挂载外部查群桥接工具')
                })}
              >
                <Link2 size={12} /> 一键挂载查群服务
              </button>
            </div>
          </div>
        </div>
      </div>

      {issued && (
        <div className="gov-list">
          <div className="conn-origin-bar">
            <ShieldAlert size={13} />
            <strong>入站密钥仅展示这一次，请立即粘贴至发送端</strong>
          </div>
          <div className="gov-row">
            <span className="gov-row-sub mono">{`${lanOrigin}${issued.webhookPath}`}</span>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => void copyText('url', `${lanOrigin}${issued.webhookPath}`)}>
              {copiedKey === 'url' ? <Check size={12} /> : <Copy size={12} />} 复制地址
            </button>
          </div>
          <div className="gov-row">
            <span className="gov-row-sub mono">{issued.plaintextToken}</span>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => void copyText('tok', issued.plaintextToken)}>
              {copiedKey === 'tok' ? <Check size={12} /> : <Copy size={12} />} 复制令牌
            </button>
          </div>
        </div>
      )}

      <div className="gov-section">
        <div className="gov-section-head">
          <h4 className="gov-section-title">签发跨机推送令牌</h4>
        </div>
        <div className="gov-inline-bar">
          <input className="input input-sm" aria-label="入站通道名称" value={chName} onChange={e => setChName(e.target.value)} placeholder="通道名称，如：Air 微信" />
          <select className="select select-sm" aria-label="绑定事项" value={chMatterId} onChange={e => setChMatterId(e.target.value)}>
            <option value="">不绑定事项</option>
            {(overview?.matters ?? []).map(m => <option key={m.id} value={m.id}>{m.title}</option>)}
          </select>
          <input className="input input-sm mono gov-num-input" aria-label="日配额" type="number" min={10} max={5000} value={chLimit} onChange={e => setChLimit(e.target.value)} />
          <button
            type="button" className="btn btn-primary btn-sm" disabled={busy}
            onClick={() => void runAction(async () => {
              const res = await inboundSignalsApi.issueChannel({
                name: chName.trim() || '远端群聊网关',
                ...(chMatterId ? { workItemId: chMatterId } : {}),
                dailyLimit: Math.max(10, Number(chLimit) || 200),
              })
              setIssued(res); setChName(''); await props.onRefresh()
              props.onMessage(`已签发通道「${res.channel.name}」`)
            })}
          >
            签发入站令牌
          </button>
        </div>

        {(overview?.channels ?? []).length > 0 && (
          <div className="gov-list">
            {(overview?.channels ?? []).map(ch => (
              <div className="gov-row" key={ch.id}>
                <div className="gov-row-main">
                  <span className="gov-row-title">
                    <strong>{ch.name}</strong>
                    <span className="pill pill-slate mono">{ch.tokenMask}</span>
                    <span className={`pill ${ch.enabled ? 'pill-sage' : 'pill-rust'}`}>{ch.enabled ? '启用' : '停用'}</span>
                  </span>
                  <span className="gov-row-sub mono">{`今日 ${ch.callsToday}/${ch.dailyLimit} · 累计 ${ch.receivedCount}`}</span>
                </div>
                <div className="topbar-group">
                  <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={() => void runAction(async () => { setIssued(await inboundSignalsApi.rotateChannel(ch.id)); await props.onRefresh() })}>
                    <RefreshCw size={12} /> 轮换
                  </button>
                  {confirmDelId === ch.id ? (
                    <>
                      <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={() => void runAction(async () => { await inboundSignalsApi.deleteChannel(ch.id); setConfirmDelId(null); await props.onRefresh() })}>
                        确认删除
                      </button>
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmDelId(null)}>取消</button>
                    </>
                  ) : (
                    <button type="button" className="btn btn-ghost btn-xs" aria-label={`删除 ${ch.name}`} onClick={() => setConfirmDelId(ch.id)}>
                      <Trash2 size={12} /> 删除
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
