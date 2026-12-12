/** 外部网站/服务器连接器管理页签：AES-256-GCM 零明文入库、一键预设、内网/只读锁与在线连通性测试。 */
import { Lock, LockOpen, PlugZap, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { ConnectorAuthKind, ConnectorPreset, ConnectorPresetId, PublicConnectorView } from '../../types'

export function ConnectorsTab(props: { readonly onMessage: (msg: string) => void }) {
  const [presets, setPresets] = useState<ConnectorPreset[]>([])
  const [items, setItems] = useState<PublicConnectorView[]>([])
  const [id, setId] = useState('github')
  const [name, setName] = useState('GitHub API')
  const [preset, setPreset] = useState<ConnectorPresetId>('github')
  const [baseUrl, setBaseUrl] = useState('https://api.github.com')
  const [authKind, setAuthKind] = useState<ConnectorAuthKind>('bearer')
  const [authHeaderName, setAuthHeaderName] = useState('X-API-Key')
  const [authQueryParam, setAuthQueryParam] = useState('token')
  const [probePath, setProbePath] = useState('/user')
  const [secret, setSecret] = useState('')
  const [allowPrivateHost, setAllowPrivateHost] = useState(false)
  const [readOnly, setReadOnly] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const reload = async () => {
    const [p, list] = await Promise.all([api.listConnectorPresets(), api.listConnectors()])
    setPresets(p)
    setItems(list)
  }

  useEffect(() => {
    void reload().catch(e => props.onMessage(e instanceof Error ? e.message : String(e)))
  }, [])

  const applyPreset = (p: ConnectorPreset) => {
    setPreset(p.id)
    setId(p.id === 'custom' ? 'my-server' : p.id)
    setName(p.name)
    setBaseUrl(p.baseUrl)
    setAuthKind(p.authKind)
    setProbePath(p.probePath || '/')
    setAllowPrivateHost(p.id === 'custom')
    setReadOnly(false)
    setSecret('')
  }

  const loadForEdit = (c: PublicConnectorView) => {
    setId(c.id)
    setName(c.name)
    setPreset(c.preset)
    setBaseUrl(c.baseUrl)
    setAuthKind(c.authKind)
    setAuthHeaderName(c.authHeaderName ?? 'X-API-Key')
    setAuthQueryParam(c.authQueryParam ?? 'token')
    setProbePath(c.probePath)
    setAllowPrivateHost(c.allowPrivateHost)
    setReadOnly(c.readOnly)
    setSecret('')
  }

  const handleSave = async () => {
    const cleanId = id.trim().toLowerCase()
    if (!cleanId) { props.onMessage('请填写连接器 ID'); return }
    setSaving(true)
    props.onMessage('')
    try {
      const res = await api.saveConnector(cleanId, {
        name: name.trim() || cleanId,
        preset,
        baseUrl: baseUrl.trim(),
        authKind,
        ...(authKind === 'header' ? { authHeaderName: authHeaderName.trim() || 'X-API-Key' } : {}),
        ...(authKind === 'query' ? { authQueryParam: authQueryParam.trim() || 'token' } : {}),
        probePath: probePath.trim() || '/',
        allowPrivateHost,
        readOnly,
        ...(secret.trim() ? { secret: secret.trim() } : {}),
      })
      setItems(res.items)
      setSecret('')
      props.onMessage(`已加密保存连接器「${res.connector.name}」（${res.connector.secretMasked ?? '未设 Token'}）`)
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async (targetId: string) => {
    setBusyId(targetId)
    props.onMessage('')
    try {
      const r = await api.testConnector(targetId)
      props.onMessage(
        r.ok
          ? `连接器「${targetId}」连通成功：HTTP ${r.status ?? 200}（${r.latencyMs}ms）`
          : `连接器「${targetId}」测试失败：${r.error ?? `HTTP ${r.status ?? '?'}`}（${r.latencyMs}ms）`,
      )
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId(null)
    }
  }

  const toggleFlag = async (c: PublicConnectorView, field: 'readOnly' | 'enabled') => {
    try {
      const res = await api.saveConnector(c.id, { [field]: !c[field] })
      setItems(res.items)
      props.onMessage(`已更新连接器「${c.name}」`)
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    }
  }

  const handleDelete = async (targetId: string) => {
    try {
      const res = await api.deleteConnector(targetId)
      setItems(res.items)
      props.onMessage(`已删除连接器「${targetId}」及其本地加密凭据`)
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    }
  }

  const existing = items.find(c => c.id === id.trim().toLowerCase())

  return (
    <>
      <div className="field">
        <span className="field-label">
          零明文连接器（AES-256-GCM 本地加密落盘 · 模型上下文与子进程永不接触明文 Token · GET/HEAD 免审批，写操作走三档授权）
        </span>
        <div className="wf-chip-bar">
          {presets.map(p => (
            <button
              key={p.id}
              type="button"
              className={`btn btn-xs${preset === p.id ? ' btn-primary' : ' btn-ghost'}`}
              onClick={() => applyPreset(p)}
              title={p.docsHint}
            >
              {p.name}
            </button>
          ))}
        </div>
        <div className="field-row">
          <input className="input mono" aria-label="连接器 ID" value={id} onChange={e => setId(e.target.value)} placeholder="连接器 ID（如 github / cf / prod-api）" />
          <input className="input" aria-label="连接器名称" value={name} onChange={e => setName(e.target.value)} placeholder="显示名称（如 GitHub API）" />
        </div>
        <div className="field-row">
          <input className="input mono" aria-label="Base URL" value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="Base URL（如 https://api.github.com）" />
          <input className="input mono" aria-label="连通探测路径" value={probePath} onChange={e => setProbePath(e.target.value)} placeholder="探测路径（如 /user 或 /status）" />
        </div>
        <div className="field-row">
          <select className="select" aria-label="鉴权方式" value={authKind} onChange={e => setAuthKind(e.target.value as ConnectorAuthKind)}>
            <option value="bearer">Authorization: Bearer Token</option>
            <option value="header">自定义 Header Token</option>
            <option value="query">URL Query Token</option>
            <option value="none">无鉴权（公开/内网只读 API）</option>
          </select>
          {authKind === 'header' ? (
            <input className="input mono" aria-label="自定义 Header 名" value={authHeaderName} onChange={e => setAuthHeaderName(e.target.value)} placeholder="Header 名称（如 X-API-Key）" />
          ) : authKind === 'query' ? (
            <input className="input mono" aria-label="Query 参数名" value={authQueryParam} onChange={e => setAuthQueryParam(e.target.value)} placeholder="Query 参数名（如 token）" />
          ) : (
            <input
              className="input mono"
              type="password"
              aria-label="连接器 Token"
              value={secret}
              onChange={e => setSecret(e.target.value)}
              disabled={authKind === 'none'}
              placeholder={existing?.secretConfigured ? `留空保持已加密凭据（${existing.secretMasked}）` : '粘贴 API Token / PAT（仅写入本地加密库）'}
            />
          )}
        </div>
        {(authKind === 'header' || authKind === 'query') && (
          <input
            className="input mono"
            type="password"
            aria-label="连接器 Token"
            value={secret}
            onChange={e => setSecret(e.target.value)}
            placeholder={existing?.secretConfigured ? `留空保持已加密凭据（${existing.secretMasked}）` : '粘贴 API Token / Key'}
          />
        )}
        <div className="topbar-group">
          <label className="check-label">
            <input type="checkbox" checked={allowPrivateHost} onChange={e => setAllowPrivateHost(e.target.checked)} />
            允许内网/本机地址
          </label>
          <label className="check-label">
            <input type="checkbox" checked={readOnly} onChange={e => setReadOnly(e.target.checked)} />
            全局只读锁（禁 POST/PUT/DELETE）
          </label>
          <span className="btn-grow" />
          <button type="button" className="btn btn-primary btn-sm" disabled={saving} onClick={() => void handleSave()}>
            <Plus size={13} /> {saving ? '保存中…' : '加密保存连接器'}
          </button>
        </div>
      </div>

      <div className="field">
        <span className="field-label">已配置连接器 ({items.length})</span>
        <div className="gov-list">
          {items.length === 0 ? (
            <div className="muted">尚未配置外部连接器。添加 GitHub / Cloudflare / 自建服务器 Token 后，总秘可 0 点击直查状态，工位写操作受三档审批保护。</div>
          ) : items.map(c => (
            <div key={c.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">
                  <span className="pill mono">{c.id}</span> {c.name}{' '}
                  <span className={`pill ${c.secretConfigured ? 'pill-sage' : 'pill-brass'}`}>
                    <ShieldCheck size={11} /> {c.secretMasked ?? (c.authKind === 'none' ? '免鉴权' : '未设 Token')}
                  </span>
                  {c.readOnly && <span className="pill pill-slate">只读锁</span>}
                  {c.allowPrivateHost && <span className="pill">允许内网</span>}
                  {!c.enabled && <span className="pill pill-rust">已停用</span>}
                </span>
                <span className="gov-row-sub mono">{c.baseUrl} · probe {c.probePath} · {c.authKind}</span>
              </div>
              <div className="topbar-group">
                <button type="button" className="btn btn-sm" disabled={busyId === c.id} onClick={() => void handleTest(c.id)}>
                  <PlugZap size={12} /> {busyId === c.id ? '测试中…' : '测连通'}
                </button>
                <button type="button" className="btn btn-ghost btn-xs" title="切换全局只读锁" onClick={() => void toggleFlag(c, 'readOnly')}>
                  {c.readOnly ? <Lock size={12} /> : <LockOpen size={12} />}
                </button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => void toggleFlag(c, 'enabled')}>
                  {c.enabled ? '停用' : '启用'}
                </button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => loadForEdit(c)}>编辑</button>
                <button type="button" className="btn btn-ghost btn-xs" aria-label={`删除 ${c.id}`} onClick={() => void handleDelete(c.id)}>
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
  )
}
