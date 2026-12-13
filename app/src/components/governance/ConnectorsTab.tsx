/** 外部连接器管理页签：Muse 风格快捷卡片网格 + 已配置列表（脱敏、双凭据标识、两步删除、共用极简弹窗）。 */
import { Globe, KeyRound, Lock, LockOpen, PlugZap, ShieldCheck, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { ConnectorPreset, PublicConnectorView } from '../../types'
import { ConnectorConnectModal, type ConnectorConnectInitial } from './ConnectorConnectModal'

export function ConnectorsTab(props: { readonly onMessage: (msg: string) => void }) {
  const [presets, setPresets] = useState<ConnectorPreset[]>([])
  const [items, setItems] = useState<PublicConnectorView[]>([])
  const [modal, setModal] = useState<ConnectorConnectInitial | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  useEffect(() => {
    void Promise.all([api.listConnectorPresets(), api.listConnectors()])
      .then(([p, list]) => { setPresets(p); setItems(list) })
      .catch(e => props.onMessage(e instanceof Error ? e.message : String(e)))
  }, [])

  const handleTest = async (targetId: string) => {
    setBusyId(targetId); props.onMessage('')
    try {
      const r = await api.testConnector(targetId)
      props.onMessage(r.ok ? `连接器「${targetId}」连通成功：HTTP ${r.status ?? 200}（${r.latencyMs}ms）` : `连接器「${targetId}」测试失败：${r.error ?? `HTTP ${r.status ?? '?'}`}（${r.latencyMs}ms）`)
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

  return (
    <>
      <div className="field">
        <span className="field-label">
          快捷连接（AES-256-GCM 本地加密落盘 · 模型上下文零明文 · 写操作受三档审批保护）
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
                  <span className={`pill ${connected ? 'pill-sage' : 'pill-brass'}`}>
                    {connected ? '已连接' : '未连接'}
                  </span>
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
            <div className="gov-card-head">
              <strong>通过 URL 快速连接</strong>
              <span className="pill">自定义</span>
            </div>
            <div className="muted">粘贴任意 API Base URL，自动识别域名与私网规则。</div>
            <div className="conn-card-foot">
              <button type="button" className="btn btn-xs" onClick={() => setModal({ mode: 'url' })}>
                <Globe size={12} /> 输入 URL
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="field">
        <span className="field-label">已配置连接器 ({items.length})</span>
        <div className="gov-list">
          {items.length === 0 ? (
            <div className="muted">尚未配置外部连接器。点击上方卡片即可 1 步连接，总秘可直查状态，写操作受审批保护。</div>
          ) : items.map(c => (
            <div key={c.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">
                  <span className="pill mono">{c.id}</span> {c.name}{' '}
                  <span className={`pill ${c.secretConfigured ? 'pill-sage' : 'pill-brass'}`}>
                    <ShieldCheck size={11} />{' '}
                    {c.secretMasked ?? (c.authKind === 'none' ? '免鉴权' : '未设 Token')}
                    {(c.secondaryConfigured || c.authKind === 'key_secret_headers' || c.authKind === 'basic') ? ' · Key+Secret' : ''}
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
          ))}
        </div>
      </div>

      {modal && (
        <ConnectorConnectModal
          initial={modal} presets={presets} onClose={() => setModal(null)}
          onConnected={(_c, nextItems, testMsg) => { setItems(nextItems); setModal(null); props.onMessage(testMsg) }}
        />
      )}
    </>
  )
}
