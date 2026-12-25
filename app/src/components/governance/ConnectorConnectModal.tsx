import { KeyRound, PlugZap, ShieldCheck, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { initialConnectorForm, validateConnectorForm, type ConnectorFormState } from '../../lib/connector-form'
import { deriveConnectorSlug, extractOrigin, inferConnectorFromUrl } from '../../lib/connector-url'
import type { ConnectorAuthKind, ConnectorKind, ConnectorPreset, ConnectorPromptMeta, PublicConnectorView } from '../../types'
import { ConnectorShapeFields } from './ConnectorShapeFields'

export interface ConnectorConnectInitial {
  readonly mode: 'preset' | 'url' | 'edit' | 'prompt'; readonly kind?: ConnectorKind
  readonly preset?: ConnectorPreset; readonly existing?: PublicConnectorView; readonly prompt?: ConnectorPromptMeta
}
const SHAPE_PILLS: readonly { id: ConnectorKind; label: string }[] = [
  { id: 'http', label: 'API 接口 (URL + Key)' }, { id: 'ssh', label: 'SSH 服务器连接' },
  { id: 'token', label: 'Token / JSON / 私钥' }, { id: 'tls', label: 'TLS 客户端证书对' },
]
const SUBMIT_LABELS: Record<ConnectorKind, [string, string]> = {
  http: ['保存并测连通', '连接测试中…'], ssh: ['保存并测试连通', 'SSH 连通测试中…'],
  token: ['加密存入安全存储', '加密校验中…'], tls: ['保存并校验证书', '证书校验中…'],
}

export function ConnectorConnectModal(props: {
  readonly initial: ConnectorConnectInitial; readonly presets: readonly ConnectorPreset[]
  readonly vaultItems?: readonly PublicConnectorView[]; readonly vaultOnly?: boolean; readonly hideShapeTabs?: boolean
  readonly onClose: () => void
  readonly onConnected: (connector: PublicConnectorView, items: PublicConnectorView[], testMsg: string) => void
  readonly onDeleted?: (items: PublicConnectorView[], msg: string) => void
}) {
  const { mode, kind, preset, existing, prompt } = props.initial
  const matchedPreset = preset ?? props.presets.find(p => p.id === (existing?.preset ?? prompt?.preset))
  const [form, setForm] = useState<ConnectorFormState>(() => initialConnectorForm({ kind, preset, matchedPreset, existing, prompt }))
  const [loadedVault, setLoadedVault] = useState<PublicConnectorView[]>([])
  const [idTouched, setIdTouched] = useState(Boolean(existing || prompt?.id))
  const [busy, setBusy] = useState(false)
  const [confirmDel, setConfirmDel] = useState(false)
  const [okMsg, setOkMsg] = useState('')
  const [errMsg, setErrMsg] = useState('')
  const [needsPrivateRetry, setNeedsPrivateRetry] = useState(false)

  useEffect(() => {
    if (props.vaultItems || props.vaultOnly) return
    let active = true
    void api.listConnectors().then(list => { if (active) setLoadedVault(list) })
      .catch(e => { if (active) setErrMsg(e instanceof Error ? `读取安全存储列表失败：${e.message}` : String(e)) })
    return () => { active = false }
  }, [props.vaultItems, props.vaultOnly])

  const allVault = props.vaultItems ?? loadedVault
  const vaultRefs = allVault.filter(c => (c.kind === 'token' || c.kind === 'ssh') && c.id !== existing?.id)
  const vaultTls = allVault.filter(c => c.kind === 'tls')
  const isVaultKind = form.kind === 'token' || form.kind === 'tls'
  const useVaultPills = Boolean(props.vaultOnly || (mode === 'prompt' && isVaultKind))
  const visiblePills = SHAPE_PILLS.filter(s => useVaultPills ? (s.id === 'token' || s.id === 'tls') : (s.id === 'http' || s.id === 'ssh'))
  const patch = (p: Partial<ConnectorFormState>) => setForm(prev => ({ ...prev, ...p }))
  const origin = extractOrigin(form.baseUrl)
  const hintPerm = prompt?.permissionsHint ?? matchedPreset?.permissionsHint ?? matchedPreset?.docsHint
  const isUrlMode = mode === 'url' || (mode !== 'edit' && form.preset === 'custom' && !prompt)
  const showShapeTabs = !props.hideShapeTabs && !existing && !(preset && preset.id !== 'custom') && !(prompt?.preset && prompt.preset !== 'custom') && visiblePills.length > 1
  const refs = existing?.referencedBy ?? []
  const isReferenced = refs.length > 0

  const handleUrlChange = (val: string) => {
    const inferred = mode !== 'edit' ? inferConnectorFromUrl(val) : null
    setForm(prev => ({ ...prev, baseUrl: val, ...(inferred ? { id: inferred.id, name: inferred.name, preset: inferred.preset, probePath: inferred.probePath, allowPrivateHost: inferred.allowPrivateHost } : {}) }))
  }
  const handleIdentityChange = (p: Partial<ConnectorFormState>) => {
    setForm(prev => {
      const next = { ...prev, ...p }
      if (!existing && !idTouched && next.kind !== 'http') {
        const hint = next.kind === 'ssh' ? next.sshHost : next.serviceHint
        return { ...next, id: (next.name.trim() || hint.trim()) ? deriveConnectorSlug(next.kind, next.name, hint) : '' }
      }
      return next
    })
  }
  const switchKind = (nextKind: ConnectorKind) => {
    setErrMsg(''); setOkMsg(''); setNeedsPrivateRetry(false)
    setForm(prev => {
      const next: ConnectorFormState = { ...prev, kind: nextKind }
      if (existing || idTouched) return next
      if (nextKind === 'http') return { ...next, id: prev.baseUrl ? (inferConnectorFromUrl(prev.baseUrl)?.id ?? 'custom-api') : '' }
      const hint = nextKind === 'ssh' ? prev.sshHost : prev.serviceHint
      return { ...next, id: (prev.name.trim() || hint.trim()) ? deriveConnectorSlug(nextKind, prev.name, hint) : '' }
    })
  }
  const runSaveAndTest = async (overridePrivate?: boolean) => {
    const built = validateConnectorForm(form, existing, overridePrivate)
    if (typeof built === 'string') { setErrMsg(built); return }
    const cleanId = form.id.trim().toLowerCase()
    setBusy(true); setErrMsg(''); setOkMsg(''); setNeedsPrivateRetry(false)
    try {
      const saved = await api.saveConnector(cleanId, built)
      const test = await api.testConnector(cleanId)
      if (test.ok) {
        const detail = form.kind === 'http' ? `HTTP ${test.status ?? 200}（${test.latencyMs}ms）` : (test.preview ?? `校验通过（${test.latencyMs}ms）`)
        const msg = `已保存「${saved.connector.name}」：${detail}`
        setOkMsg(msg); props.onConnected(saved.connector, saved.items, msg)
      } else {
        const reason = test.error ?? `HTTP ${test.status ?? '?'}`
        setErrMsg(`已保存但校验失败：${reason}（${test.latencyMs}ms）`)
        if (form.kind === 'http' && /198\.1[89]\.|私网/.test(reason)) setNeedsPrivateRetry(true)
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setErrMsg(msg); if (form.kind === 'http' && /198\.1[89]\.|私网/.test(msg)) setNeedsPrivateRetry(true)
    } finally { setBusy(false) }
  }
  const handleDelete = async () => {
    if (!existing || !props.onDeleted || isReferenced) return
    setBusy(true); setErrMsg('')
    try {
      const res = await api.deleteConnector(existing.id)
      props.onDeleted(res.items, `已删除「${existing.name}」及其本地加密凭据`)
    } catch (e) { setErrMsg(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const [submitIdle, submitBusy] = SUBMIT_LABELS[form.kind]
  const sshUri = `ssh://${form.sshUser.trim() || 'root'}@${form.sshHost.trim() || '<host>'}:${form.sshPort.trim() || '22'}`
  const titleText = existing ? `编辑${isVaultKind ? '安全凭据' : '连接器'} · ${existing.name}` : (form.name || (useVaultPills ? '存入安全存储凭据' : '连接外部服务'))

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card conn-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={useVaultPills ? '安全存储凭据配置' : '连接器配置'}>
        <div className="modal-head">
          <span className="topbar-group"><KeyRound size={15} /><strong>{titleText}</strong></span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose} aria-label="关闭"><X size={15} /></button>
        </div>
        <div className="modal-body">
          {showShapeTabs && (
            <div className="conn-mode-pills">
              {visiblePills.map(s => <button key={s.id} type="button" className={`btn btn-xs${form.kind === s.id ? ' btn-primary' : ' btn-ghost'}`} onClick={() => switchKind(s.id)}>{s.label}</button>)}
            </div>
          )}
          {(form.kind !== 'http' || Boolean(origin)) && form.kind !== 'token' && (
            <div className="conn-origin-bar">
              <ShieldCheck size={14} />
              {form.kind === 'http' && <span>凭据加密存本地，仅发往 <code className="mono">{origin}</code></span>}
              {form.kind === 'ssh' && <span>凭据加密存本地，仅宿主代连 <code className="mono">{sshUri}</code></span>}
              {form.kind === 'tls' && <span>证书与私钥本地加密保管并离线核验配对关系</span>}
            </div>
          )}
          <ConnectorShapeFields
            form={form} mode={mode} existing={existing} vaultTokens={vaultRefs} hintToken={prompt?.tokenHint ?? matchedPreset?.tokenHint} isUrlMode={isUrlMode}
            onPatch={patch} onUrlChange={handleUrlChange} onIdentityChange={handleIdentityChange} onFileError={setErrMsg}
          />
          {(hintPerm || prompt?.reason) && <div className="muted">{prompt?.reason ? `${prompt.reason} · ` : ''}{hintPerm}</div>}
          {(form.kind === 'http' || form.kind === 'ssh') && (
            <label className="check-label">
              <input type="checkbox" checked={form.readOnly} onChange={e => patch({ readOnly: e.target.checked })} />
              {form.kind === 'ssh' ? '仅限只读（禁止修改命令，写操作受审批拦截）' : '仅限只读（写操作 / 子进程注入受审批拦截）'}
            </label>
          )}
          <details className="gov-details">
            <summary>更多选项</summary>
            <div className="gov-details-body">
              {form.kind === 'token' && (
                <>
                  <div className="field-row">
                    <div className="field"><span className="field-label">归属网站或用途备注</span><input className="input" aria-label="归属网站或用途备注" value={form.serviceHint} onChange={e => patch({ serviceHint: e.target.value })} placeholder="openrouter.ai" /></div>
                    <div className="field"><span className="field-label">注入环境变量名</span><input className="input mono" aria-label="注入环境变量名" value={form.envVarName} onChange={e => patch({ envVarName: e.target.value })} placeholder="OPENROUTER_API_KEY" /></div>
                  </div>
                  <div className="conn-mode-pills">
                    <button type="button" className={`btn btn-xs${form.tokenFormat === 'token' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => patch({ tokenFormat: 'token' })}>单行 API Token</button>
                    <button type="button" className={`btn btn-xs${form.tokenFormat === 'json' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => patch({ tokenFormat: 'json' })}>JSON 凭据文件</button>
                  </div>
                  <label className="check-label"><input type="checkbox" checked={form.readOnly} onChange={e => patch({ readOnly: e.target.checked })} />仅限只读（写操作 / 子进程注入受审批拦截）</label>
                </>
              )}
              <div className="field-row">
                <input className="input mono" aria-label="连接器 ID" value={form.id} onChange={e => { setIdTouched(true); patch({ id: e.target.value }) }} placeholder="唯一 ID（如 ssh-hknew）" disabled={Boolean(existing)} />
                {form.kind === 'http' && <input className="input" aria-label="显示名称" value={form.name} onChange={e => patch({ name: e.target.value })} placeholder="显示名称" />}
              </div>
              {form.kind === 'http' && (
                <>
                  <div className="field-row">
                    <input className="input mono" aria-label="Base URL" value={form.baseUrl} onChange={e => patch({ baseUrl: e.target.value })} placeholder="https://..." disabled={mode === 'prompt' && form.preset !== 'custom'} />
                    <input className="input mono" aria-label="探测路径" value={form.probePath} onChange={e => patch({ probePath: e.target.value })} placeholder="/user 或 /health" />
                  </div>
                  <div className="field-row">
                    <select className="select" aria-label="精细鉴权方式" value={form.authKind} onChange={e => patch({ authKind: e.target.value as ConnectorAuthKind })}>
                      <option value="bearer">Bearer Token</option><option value="header">自定义 Header</option><option value="query">URL Query 参数</option>
                      <option value="basic">HTTP Basic (Key + Secret)</option><option value="key_secret_headers">双 Header (Key + Secret)</option><option value="none">无鉴权</option>
                    </select>
                    {form.authKind === 'header' && <input className="input mono" aria-label="Header 名称" value={form.authHeaderName} onChange={e => patch({ authHeaderName: e.target.value })} placeholder="X-API-Key" />}
                    {form.authKind === 'query' && <input className="input mono" aria-label="Query 参数名" value={form.authQueryParam} onChange={e => patch({ authQueryParam: e.target.value })} placeholder="token" />}
                  </div>
                  {form.authKind === 'key_secret_headers' && (
                    <div className="field-row">
                      <input className="input mono" aria-label="Key Header 名称" value={form.authKeyHeaderName} onChange={e => patch({ authKeyHeaderName: e.target.value })} placeholder="X-API-Key" />
                      <input className="input mono" aria-label="Secret Header 名称" value={form.authSecretHeaderName} onChange={e => patch({ authSecretHeaderName: e.target.value })} placeholder="X-API-Secret" />
                    </div>
                  )}
                  {origin.startsWith('https://') && (
                    <div className="field">
                      <span className="field-label">mTLS 客户端证书（可选）</span>
                      <select className="select" aria-label="mTLS 客户端证书" value={form.tlsRefId} onChange={e => patch({ tlsRefId: e.target.value })}>
                        <option value="">不使用 mTLS 客户端证书</option>
                        {Boolean(form.tlsRefId && !vaultTls.some(t => t.id === form.tlsRefId)) && <option value={form.tlsRefId}>{form.tlsRefId}（当前绑定）</option>}
                        {vaultTls.map(t => <option key={t.id} value={t.id}>{t.name} ({t.id}){t.caConfigured ? ' · 含 CA' : ''}</option>)}
                      </select>
                    </div>
                  )}
                  <label className="check-label"><input type="checkbox" checked={form.allowPrivateHost} onChange={e => patch({ allowPrivateHost: e.target.checked })} />允许内网、本机或代理地址</label>
                </>
              )}
            </div>
          </details>
          {existing && isReferenced && <div className="gov-row-sub">被 {refs.map(r => r.name || r.id).join(', ')} 引用，请先解绑后再删除</div>}
          {okMsg && <div className="gov-banner-ok">{okMsg}</div>}
          {errMsg && (
            <div className="banner-err">
              <div>{errMsg}</div>
              {needsPrivateRetry && !form.allowPrivateHost && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => { patch({ allowPrivateHost: true }); void runSaveAndTest(true) }}>允许代理地址并重测</button>}
            </div>
          )}
        </div>
        <div className="modal-foot vault-modal-foot">
          <div>
            {existing && props.onDeleted && (isReferenced ? (
              <button type="button" className="btn btn-ghost btn-xs" aria-label={`删除 ${existing.id}`} disabled title="请先在引用的连接器/MCP 中解绑后再删除"><Trash2 size={12} /> 删除</button>
            ) : confirmDel ? (
              <div className="topbar-group">
                <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={() => void handleDelete()}>确认删除</button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmDel(false)}>取消</button>
              </div>
            ) : <button type="button" className="btn btn-ghost btn-xs" aria-label={`删除 ${existing.id}`} onClick={() => setConfirmDel(true)}><Trash2 size={12} /> 删除</button>)}
          </div>
          <div className="topbar-group">
            <button type="button" className="btn btn-ghost btn-sm" onClick={props.onClose}>取消</button>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void runSaveAndTest()}><PlugZap size={13} /> {busy ? submitBusy : submitIdle}</button>
          </div>
        </div>
      </div>
    </div>
  )
}
