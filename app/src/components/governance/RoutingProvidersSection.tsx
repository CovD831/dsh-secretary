import { Plug, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { govApi } from '../../lib/api-gov'
import { isModelDisabled, useUiPrefs } from '../../lib/ui-prefs'
import type { ProviderPreset, ProviderSummary } from '../../types'
import { ProviderModelFilterPicker } from './ProviderModelFilterPicker'

const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as const

export function RoutingProvidersSection(props: {
  readonly providers: readonly ProviderSummary[]
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const { prefs } = useUiPrefs()
  const [presets, setPresets] = useState<ProviderPreset[]>([])
  const [formOpen, setFormOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [pId, setPId] = useState('')
  const [pName, setPName] = useState('')
  const [pApi, setPApi] = useState<string>('openai-completions')
  const [pUrl, setPUrl] = useState('')
  const [pKey, setPKey] = useState('')
  const [pExtraKeys, setPExtraKeys] = useState('')
  const [clearExtras, setClearExtras] = useState(false)
  const [pModels, setPModels] = useState('')
  const [fetchedIds, setFetchedIds] = useState<readonly string[]>([])
  const [filterOpenId, setFilterOpenId] = useState<string | null>(null)
  const [probeModel, setProbeModel] = useState('')
  const [confirmProv, setConfirmProv] = useState<string | null>(null)
  const [gwUrl, setGwUrl] = useState('http://127.0.0.1:3425')
  const [gwId, setGwId] = useState('relay-gateway')
  const [gwKey, setGwKey] = useState('')
  const [gwBusy, setGwBusy] = useState(false)

  useEffect(() => {
    void govApi.providerPresets().then(setPresets).catch(() => undefined)
  }, [])

  const resetForm = (keepOpen = false) => {
    setEditingId(null)
    setFormOpen(keepOpen)
    setPId(''); setPName(''); setPApi('openai-completions')
    setPUrl(''); setPKey(''); setPExtraKeys(''); setClearExtras(false)
    setPModels(''); setFetchedIds([]); setProbeModel('')
  }

  const handleSyncGateway = async () => {
    setGwBusy(true); props.onMessage('')
    try {
      const res = await api.syncGateway({
        baseUrl: gwUrl.trim() || undefined,
        providerId: gwId.trim() || undefined,
        ...(gwKey.trim() ? { apiKey: gwKey.trim() } : {}),
      })
      if (!res.ok) props.onMessage(`网关未连通：${res.error ?? res.discovery?.error ?? '请确认网关已启动'}`)
      else {
        setGwKey('')
        props.onMessage(`已从 ${res.discovery.origin} 同步 ${res.discovery.models.length} 个模型至接口 ${res.provider?.id ?? gwId}`)
        props.onRefresh()
      }
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setGwBusy(false) }
  }

  const fetchModels = async () => {
    try {
      const res = await govApi.fetchProviderModels({
        ...(editingId ? { providerId: editingId } : {}),
        baseUrl: pUrl.trim(),
        ...(pKey.trim() ? { apiKey: pKey.trim() } : {}),
        api: pApi,
      })
      if (!res.ok) { props.onMessage(`获取模型失败：${res.error ?? '未知错误'}`); return }
      const ids = (res.models ?? []).map(m => m.id)
      setFetchedIds(ids.length > 3 ? ids : [])
      if (ids.length) {
        if (!pModels.trim()) setPModels(ids.join(', '))
        if (!probeModel.trim()) setProbeModel(ids[0]!)
      }
      props.onMessage(`已从 /models 拉取 ${ids.length} 个模型`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const probe = async () => {
    const target = (probeModel || pModels.split(',')[0] || '').trim()
    if (!target) { props.onMessage('请先填写待探活模型 ID'); return }
    try {
      const res = await govApi.probeProviderModel({
        ...(editingId ? { providerId: editingId } : {}),
        baseUrl: pUrl.trim(),
        ...(pKey.trim() ? { apiKey: pKey.trim() } : {}),
        model: target,
        api: pApi,
      })
      props.onMessage(res.ok ? `连通正常 · ${res.model} (${res.latencyMs ?? 0}ms)` : `连通失败：${res.error ?? `HTTP ${res.status ?? ''}`}`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const saveProvider = async () => {
    const id = pId.trim(), baseUrl = pUrl.trim()
    const models = pModels.split(',').map(s => s.trim()).filter(Boolean).map(m => ({ id: m, name: m }))
    if (!id || !baseUrl || !models.length) { props.onMessage('请填写接口 ID、Base URL 和至少一个模型 ID'); return }
    const extraLines = pExtraKeys.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    const keysPayload = clearExtras ? [] : (extraLines.length > 0 ? extraLines.map((apiKey, i) => ({ id: `k-${i + 1}`, name: `备用 #${i + 1}`, apiKey, enabled: true })) : undefined)
    try {
      await api.saveProvider(id, {
        name: pName.trim() || id,
        api: pApi,
        baseUrl,
        ...(pKey.trim() ? { apiKey: pKey.trim() } : {}),
        ...(keysPayload !== undefined ? { keys: keysPayload } : {}),
        models,
      })
      setEditingId(id); setPKey(''); setPExtraKeys(''); setClearExtras(false); setFetchedIds([])
      props.onMessage(`已保存接口 ${id}（含 ${models.length} 个模型，密钥已加密入库）`)
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  return (
    <section className="gov-section">
      <div className="gov-section-head">
        <h3 className="gov-section-title">BYOK 模型接口（{props.providers.length}）</h3>
      </div>
      {props.providers.length > 0 && (
        <div className="gov-list">
          {props.providers.map(p => {
            const enabledCount = p.models.filter(m => !isModelDisabled(prefs.disabledModels, p.id, m.id)).length
            const isFilterOpen = filterOpenId === p.id
            return (
              <div key={p.id} className="gov-section">
                <div className="gov-row">
                  <div className="gov-row-main">
                    <span className="gov-row-title">
                      {p.name ?? p.id} <span className="pill mono">{p.api ?? 'openai'}</span>{' '}
                      <span className="pill mono">{p.keyCount && p.keyCount > 1 ? `已配 ${p.keyCount} 密钥` : (p.keyConfigured ? (p.keyMasked ?? '已配密钥') : '无密钥')}</span>
                    </span>
                    <span className="gov-row-sub mono">{p.baseUrl} · {p.models.length} 个模型</span>
                  </div>
                  <div className="topbar-group">
                    {p.models.length > 1 && (
                      <button
                        type="button"
                        className={`btn btn-ghost btn-xs${isFilterOpen ? ' is-active' : ''}`}
                        data-testid={`provider-pick-models-${p.id}`}
                        onClick={() => setFilterOpenId(cur => (cur === p.id ? null : p.id))}
                      >
                        挑模型 ({enabledCount}/{p.models.length})
                      </button>
                    )}
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => {
                      setEditingId(p.id); setPId(p.id); setPName(p.name ?? p.id); setPApi(p.api ?? 'openai-completions')
                      setPUrl(p.baseUrl ?? ''); setPKey(''); setPExtraKeys(''); setClearExtras(false)
                      setPModels(p.models.map(m => m.id).join(', ')); setFetchedIds([]); setProbeModel(p.models[0]?.id ?? '')
                    }}>编辑</button>
                    {confirmProv === p.id ? (
                      <>
                        <button type="button" className="btn btn-danger btn-xs" onClick={async () => { setConfirmProv(null); await api.deleteProvider(p.id); props.onRefresh() }}>确认删除</button>
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmProv(null)}>取消</button>
                      </>
                    ) : <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmProv(p.id)}><Trash2 size={12} /></button>}
                  </div>
                </div>
                {isFilterOpen && <ProviderModelFilterPicker mode="live" providerId={p.id} models={p.models} />}
              </div>
            )
          })}
        </div>
      )}

      <details className="gov-details" open={formOpen || editingId !== null} onToggle={e => setFormOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>{editingId ? `编辑接口：${editingId}` : '手动添加 / 探活 BYOK 模型接口'}</summary>
        <div className="gov-details-body">
          {presets.length > 0 && !editingId && (
            <select className="select" value="" onChange={e => {
              const hit = presets.find(x => x.id === e.target.value)
              if (hit) { setPId(hit.id); setPName(hit.name); setPApi(hit.api); setPUrl(hit.baseUrl) }
            }}>
              <option value="">选择常用厂商预设快速填入…</option>
              {presets.map(p => <option key={p.id} value={p.id}>{p.name}（{p.api}）</option>)}
            </select>
          )}
          <div className="field-row">
            <input className="input mono" value={pId} disabled={Boolean(editingId)} onChange={e => setPId(e.target.value)} placeholder="接口 ID（如 deepseek）" />
            <input className="input" value={pName} onChange={e => setPName(e.target.value)} placeholder="显示名称" />
          </div>
          <div className="field-row">
            <select className="select mono" value={pApi} onChange={e => setPApi(e.target.value)}>
              {PROTOCOLS.map(pr => <option key={pr} value={pr}>{pr}</option>)}
            </select>
            <input className="input mono" type="password" value={pKey} onChange={e => setPKey(e.target.value)} placeholder={editingId ? '留空保留已保存密钥' : 'sk-...'} />
          </div>
          <input className="input mono" value={pUrl} onChange={e => setPUrl(e.target.value)} placeholder="https://api.example.com/v1" />
          <input className="input mono" value={pModels} onChange={e => setPModels(e.target.value)} placeholder="逗号分隔模型 ID，或点获取模型" />
          {fetchedIds.length > 3 && (
            <ProviderModelFilterPicker mode="draft" fetchedIds={fetchedIds} selectedCsv={pModels} onChangeCsv={setPModels} />
          )}
          <textarea className="gov-textarea mono" value={pExtraKeys} onChange={e => { setPExtraKeys(e.target.value); setClearExtras(false) }} placeholder="可选：每行一把备用密钥（sk-...），保存后自动与主密钥组成多 Key 轮换池（留空保留现有备用密钥）" />
          <div className="topbar-group">
            <input className="input mono" value={probeModel} onChange={e => setProbeModel(e.target.value)} placeholder="待探活模型 ID" />
            <button type="button" className="btn btn-xs" onClick={() => void fetchModels()}>获取模型</button>
            <button type="button" className="btn btn-xs" onClick={() => void probe()}>1-token 探活</button>
            {editingId && <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setPExtraKeys(''); setClearExtras(true) }}>清空备用密钥</button>}
            <button type="button" className="btn btn-primary btn-xs" onClick={() => void saveProvider()}>{editingId ? '更新接口' : '保存接口'}</button>
            {editingId && <button type="button" className="btn btn-ghost btn-xs" onClick={() => resetForm(true)}>新建</button>}
          </div>
        </div>
      </details>

      <details className="gov-details">
        <summary>可选：一键探测并导入兼容中转站 / 本机网关</summary>
        <div className="gov-details-body">
          <div className="field-row">
            <input className="input mono" value={gwUrl} onChange={e => setGwUrl(e.target.value)} placeholder="http://127.0.0.1:3425 或中转站地址" />
            <input className="input mono" value={gwId} onChange={e => setGwId(e.target.value)} placeholder="接口 ID（如 relay-gateway）" />
          </div>
          <div className="topbar-group">
            <input className="input" type="password" value={gwKey} onChange={e => setGwKey(e.target.value)} placeholder="API Key（免鉴权本机网关可留空）" />
            <button type="button" className="btn btn-primary btn-sm" disabled={gwBusy} onClick={() => void handleSyncGateway()}>
              {gwBusy ? <RefreshCw size={13} /> : <Plug size={13} />} {gwBusy ? '同步中…' : '探测并同步模型'}
            </button>
          </div>
        </div>
      </details>
    </section>
  )
}
