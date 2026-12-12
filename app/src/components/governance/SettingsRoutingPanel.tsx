/** 模型与路由子面板：BYOK 接口 CRUD/拉取/探活、角色模型路由、全局审批/汇报/Token 预算与异构 CLI 默认路由。 */
import { Save, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { govApi } from '../../lib/api-gov'
import type { AppSettings, HarnessProbe, ProviderPreset, ProviderSummary, WorkerHarnessId } from '../../types'

const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as const
const ROLES = [
  ['secretary', '秘书主会话'],
  ['fastWorker', '只读轻轨 Worker'],
  ['codingWorker', '编码重轨 Worker'],
  ['dreamer', '记忆做梦 Dreamer'],
] as const
const HARNESS_ROLES = [
  ['readonly', '只读探索 (readonly)'],
  ['coding', '编码实施 (coding)'],
  ['diffReview', 'Diff 审查 (diffReview)'],
] as const

export function SettingsRoutingPanel(props: {
  readonly settings: AppSettings
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const [presets, setPresets] = useState<ProviderPreset[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [pId, setPId] = useState('')
  const [pName, setPName] = useState('')
  const [pApi, setPApi] = useState<string>('openai-completions')
  const [pUrl, setPUrl] = useState('')
  const [pKey, setPKey] = useState('')
  const [pModels, setPModels] = useState('')
  const [probeModel, setProbeModel] = useState('')
  const [confirmProv, setConfirmProv] = useState<string | null>(null)

  const [approvalMode, setApprovalMode] = useState(props.settings.approvalMode ?? 'smart-auto')
  const [briefingMode, setBriefingMode] = useState(props.settings.briefingMode ?? 'receipt')
  const [maxTaskTokens, setMaxTaskTokens] = useState(props.settings.maxTaskTokens ? String(props.settings.maxTaskTokens) : '')
  const [roleModels, setRoleModels] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {}
    for (const [k] of ROLES) {
      const cur = props.settings.models?.[k]
      init[k] = cur ? `${cur.provider}::${cur.model}` : ''
    }
    return init
  })
  const [harnessDefaults, setHarnessDefaults] = useState<Record<string, string>>(() => ({
    readonly: props.settings.harnesses?.defaults?.readonly ?? '',
    coding: props.settings.harnesses?.defaults?.coding ?? '',
    diffReview: props.settings.harnesses?.defaults?.diffReview ?? '',
  }))

  useEffect(() => { void govApi.providerPresets().then(setPresets).catch(() => undefined) }, [])

  const modelOpts = props.providers.flatMap(p => p.models.map(m => ({ value: `${p.id}::${m.id}`, label: `${p.id} / ${m.id}` })))

  const fetchModels = async () => {
    try {
      const res = await govApi.fetchProviderModels({ ...(editingId ? { providerId: editingId } : {}), baseUrl: pUrl.trim(), ...(pKey.trim() ? { apiKey: pKey.trim() } : {}) })
      if (!res.ok) { props.onMessage(`获取模型失败：${res.error ?? '未知错误'}`); return }
      const ids = (res.models ?? []).map(m => m.id)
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
      const res = await govApi.probeProviderModel({ ...(editingId ? { providerId: editingId } : {}), baseUrl: pUrl.trim(), ...(pKey.trim() ? { apiKey: pKey.trim() } : {}), model: target, api: pApi })
      props.onMessage(res.ok ? `连通正常 · ${res.model} (${res.latencyMs ?? 0}ms)` : `连通失败：${res.error ?? `HTTP ${res.status ?? ''}`}`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const saveProvider = async () => {
    const id = pId.trim(), baseUrl = pUrl.trim()
    const models = pModels.split(',').map(s => s.trim()).filter(Boolean).map(m => ({ id: m, name: m }))
    if (!id || !baseUrl || !models.length) { props.onMessage('请填写接口 ID、Base URL 和至少一个模型 ID'); return }
    try {
      await api.saveProvider(id, { name: pName.trim() || id, api: pApi, baseUrl, ...(pKey.trim() ? { apiKey: pKey.trim() } : {}), models })
      setEditingId(id); setPKey('')
      props.onMessage(`已保存接口 ${id}（含 ${models.length} 个模型）`)
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const saveRoles = async () => {
    const models: Record<string, { provider: string; model: string }> = {}
    for (const [k] of ROLES) {
      if (roleModels[k]) { const [provider, model] = roleModels[k].split('::'); if (provider && model) models[k] = { provider, model } }
    }
    const parsedMax = Number(maxTaskTokens)
    const cleanMax = maxTaskTokens.trim() && Number.isFinite(parsedMax) && parsedMax > 0 ? Math.floor(parsedMax) : null
    try {
      await api.patchSettings({ approvalMode, briefingMode, models, maxTaskTokens: cleanMax })
      props.onMessage('已保存角色模型路由、汇报方式与审批档位')
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const saveHarnesses = async () => {
    const defaults: Record<string, WorkerHarnessId> = {}
    for (const [r] of HARNESS_ROLES) if (harnessDefaults[r]) defaults[r] = harnessDefaults[r] as WorkerHarnessId
    try {
      await api.patchSettings({ harnesses: { defaults, overrides: props.settings.harnesses?.overrides ?? {} } })
      props.onMessage('已保存异构 CLI 默认路由')
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  return (
    <div className="gov-section">
      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">角色路由、汇报方式与审批档位</h3>
          <button type="button" className="btn btn-primary btn-xs" onClick={() => void saveRoles()}><Save size={12} /> 保存路由</button>
        </div>
        <div className="field-row">
          <label className="field">
            <span className="field-label">全局审批档位</span>
            <select className="select" value={approvalMode} onChange={e => setApprovalMode(e.target.value as AppSettings['approvalMode'] & string)}>
              <option value="always-ask">always-ask（写/命令每次审批）</option>
              <option value="smart-auto">smart-auto（风险动作触发审批）</option>
              <option value="full-trust">full-trust（仅硬红线拦截）</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">单任务 Token 熔断上限</span>
            <input className="input mono" type="number" value={maxTaskTokens} onChange={e => setMaxTaskTokens(e.target.value)} placeholder="留空不限，如 120000" />
          </label>
        </div>
        <label className="field">
          <span className="field-label">子进程完工汇报方式</span>
          <select className="select" value={briefingMode} onChange={e => setBriefingMode(e.target.value as 'receipt' | 'auto')}>
            <option value="receipt">右侧汇报台自动展开 + 静默同步上下文（推荐）</option>
            <option value="auto">完工后自动流式简报</option>
          </select>
        </label>
        <div className="field-row">
          {ROLES.map(([key, label]) => (
            <label key={key} className="field">
              <span className="field-label">{label}</span>
              <select className="select mono" value={roleModels[key] ?? ''} onChange={e => setRoleModels(prev => ({ ...prev, [key]: e.target.value }))}>
                <option value="">自动回退</option>
                {modelOpts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>
          ))}
        </div>
      </section>

      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">BYOK 模型接口（{props.providers.length}）</h3>
        </div>
        {props.providers.length > 0 && (
          <div className="gov-list">
            {props.providers.map(p => (
              <div key={p.id} className="gov-row">
                <div className="gov-row-main">
                  <span className="gov-row-title">{p.name ?? p.id} <span className="pill mono">{p.api ?? 'openai'}</span> <span className="pill mono">{p.keyConfigured ? (p.keyMasked ?? '已配密钥') : '无密钥'}</span></span>
                  <span className="gov-row-sub mono">{p.baseUrl} · {p.models.length} 个模型</span>
                </div>
                <div className="topbar-group">
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => {
                    setEditingId(p.id); setPId(p.id); setPName(p.name ?? p.id); setPApi(p.api ?? 'openai-completions')
                    setPUrl(p.baseUrl ?? ''); setPKey(''); setPModels(p.models.map(m => m.id).join(', ')); setProbeModel(p.models[0]?.id ?? '')
                  }}>编辑</button>
                  {confirmProv === p.id ? (
                    <>
                      <button type="button" className="btn btn-danger btn-xs" onClick={async () => { setConfirmProv(null); await api.deleteProvider(p.id); props.onRefresh() }}>确认删除</button>
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmProv(null)}>取消</button>
                    </>
                  ) : (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmProv(p.id)}><Trash2 size={12} /></button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        <details className="gov-details" open={editingId !== null}>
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
            <div className="topbar-group">
              <input className="input mono" value={probeModel} onChange={e => setProbeModel(e.target.value)} placeholder="待探活模型 ID" />
              <button type="button" className="btn btn-xs" onClick={() => void fetchModels()}>获取模型</button>
              <button type="button" className="btn btn-xs" onClick={() => void probe()}>1-token 探活</button>
              <button type="button" className="btn btn-primary btn-xs" onClick={() => void saveProvider()}>{editingId ? '更新接口' : '保存接口'}</button>
              {editingId && <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setEditingId(null); setPId(''); setPName(''); setPUrl(''); setPKey(''); setPModels('') }}>新建</button>}
            </div>
          </div>
        </details>
      </section>

      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">本机执行器（{props.harnesses.filter(h => h.available).length}/{props.harnesses.length}）与默认路由</h3>
          <button type="button" className="btn btn-primary btn-xs" onClick={() => void saveHarnesses()}><Save size={12} /> 保存默认</button>
        </div>
        <div className="field-row">
          {HARNESS_ROLES.map(([role, label]) => (
            <label key={role} className="field">
              <span className="field-label">{label}</span>
              <select className="select mono" value={harnessDefaults[role] ?? ''} onChange={e => setHarnessDefaults(prev => ({ ...prev, [role]: e.target.value }))}>
                <option value="">默认（pi 内置）</option>
                {props.harnesses.map(h => (
                  <option key={h.id} value={h.id} disabled={!h.available}>{h.label}{h.available ? '' : '（未检出）'}</option>
                ))}
              </select>
            </label>
          ))}
        </div>
        <div className="gov-list">
          {props.harnesses.map(h => (
            <div key={h.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">{h.label} <span className="mono muted">{h.version ?? ''}</span></span>
                <span className="gov-row-sub">{h.detectedConfig?.model ?? h.reason ?? '就绪'}</span>
              </div>
              <span className={`pill ${h.available ? 'pill-sage' : 'pill-rust'}`}>{h.available ? '可用' : '未检出'}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
