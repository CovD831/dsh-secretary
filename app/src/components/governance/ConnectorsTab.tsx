import { Globe, PlugZap, Plus, Terminal } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { ConnectorPreset, PublicConnectorView } from '../../types'
import { ConnectorConnectModal, type ConnectorConnectInitial } from './ConnectorConnectModal'
import { EgoAccountsPanel } from './EgoAccountsPanel'
import { McpServersPanel } from './McpServersPanel'
import { SegmentedControl } from './SegmentedControl'
import { SettingsInboundSignalsCard } from './SettingsInboundSignalsCard'

function connectorSummary(c: PublicConnectorView): string {
  if (c.kind === 'ssh') {
    return [
      `${c.sshUser ?? 'root'}@${c.sshHost ?? ''}:${c.sshPort ?? 22}`,
      c.secretRefId ? `引用 ${c.secretRefId}` : (c.secretMasked ?? null),
      c.sshProxyJump ? `via ${c.sshProxyJump}` : null,
      c.readOnly ? '只读' : null,
    ].filter(Boolean).join(' · ')
  }
  return [
    c.baseUrl,
    c.secretRefId ? `引用 ${c.secretRefId}` : (c.secretMasked ?? (c.authKind === 'none' ? '免鉴权' : null)),
    c.tlsRefId ? 'mTLS' : null,
    c.readOnly ? '只读' : null,
  ].filter(Boolean).join(' · ')
}

export function ConnectorsTab(props: { readonly initialSubTab?: 'connectors' | 'mcp' | 'accounts' | 'im-monitor'; readonly onMessage: (msg: string) => void }) {
  const [presets, setPresets] = useState<ConnectorPreset[]>([])
  const [items, setItems] = useState<PublicConnectorView[]>([])
  const [modal, setModal] = useState<ConnectorConnectInitial | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [subTab, setSubTab] = useState<'connectors' | 'mcp' | 'accounts' | 'im-monitor'>(props.initialSubTab ?? 'connectors')

  useEffect(() => {
    if (props.initialSubTab) setSubTab(props.initialSubTab)
  }, [props.initialSubTab])

  useEffect(() => {
    void Promise.all([api.listConnectorPresets(), api.listConnectors()])
      .then(([p, list]) => { setPresets(p); setItems(list) })
      .catch(e => props.onMessage(e instanceof Error ? e.message : String(e)))
  }, [])

  const handleTest = async (c: PublicConnectorView) => {
    setBusyId(c.id); props.onMessage('')
    try {
      const r = await api.testConnector(c.id)
      const isHttp = (c.kind ?? 'http') === 'http'
      const okText = isHttp ? `HTTP ${r.status ?? 200}（${r.latencyMs}ms）` : `${r.preview ?? '校验通过'}（${r.latencyMs}ms）`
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

  return (
    <div className="gov-section">
      <div className="conn-toolbar">
        <SegmentedControl
          size="xs"
          ariaLabel="连接器分类"
          value={subTab}
          onChange={setSubTab}
          options={[
            { value: 'connectors', label: 'API 与 SSH' },
            { value: 'mcp', label: 'MCP 外部软件' },
            { value: 'accounts', label: '账号工位' },
            { value: 'im-monitor', label: '群聊监控' },
          ]}
        />
        {subTab === 'connectors' && (
          <div className="conn-quick-actions">
            {quickPresets.map(p => {
              const existing = connItems.find(c => c.id === p.id || c.preset === p.id)
              return (
                <button
                  key={p.id}
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => setModal(existing ? { mode: 'edit', existing } : { mode: 'preset', preset: p })}
                >
                  <Plus size={12} /> {p.name}
                </button>
              )
            })}
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setModal({ mode: 'url', kind: 'http' })}>
              <Globe size={12} /> + URL 接口
            </button>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setModal({ mode: 'url', kind: 'ssh' })}>
              <Terminal size={12} /> + SSH 主机
            </button>
          </div>
        )}
      </div>

      {subTab === 'im-monitor' ? <SettingsInboundSignalsCard onMessage={props.onMessage} /> : subTab === 'accounts' ? <EgoAccountsPanel onMessage={props.onMessage} /> : subTab === 'mcp' ? <McpServersPanel onMessage={props.onMessage} vaultItems={items} /> : (
        <>
          <div className="gov-list">
            {connItems.length === 0 ? (
              <div className="muted">尚未接入任何 API 或 SSH 连接器。使用右上角快捷按钮接入，纯凭据请在「安全存储」保管。</div>
            ) : connItems.map(c => {
              const isSsh = c.kind === 'ssh'
              const isDual = !isSsh && !c.secretRefId && (c.authKind === 'key_secret_headers' || c.authKind === 'basic')
              const ready = isSsh
                ? Boolean(c.secretConfigured || c.secretRefId)
                : Boolean(c.authKind === 'none' || c.secretRefId || (c.secretConfigured && (!isDual || c.secondaryConfigured)))
              return (
                <div key={c.id} className="gov-row">
                  <div className="gov-row-main">
                    <span className="gov-row-title">
                      <strong>{c.name}</strong>
                      <span className={`pill ${isSsh ? 'pill-brass' : 'pill-slate'}`}>{isSsh ? 'SSH' : 'API'}</span>
                      {(!c.enabled || !ready) && <span className={`pill ${!c.enabled ? 'pill-rust' : 'pill-brass'}`}>{!c.enabled ? '已停用' : '未设凭据'}</span>}
                    </span>
                    <span className="gov-row-sub mono">{connectorSummary(c)}</span>
                  </div>
                  <div className="topbar-group">
                    <button type="button" className="btn btn-sm" disabled={busyId === c.id} onClick={() => void handleTest(c)}>
                      <PlugZap size={12} /> {busyId === c.id ? '测试中…' : '测连通'}
                    </button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => void toggleEnabled(c)}>
                      {c.enabled ? '停用' : '启用'}
                    </button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setModal({ mode: 'edit', existing: c })}>编辑</button>
                  </div>
                </div>
              )
            })}
          </div>

          {modal && (
            <ConnectorConnectModal
              initial={modal}
              presets={presets}
              vaultItems={items}
              onClose={() => setModal(null)}
              onConnected={(_c, nextItems, testMsg) => { setItems(nextItems); setModal(null); props.onMessage(testMsg) }}
              onDeleted={(nextItems, msg) => { setItems(nextItems); setModal(null); props.onMessage(msg) }}
            />
          )}
        </>
      )}
    </div>
  )
}
