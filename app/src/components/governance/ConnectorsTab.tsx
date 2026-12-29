import { Globe, PlugZap, Plus, Terminal } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { readAssetPolicyDefaults, writeAssetPolicyDefault } from '../../lib/api-assets'
import { fetchMuseStatus, type MuseStatusResponse } from '../../lib/api-media-muse'
import type { AssetPolicyTier, ConnectorPreset, PublicConnectorView } from '../../types'
import { AssetHealthBadge, AssetPolicyControl } from './AssetPolicyControl'
import { ConnectorConnectModal, type ConnectorConnectInitial } from './ConnectorConnectModal'
import { EgoAccountsPanel } from './EgoAccountsPanel'
import { MuseRemoteSection } from './MuseRemoteSection'
import { SegmentedControl } from './SegmentedControl'

function connectorSummary(c: PublicConnectorView): string {
  if (c.kind === 'ssh') {
    return [`${c.sshUser ?? 'root'}@${c.sshHost ?? ''}:${c.sshPort ?? 22}`, c.secretRefId ? `引用 ${c.secretRefId}` : (c.secretMasked ?? null), c.sshProxyJump ? `via ${c.sshProxyJump}` : null, c.readOnly ? '只读' : null].filter(Boolean).join(' · ')
  }
  return [c.baseUrl, c.secretRefId ? `引用 ${c.secretRefId}` : (c.secretMasked ?? (c.authKind === 'none' ? '免鉴权' : null)), c.tlsRefId ? 'mTLS' : null, c.readOnly ? '只读' : null].filter(Boolean).join(' · ')
}

export function ConnectorsTab(props: { readonly initialSubTab?: 'connectors' | 'mcp' | 'accounts' | 'im-monitor'; readonly onMessage: (msg: string) => void }) {
  const [presets, setPresets] = useState<ConnectorPreset[]>([])
  const [items, setItems] = useState<PublicConnectorView[]>([])
  const [modal, setModal] = useState<ConnectorConnectInitial | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [subTab, setSubTab] = useState<'connectors' | 'accounts'>(props.initialSubTab === 'accounts' ? 'accounts' : 'connectors')
  const [connPolicy, setConnPolicy] = useState<AssetPolicyTier>(() => readAssetPolicyDefaults().connector)
  const [museStatus, setMuseStatus] = useState<MuseStatusResponse | null>(null)

  useEffect(() => {
    if (props.initialSubTab === 'accounts' || props.initialSubTab === 'connectors') setSubTab(props.initialSubTab)
  }, [props.initialSubTab])

  useEffect(() => {
    void Promise.all([api.listConnectorPresets(), api.listConnectors()])
      .then(([p, list]) => { setPresets(p); setItems(list) })
      .catch(e => props.onMessage(e instanceof Error ? e.message : String(e)))
    void fetchMuseStatus().then(setMuseStatus).catch(() => undefined)
  }, [])

  const handleTest = async (c: PublicConnectorView) => {
    setBusyId(c.id); props.onMessage('')
    try {
      const r = await api.testConnector(c.id)
      const okText = (c.kind ?? 'http') === 'http' ? `HTTP ${r.status ?? 200}（${r.latencyMs}ms）` : `${r.preview ?? '校验通过'}（${r.latencyMs}ms）`
      props.onMessage(r.ok ? `连接器「${c.name}」连通成功：${okText}` : `连接器「${c.name}」测试失败：${r.error ?? `HTTP ${r.status ?? '?'}`}（${r.latencyMs}ms）`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId(null) }
  }

  const toggleEnabled = async (c: PublicConnectorView) => {
    try {
      const res = await api.saveConnector(c.id, { enabled: !c.enabled })
      setItems(res.items); props.onMessage(`已${c.enabled ? '停用' : '启用'}连接器「${c.name}」`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const quickPresets = presets.filter(p => p.id !== 'custom')
  const connItems = items.filter(c => (c.kind ?? 'http') === 'http' || c.kind === 'ssh')
  const museBadge = !museStatus || !museStatus.peers?.length ? 'unmeasured' : (museStatus.relayConnected || museStatus.allowRemote) ? 'ready' : 'degraded'

  return (
    <div className="gov-section">
      <div className="conn-toolbar">
        <SegmentedControl size="xs" ariaLabel="连接器分类" value={subTab} onChange={setSubTab} options={[{ value: 'connectors', label: 'API 与 SSH' }, { value: 'accounts', label: '账号工位' }]} />
        <AssetPolicyControl scope="connector" value={connPolicy} onChange={t => { setConnPolicy(t); writeAssetPolicyDefault('connector', t); props.onMessage(`已更新连接器策略预设：${t}`) }} />
      </div>

      {subTab === 'connectors' && (
        <div className="conn-quick-actions">
          {quickPresets.map(p => {
            const existing = connItems.find(c => c.id === p.id || c.preset === p.id)
            return <button key={p.id} type="button" className="btn btn-ghost btn-xs" onClick={() => setModal(existing ? { mode: 'edit', existing } : { mode: 'preset', preset: p })}><Plus size={12} /> {p.name}</button>
          })}
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setModal({ mode: 'url', kind: 'http' })}><Globe size={12} /> + URL 接口</button>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setModal({ mode: 'url', kind: 'ssh' })}><Terminal size={12} /> + SSH 主机</button>
        </div>
      )}

      <div className="gov-row">
        <div className="gov-row-main">
          <span className="gov-row-title">
            <strong>Muse 远端出口</strong>
            <AssetHealthBadge status={museBadge} />
          </span>
          <span className="gov-row-sub">
            {museStatus && (museStatus.peers?.length ?? 0) > 0
              ? `已配对 ${museStatus.peers.length} 节点 · 边缘游标 #${museStatus.lastSyncedSeq} · L1-L3 就绪 / L4 未测`
              : '尚未配对 Muse 节点；展开下方配置单次令牌、/mcp/muse 出口或 VPS 边缘信箱。'}
          </span>
          <details className="gov-details">
            <summary>展开管理 Muse 节点令牌与信箱同步</summary>
            <div className="gov-details-body"><MuseRemoteSection compact onMessage={props.onMessage} /></div>
          </details>
        </div>
      </div>

      {subTab === 'accounts' ? <EgoAccountsPanel onMessage={props.onMessage} /> : (
        <>
          <div className="gov-list">
            {connItems.length === 0 ? (
              <div className="muted">尚未接入任何 API 或 SSH 连接器。使用上方快捷按钮接入，纯凭据请在「私人凭据箱」保管。</div>
            ) : connItems.map(c => {
              const isSsh = c.kind === 'ssh'
              const isDual = !isSsh && !c.secretRefId && (c.authKind === 'key_secret_headers' || c.authKind === 'basic')
              const ready = isSsh ? Boolean(c.secretConfigured || c.secretRefId) : Boolean(c.authKind === 'none' || c.secretRefId || (c.secretConfigured && (!isDual || c.secondaryConfigured)))
              return (
                <div key={c.id} className="gov-row">
                  <div className="gov-row-main">
                    <span className="gov-row-title">
                      <strong>{c.name}</strong>
                      <span className={`pill ${isSsh ? 'pill-brass' : 'pill-slate'}`}>{isSsh ? 'SSH' : 'API'}</span>
                      <AssetHealthBadge status={!c.enabled ? 'degraded' : ready ? 'ready' : 'needs_auth'} />
                    </span>
                    <span className="gov-row-sub mono">{connectorSummary(c)}</span>
                  </div>
                  <div className="topbar-group">
                    <button type="button" className="btn btn-sm" disabled={busyId === c.id} onClick={() => void handleTest(c)}><PlugZap size={12} /> {busyId === c.id ? '测试中…' : '测连通'}</button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => void toggleEnabled(c)}>{c.enabled ? '停用' : '启用'}</button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setModal({ mode: 'edit', existing: c })}>编辑</button>
                  </div>
                </div>
              )
            })}
          </div>
          {modal && (
            <ConnectorConnectModal
              initial={modal} presets={presets} vaultItems={items} onClose={() => setModal(null)}
              onConnected={(_c, nextItems, testMsg) => { setItems(nextItems); setModal(null); props.onMessage(testMsg) }}
              onDeleted={(nextItems, msg) => { setItems(nextItems); setModal(null); props.onMessage(msg) }}
            />
          )}
        </>
      )}
    </div>
  )
}
