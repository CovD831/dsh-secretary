/** 多形态安全卡（API 接口 / SSH 密钥 / 网站 Token·JSON / TLS 证书对）表单字段与本地文件读取器。 */
import { FolderOpen } from 'lucide-react'
import type { ChangeEvent } from 'react'
import type { ConnectorFormState } from '../../lib/connector-form'
import type { PublicConnectorView } from '../../types'

function LocalFileButton(props: {
  readonly label: string
  readonly accept?: string
  readonly onText: (text: string, fileName: string) => void
  readonly onError: (msg: string) => void
}) {
  const handleFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (file.size > 512 * 1024) { props.onError('文件过大（上限 512KB）'); return }
    const reader = new FileReader()
    reader.onload = () => props.onText(typeof reader.result === 'string' ? reader.result : '', file.name)
    reader.onerror = () => props.onError(`读取本地文件失败：${file.name}`)
    reader.readAsText(file)
  }
  return (
    <label className="btn btn-xs btn-ghost conn-file-btn">
      <FolderOpen size={12} /> {props.label}
      <input type="file" accept={props.accept} className="sr-only-input" onChange={handleFile} />
    </label>
  )
}

function TextField(props: {
  readonly label: string; readonly ariaLabel: string; readonly value: string
  readonly onChange: (v: string) => void; readonly placeholder?: string
  readonly mono?: boolean; readonly type?: string; readonly autoFocus?: boolean
}) {
  return (
    <div className="field">
      <span className="field-label">{props.label}</span>
      <input
        className={`input${props.mono ? ' mono' : ''}`} type={props.type} aria-label={props.ariaLabel}
        value={props.value} onChange={e => props.onChange(e.target.value)}
        placeholder={props.placeholder} autoFocus={props.autoFocus}
      />
    </div>
  )
}

function SecretSourcePicker(props: {
  readonly form: ConnectorFormState
  readonly vaultTokens: readonly PublicConnectorView[]
  readonly onPatch: (patch: Partial<ConnectorFormState>) => void
}) {
  const { form, vaultTokens, onPatch } = props
  const hasOrphanRef = Boolean(form.secretRefId && !vaultTokens.some(t => t.id === form.secretRefId))
  return (
    <>
      <div className="conn-mode-pills">
        <button type="button" className={`btn btn-xs${form.secretMode === 'direct' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => onPatch({ secretMode: 'direct' })}>直接填入新凭据</button>
        <button type="button" className={`btn btn-xs${form.secretMode === 'ref' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => onPatch({ secretMode: 'ref', secretRefId: form.secretRefId || vaultTokens[0]?.id || '' })}>复用安全存储凭据</button>
      </div>
      {form.secretMode === 'ref' && (
        <div className="field">
          <span className="field-label">引用已存 Token 凭据</span>
          <select className="select" aria-label="复用安全存储凭据" value={form.secretRefId} onChange={e => onPatch({ secretRefId: e.target.value })}>
            <option value="">请选择安全存储凭据…</option>
            {hasOrphanRef && <option value={form.secretRefId}>{form.secretRefId}（当前绑定）</option>}
            {vaultTokens.map(t => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.id}){t.secretMasked ? ` · ${t.secretMasked}` : ''}{t.envVarName ? ` · ${t.envVarName}` : ''}
              </option>
            ))}
          </select>
          {vaultTokens.length === 0 && (
            <span className="muted">安全存储中暂无可用 Token 凭据，请先在「安全存储」存入或切回直接填入。</span>
          )}
        </div>
      )}
    </>
  )
}

export function ConnectorShapeFields(props: {
  readonly form: ConnectorFormState
  readonly mode: 'preset' | 'url' | 'edit' | 'prompt'
  readonly existing?: PublicConnectorView
  readonly vaultTokens?: readonly PublicConnectorView[]
  readonly hintToken?: string
  readonly isUrlMode: boolean
  readonly onPatch: (patch: Partial<ConnectorFormState>) => void
  readonly onUrlChange: (val: string) => void
  readonly onIdentityChange: (patch: Partial<ConnectorFormState>) => void
  readonly onFileError: (msg: string) => void
}) {
  const { form, mode, existing, hintToken, isUrlMode, onPatch, onIdentityChange, onFileError } = props
  const vaultTokens = props.vaultTokens ?? []
  const isDual = form.authKind === 'key_secret_headers' || form.authKind === 'basic'
  const stripExt = (n: string) => n.replace(/\.(pem|key|crt|cer|json|txt|env|ppk)$/i, '')

  if (form.kind === 'ssh') {
    return (
      <>
        <TextField label="显示名称" ariaLabel="显示名称" value={form.name} onChange={v => onIdentityChange({ name: v })} placeholder="例如：香港服务器 hknew" autoFocus={!existing} />
        <div className="conn-ssh-grid">
          <TextField label="主机 IP / 域名" ariaLabel="SSH 主机" value={form.sshHost} onChange={v => onIdentityChange({ sshHost: v })} placeholder="43.248.10.39" mono />
          <TextField label="端口" ariaLabel="SSH 端口" value={form.sshPort} onChange={v => onPatch({ sshPort: v })} placeholder="22" mono />
          <TextField label="用户名" ariaLabel="SSH 用户名" value={form.sshUser} onChange={v => onPatch({ sshUser: v })} placeholder="root" mono />
        </div>
        <SecretSourcePicker form={form} vaultTokens={vaultTokens} onPatch={onPatch} />
        {form.secretMode === 'direct' && (
          <>
            <div className="conn-mode-pills">
              <button type="button" className={`btn btn-xs${form.sshAuthType === 'private_key' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => onPatch({ sshAuthType: 'private_key' })}>私钥 PEM</button>
              <button type="button" className={`btn btn-xs${form.sshAuthType === 'password' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => onPatch({ sshAuthType: 'password' })}>密码</button>
            </div>
            {form.sshAuthType === 'private_key' ? (
              <>
                <div className="field">
                  <div className="conn-field-head">
                    <span className="field-label">SSH 私钥 PEM</span>
                    <LocalFileButton
                      label="从本地读取私钥文件" onError={onFileError}
                      onText={(text, fn) => onIdentityChange({ secret: text.trim(), ...(!form.name.trim() ? { name: stripExt(fn) } : {}) })}
                    />
                  </div>
                  <textarea
                    className="input mono gov-textarea" rows={5} aria-label="SSH 私钥 PEM"
                    value={form.secret} onChange={e => onPatch({ secret: e.target.value })}
                    placeholder={existing?.secretConfigured ? `留空保持已加密私钥（${existing.secretMasked}）` : '-----BEGIN OPENSSH PRIVATE KEY-----'}
                  />
                </div>
                <TextField label="私钥口令 Passphrase（可选）" ariaLabel="私钥口令" type="password" value={form.secondarySecret} onChange={v => onPatch({ secondarySecret: v })} placeholder={existing?.secondaryConfigured ? '留空保持已加密口令' : '无口令可留空'} mono />
              </>
            ) : (
              <TextField label="SSH 登录密码" ariaLabel="SSH 密码" type="password" value={form.secret} onChange={v => onPatch({ secret: v })} placeholder={existing?.secretConfigured ? `留空保持已加密密码（${existing.secretMasked}）` : '粘贴 SSH 登录密码'} mono />
            )}
          </>
        )}
        <TextField label="跳板机 ProxyJump（可选）" ariaLabel="跳板机 ProxyJump" value={form.sshProxyJump} onChange={v => onPatch({ sshProxyJump: v })} placeholder="jump@bastion:22（可选）" mono />
      </>
    )
  }

  if (form.kind === 'token') {
    return (
      <>
        <TextField label="凭据名称" ariaLabel="凭据名称" value={form.name} onChange={v => onIdentityChange({ name: v })} placeholder="例如：OpenRouter API Key / Kaggle 凭据" autoFocus={!existing} />
        <div className="field-row">
          <TextField label="归属网站或用途备注（可选）" ariaLabel="归属网站或用途备注" value={form.serviceHint} onChange={v => onPatch({ serviceHint: v })} placeholder="openrouter.ai / kaggle.com" />
          <TextField label="注入环境变量名（可选）" ariaLabel="注入环境变量名" value={form.envVarName} onChange={v => onPatch({ envVarName: v })} placeholder="OPENROUTER_API_KEY" mono />
        </div>
        <div className="conn-mode-pills">
          <button type="button" className={`btn btn-xs${form.tokenFormat === 'token' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => onPatch({ tokenFormat: 'token' })}>单行 API Token</button>
          <button type="button" className={`btn btn-xs${form.tokenFormat === 'json' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => onPatch({ tokenFormat: 'json' })}>JSON 凭据文件</button>
        </div>
        <div className="field">
          <div className="conn-field-head">
            <span className="field-label">{form.tokenFormat === 'json' ? 'JSON 凭据内容' : 'API Token 内容'}</span>
            <LocalFileButton
              label="📂 从本地文件导入 (.key / .json / .txt)" accept=".key,.json,.txt,.env,.pem,application/json,text/plain" onError={onFileError}
              onText={(text, fn) => {
                const trimmed = text.trim()
                const looksJson = fn.toLowerCase().endsWith('.json') || (trimmed.startsWith('{') && trimmed.endsWith('}'))
                onIdentityChange({ secret: trimmed, ...(looksJson ? { tokenFormat: 'json' } : {}), ...(!form.name.trim() ? { name: stripExt(fn) } : {}) })
              }}
            />
          </div>
          {form.tokenFormat === 'json' ? (
            <textarea
              className="input mono gov-textarea" rows={5} aria-label="JSON 凭据内容" value={form.secret} onChange={e => onPatch({ secret: e.target.value })}
              placeholder={existing?.secretConfigured ? `留空保持已加密 JSON（${existing.secretMasked}）` : '{"username":"...","key":"..."}'}
            />
          ) : (
            <input
              className="input mono" type="password" aria-label="Token 凭据内容" value={form.secret} onChange={e => onPatch({ secret: e.target.value })}
              placeholder={existing?.secretConfigured ? `留空保持已加密凭据（${existing.secretMasked}）` : (hintToken ?? '粘贴 Token（仅本地 AES-256-GCM 加密）')}
            />
          )}
        </div>
      </>
    )
  }

  if (form.kind === 'tls') {
    return (
      <>
        <div className="field-row">
          <TextField label="证书名称" ariaLabel="证书名称" value={form.name} onChange={v => onIdentityChange({ name: v })} placeholder="例如：CF Origin 美站证书" autoFocus={!existing} />
          <TextField label="域名 / 用途备注（可选）" ariaLabel="域名或用途备注" value={form.serviceHint} onChange={v => onPatch({ serviceHint: v })} placeholder="*.example.com" />
        </div>
        <div className="field">
          <div className="conn-field-head">
            <span className="field-label">证书公钥 PEM (cert.pem)</span>
            <LocalFileButton label="📂 读取 cert.pem" accept=".pem,.crt,.cer,.txt" onError={onFileError} onText={(text, fn) => onIdentityChange({ secondarySecret: text.trim(), ...(!form.name.trim() ? { name: stripExt(fn) } : {}) })} />
          </div>
          <textarea className="input mono gov-textarea" rows={4} aria-label="证书公钥 PEM" value={form.secondarySecret} onChange={e => onPatch({ secondarySecret: e.target.value })} placeholder={existing?.secondaryConfigured ? `留空保持已加密公钥证书（${existing.secondaryMasked}）` : '-----BEGIN CERTIFICATE-----'} />
        </div>
        <div className="field">
          <div className="conn-field-head">
            <span className="field-label">证书私钥 PEM (key.pem)</span>
            <LocalFileButton label="读取 key.pem" accept=".pem,.key,.txt" onError={onFileError} onText={(text, fn) => onIdentityChange({ secret: text.trim(), ...(!form.name.trim() ? { name: stripExt(fn) } : {}) })} />
          </div>
          <textarea className="input mono gov-textarea" rows={4} aria-label="证书私钥 PEM" value={form.secret} onChange={e => onPatch({ secret: e.target.value })} placeholder={existing?.secretConfigured ? `留空保持已加密私钥（${existing.secretMasked}）` : '-----BEGIN PRIVATE KEY-----'} />
        </div>
        <div className="field">
          <div className="conn-field-head">
            <span className="field-label">CA 根证书 PEM (ca.pem，可选)</span>
            <LocalFileButton label="读取 ca.pem" accept=".pem,.crt,.cer,.txt" onError={onFileError} onText={text => onPatch({ caSecret: text.trim(), clearCaSecret: false })} />
          </div>
          <textarea className="input mono gov-textarea" rows={3} aria-label="CA 根证书 PEM" value={form.caSecret} onChange={e => onPatch({ caSecret: e.target.value, clearCaSecret: false })} placeholder={existing?.caConfigured ? `留空保持已加密 CA 根证书（${existing.caMasked ?? '已配置'}）` : '-----BEGIN CERTIFICATE-----（自签名服务端时填写）'} />
          {existing?.caConfigured && (
            <label className="check-label">
              <input type="checkbox" checked={form.clearCaSecret} onChange={e => onPatch({ clearCaSecret: e.target.checked, ...(e.target.checked ? { caSecret: '' } : {}) })} />
              清除已保存的 CA 根证书
            </label>
          )}
        </div>
      </>
    )
  }

  return (
    <>
      {isUrlMode && <TextField label="API Base URL" ariaLabel="API Base URL" value={form.baseUrl} onChange={props.onUrlChange} placeholder="https://api.example.com 或 https://127.0.0.1:8080" mono autoFocus />}
      {form.authKind !== 'none' && <SecretSourcePicker form={form} vaultTokens={vaultTokens} onPatch={onPatch} />}
      {form.authKind !== 'none' && form.secretMode === 'direct' && (
        <>
          {(isUrlMode || mode === 'edit') && (
            <div className="conn-mode-pills">
              <button type="button" className={`btn btn-xs${!isDual ? ' btn-primary' : ' btn-ghost'}`} onClick={() => onPatch({ authKind: 'bearer' })}>单 Token</button>
              <button type="button" className={`btn btn-xs${isDual ? ' btn-primary' : ' btn-ghost'}`} onClick={() => onPatch({ authKind: 'key_secret_headers' })}>双凭据 Key + Secret</button>
            </div>
          )}
          {isDual ? (
            <>
              <TextField label={form.authKind === 'basic' ? 'Key / 用户名' : 'Key / Access ID'} ariaLabel="Key 凭据" type="password" value={form.secondarySecret} onChange={v => onPatch({ secondarySecret: v })} placeholder={existing?.secondaryConfigured ? `留空保持已加密 Key（${existing.secondaryMasked}）` : '粘贴 Key / Access ID'} mono autoFocus={!isUrlMode} />
              <TextField label={form.authKind === 'basic' ? 'Secret / 密码' : 'Secret / Private Key'} ariaLabel="Secret 凭据" type="password" value={form.secret} onChange={v => onPatch({ secret: v })} placeholder={existing?.secretConfigured ? `留空保持已加密 Secret（${existing.secretMasked}）` : '粘贴 Secret 凭据'} mono />
            </>
          ) : (
            <TextField label="API Token / PAT" ariaLabel="API Token" type="password" value={form.secret} onChange={v => onPatch({ secret: v })} placeholder={existing?.secretConfigured ? `留空保持已加密凭据（${existing.secretMasked}）` : (hintToken ?? '粘贴凭据（仅本地 AES-256-GCM 加密落盘）')} mono autoFocus={!isUrlMode} />
          )}
        </>
      )}
    </>
  )
}
