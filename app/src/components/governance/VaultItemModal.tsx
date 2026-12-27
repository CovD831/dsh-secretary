import { Eye, EyeOff, FileText, Globe, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { apiExt, type PrivateVaultKind, type PublicPrivateVaultItemView, type VaultUriMatchRule } from '../../lib/api-ext'
import { bindEscapeCapture } from '../../lib/gov-deep-link'

function extractDomain(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    return new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).hostname.replace(/^www\./i, '')
  } catch { return '' }
}

function makeSlug(kind: PrivateVaultKind, name: string, domain: string): string {
  const base = (domain || name).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 20).replace(/[-_]+$/g, '')
  const suffix = Math.random().toString(36).slice(2, 6).padEnd(4, 'x')
  const raw = base ? `${kind}-${base}-${suffix}` : `${kind}-${Date.now().toString(36).slice(-8)}-${suffix}`
  return raw.slice(0, 32).replace(/[-_]+$/g, '')
}

export function VaultItemModal(props: {
  readonly kind: PrivateVaultKind
  readonly existing?: PublicPrivateVaultItemView
  readonly onClose: () => void
  readonly onSaved: (items: PublicPrivateVaultItemView[], msg: string) => void
  readonly onDeleted?: (items: PublicPrivateVaultItemView[], msg: string) => void
}) {
  const { existing } = props
  const kind = existing?.kind ?? props.kind
  const [name, setName] = useState(existing?.name ?? '')
  const [url, setUrl] = useState(existing?.url ?? '')
  const [username, setUsername] = useState(existing?.username ?? '')
  const [secret, setSecret] = useState('')
  const [totpSecret, setTotpSecret] = useState('')
  const [clearTotp, setClearTotp] = useState(false)
  const [matchRule, setMatchRule] = useState<VaultUriMatchRule>(existing?.matchRule ?? 'base_domain')
  const [notes, setNotes] = useState('')
  const [clearNotes, setClearNotes] = useState(false)
  const [notesTouched, setNotesTouched] = useState(false)
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null)
  const [revealedNotes, setRevealedNotes] = useState<string | null>(null)
  const [showPass, setShowPass] = useState(false)
  const [confirmDel, setConfirmDel] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errMsg, setErrMsg] = useState('')

  useEffect(() => bindEscapeCapture(props.onClose), [props.onClose])

  const handleUrlChange = (val: string) => {
    setUrl(val)
    if (!existing && !name.trim()) {
      const domain = extractDomain(val)
      if (domain) setName(domain)
    }
  }

  const handleReveal = async (field: 'secret' | 'notes') => {
    if (!existing) return
    setErrMsg('')
    try {
      const res = await apiExt.revealVaultItem(existing.id, field)
      if (field === 'secret') { setRevealedSecret(res.value ?? ''); setShowPass(true) }
      else { const val = res.value ?? ''; setRevealedNotes(val); setNotes(val); setClearNotes(false) }
    } catch (e) { setErrMsg(e instanceof Error ? e.message : String(e)) }
  }

  const handleSubmit = async () => {
    const cleanName = name.trim() || (kind === 'login' ? extractDomain(url) : '')
    if (!cleanName) { setErrMsg(kind === 'login' ? '请填写网址或名称' : '请填写笔记标题'); return }
    if (!existing && !secret.trim()) { setErrMsg(kind === 'login' ? '请填写登录密码' : '请填写笔记正文'); return }
    const id = existing?.id ?? makeSlug(kind, cleanName, extractDomain(url))
    setBusy(true); setErrMsg('')
    try {
      const payload = {
        kind, name: cleanName,
        ...(kind === 'login' ? {
          ...(url.trim() ? { url: url.trim() } : {}), matchRule,
          ...(username.trim() ? { username: username.trim() } : {}),
          ...(totpSecret.trim() ? { totpSecret: totpSecret.trim() } : {}),
          ...(clearTotp ? { clearTotp: true } : {}),
          ...(clearNotes ? { clearNotes: true } : (notes.trim() ? { notes: notes.trim() } : {})),
        } : {}),
        ...(secret.trim() ? { secret: secret.trim() } : {}),
      }
      const res = await apiExt.saveVaultItem(id, payload)
      props.onSaved(res.items, `已加密保存「${res.item.name}」`)
    } catch (e) { setErrMsg(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const handleDelete = async () => {
    if (!existing || !props.onDeleted) return
    setBusy(true); setErrMsg('')
    try {
      const res = await apiExt.deleteVaultItem(existing.id)
      props.onDeleted(res.items, `已删除「${existing.name}」`)
    } catch (e) { setErrMsg(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const title = existing
    ? (kind === 'login' ? `编辑登录 · ${existing.name}` : `查看 / 编辑笔记 · ${existing.name}`)
    : (kind === 'login' ? '新建网站登录' : '新建安全笔记')

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card conn-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <span className="topbar-group">{kind === 'login' ? <Globe size={15} /> : <FileText size={15} />}<strong>{title}</strong></span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose} aria-label="关闭"><X size={15} /></button>
        </div>
        <div className="modal-body">
          {kind === 'login' ? (
            <>
              <div className="field">
                <span className="field-label">网址</span>
                <input className="input mono" aria-label="网址" value={url} onChange={e => handleUrlChange(e.target.value)} placeholder="https://github.com" autoFocus={!existing} />
              </div>
              <div className="field">
                <span className="field-label">账号 / 用户名</span>
                <input className="input" aria-label="账号 / 用户名" value={username} onChange={e => setUsername(e.target.value)} placeholder="name@example.com" />
              </div>
              <div className="field">
                <div className="conn-field-head">
                  <span className="field-label">密码</span>
                  {existing?.secretConfigured && (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => revealedSecret === null ? void handleReveal('secret') : setShowPass(v => !v)}>
                      {showPass ? <EyeOff size={12} /> : <Eye size={12} />} {showPass ? '隐藏' : '显示'}
                    </button>
                  )}
                </div>
                <input
                  className="input mono" type={showPass ? 'text' : 'password'} aria-label="密码"
                  value={secret || (showPass && revealedSecret !== null ? revealedSecret : '')}
                  onChange={e => { setSecret(e.target.value); setRevealedSecret(null) }}
                  placeholder={existing?.secretConfigured ? '留空保持当前加密密码' : '输入登录密码（仅本人可见）'}
                />
              </div>
              <details className="gov-details">
                <summary>更多选项</summary>
                <div className="gov-details-body">
                  <div className="field">
                    <span className="field-label">显示名称</span>
                    <input className="input" aria-label="显示名称" value={name} onChange={e => setName(e.target.value)} placeholder="默认自动提取域名" />
                  </div>
                  <div className="field">
                    <span className="field-label">两步验证密钥</span>
                    <input className="input mono" type="password" aria-label="两步验证密钥" value={totpSecret} onChange={e => { setTotpSecret(e.target.value); setClearTotp(false) }} placeholder={existing?.totpConfigured ? '已配置，留空保持不变' : 'Base32 密钥或 otpauth 链接'} />
                    {existing?.totpConfigured && (
                      <label className="check-label"><input type="checkbox" checked={clearTotp} onChange={e => setClearTotp(e.target.checked)} />清除两步验证密钥</label>
                    )}
                  </div>
                  <div className="field">
                    <span className="field-label">域名匹配规则</span>
                    <select className="select" aria-label="域名匹配规则" value={matchRule} onChange={e => setMatchRule(e.target.value as VaultUriMatchRule)}>
                      <option value="base_domain">主域名匹配</option><option value="host">精确主机名</option>
                      <option value="exact">完整网址一致</option><option value="never">从不自动匹配</option>
                    </select>
                  </div>
                  <div className="field">
                    <div className="conn-field-head">
                      <span className="field-label">加密备注</span>
                      {existing?.notesConfigured && <button type="button" className="btn btn-ghost btn-xs" onClick={() => void handleReveal('notes')}>显示内容</button>}
                    </div>
                    <textarea
                      className="input gov-textarea"
                      rows={3}
                      aria-label="加密备注"
                      value={notesTouched || revealedNotes !== null ? notes : ''}
                      onChange={e => {
                        const v = e.target.value
                        setNotes(v)
                        setNotesTouched(true)
                        setClearNotes(Boolean(existing?.notesConfigured) && !v.trim())
                      }}
                      placeholder={existing?.notesConfigured ? '留空保持当前备注' : '可选恢复码或安全备注'}
                    />
                    {existing?.notesConfigured && (
                      <label className="check-label">
                        <input
                          type="checkbox"
                          checked={clearNotes}
                          onChange={e => {
                            setClearNotes(e.target.checked)
                            if (e.target.checked) { setNotes(''); setNotesTouched(true) }
                          }}
                        />
                        清除加密备注
                      </label>
                    )}
                  </div>
                </div>
              </details>
            </>
          ) : (
            <>
              <div className="field">
                <span className="field-label">标题</span>
                <input className="input" aria-label="标题" value={name} onChange={e => setName(e.target.value)} placeholder="例如：银行恢复码" autoFocus={!existing} />
              </div>
              <div className="field">
                <div className="conn-field-head">
                  <span className="field-label">加密笔记正文</span>
                  {existing?.secretConfigured && (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => revealedSecret === null ? void handleReveal('secret') : setRevealedSecret(null)}>
                      {revealedSecret === null ? '显示内容' : '隐藏内容'}
                    </button>
                  )}
                </div>
                <textarea className="input mono gov-textarea" rows={6} aria-label="加密笔记正文" value={secret || (revealedSecret ?? '')} onChange={e => { setSecret(e.target.value); setRevealedSecret(null) }} placeholder={existing?.secretConfigured ? '点击右上角“显示内容”解密查看，或直接输入新内容覆盖' : '输入需本地加密保存的内容（仅本人可见）'} />
              </div>
            </>
          )}
          {errMsg && <div className="banner-err">{errMsg}</div>}
        </div>
        <div className="modal-foot vault-modal-foot">
          <div>
            {existing && props.onDeleted && (confirmDel ? (
              <div className="topbar-group">
                <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={() => void handleDelete()}>确认删除</button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmDel(false)}>取消</button>
              </div>
            ) : <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmDel(true)}><Trash2 size={12} /> 删除</button>)}
          </div>
          <div className="topbar-group">
            <button type="button" className="btn btn-ghost btn-sm" onClick={props.onClose}>取消</button>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void handleSubmit()}>{busy ? '保存中…' : '加密保存'}</button>
          </div>
        </div>
      </div>
    </div>
  )
}
