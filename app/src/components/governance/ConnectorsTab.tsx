/** 外部连接器（API / SSH）与 MCP 服务管理页签：纯 Token/TLS 凭据由「安全存储」统一托管并在此复用。 */
import { Globe, KeyRound, Lock, LockOpen, PlugZap, ShieldCheck, Terminal, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { ConnectorPreset, PublicConnectorView } from '../../types'
import { ConnectorConnectModal, type ConnectorConnectInitial } from './ConnectorConnectModal'
import { McpServersPanel } from './McpServersPanel'

function connectorSummary(c: PublicConnectorView): string {
  if (c.kind === 'ssh') {
    const base = `${c.sshUser ?? 'root'}@${c.sshHost ?? ''}:${c.sshPort ?? 22}`
    return c.sshProxyJump ? `${base} · via ${c.sshProxyJump}` : base
  }
  return `${c.baseUrl} · probe ${c.probePath} · ${c.authKind}`
}

export function ConnectorsTab(props: { readonly initialSubTab?: 'connectors' | 'mcp'; readonly onMessage: (msg: string) => void }) {
  const [presets, setPresets] = useState<ConnectorPreset[]>([])
  const [items, setItems] = useState<PublicConnectorView[]>([])
  const [modal, setModal] = useState<ConnectorConnectInitial | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [subTab, setSubTab] = useState<'connectors' | 'mcp'>(props.initialSubTab ?? 'connectors')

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
      props.onMessage(r.ok ? `连接器「${c.id}」连通成功：${okText}` : `连接器「${c.id}」测试失败：${r.error ?? `HTTP ${r.status ?? '?'}`}（${r.latencyMs}ms）`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId(null) }
  }

  const toggleFlag = async (c: PublicConnectorView, field: 'readOnly' | 'enabled') => {
    try {
      const res = await api.saveConnector(c.id, { [field]: !c[field] })
      setItems(res.items); props.onMessage(`已更新连接器「${c.name}」`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const handleDelete = async (targetId: string) => {
    try {
      const res = await api.deleteConnector(targetId)
      setItems(res.items); setConfirmDeleteId(null)
      props.onMessage(`已删除连接器「${targetId}」及其本地加密凭据`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const quickPresets = presets.filter(p => p.id !== 'custom')
  const connItems = items.filter(c => (c.kind ?? 'http') === 'http' || c.kind === 'ssh')

  return (
    <div className="gov-section">
      <div className="topbar-group">
        <button type="button" className={`btn btn-xs${subTab === 'connectors' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setSubTab('connectors')}>API 与 SSH 连接器</button>
        <button type="button" className={`btn btn-xs${subTab === 'mcp' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setSubTab('mcp')}>MCP 外部软件</button>
      </div>
      {subTab === 'mcp' ? <McpServersPanel onMessage={props.onMessage} vaultItems={items} /> : (
      <>
      <div className="field">
        <span className="field-label">
          快捷接入（模型上下文零明文 · 写操作受审批保护）· 纯 Token 与 TLS 证书可在左侧「安全存储」统一保管并在此直接复用
        </span>
        <div className="conn-quick-grid">
          {quickPresets.map(p => {
            const existing = connItems.find(c => c.id === p.id || c.preset === p.id)
            const isDual = !existing?.secretRefId && (existing?.authKind === 'basic' || existing?.authKind === 'key_secret_headers')
            const connected = Boolean(existing && (existing.authKind === 'none' || existing.secretRefId || (existing.secretConfigured && (!isDual || existing.secondaryConfigured))))
            return (
              <div key={p.id} className="conn-quick-card">
                <div className="gov-card-head">
                  <strong>{p.name}</strong>
                  <span className={`pill ${connected ? 'pill-sage' : 'pill-brass'}`}>{connected ? '已连接' : '未连接'}</span>
                </div>
                <div className="muted">{p.permissionsHint ?? p.docsHint ?? p.baseUrl}</div>
                <div className="conn-card-foot">
                  <button type="button" className={`btn btn-xs${connected ? ' btn-ghost' : ' btn-primary'}`} onClick={() => setModal({ mode: 'preset', preset: p, existing })}>
                    <KeyRound size={12} /> {connected ? '配置' : '连接'}
                  </button>
                </div>
              </div>
            )
          })}
          <div className="conn-quick-card">
            <div className="gov-card-head"><strong>通过 URL 快速连接 (API)</strong><span className="pill pill-slate">API</span></div>
            <div className="muted">粘贴任意 API Base URL，自动识别域名、mTLS 证书与私网规则。</div>
            <div className="conn-card-foot">
              <button type="button" className="btn btn-xs" onClick={() => setModal({ mode: 'url', kind: 'http' })}><Globe size={12} /> 输入 URL</button>
            </div>
          </div>
          <div className="conn-quick-card">
            <div className="gov-card-head"><strong>新增 SSH 服务器连接</strong><span className="pill pill-brass">SSH</span></div>
            <div className="muted">支持直接填入私钥/密码或复用安全存储凭据，宿主代连零明文。</div>
            <div className="conn-card-foot">
              <button type="button" className="btn btn-xs" onClick={() => setModal({ mode: 'url', kind: 'ssh' })}><Terminal size={12} /> 添加 SSH</button>
            </div>
          </div>
        </div>
      </div>

      <div className="field">
        <span className="field-label">已连接服务 ({connItems.length})</span>
        <div className="gov-list">
          {connItems.length === 0 ? (
            <div className="muted">尚未接入任何 API 或 SSH 连接器。点击上方快捷卡片即可接入。</div>
          ) : connItems.map(c => {
            const isSsh = c.kind === 'ssh'
            const isDual = !isSsh && !c.secretRefId && (c.authKind === 'key_secret_headers' || c.authKind === 'basic')
            const ready = isSsh
              ? Boolean(c.secretConfigured || c.secretRefId)
              : Boolean(c.authKind === 'none' || c.secretRefId || (c.secretConfigured && (!isDual || c.secondaryConfigured)))
            const suffix = isSsh && c.secondaryConfigured ? ' · 含口令' : (!isSsh && (isDual || c.secondaryConfigured) ? ' · Key+Secret' : '')
            return (
              <div key={c.id} className="gov-row">
                <div className="gov-row-main">
                  <span className="gov-row-title">
                    <span className={`pill ${isSsh ? 'pill-brass' : 'pill-slate'}`}>{isSsh ? 'SSH' : 'API'}</span>
                    <span className="pill mono">{c.id}</span> {c.name}{' '}
                    <span className={`pill ${ready ? 'pill-sage' : 'pill-brass'}`}>
                      <ShieldCheck size={11} />{' '}
                      {c.secretMasked ?? (c.secretRefId ? '引用保险箱' : (!isSsh && c.authKind === 'none' ? '免鉴权' : '未设凭据'))}{suffix}
                    </span>
                    {c.secretRefId && <span className="pill pill-slate mono">引用凭据: {c.secretRefId}</span>}
                    {c.tlsRefId && <span className="pill pill-sage mono">mTLS: {c.tlsRefId}</span>}
                    {c.readOnly && <span className="pill pill-slate">只读锁</span>}
                    {c.allowPrivateHost && <span className="pill">允许内网</span>}
                    {!c.enabled && <span className="pill pill-rust">已停用</span>}
                  </span>
                  <span className="gov-row-sub mono">{connectorSummary(c)}</span>
                </div>
                <div className="topbar-group">
                  <button type="button" className="btn btn-sm" disabled={busyId === c.id} onClick={() => void handleTest(c)}>
                    <PlugZap size={12} /> {busyId === c.id ? '测试中…' : '测连通'}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" title="切换全局只读锁" onClick={() => void toggleFlag(c, 'readOnly')}>
                    {c.readOnly ? <Lock size={12} /> : <LockOpen size={12} />}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => void toggleFlag(c, 'enabled')}>
                    {c.enabled ? '停用' : '启用'}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => setModal({ mode: 'edit', existing: c })}>编辑</button>
                  {confirmDeleteId === c.id ? (
                    <>
                      <button type="button" className="btn btn-danger btn-xs" onClick={() => void handleDelete(c.id)}>确认删除</button>
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmDeleteId(null)}>取消</button>
                    </>
                  ) : (
                    <button type="button" className="btn btn-ghost btn-xs" aria-label={`删除 ${c.id}`} onClick={() => setConfirmDeleteId(c.id)}>
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {modal && (
        <ConnectorConnectModal
          initial={modal} presets={presets} vaultItems={items} onClose={() => setModal(null)}
          onConnected={(_c, nextItems, testMsg) => { setItems(nextItems); setModal(null); props.onMessage(testMsg) }}
        />
      )}
      </>
      )}
    </div>
  )
}
