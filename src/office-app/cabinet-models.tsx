/** 《机要文件柜 · 模型与接口标签页》：BYOK 自定义 URL / Key 预设接入 + 秘书 / 执行器 / 子代理三角色热切换配置。 */
import { type CSSProperties, type FormEvent, useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { ByokModelSpec, ProviderApiProtocol } from '../app/byok-presets.ts'
import { OFFICE_THEME, officeCall } from './office-api.tsx'
import { DIEGETIC_DARK_INPUT, DIEGETIC_WALNUT_CARD, PIXEL_MONO_FONT, nineSliceButtonStyle } from './ui-skin.tsx'

type ProvidersView = ApiResponse<'GET providers'>
const PROTOCOLS: readonly { id: ProviderApiProtocol; label: string }[] = [
  { id: 'openai-completions', label: 'OpenAI 兼容 (Chat Completions)' },
  { id: 'openai-responses', label: 'OpenAI Responses' },
  { id: 'anthropic-messages', label: 'Anthropic Messages' },
  { id: 'google-generative-ai', label: 'Google Gemini' },
]
const card: CSSProperties = { ...DIEGETIC_WALNUT_CARD, padding: 10, display: 'grid', gap: 8 }
const inp: CSSProperties = DIEGETIC_DARK_INPUT
const parseModelText = (raw: string, old?: readonly ByokModelSpec[]): ByokModelSpec[] =>
  raw.split(/[\n,]+/).map(s => s.trim()).filter(Boolean).map(id => old?.find(m => m.id === id) ?? { id, name: id })

export interface CabinetModelsTabProps {
  readonly settings: ApiResponse<'GET settings'> | null
  readonly models: ApiResponse<'GET models'> | null
  readonly providersView: ProvidersView | null
  readonly busy: boolean
  readonly onBusy: (busy: boolean) => void
  readonly onNotice: (msg: string) => void
  readonly onSaved: () => Promise<void>
}

export function CabinetModelsTab({ settings, models, providersView, busy, onBusy, onNotice, onSaved }: CabinetModelsTabProps) {
  const [editorOpen, setEditorOpen] = useState(false), [showUrlEdit, setShowUrlEdit] = useState(false)
  const [editId, setEditId] = useState('deepseek'), [presetId, setPresetId] = useState('deepseek')
  const [displayName, setDisplayName] = useState('DeepSeek 官方 API'), [api, setApi] = useState<ProviderApiProtocol>('openai-completions')
  const [baseURL, setBaseURL] = useState('https://api.deepseek.com/v1'), [apiKey, setApiKey] = useState('')
  const [modelText, setModelText] = useState('deepseek-chat, deepseek-reasoner'), [discovered, setDiscovered] = useState<readonly ByokModelSpec[]>([])
  const [confirmDelId, setConfirmDelId] = useState<string | null>(null)
  const [evalProv, setEvalProv] = useState(''), [evalModel, setEvalModel] = useState(''), [evalEffort, setEvalEffort] = useState('low')
  const [execProv, setExecProv] = useState(''), [execModel, setExecModel] = useState(''), [execEffort, setExecEffort] = useState('')
  const [subEnabled, setSubEnabled] = useState(false), [subAllowed, setSubAllowed] = useState<readonly { provider: string; model: string }[]>([])

  useEffect(() => {
    const ev = settings?.blocks.eval.value?.model, ex = settings?.blocks.executor.value?.model
    setEvalProv(ev?.provider ?? ''); setEvalModel(ev?.model ?? ''); setEvalEffort(ev?.reasoningEffort ?? 'low')
    setExecProv(ex?.provider ?? ''); setExecModel(ex?.model ?? ''); setExecEffort(ex?.reasoningEffort ?? '')
    if (providersView) {
      setSubEnabled(providersView.subagentModels.enabled)
      setSubAllowed(providersView.subagentModels.allowedModels)
      if (providersView.providers.length === 0) setEditorOpen(true)
    }
  }, [settings, providersView])

  const presets = providersView?.presets ?? [], configured = providersView?.providers ?? []
  const roleGroups = configured.length > 0
    ? configured.map(p => ({ id: p.id, name: p.displayName, models: p.models }))
    : (models?.groups ?? []).map(g => ({ id: g.id, name: g.name, models: g.models.map(m => ({ id: m.id, name: m.name })) }))
  const allOptions = roleGroups.flatMap(g => g.models.map(m => ({ provider: g.id, model: m.id, label: `${g.name} · ${m.id}` })))

  const pickPreset = (pid: string) => {
    const p = presets.find(x => x.id === pid); if (!p) return
    setPresetId(p.id); setEditId(p.id === 'custom' ? 'custom-relay' : p.id); setDisplayName(p.name)
    setApi(p.api); setBaseURL(p.baseURL); setModelText(p.defaultModels.map(m => m.id).join(', '))
    setDiscovered([]); setShowUrlEdit(p.id === 'custom')
  }
  const startEdit = (p: ProvidersView['providers'][number]) => {
    setEditorOpen(true); setEditId(p.id); setPresetId(p.presetId ?? 'custom'); setDisplayName(p.displayName)
    setApi(p.api); setBaseURL(p.baseURL); setApiKey(''); setModelText(p.models.map(m => m.id).join(', '))
    setDiscovered([]); setShowUrlEdit(!p.presetId || p.presetId === 'custom')
  }

  const testConn = async () => {
    if (busy) return
    onBusy(true); onNotice('')
    try {
      const res = await officeCall('POST providers/test', { body: { providerId: editId, api, baseURL, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) } })
      if (res.ok) {
        setDiscovered(res.discovered)
        if (!modelText.trim() && res.discovered.length) setModelText(res.discovered.slice(0, 6).map(m => m.id).join(', '))
        onNotice(res.message || `连通成功，发现 ${res.discovered.length} 个模型`)
      } else onNotice(res.error || '探测失败')
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const saveProvider = async (e: FormEvent) => {
    e.preventDefault(); if (busy) return
    onBusy(true); onNotice('')
    try {
      const preset = presets.find(x => x.id === presetId)
      const list = parseModelText(modelText, preset?.defaultModels)
      await officeCall('PUT providers/:id', {
        id: editId.trim(),
        body: { displayName, presetId, api, baseURL, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), models: list, setAsDefault: configured.length === 0 },
      })
      setApiKey(''); setEditorOpen(false); onNotice(`接口 ${displayName} 已保存并热生效`); await onSaved()
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const removeProvider = async (id: string) => {
    if (busy) return
    onBusy(true); onNotice('')
    try { await officeCall('DELETE providers/:id', { id }); setConfirmDelId(null); onNotice(`已移除接口 ${id}`); await onSaved() }
    catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const saveRole = async (role: 'eval' | 'executor') => {
    if (!settings || busy) return
    onBusy(true); onNotice('')
    try {
      const prov = role === 'eval' ? evalProv.trim() : execProv.trim(), mod = role === 'eval' ? evalModel.trim() : execModel.trim(), eff = role === 'eval' ? evalEffort.trim() : execEffort.trim()
      const nextModel = prov && mod ? { provider: prov, model: mod, ...(eff ? { reasoningEffort: eff } : {}) } : null
      const cur = role === 'eval' ? settings.blocks.eval.value : settings.blocks.executor.value
      await officeCall('PUT settings/:block', { block: role, body: { value: { ...cur, model: nextModel }, revision: settings.blocks[role].revision } })
      onNotice(role === 'eval' ? '秘书模型与思考强度已保存并热切换' : '执行器默认模型已保存'); await onSaved()
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const saveSubagent = async () => {
    if (busy) return
    onBusy(true); onNotice('')
    try { await officeCall('PUT providers-subagent', { body: { enabled: subEnabled, allowedModels: [...subAllowed] } }); onNotice('子代理选型策略已保存'); await onSaved() }
    catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const renderRoleSelect = (label: string, prov: string, mod: string, onPick: (p: string, m: string) => void) => (
    <select aria-label={label} style={inp} disabled={allOptions.length === 0} value={prov && mod ? `${prov}::${mod}` : ''}
      onChange={e => { const [p = '', ...r] = e.target.value.split('::'); onPick(p, r.join('::')) }}>
      <option value="">{allOptions.length ? '请选择模型…' : '请先在上方接入至少一个模型接口'}</option>
      {roleGroups.map(g => (
        <optgroup key={g.id} label={g.name}>{g.models.map(m => <option key={`${g.id}::${m.id}`} value={`${g.id}::${m.id}`}>{m.id}</option>)}</optgroup>
      ))}
    </select>
  )

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <div style={card}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <strong style={{ fontSize: 13, color: OFFICE_THEME.borderGold }}>已接入的 API 接口（自定义 URL / Key）</strong>
          <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(editorOpen, false, 'gold')} onClick={() => setEditorOpen(v => !v)}>
            {editorOpen ? '收起编辑器' : '+ 添加厂商 / 自定义接口'}
          </button>
        </div>
        {configured.length === 0 && <div style={{ fontSize: 12, color: OFFICE_THEME.stuck }}>尚未接入任何 BYOK 接口，请在下方挑选官方预设（仅需填 API Key）或自定义 URL。</div>}
        {configured.map(p => (
          <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '6px 8px', background: OFFICE_THEME.bgDeep, border: `1px solid ${OFFICE_THEME.borderWood}` }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ color: p.activeInLlm ? OFFICE_THEME.done : OFFICE_THEME.stuck }}>●</span>
                <strong>{p.displayName}</strong>
                <span style={{ fontSize: 11, opacity: 0.78 }}>{p.api}</span>
                <span style={{ fontSize: 11, color: p.keyConfigured ? OFFICE_THEME.done : OFFICE_THEME.stuck }}>{p.keyConfigured ? `Key: ${p.keyMasked || '已存'}` : '未填 Key'}</span>
              </div>
              <div style={{ fontSize: 11, fontFamily: PIXEL_MONO_FONT, opacity: 0.78 }}>{p.baseURL} · 模型: {p.models.map(m => m.id).join(', ')}</div>
            </div>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(false)} onClick={() => startEdit(p)}>编辑</button>
              {confirmDelId === p.id ? (
                <>
                  <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(false, busy, 'danger')} onClick={() => { void removeProvider(p.id) }}>确认删除</button>
                  <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(false)} onClick={() => setConfirmDelId(null)}>取消</button>
                </>
              ) : (
                <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(false, false, 'danger')} onClick={() => setConfirmDelId(p.id)}>删除</button>
              )}
            </div>
          </div>
        ))}

        {editorOpen && (
          <form onSubmit={e => { void saveProvider(e) }} style={{ display: 'grid', gap: 8, paddingTop: 6, borderTop: `1px solid ${OFFICE_THEME.borderWood}` }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {presets.map(p => (
                <button key={p.id} type="button" className="dsh-px-btn" style={nineSliceButtonStyle(presetId === p.id)} onClick={() => pickPreset(p.id)}>{p.name}</button>
              ))}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <label style={{ fontSize: 11 }}>API Key（自动去除首尾空格，写入安全凭据库）
                <input aria-label="接口 API Key" type="password" style={inp} value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder="sk-...（编辑且不更换 Key 时可留空）" />
              </label>
              <label style={{ fontSize: 11 }}>接口标识 / 显示名
                <div style={{ display: 'flex', gap: 4 }}>
                  <input aria-label="接口标识" style={inp} value={editId} onChange={e => setEditId(e.target.value)} placeholder="deepseek" />
                  <input aria-label="显示名称" style={inp} value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="DeepSeek" />
                </div>
              </label>
            </div>
            {(!showUrlEdit && presetId !== 'custom') ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, opacity: 0.85 }}>
                <span>已预置官方端点：<code style={{ fontFamily: PIXEL_MONO_FONT }}>{baseURL}</code>（{api}）</span>
                <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(false)} onClick={() => setShowUrlEdit(true)}>修改地址 / 协议</button>
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
                <label style={{ fontSize: 11 }}>Base URL<input aria-label="Base URL" style={{ ...inp, fontFamily: PIXEL_MONO_FONT }} value={baseURL} onChange={e => setBaseURL(e.target.value)} placeholder="https://api.example.com/v1" /></label>
                <label style={{ fontSize: 11 }}>线协议<select aria-label="线协议" style={inp} value={api} onChange={e => setApi(e.target.value as ProviderApiProtocol)}>{PROTOCOLS.map(x => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>
              </div>
            )}
            <label style={{ fontSize: 11 }}>可用模型 ID（逗号分隔；可先点右侧拉取）
              <input aria-label="可用模型ID" style={{ ...inp, fontFamily: PIXEL_MONO_FONT }} value={modelText} onChange={e => setModelText(e.target.value)} placeholder="deepseek-chat, deepseek-reasoner" />
            </label>
            {discovered.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {discovered.slice(0, 14).map(m => (
                  <button key={m.id} type="button" className="dsh-px-btn" style={nineSliceButtonStyle(modelText.includes(m.id))}
                    onClick={() => setModelText(cur => cur.split(/[\n,]+/).map(s => s.trim()).filter(Boolean).includes(m.id) ? cur : (cur.trim() ? `${cur.trim()}, ${m.id}` : m.id))}>+ {m.id}</button>
                ))}
              </div>
            )}
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="dsh-px-btn" disabled={busy || !baseURL.trim()} style={nineSliceButtonStyle(false, busy)} onClick={() => { void testConn() }}>验证并拉取模型</button>
              <button type="submit" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold')}>保存接口</button>
            </div>
          </form>
        )}
      </div>

      <div style={card}>
        <strong style={{ fontSize: 13, color: OFFICE_THEME.borderGold }}>角色模型分配（保存即热生效）</strong>
        <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr 140px auto', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 12 }}><strong>秘书</strong>（对话）</span>
          {renderRoleSelect('秘书模型选择', evalProv, evalModel, (p, m) => { setEvalProv(p); setEvalModel(m) })}
          <select aria-label="秘书思考强度" style={inp} value={evalEffort} onChange={e => setEvalEffort(e.target.value)}>
            <option value="low">low（推荐·快）</option><option value="high">high（深度）</option><option value="off">off（关闭）</option><option value="">自动默认</option>
          </select>
          <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold')} onClick={() => { void saveRole('eval') }}>保存秘书模型</button>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr 140px auto', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 12 }}><strong>执行器</strong>（工单）</span>
          {renderRoleSelect('执行器模型选择', execProv, execModel, (p, m) => { setExecProv(p); setExecModel(m) })}
          <select aria-label="执行器思考强度" style={inp} value={execEffort} onChange={e => setExecEffort(e.target.value)}>
            <option value="">自动分级</option><option value="low">low</option><option value="medium">medium</option><option value="high">high</option>
          </select>
          <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold')} onClick={() => { void saveRole('executor') }}>保存执行器模型</button>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 4, borderTop: `1px solid ${OFFICE_THEME.borderWood}` }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input type="checkbox" checked={subEnabled} onChange={e => setSubEnabled(e.target.checked)} />
            <span>允许执行器为临时子代理按需选型（未勾选时默认继承执行器模型）</span>
          </label>
          <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy)} onClick={() => { void saveSubagent() }}>保存子代理策略</button>
        </div>
        {subEnabled && allOptions.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {allOptions.map(opt => {
              const checked = subAllowed.some(a => a.provider === opt.provider && a.model === opt.model)
              return (
                <button key={`${opt.provider}::${opt.model}`} type="button" className="dsh-px-btn" style={nineSliceButtonStyle(checked)}
                  onClick={() => setSubAllowed(prev => checked ? prev.filter(x => !(x.provider === opt.provider && x.model === opt.model)) : [...prev, { provider: opt.provider, model: opt.model }])}>
                  {checked ? '✓ ' : ''}{opt.label}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
