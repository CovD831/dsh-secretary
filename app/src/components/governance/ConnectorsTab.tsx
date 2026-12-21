/** 外部连接器与多形态零明文安全卡管理页签：4 形态快捷卡片 + 指纹脱敏列表 + 两步删除 + 共用极简弹窗。 */
import { FileKey, Globe, KeyRound, Lock, LockOpen, PlugZap, ShieldCheck, Terminal, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { ConnectorKind, ConnectorPreset, PublicConnectorView } from '../../types'
import { ConnectorConnectModal, type ConnectorConnectInitial } from './ConnectorConnectModal'
import { McpServersPanel } from './McpServersPanel'

const KIND_BADGE: Record<ConnectorKind, { label: string; cls: string }> = {
  http: { label: 'API', cls: 'pill-slate' },
  ssh: { label: 'SSH', cls: 'pill-brass' },
  token: { label: 'TOKEN', cls: '' },
  tls: { label: 'TLS', cls: 'pill-sage' },
}

function connectorSummary(c: PublicConnectorView): string {
  const kind = c.kind ?? 'http'
  if (kind === 'ssh') {
    const base = `${c.sshUser ?? 'root'}@${c.sshHost ?? ''}:${c.sshPort ?? 22}`
    return c.sshProxyJump ? `${base} · via ${c.sshProxyJump}` : base
  }
  if (kind === 'token') {
    return [c.envVarName ? `env: ${c.envVarName}` : 'vault-token', c.tokenFormat === 'json' ? 'JSON' : null, c.serviceHint]
      .filter(Boolean).join(' · ')
  }
  if (kind === 'tls') return [c.serviceHint, 'cert + key', 'x509'].filter(Boolean).join(' · ')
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
      props.onMessage(r.ok ? `安全卡「${c.id}」${isHttp ? '连通成功' : '校验通过'}：${okText}` : `安全卡「${c.id}」测试失败：${r.error ?? `HTTP ${r.status ?? '?'}`}（${r.latencyMs}ms）`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId(null) }
  }

  const toggleFlag = async (c: PublicConnectorView, field: 'readOnly' | 'enabled') => {
    try {
      const res = await api.saveConnector(c.id, { [field]: !c[field] })
      setItems(res.items); props.onMessage(`已更新安全卡「${c.name}」`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const handleDelete = async (targetId: string) => {
    try {
      const res = await api.deleteConnector(targetId)
      setItems(res.items); setConfirmDeleteId(null)
      props.onMessage(`已删除安全卡「${targetId}」及其本地加密凭据`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const quickPresets = presets.filter(p => p.id !== 'custom')

  return (
    <div className="gov-section">
      <div className="topbar-group">
        <button type="button" className={`btn btn-xs${subTab === 'connectors' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setSubTab('connectors')}>安全卡</button>
        <button type="button" className={`btn btn-xs${subTab === 'mcp' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setSubTab('mcp')}>MCP 服务</button>
      </div>
      {subTab === 'mcp' ? <McpServersPanel onMessage={props.onMessage} /> : (
      <>
      <div className="field">
        <span className="field-label">
          快捷接入（AES-256-GCM 本地加密落盘 · 模型上下文零明文 · 写操作受三档审批保护）
        </span>
        <div className="conn-quick-grid">
          {quickPresets.map(p => {
            const existing = items.find(c => c.id === p.id || c.preset === p.id)
            const isDual = existing?.authKind === 'basic' || existing?.authKind === 'key_secret_headers'
            const connected = Boolean(existing && (existing.authKind === 'none' || (existing.secretConfigured && (!isDual || existing.secondaryConfigured))))
            return (
              <div key={p.id} className="conn-quick-card">
                <div className="gov-card-head">
                  <strong>{p.name}</strong>
                  <span className={`pill ${connected ? 'pill-sage' : 'pill-brass'}`}>{connected ? '已连接' : '未连接'}</span>
                </div>
                <div className="muted">{p.permissionsHint ?? p.docsHint ?? p.baseUrl}</div>
                <div className="conn-card-foot">
                  <button type="button" className={`btn btn-xs${connected ? ' btn-ghost' : ' btn-primary'}`} onClick={() => setModal({ mode: 'preset', preset: p, existing })}>
                    <KeyRound size={12} /> {connected ? '更换' : '连接'}
                  </button>
                </div>
              </div>
            )
          })}
          <div className="conn-quick-card">
            <div className="gov-card-head"><strong>通过 URL 快速连接</strong><span className="pill pill-slate">API</span></div>
            <div className="muted">粘贴任意 API Base URL，自动识别域名与私网规则。</div>
            <div className="conn-card-foot">
              <button type="button" className="btn btn-xs" onClick={() => setModal({ mode: 'url', kind: 'http' })}><Globe size={12} /> 输入 URL</button>
            </div>
          </div>
          <div className="conn-quick-card">
            <div className="gov-card-head"><strong>🖥 新增 SSH 服务器密钥</strong><span className="pill pill-brass">SSH</span></div>
            <div className="muted">导入私钥 PEM 或登录密码，宿主代连且模型零明文。</div>
            <div className="conn-card-foot">
              <button type="button" className="btn btn-xs" onClick={() => setModal({ mode: 'url', kind: 'ssh' })}><Terminal size={12} /> 添加 SSH</button>
            </div>
          </div>
          <div className="conn-quick-card">
            <div className="gov-card-head"><strong>🔑 存入网站 Token / JSON</strong><span className="pill">TOKEN</span></div>
            <div className="muted">无需 Base URL，支持单行密钥、JSON 凭据与环境变量注入。</div>
            <div className="conn-card-foot">
              <button type="button" className="btn btn-xs" onClick={() => setModal({ mode: 'url', kind: 'token' })}><KeyRound size={12} /> 存入凭据</button>
            </div>
          </div>
          <div className="conn-quick-card">
            <div className="gov-card-head"><strong>📜 存入 TLS 证书私钥对</strong><span className="pill pill-sage">TLS</span></div>
            <div className="muted">本地读取 cert.pem 与 key.pem 加密保管并离线验配对。</div>
            <div className="conn-card-foot">
              <button type="button" className="btn btn-xs" onClick={() => setModal({ mode: 'url', kind: 'tls' })}><FileKey size={12} /> 导入证书</button>
            </div>
          </div>
        </div>
      </div>

      <div className="field">
        <span className="field-label">已保存安全卡 ({items.length})</span>
        <div className="gov-list">
          {items.length === 0 ? (
            <div className="muted">尚未存入任何连接器或安全卡。点击上方快捷卡片即可 1 步入库，模型侧全程零明文。</div>
          ) : items.map(c => {
            const kind = c.kind ?? 'http'
            const badge = KIND_BADGE[kind]
            const isDual = kind === 'http' && (c.authKind === 'key_secret_headers' || c.authKind === 'basic')
            const ready = kind === 'tls'
              ? Boolean(c.secretConfigured && c.secondaryConfigured)
              : kind === 'http'
                ? Boolean(c.authKind === 'none' || (c.secretConfigured && (!isDual || c.secondaryConfigured)))
                : Boolean(c.secretConfigured)
            const suffix = kind === 'tls' && c.secondaryConfigured
              ? ' · Cert+Key'
              : (kind === 'ssh' && c.secondaryConfigured ? ' · 含口令' : (isDual || c.secondaryConfigured ? ' · Key+Secret' : ''))
            const testLabel = kind === 'tls' || kind === 'token' ? '校验' : '测连通'
            return (
              <div key={c.id} className="gov-row">
                <div className="gov-row-main">
                  <span className="gov-row-title">
                    <span className={`pill ${badge.cls}`}>{badge.label}</span>
                    <span className="pill mono">{c.id}</span> {c.name}{' '}
                    <span className={`pill ${ready ? 'pill-sage' : 'pill-brass'}`}>
                      <ShieldCheck size={11} />{' '}
                      {c.secretMasked ?? (kind === 'http' && c.authKind === 'none' ? '免鉴权' : '未设凭据')}{suffix}
                    </span>
                    {c.readOnly && <span className="pill pill-slate">只读锁</span>}
                    {c.allowPrivateHost && <span className="pill">允许内网</span>}
                    {!c.enabled && <span className="pill pill-rust">已停用</span>}
                  </span>
                  <span className="gov-row-sub mono">{connectorSummary(c)}</span>
                </div>
                <div className="topbar-group">
                  <button type="button" className="btn btn-sm" disabled={busyId === c.id} onClick={() => void handleTest(c)}>
                    <PlugZap size={12} /> {busyId === c.id ? '校验中…' : testLabel}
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
          initial={modal} presets={presets} onClose={() => setModal(null)}
          onConnected={(_c, nextItems, testMsg) => { setItems(nextItems); setModal(null); props.onMessage(testMsg) }}
        />
      )}
      </>
      )}
    </div>
  )
}
