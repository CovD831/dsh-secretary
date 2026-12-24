/** 安全存储独立面板：纯凭据保险箱（Token/JSON/私钥、TLS 证书对）、引用防删保护与全系统托管指纹总览。 */
import { FileKey, KeyRound, Lock, LockOpen, PlugZap, ShieldCheck, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import { apiExt, type ManagedVaultEntryView } from '../../lib/api-ext'
import type { ConnectorPreset, PublicConnectorView } from '../../types'
import { ConnectorConnectModal, type ConnectorConnectInitial } from './ConnectorConnectModal'

const DOMAIN_BADGE: Record<ManagedVaultEntryView['domain'], { label: string; cls: string }> = {
  vault: { label: '保险箱', cls: 'pill-sage' },
  connector: { label: '连接器', cls: 'pill-slate' },
  provider: { label: '模型接口', cls: 'pill-brass' },
  mcp: { label: 'MCP 服务', cls: 'pill-slate' },
  system: { label: '系统', cls: '' },
}

function vaultSummary(c: PublicConnectorView): string {
  if (c.kind === 'tls') {
    return [c.serviceHint, c.caConfigured ? 'cert + key + CA' : 'cert + key', 'X.509 双向证书']
      .filter(Boolean).join(' · ')
  }
  return [
    c.envVarName ? `env: ${c.envVarName}` : null,
    c.tokenFormat === 'json' ? 'JSON' : '单行 Token',
    c.serviceHint,
  ].filter(Boolean).join(' · ')
}

export function SettingsVaultPanel(props: { readonly onMessage: (msg: string) => void }) {
  const [presets, setPresets] = useState<ConnectorPreset[]>([])
  const [items, setItems] = useState<PublicConnectorView[]>([])
  const [overview, setOverview] = useState<ManagedVaultEntryView[]>([])
  const [overviewErr, setOverviewErr] = useState('')
  const [modal, setModal] = useState<ConnectorConnectInitial | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const onMsgRef = useRef(props.onMessage)
  onMsgRef.current = props.onMessage

  const loadOverview = useCallback(async () => {
    try {
      const res = await apiExt.getVaultOverview()
      setOverview(res.entries ?? [])
      setOverviewErr('')
    } catch (e) {
      setOverviewErr(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    let active = true
    void Promise.all([api.listConnectorPresets(), api.listConnectors()])
      .then(([p, list]) => { if (active) { setPresets(p); setItems(list) } })
      .catch(e => { if (active) onMsgRef.current(e instanceof Error ? e.message : String(e)) })
    void loadOverview()
    return () => { active = false }
  }, [loadOverview])

  const vaultItems = items.filter(c => c.kind === 'token' || c.kind === 'tls')

  const handleTest = async (c: PublicConnectorView) => {
    setBusyId(c.id); props.onMessage('')
    try {
      const r = await api.testConnector(c.id)
      const okText = `${r.preview ?? '校验通过'}（${r.latencyMs}ms）`
      props.onMessage(r.ok ? `凭据「${c.id}」校验通过：${okText}` : `凭据「${c.id}」校验失败：${r.error ?? '未通过'}（${r.latencyMs}ms）`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId(null) }
  }

  const toggleReadOnly = async (c: PublicConnectorView) => {
    try {
      const res = await api.saveConnector(c.id, { readOnly: !c.readOnly })
      setItems(res.items); props.onMessage(`已更新凭据「${c.name}」只读状态`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const handleDelete = async (target: PublicConnectorView) => {
    if ((target.referencedBy?.length ?? 0) > 0) {
      props.onMessage('请先在引用的连接器/MCP 中解绑后再删除')
      return
    }
    try {
      const res = await api.deleteConnector(target.id)
      setItems(res.items); setConfirmDeleteId(null)
      props.onMessage(`已从安全存储删除「${target.id}」`)
      void loadOverview()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  return (
    <div className="gov-section" data-setting-id="vault-panel">
      <div className="field">
        <span className="field-label">
          纯凭据保险箱（AES-256-GCM 本地加密托管 · 不可导出 · 可被连接器与 MCP 直接引用）
        </span>
        <div className="conn-quick-grid">
          <div className="conn-quick-card">
            <div className="gov-card-head">
              <strong>存入 API Token / JSON / 私钥凭据</strong>
              <span className="pill">TOKEN</span>
            </div>
            <div className="muted">无需 Base URL，支持单行密钥、JSON 凭据、环境变量名与引用复用。</div>
            <div className="conn-card-foot">
              <button type="button" className="btn btn-primary btn-xs" onClick={() => setModal({ mode: 'url', kind: 'token' })}>
                <KeyRound size={12} /> 存入凭据
              </button>
            </div>
          </div>
          <div className="conn-quick-card">
            <div className="gov-card-head">
              <strong>存入 TLS 客户端证书对</strong>
              <span className="pill pill-sage">TLS</span>
            </div>
            <div className="muted">读取 cert.pem、key.pem 与可选 ca.pem，供 HTTPS 连接器绑定 mTLS。</div>
            <div className="conn-card-foot">
              <button type="button" className="btn btn-xs" onClick={() => setModal({ mode: 'url', kind: 'tls' })}>
                <FileKey size={12} /> 导入证书
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="field">
        <span className="field-label">已存安全凭据 ({vaultItems.length})</span>
        <div className="gov-list">
          {vaultItems.length === 0 ? (
            <div className="muted">保险箱暂无纯凭据条目。点击上方卡片即可加密存入 Token 或 TLS 证书对。</div>
          ) : vaultItems.map(c => {
            const isTls = c.kind === 'tls'
            const refs = c.referencedBy ?? []
            const isReferenced = refs.length > 0
            const ready = isTls ? Boolean(c.secretConfigured && c.secondaryConfigured) : Boolean(c.secretConfigured)
            const suffix = isTls
              ? `${c.secondaryConfigured ? ' · Cert+Key' : ''}${c.caConfigured ? ' + CA' : ''}`
              : ''
            return (
              <div key={c.id} className="gov-row">
                <div className="gov-row-main">
                  <span className="gov-row-title">
                    <span className={`pill ${isTls ? 'pill-sage' : ''}`}>{isTls ? 'TLS' : 'TOKEN'}</span>
                    <span className="pill mono">{c.id}</span> {c.name}{' '}
                    <span className={`pill ${ready ? 'pill-sage' : 'pill-brass'}`}>
                      <ShieldCheck size={11} /> {c.secretMasked ?? '未设凭据'}{suffix}
                    </span>
                    {!isTls && c.readOnly && <span className="pill pill-slate">只读锁</span>}
                    {isReferenced && (
                      <span className="pill pill-slate">被引用: {refs.map(r => r.name || r.id).join(', ')}</span>
                    )}
                  </span>
                  <span className="gov-row-sub mono">{vaultSummary(c)}</span>
                  {isReferenced && (
                    <span className="gov-row-sub">请先在引用的连接器/MCP 中解绑后再删除</span>
                  )}
                </div>
                <div className="topbar-group">
                  <button type="button" className="btn btn-sm" disabled={busyId === c.id} onClick={() => void handleTest(c)}>
                    <PlugZap size={12} /> {busyId === c.id ? '校验中…' : '校验'}
                  </button>
                  {!isTls && (
                    <button type="button" className="btn btn-ghost btn-xs" title="切换全局只读锁" onClick={() => void toggleReadOnly(c)}>
                      {c.readOnly ? <Lock size={12} /> : <LockOpen size={12} />}
                    </button>
                  )}
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => setModal({ mode: 'edit', existing: c })}>编辑</button>
                  {isReferenced ? (
                    <button
                      type="button" className="btn btn-ghost btn-xs" aria-label={`删除 ${c.id}`}
                      disabled title="请先在引用的连接器/MCP 中解绑后再删除"
                    >
                      <Trash2 size={12} />
                    </button>
                  ) : confirmDeleteId === c.id ? (
                    <>
                      <button type="button" className="btn btn-danger btn-xs" onClick={() => void handleDelete(c)}>确认删除</button>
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

      <div className="field" data-testid="vault-managed-overview">
        <span className="field-label">全系统托管凭据总览 ({overview.length})</span>
        {overviewErr ? (
          <div className="muted">读取托管总览失败：{overviewErr}</div>
        ) : overview.length === 0 ? (
          <div className="muted">暂无托管凭据记录。</div>
        ) : (
          <div className="gov-list">
            {overview.map((entry, idx) => {
              const badge = DOMAIN_BADGE[entry.domain] ?? DOMAIN_BADGE.system
              return (
                <div key={`${entry.domain}:${entry.ownerId}:${entry.slot}:${idx}`} className="gov-row">
                  <div className="gov-row-main">
                    <span className="gov-row-title">
                      <span className={`pill ${badge.cls}`}>{badge.label}</span>
                      <strong>{entry.ownerName}</strong>
                      <span className="pill mono">{entry.ownerId}</span>
                      <span className="pill mono">{entry.slot}</span>
                    </span>
                  </div>
                  <span className={`pill mono ${entry.configured ? 'pill-sage' : 'pill-brass'}`}>
                    {entry.configured ? entry.masked : '未配置'}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {modal && (
        <ConnectorConnectModal
          initial={modal} presets={presets} vaultItems={items} vaultOnly onClose={() => setModal(null)}
          onConnected={(_c, nextItems, testMsg) => { setItems(nextItems); setModal(null); props.onMessage(testMsg); void loadOverview() }}
        />
      )}
    </div>
  )
}
