/** 持久运营账号工位管理面板：对齐 ConnectorsTab/VaultItemModal 扁平 .gov-list 与渐进式披露弹窗。 */
import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, ExternalLink, Globe, Plus, QrCode, Trash2, X } from 'lucide-react'
import {
  egoAccountsApi,
  type EgoAccountPlatform,
  type EgoAccountPresetView,
  type EgoAccountView,
} from '../../lib/api-ego-accounts'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const PLAT_OPTIONS: readonly SegmentedOption<EgoAccountPlatform>[] = [
  { value: 'xiaohongshu', label: '小红书' },
  { value: 'douyin', label: '抖音' },
  { value: 'goofish', label: '闲鱼' },
  { value: 'muse', label: 'Muse 云端' },
  { value: 'custom', label: '自定义' },
]

const PLAT_LABELS: Record<EgoAccountPlatform, string> = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  goofish: '闲鱼',
  muse: 'Muse 云端',
  custom: '自定义站点',
}

const DEFAULT_URLS: Record<EgoAccountPlatform, string> = {
  xiaohongshu: 'https://creator.xiaohongshu.com/publish/publish',
  douyin: 'https://creator.douyin.com/creator-micro/content/upload',
  goofish: 'https://www.goofish.com/',
  muse: 'https://muse.app/',
  custom: 'https://',
}

function healthMeta(health: EgoAccountView['health']): { readonly cls: string; readonly label: string } {
  if (health === 'ready') return { cls: 'pill-sage', label: '登录态就绪' }
  if (health === 'cooldown') return { cls: 'pill-rust', label: '频控冷却' }
  return { cls: 'pill-brass', label: '待扫码登录' }
}

function makeAccountSlug(plat: EgoAccountPlatform, name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 16)
  return base ? `${plat}-${base}` : `${plat}-${Math.random().toString(36).slice(2, 6)}`
}

export function EgoAccountsPanel(props: { readonly onMessage: (msg: string) => void }) {
  const [items, setItems] = useState<EgoAccountView[]>([])
  const [presets, setPresets] = useState<EgoAccountPresetView[]>([])
  const [busy, setBusy] = useState(false)
  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [formId, setFormId] = useState('')
  const [formName, setFormName] = useState('')
  const [formPlat, setFormPlat] = useState<EgoAccountPlatform>('xiaohongshu')
  const [formUrl, setFormUrl] = useState(DEFAULT_URLS.xiaohongshu)
  const [formNotes, setFormNotes] = useState('')
  const [confirmDelId, setConfirmDelId] = useState<string | null>(null)
  const { onMessage } = props

  const refresh = useCallback(async () => {
    try {
      const res = await egoAccountsApi.list()
      setItems(res.items ?? []); setPresets(res.presets ?? [])
    } catch (err) { onMessage(err instanceof Error ? err.message : '加载账号工位失败') }
  }, [onMessage])

  useEffect(() => { void refresh() }, [refresh])

  useEffect(() => {
    if (!modalOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); setModalOpen(false) }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [modalOpen])

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true)
    try { await fn() }
    catch (err) { onMessage(err instanceof Error ? err.message : '操作失败') }
    finally { setBusy(false) }
  }

  const startCreate = (p?: EgoAccountPresetView) => {
    setEditingId(null)
    if (p) {
      setFormId(p.id); setFormName(p.name); setFormPlat(p.platform); setFormUrl(p.homeUrl); setFormNotes('')
    } else {
      setFormId(''); setFormName(''); setFormPlat('xiaohongshu'); setFormUrl(DEFAULT_URLS.xiaohongshu); setFormNotes('')
    }
    setModalOpen(true)
  }

  const editAccount = (a: EgoAccountView) => {
    setEditingId(a.id); setFormId(a.id); setFormName(a.name); setFormPlat(a.platform)
    setFormUrl(a.homeUrl); setFormNotes(a.notes ?? ''); setModalOpen(true)
  }

  const handlePlatChange = (next: EgoAccountPlatform) => {
    setFormPlat(next)
    if (!editingId) {
      const p = presets.find(x => x.platform === next)
      setFormUrl(p?.homeUrl ?? DEFAULT_URLS[next])
      if (!formName.trim() || presets.some(x => x.name === formName)) setFormName(p?.name ?? '')
      if (!formId.trim() || presets.some(x => x.id === formId)) setFormId(p?.id ?? '')
    }
  }

  const submitForm = async () => {
    const cleanName = formName.trim() || PLAT_LABELS[formPlat]
    const id = (formId.trim() || makeAccountSlug(formPlat, cleanName)).toLowerCase()
    if (!id) { onMessage('请填写工位标识'); return }
    await runAction(async () => {
      const res = await egoAccountsApi.upsert(id, {
        name: cleanName,
        platform: formPlat,
        homeUrl: formUrl.trim() || DEFAULT_URLS[formPlat],
        ...(formNotes.trim() ? { notes: formNotes.trim() } : {}),
      })
      setItems(res.items); setModalOpen(false)
      onMessage(`已保存账号工位「${res.account.name}」`)
    })
  }

  return (
    <div className="gov-section" data-testid="ego-accounts-panel">
      <div className="gov-section-head">
        <h3 className="gov-section-title">运营账号工位（{items.length}）</h3>
        <div className="conn-quick-actions">
          {presets.map(p => (
            <button key={p.id} type="button" className="btn btn-ghost btn-xs" onClick={() => startCreate(p)}>
              <Plus size={12} /> {PLAT_LABELS[p.platform]}
            </button>
          ))}
          <button type="button" className="btn btn-primary btn-xs" onClick={() => startCreate()}>
            <Plus size={12} /> 新建工位
          </button>
        </div>
      </div>
      <div className="gov-row-sub">每个账号独立持久化上下文，互斥防抢号；高风险发布前先出预览拍板卡。</div>

      <div className="gov-list">
        {items.length === 0 ? (
          <div className="muted">暂无持久化运营账号工位，点击右上角快捷按钮即可创建固定登录空间。</div>
        ) : items.map(acct => {
          const hm = healthMeta(acct.health)
          return (
            <div className="gov-row vault-row" key={acct.id}>
              <div className="vault-icon is-login"><Globe size={15} /></div>
              <div className="gov-row-main">
                <span className="gov-row-title">
                  <strong>{acct.name}</strong>
                  <span className="pill pill-slate">{PLAT_LABELS[acct.platform] ?? acct.platform}</span>
                  <span className={`pill ${hm.cls}`}>{hm.label}</span>
                </span>
                <span className="gov-row-sub mono">
                  {acct.spaceName} · {acct.homeUrl}
                  {acct.lease ? ` · 正被「${acct.lease.holderTitle}」占用` : ''}
                </span>
              </div>
              <div className="topbar-group">
                <button
                  type="button" className={`btn btn-sm${acct.health !== 'ready' ? ' btn-primary' : ''}`} disabled={busy || Boolean(acct.lease)}
                  onClick={() => void runAction(async () => {
                    const res = await egoAccountsApi.openLogin(acct.id)
                    setItems(res.items)
                    onMessage(`已在真实浏览器打开「${acct.name}」，请完成扫码登录`)
                  })}
                >
                  <QrCode size={12} /> 唤起扫码登录
                </button>
                {acct.health !== 'ready' && (
                  <button
                    type="button" className="btn btn-ghost btn-xs" disabled={busy}
                    onClick={() => void runAction(async () => {
                      const res = await egoAccountsApi.markReady(acct.id)
                      setItems(res.items)
                      onMessage(`已标记「${acct.name}」为就绪状态`)
                    })}
                  >
                    <CheckCircle2 size={12} /> 标为就绪
                  </button>
                )}
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => editAccount(acct)}>
                  <ExternalLink size={12} /> 编辑
                </button>
                {confirmDelId === acct.id ? (
                  <>
                    <button
                      type="button" className="btn btn-danger btn-xs" disabled={busy}
                      onClick={() => void runAction(async () => {
                        const res = await egoAccountsApi.remove(acct.id, true)
                        setItems(res.items); setConfirmDelId(null)
                        onMessage(`已删除账号工位「${acct.name}」`)
                      })}
                    >
                      确认删除
                    </button>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmDelId(null)}>取消</button>
                  </>
                ) : (
                  <button type="button" className="btn btn-ghost btn-xs" aria-label={`删除 ${acct.name}`} onClick={() => setConfirmDelId(acct.id)}>
                    <Trash2 size={12} /> 删除
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {modalOpen && (
        <div className="modal-backdrop" onClick={() => setModalOpen(false)}>
          <div className="modal-card conn-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={editingId ? '编辑账号工位' : '新建账号工位'}>
            <div className="modal-head">
              <span className="topbar-group"><Globe size={15} /><strong>{editingId ? `编辑工位 · ${formName || editingId}` : '新建账号工位'}</strong></span>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setModalOpen(false)} aria-label="关闭"><X size={15} /></button>
            </div>
            <div className="modal-body">
              <div className="field">
                <span className="field-label">所属平台</span>
                <SegmentedControl size="xs" ariaLabel="所属平台" options={PLAT_OPTIONS} value={formPlat} onChange={handlePlatChange} />
              </div>
              <div className="field">
                <span className="field-label">工位名称</span>
                <input className="input" aria-label="工位名称" value={formName} onChange={e => setFormName(e.target.value)} placeholder="例如：小红书主号" autoFocus={!editingId} />
              </div>
              <div className="field">
                <span className="field-label">入口网址</span>
                <input className="input mono" aria-label="入口网址" value={formUrl} onChange={e => setFormUrl(e.target.value)} placeholder="https://creator.xiaohongshu.com/..." />
              </div>
              <details className="gov-details">
                <summary>更多选项</summary>
                <div className="gov-details-body">
                  <div className="field">
                    <span className="field-label">工位标识</span>
                    <input className="input mono" aria-label="工位标识" value={formId} disabled={Boolean(editingId)} onChange={e => setFormId(e.target.value)} placeholder="留空自动生成，如 xhs-main" />
                  </div>
                  <div className="field">
                    <span className="field-label">备注说明</span>
                    <input className="input" aria-label="备注说明" value={formNotes} onChange={e => setFormNotes(e.target.value)} placeholder="可选账号定位或运营注意事项" />
                  </div>
                </div>
              </details>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setModalOpen(false)}>取消</button>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void submitForm()}>保存工位</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
