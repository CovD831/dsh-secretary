import { Copy, FileKey, FileText, Globe, KeyRound, Plus, Search, Terminal } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import { apiExt, type ManagedVaultEntryView, type PrivateVaultKind, type PublicPrivateVaultItemView } from '../../lib/api-ext'
import type { ConnectorPreset, PublicConnectorView } from '../../types'
import { ConnectorConnectModal, type ConnectorConnectInitial } from './ConnectorConnectModal'
import { SegmentedControl } from './SegmentedControl'
import { VaultItemModal } from './VaultItemModal'

type VaultFilter = 'all' | 'login' | 'token' | 'ssh_tls' | 'note'
type UnifiedRow = { readonly source: 'private'; readonly item: PublicPrivateVaultItemView } | { readonly source: 'connector'; readonly item: PublicConnectorView }
const DOMAIN_BADGE: Record<ManagedVaultEntryView['domain'], { label: string; cls: string }> = {
  vault: { label: '保险箱', cls: 'pill-sage' }, connector: { label: '连接器', cls: 'pill-slate' },
  provider: { label: '模型接口', cls: 'pill-brass' }, mcp: { label: 'MCP 服务', cls: 'pill-slate' }, system: { label: '系统', cls: '' },
}
const REF_PREFIX = ['vault', '://'].join('')

async function writeClipboard(text: string): Promise<boolean> {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true } } catch { return false }
  return false
}

function connectorSub(c: PublicConnectorView): string {
  const refText = (c.referencedBy?.length ?? 0) > 0 ? `被 ${c.referencedBy!.length} 项引用` : null
  if (c.kind === 'tls') return [c.serviceHint, c.caConfigured ? 'cert + key + CA' : 'cert + key', 'X.509 双向证书', refText].filter(Boolean).join(' · ')
  if (c.kind === 'ssh') return [`${c.sshUser ?? 'root'}@${c.sshHost ?? ''}:${c.sshPort ?? 22}`, c.secretMasked ?? '未设凭据', refText].filter(Boolean).join(' · ')
  return [c.secretMasked ?? '未设凭据', c.envVarName, c.serviceHint, refText].filter(Boolean).join(' · ')
}

export function SettingsVaultPanel(props: { readonly onMessage: (msg: string) => void }) {
  const [presets, setPresets] = useState<ConnectorPreset[]>([])
  const [connItems, setConnItems] = useState<PublicConnectorView[]>([])
  const [privateItems, setPrivateItems] = useState<PublicPrivateVaultItemView[]>([])
  const [overview, setOverview] = useState<ManagedVaultEntryView[]>([])
  const [overviewErr, setOverviewErr] = useState('')
  const [filter, setFilter] = useState<VaultFilter>('all')
  const [query, setQuery] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [connModal, setConnModal] = useState<ConnectorConnectInitial | null>(null)
  const [vaultModal, setVaultModal] = useState<{ kind: PrivateVaultKind; existing?: PublicPrivateVaultItemView } | null>(null)
  const clearTimerRef = useRef<number | null>(null)
  const onMsgRef = useRef(props.onMessage)
  onMsgRef.current = props.onMessage

  const loadOverview = useCallback(async () => {
    try { const res = await apiExt.getVaultOverview(); setOverview(res.entries ?? []); setOverviewErr('') }
    catch (e) { setOverviewErr(e instanceof Error ? e.message : String(e)) }
  }, [])

  useEffect(() => {
    let active = true
    void Promise.all([api.listConnectorPresets(), api.listConnectors(), apiExt.listVaultItems().catch(() => ({ items: [] as PublicPrivateVaultItemView[] }))])
      .then(([p, list, vRes]) => { if (active) { setPresets(p); setConnItems(list); setPrivateItems(vRes.items ?? []) } })
      .catch(e => { if (active) onMsgRef.current(e instanceof Error ? e.message : String(e)) })
    void loadOverview()
    return () => { active = false; if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current) }
  }, [loadOverview])

  const copySecretWithAutoClear = async (value: string, label: string) => {
    const ok = await writeClipboard(value)
    if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current)
    if (ok) {
      clearTimerRef.current = window.setTimeout(() => { void writeClipboard('') }, 30_000)
      props.onMessage(`已复制${label}，30 秒后自动清空剪贴板`)
    } else props.onMessage(`已读取${label}（当前环境不支持自动写入剪贴板）`)
  }

  const handleRevealCopy = async (item: PublicPrivateVaultItemView, field: 'secret' | 'totp') => {
    try {
      const res = await apiExt.revealVaultItem(item.id, field)
      if (field === 'totp') {
        if (!res.totpCode) { props.onMessage('尚未配置两步验证密钥'); return }
        await copySecretWithAutoClear(res.totpCode, `「${item.name}」验证码（剩余 ${res.remainingSec ?? 30}s）`)
      } else {
        if (!res.value) { props.onMessage('未读取到密码内容'); return }
        await copySecretWithAutoClear(res.value, `「${item.name}」密码`)
      }
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const handleCopyRef = async (c: PublicConnectorView) => {
    const ok = await writeClipboard(`${REF_PREFIX}${c.id}`)
    props.onMessage(ok ? `已复制「${c.name}」的安全引用` : '当前环境不支持写入剪贴板')
  }

  const q = query.trim().toLowerCase()
  const rows: UnifiedRow[] = [
    ...privateItems.map(item => ({ source: 'private' as const, item })),
    ...connItems.filter(c => c.kind === 'token' || c.kind === 'tls' || c.kind === 'ssh').map(item => ({ source: 'connector' as const, item })),
  ].filter(r => {
    const kindOk = filter === 'all'
      || (filter === 'login' && r.source === 'private' && r.item.kind === 'login')
      || (filter === 'note' && r.source === 'private' && r.item.kind === 'note')
      || (filter === 'token' && r.source === 'connector' && r.item.kind === 'token')
      || (filter === 'ssh_tls' && r.source === 'connector' && (r.item.kind === 'ssh' || r.item.kind === 'tls'))
    if (!kindOk) return false
    if (!q) return true
    return r.source === 'private'
      ? `${r.item.name} ${r.item.domain ?? ''} ${r.item.username ?? ''}`.toLowerCase().includes(q)
      : `${r.item.name} ${r.item.id} ${r.item.serviceHint ?? ''} ${r.item.sshHost ?? ''} ${r.item.envVarName ?? ''}`.toLowerCase().includes(q)
  })

  const openNew = (kind: 'login' | 'token' | 'ssh' | 'tls' | 'note') => {
    setMenuOpen(false)
    if (kind === 'login' || kind === 'note') setVaultModal({ kind })
    else setConnModal({ mode: 'url', kind })
  }

  return (
    <div className="gov-section" data-setting-id="vault-panel">
      <div className="vault-toolbar">
        <SegmentedControl
          size="xs" ariaLabel="凭据分类" value={filter} onChange={setFilter}
          options={[{ value: 'all', label: '全部' }, { value: 'login', label: '登录' }, { value: 'token', label: 'API 密钥' }, { value: 'ssh_tls', label: 'SSH与证书' }, { value: 'note', label: '安全笔记' }]}
        />
        <div className="vault-search-wrap">
          <Search size={13} className="vault-search-icon" />
          <input className="input vault-search-input" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索密码、域名或密钥…" aria-label="搜索密码、域名或密钥" />
        </div>
        <div className="vault-add-anchor">
          <button type="button" className="btn btn-primary btn-xs" onClick={() => setMenuOpen(v => !v)}><Plus size={12} /> 新建</button>
          {menuOpen && (
            <div className="vault-add-menu" role="menu">
              <button type="button" className="vault-add-item" onClick={() => openNew('login')}><Globe size={13} /> 网站登录</button>
              <button type="button" className="vault-add-item" onClick={() => openNew('token')}><KeyRound size={13} /> API 密钥</button>
              <button type="button" className="vault-add-item" onClick={() => openNew('ssh')}><Terminal size={13} /> SSH 密钥</button>
              <button type="button" className="vault-add-item" onClick={() => openNew('tls')}><FileKey size={13} /> TLS 证书</button>
              <button type="button" className="vault-add-item" onClick={() => openNew('note')}><FileText size={13} /> 安全笔记</button>
            </div>
          )}
        </div>
      </div>
      <div className="gov-list">
        {rows.length === 0 ? (
          <div className="muted">{q ? '没有匹配的凭据条目。' : '保险箱暂无条目。点击右上角「+ 新建」加密保存网站登录、API 密钥、证书或安全笔记。'}</div>
        ) : rows.map(row => {
          if (row.source === 'private') {
            const it = row.item
            const isLogin = it.kind === 'login'
            const sub = isLogin ? ([it.username, it.domain, it.totpConfigured ? '两步验证' : null].filter(Boolean).join(' · ') || '网站登录') : '私人加密笔记'
            return (
              <div key={`p:${it.id}`} className="gov-row vault-row">
                <div className={`vault-icon ${isLogin ? 'is-login' : 'is-note'}`}>{isLogin ? <Globe size={15} /> : <FileText size={15} />}</div>
                <div className="gov-row-main">
                  <span className="gov-row-title"><strong>{it.name}</strong><span className="pill">仅本人</span></span>
                  <span className="gov-row-sub">{sub}</span>
                </div>
                <div className="topbar-group">
                  {isLogin ? (
                    <>
                      <button type="button" className="btn btn-sm" onClick={() => void handleRevealCopy(it, 'secret')}><Copy size={12} /> 复制密码</button>
                      {it.totpConfigured && <button type="button" className="btn btn-ghost btn-xs" onClick={() => void handleRevealCopy(it, 'totp')}>复制验证码</button>}
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => setVaultModal({ kind: 'login', existing: it })}>编辑</button>
                    </>
                  ) : <button type="button" className="btn btn-sm" onClick={() => setVaultModal({ kind: 'note', existing: it })}>查看/编辑</button>}
                </div>
              </div>
            )
          }
          const c = row.item
          const isTls = c.kind === 'tls'
          const isSsh = c.kind === 'ssh'
          return (
            <div key={`c:${c.id}`} className="gov-row vault-row">
              <div className={`vault-icon ${isTls ? 'is-tls' : isSsh ? 'is-ssh' : 'is-token'}`}>{isTls ? <FileKey size={15} /> : isSsh ? <Terminal size={15} /> : <KeyRound size={15} />}</div>
              <div className="gov-row-main">
                <span className="gov-row-title">
                  <strong>{c.name}</strong>
                  <span className={`pill ${isTls ? 'pill-sage' : isSsh ? 'pill-brass' : ''}`}>{isTls ? 'TLS' : isSsh ? 'SSH' : 'API 密钥'}</span>
                  {(c.referencedBy?.length ?? 0) > 0 && <span className="pill pill-slate">被引用</span>}
                </span>
                <span className="gov-row-sub mono">{connectorSub(c)}</span>
              </div>
              <div className="topbar-group">
                <button type="button" className="btn btn-sm" onClick={() => void handleCopyRef(c)}><Copy size={12} /> 复制引用</button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConnModal({ mode: 'edit', existing: c })}>编辑</button>
              </div>
            </div>
          )
        })}
      </div>
      <details className="gov-details" data-testid="vault-managed-overview">
        <summary>全系统托管密钥总览（{overview.length}）</summary>
        <div className="gov-details-body">
          {overviewErr ? <div className="muted">读取托管总览失败：{overviewErr}</div>
            : overview.length === 0 ? <div className="muted">暂无托管凭据记录。</div>
              : (
                <div className="gov-list">
                  {overview.map((entry, idx) => {
                    const badge = DOMAIN_BADGE[entry.domain] ?? DOMAIN_BADGE.system
                    return (
                      <div key={`${entry.domain}:${entry.ownerId}:${entry.slot}:${idx}`} className="gov-row">
                        <div className="gov-row-main">
                          <span className="gov-row-title"><strong>{entry.ownerName}</strong><span className={`pill ${badge.cls}`}>{badge.label}</span></span>
                          <span className="gov-row-sub mono">{entry.ownerId} · {entry.slot}</span>
                        </div>
                        <span className={`pill mono ${entry.configured ? 'pill-sage' : 'pill-brass'}`}>{entry.configured ? entry.masked : '未配置'}</span>
                      </div>
                    )
                  })}
                </div>
              )}
        </div>
      </details>
      {connModal && (
        <ConnectorConnectModal
          initial={connModal} presets={presets} vaultItems={connItems}
          vaultOnly={connModal.kind === 'token' || connModal.kind === 'tls' || connModal.existing?.kind === 'token' || connModal.existing?.kind === 'tls'}
          hideShapeTabs={connModal.mode === 'url'} onClose={() => setConnModal(null)}
          onConnected={(_c, nextItems, testMsg) => { setConnItems(nextItems); setConnModal(null); props.onMessage(testMsg); void loadOverview() }}
          onDeleted={(nextItems, msg) => { setConnItems(nextItems); setConnModal(null); props.onMessage(msg); void loadOverview() }}
        />
      )}
      {vaultModal && (
        <VaultItemModal
          kind={vaultModal.kind} existing={vaultModal.existing} onClose={() => setVaultModal(null)}
          onSaved={(nextItems, msg) => { setPrivateItems(nextItems); setVaultModal(null); props.onMessage(msg); void loadOverview() }}
          onDeleted={(nextItems, msg) => { setPrivateItems(nextItems); setVaultModal(null); props.onMessage(msg); void loadOverview() }}
        />
      )}
    </div>
  )
}
