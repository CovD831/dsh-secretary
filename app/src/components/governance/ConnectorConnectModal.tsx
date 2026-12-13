/** 极简共用连接弹窗：预设 1 格填 Token / URL 2 格建连 / Key+Secret 双凭据 / 折叠高级选项与一键测连通。 */
import { KeyRound, PlugZap, ShieldCheck, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import { extractOrigin, inferConnectorFromUrl } from '../../lib/connector-url'
import type {
  ConnectorAuthKind, ConnectorPreset, ConnectorPresetId, ConnectorPromptMeta,
  PublicConnectorView, UpsertConnectorPayload,
} from '../../types'

export interface ConnectorConnectInitial {
  readonly mode: 'preset' | 'url' | 'edit' | 'prompt'
  readonly preset?: ConnectorPreset
  readonly existing?: PublicConnectorView
  readonly prompt?: ConnectorPromptMeta
}

export function ConnectorConnectModal(props: {
  readonly initial: ConnectorConnectInitial
  readonly presets: readonly ConnectorPreset[]
  readonly onClose: () => void
  readonly onConnected: (connector: PublicConnectorView, items: PublicConnectorView[], testMsg: string) => void
}) {
  const { mode, preset: initPreset, existing, prompt } = props.initial
  const matchedPreset = initPreset ?? props.presets.find(p => p.id === (existing?.preset ?? prompt?.preset))

  const [id, setId] = useState(existing?.id ?? prompt?.id ?? (initPreset?.id === 'custom' ? 'custom-api' : initPreset?.id) ?? '')
  const [name, setName] = useState(existing?.name ?? prompt?.name ?? initPreset?.name ?? '')
  const [preset, setPreset] = useState<ConnectorPresetId>(existing?.preset ?? prompt?.preset ?? initPreset?.id ?? 'custom')
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? prompt?.baseUrl ?? initPreset?.baseUrl ?? '')
  const [authKind, setAuthKind] = useState<ConnectorAuthKind>(existing?.authKind ?? prompt?.authKind ?? initPreset?.authKind ?? 'bearer')
  const [authHeaderName, setAuthHeaderName] = useState(existing?.authHeaderName ?? 'X-API-Key')
  const [authQueryParam, setAuthQueryParam] = useState(existing?.authQueryParam ?? 'token')
  const [authKeyHeaderName, setAuthKeyHeaderName] = useState(existing?.authKeyHeaderName ?? matchedPreset?.authKeyHeaderName ?? 'X-API-Key')
  const [authSecretHeaderName, setAuthSecretHeaderName] = useState(existing?.authSecretHeaderName ?? matchedPreset?.authSecretHeaderName ?? 'X-API-Secret')
  const [probePath, setProbePath] = useState(existing?.probePath ?? initPreset?.probePath ?? '/')
  const [readOnly, setReadOnly] = useState(existing ? existing.readOnly : (prompt?.readOnly ?? true))
  const [allowPrivateHost, setAllowPrivateHost] = useState(existing?.allowPrivateHost ?? prompt?.allowPrivateHost ?? false)
  const [secret, setSecret] = useState('')
  const [secondarySecret, setSecondarySecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [okMsg, setOkMsg] = useState('')
  const [errMsg, setErrMsg] = useState('')
  const [needsPrivateRetry, setNeedsPrivateRetry] = useState(false)

  const isDual = authKind === 'key_secret_headers' || authKind === 'basic'
  const origin = extractOrigin(baseUrl)
  const hintPerm = prompt?.permissionsHint ?? matchedPreset?.permissionsHint ?? matchedPreset?.docsHint
  const hintToken = prompt?.tokenHint ?? matchedPreset?.tokenHint
  const isUrlMode = mode === 'url' || (mode !== 'edit' && preset === 'custom' && !prompt)

  const handleUrlChange = (val: string) => {
    setBaseUrl(val)
    if (mode === 'edit') return
    const inferred = inferConnectorFromUrl(val)
    if (!inferred) return
    setId(inferred.id)
    setName(inferred.name)
    setPreset(inferred.preset)
    setProbePath(inferred.probePath)
    setAllowPrivateHost(inferred.allowPrivateHost)
  }

  const runSaveAndTest = async (overridePrivate?: boolean) => {
    const cleanId = id.trim().toLowerCase()
    if (!cleanId) { setErrMsg('请先填写连接器 ID 或有效 Base URL'); return }
    if (!origin) { setErrMsg('请输入合法的 http(s):// Base URL'); return }
    setBusy(true); setErrMsg(''); setOkMsg(''); setNeedsPrivateRetry(false)
    const nextPrivate = overridePrivate ?? allowPrivateHost
    try {
      const payload: UpsertConnectorPayload = {
        name: name.trim() || cleanId, preset, baseUrl: baseUrl.trim(), authKind,
        ...(authKind === 'header' ? { authHeaderName: authHeaderName.trim() || 'X-API-Key' } : {}),
        ...(authKind === 'query' ? { authQueryParam: authQueryParam.trim() || 'token' } : {}),
        ...(authKind === 'key_secret_headers' ? { authKeyHeaderName: authKeyHeaderName.trim() || 'X-API-Key', authSecretHeaderName: authSecretHeaderName.trim() || 'X-API-Secret' } : {}),
        probePath: probePath.trim() || '/', allowPrivateHost: nextPrivate, readOnly,
        ...(secret.trim() ? { secret: secret.trim() } : {}),
        ...(isDual && secondarySecret.trim() ? { secondarySecret: secondarySecret.trim() } : {}),
      }
      const saved = await api.saveConnector(cleanId, payload)
      const test = await api.testConnector(cleanId)
      if (test.ok) {
        const msg = `已连接「${saved.connector.name}」：HTTP ${test.status ?? 200}（${test.latencyMs}ms）`
        setOkMsg(msg); props.onConnected(saved.connector, saved.items, msg)
      } else {
        const reason = test.error ?? `HTTP ${test.status ?? '?'}`
        setErrMsg(`已保存但连通测试失败：${reason}（${test.latencyMs}ms）`)
        if (/198\.1[89]\.|私网/.test(reason)) setNeedsPrivateRetry(true)
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setErrMsg(msg); if (/198\.1[89]\.|私网/.test(msg)) setNeedsPrivateRetry(true)
    } finally { setBusy(false) }
  }

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card conn-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="连接外部服务">
        <div className="modal-head">
          <span className="topbar-group">
            <KeyRound size={15} />
            <strong>{existing ? `编辑连接器 · ${existing.name}` : (name || '通过 URL 快速连接')}</strong>
          </span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose} aria-label="关闭"><X size={15} /></button>
        </div>

        <div className="modal-body">
          {origin && (
            <div className="conn-origin-bar">
              <ShieldCheck size={14} />
              <span>凭据将加密存本地，仅发往 <code className="mono">{origin}</code></span>
            </div>
          )}

          {isUrlMode && (
            <div className="field">
              <span className="field-label">API Base URL</span>
              <input className="input mono" aria-label="API Base URL" value={baseUrl} onChange={e => handleUrlChange(e.target.value)} placeholder="https://api.example.com 或 https://127.0.0.1:8080" autoFocus />
            </div>
          )}

          {(isUrlMode || mode === 'edit') && (
            <div className="conn-mode-pills">
              <button type="button" className={`btn btn-xs${!isDual && authKind !== 'none' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setAuthKind('bearer')}>单 Token</button>
              <button type="button" className={`btn btn-xs${isDual ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setAuthKind('key_secret_headers')}>双凭据 Key + Secret</button>
            </div>
          )}

          {isDual ? (
            <>
              <div className="field">
                <span className="field-label">{authKind === 'basic' ? 'Key / 用户名' : 'Key / Access ID'}</span>
                <input className="input mono" type="password" aria-label="Key 凭据" value={secondarySecret} onChange={e => setSecondarySecret(e.target.value)} placeholder={existing?.secondaryConfigured ? `留空保持已加密 Key（${existing.secondaryMasked}）` : '粘贴 Key / Access ID'} autoFocus={!isUrlMode} />
              </div>
              <div className="field">
                <span className="field-label">{authKind === 'basic' ? 'Secret / 密码' : 'Secret / Private Key'}</span>
                <input className="input mono" type="password" aria-label="Secret 凭据" value={secret} onChange={e => setSecret(e.target.value)} placeholder={existing?.secretConfigured ? `留空保持已加密 Secret（${existing.secretMasked}）` : '粘贴 Secret 凭据'} />
              </div>
            </>
          ) : authKind !== 'none' ? (
            <div className="field">
              <span className="field-label">API Token / PAT</span>
              <input className="input mono" type="password" aria-label="API Token" value={secret} onChange={e => setSecret(e.target.value)} placeholder={existing?.secretConfigured ? `留空保持已加密凭据（${existing.secretMasked}）` : (hintToken ?? '粘贴凭据（仅本地 AES-256-GCM 加密落盘）')} autoFocus={!isUrlMode} />
            </div>
          ) : null}

          {(hintPerm || prompt?.reason) && (
            <div className="muted">{prompt?.reason ? `${prompt.reason} · ` : ''}{hintPerm}</div>
          )}

          <label className="check-label">
            <input type="checkbox" checked={readOnly} onChange={e => setReadOnly(e.target.checked)} />
            仅限只读（禁 POST / PUT / DELETE，写操作受审批拦截）
          </label>

          <details className="gov-details">
            <summary>高级选项（ID、探测路径、鉴权协议、内网开关）</summary>
            <div className="gov-details-body">
              <div className="field-row">
                <input className="input mono" aria-label="连接器 ID" value={id} onChange={e => setId(e.target.value)} placeholder="连接器 ID（如 github）" disabled={Boolean(existing)} />
                <input className="input" aria-label="显示名称" value={name} onChange={e => setName(e.target.value)} placeholder="显示名称" />
              </div>
              <div className="field-row">
                <input className="input mono" aria-label="Base URL" value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://..." disabled={mode === 'prompt' && preset !== 'custom'} />
                <input className="input mono" aria-label="探测路径" value={probePath} onChange={e => setProbePath(e.target.value)} placeholder="/user 或 /health" />
              </div>
              <div className="field-row">
                <select className="select" aria-label="精细鉴权方式" value={authKind} onChange={e => setAuthKind(e.target.value as ConnectorAuthKind)}>
                  <option value="bearer">Bearer Token</option>
                  <option value="header">自定义 Header</option>
                  <option value="query">URL Query 参数</option>
                  <option value="basic">HTTP Basic (Key + Secret)</option>
                  <option value="key_secret_headers">双 Header (Key + Secret)</option>
                  <option value="none">无鉴权</option>
                </select>
                {authKind === 'header' && <input className="input mono" aria-label="Header 名称" value={authHeaderName} onChange={e => setAuthHeaderName(e.target.value)} placeholder="X-API-Key" />}
                {authKind === 'query' && <input className="input mono" aria-label="Query 参数名" value={authQueryParam} onChange={e => setAuthQueryParam(e.target.value)} placeholder="token" />}
              </div>
              {authKind === 'key_secret_headers' && (
                <div className="field-row">
                  <input className="input mono" aria-label="Key Header 名称" value={authKeyHeaderName} onChange={e => setAuthKeyHeaderName(e.target.value)} placeholder="X-API-Key" />
                  <input className="input mono" aria-label="Secret Header 名称" value={authSecretHeaderName} onChange={e => setAuthSecretHeaderName(e.target.value)} placeholder="X-API-Secret" />
                </div>
              )}
              <label className="check-label">
                <input type="checkbox" checked={allowPrivateHost} onChange={e => setAllowPrivateHost(e.target.checked)} />
                允许内网 / 本机 / 代理 IP（allowPrivateHost）
              </label>
            </div>
          </details>

          {okMsg && <div className="gov-banner-ok">{okMsg}</div>}
          {errMsg && (
            <div className="banner-err">
              <div>{errMsg}</div>
              {needsPrivateRetry && !allowPrivateHost && (
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => { setAllowPrivateHost(true); void runSaveAndTest(true) }}>
                  勾选允许代理/内网 IP 并重测
                </button>
              )}
            </div>
          )}
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-ghost btn-sm" onClick={props.onClose}>取消</button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void runSaveAndTest()}>
            <PlugZap size={13} /> {busy ? '连接测试中…' : '保存并测连通'}
          </button>
        </div>
      </div>
    </div>
  )
}
