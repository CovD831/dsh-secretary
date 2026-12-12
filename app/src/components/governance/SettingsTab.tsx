/** 设置与工位配置页签：工位与网关、模型与路由、工作区与并发上限、联网检索/零 Token 巡检/温度校准。 */
import { Plug, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { api } from '../../lib/api'
import type { AgentProfile, AppSettings, CapabilityId, HarnessProbe, ProviderSummary, WorkerHarnessId } from '../../types'
import { SettingsNotificationsPanel } from './SettingsNotificationsPanel'
import { SettingsOpsPanel } from './SettingsOpsPanel'
import { SettingsRoutingPanel } from './SettingsRoutingPanel'
import { SettingsWorkspacesPanel } from './SettingsWorkspacesPanel'

type SettingsSubTab = 'profiles' | 'routing' | 'workspaces' | 'ops' | 'notifications'
const HARNESS_OPTIONS: readonly WorkerHarnessId[] = ['pi', 'claude', 'codex', 'omp', 'opencode', 'gemini', 'agy', 'dsh']
const CAP_OPTIONS: readonly CapabilityId[] = ['gflow', 'colab', 'web', 'github', 'cloudflare']
const ROLE_PRESETS = ['lead', 'ideator', 'executor', 'reviewer'] as const

export function SettingsTab(props: {
  readonly settings: AppSettings
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const [subTab, setSubTab] = useState<SettingsSubTab>('profiles')
  const [gwUrl, setGwUrl] = useState('http://127.0.0.1:3425')
  const [gwId, setGwId] = useState('magpie')
  const [gwKey, setGwKey] = useState('')
  const [gwBusy, setGwBusy] = useState(false)

  const [profId, setProfId] = useState('lead')
  const [profLabel, setProfLabel] = useState('主帅')
  const [profHarness, setProfHarness] = useState<WorkerHarnessId>('claude')
  const [profProvider, setProfProvider] = useState('')
  const [profModel, setProfModel] = useState('')
  const [profEffort, setProfEffort] = useState<'low' | 'medium' | 'high' | 'xhigh' | 'max' | ''>('medium')
  const [profFallback, setProfFallback] = useState('')
  const [profCaps, setProfCaps] = useState<CapabilityId[]>([])

  const profiles = props.settings.profiles ?? {}
  const allModels = useMemo(() => {
    const out: Array<{ providerId: string; modelId: string }> = []
    for (const p of props.providers) {
      if (profProvider && p.id !== profProvider) continue
      for (const m of p.models) out.push({ providerId: p.id, modelId: m.id })
    }
    return out
  }, [props.providers, profProvider])

  const handleSyncGateway = async () => {
    setGwBusy(true); props.onMessage('')
    try {
      const res = await api.syncGateway({
        baseUrl: gwUrl.trim() || undefined,
        providerId: gwId.trim() || undefined,
        ...(gwKey.trim() ? { apiKey: gwKey.trim() } : {}),
      })
      if (!res.ok) {
        props.onMessage(`网关未连通：${res.error ?? res.discovery?.error ?? '请确认 Magpie 或中转站已启动'}`)
      } else {
        props.onMessage(`已从 ${res.discovery.origin} 同步 ${res.discovery.models.length} 个模型至接口 ${res.provider?.id ?? gwId}`)
        props.onRefresh()
      }
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setGwBusy(false) }
  }

  const loadProfileForEdit = (id: string, p?: AgentProfile) => {
    setProfId(id); setProfLabel(p?.label ?? id); setProfHarness(p?.harness ?? 'pi')
    setProfProvider(p?.provider ?? ''); setProfModel(p?.model ?? ''); setProfEffort(p?.effort ?? '')
    setProfFallback(p?.fallbackProfile ?? ''); setProfCaps([...(p?.capabilities ?? [])])
  }

  const toggleCap = (c: CapabilityId) => setProfCaps(prev => (prev.includes(c) ? prev.filter(x => x !== c) : [...prev, c]))

  const saveProfile = async () => {
    const cleanId = profId.trim()
    if (!cleanId) return
    props.onMessage('')
    try {
      await api.saveProfile(cleanId, {
        ...(profLabel.trim() ? { label: profLabel.trim() } : {}),
        harness: profHarness,
        ...(profProvider.trim() ? { provider: profProvider.trim() } : {}),
        ...(profModel.trim() ? { model: profModel.trim() } : {}),
        ...(profEffort ? { effort: profEffort } : {}),
        ...(profCaps.length ? { capabilities: profCaps } : {}),
        ...(profFallback.trim() ? { fallbackProfile: profFallback.trim() } : {}),
      })
      props.onMessage(`已保存工位预设「${cleanId}」(${profHarness}${profModel ? ` · ${profModel}` : ''})`)
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const removeProfile = async (id: string) => {
    try {
      await api.deleteProfile(id)
      props.onMessage(`已删除工位预设「${id}」`)
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  return (
    <div className="gov-section">
      <div className="gov-subtabs" role="tablist">
        {([
          ['profiles', '工位与网关'],
          ['routing', '模型与路由'],
          ['workspaces', `工作区 (${props.settings.workspaces.length})`],
          ['ops', '联网 · 巡检 · 校准'],
          ['notifications', '推送通知'],
        ] as const).map(([k, label]) => (
          <button key={k} type="button" role="tab" className={`btn btn-xs${subTab === k ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setSubTab(k)}>
            {label}
          </button>
        ))}
      </div>

      {subTab === 'profiles' && (
        <>
          <div className="field">
            <span className="field-label">模型网关一键同步（Magpie / 任意 OpenAI 兼容中转站）</span>
            <div className="field-row">
              <input className="input mono" value={gwUrl} onChange={e => setGwUrl(e.target.value)} placeholder="http://127.0.0.1:3425" />
              <input className="input mono" value={gwId} onChange={e => setGwId(e.target.value)} placeholder="接口 ID（如 magpie）" />
            </div>
            <div className="topbar-group">
              <input className="input" type="password" value={gwKey} onChange={e => setGwKey(e.target.value)} placeholder="API Key（本机 Magpie 可留空）" />
              <button type="button" className="btn btn-primary btn-sm" disabled={gwBusy} onClick={() => void handleSyncGateway()}>
                {gwBusy ? <RefreshCw size={13} /> : <Plug size={13} />} {gwBusy ? '同步中…' : '探测并同步模型'}
              </button>
            </div>
          </div>

          <div className="field">
            <span className="field-label">工位预设 Profiles（执行器 Harness × 模型正交配置，供工作流与直连工位复用）</span>
            <div className="wf-chip-bar">
              {ROLE_PRESETS.map(r => (
                <button key={r} type="button" className={`btn btn-xs${profId === r ? ' btn-primary' : ' btn-ghost'}`} onClick={() => loadProfileForEdit(r, profiles[r])}>
                  {r}{profiles[r] ? ' ✓' : ''}
                </button>
              ))}
            </div>
            <div className="field-row">
              <input className="input mono" value={profId} onChange={e => setProfId(e.target.value)} placeholder="角色 ID（如 lead / ideator / executor）" />
              <input className="input" value={profLabel} onChange={e => setProfLabel(e.target.value)} placeholder="显示名称" />
            </div>
            <div className="field-row">
              <select className="select" value={profHarness} onChange={e => setProfHarness(e.target.value as WorkerHarnessId)}>
                {HARNESS_OPTIONS.map(h => <option key={h} value={h}>Harness: {h}</option>)}
              </select>
              <select className="select" value={profProvider} onChange={e => setProfProvider(e.target.value)}>
                <option value="">模型源：继承本机 CLI / 默认</option>
                {props.providers.map(p => <option key={p.id} value={p.id}>{p.name ?? p.id} ({p.models.length})</option>)}
              </select>
            </div>
            <div className="field-row">
              <input className="input mono" list="dsh-synced-models" value={profModel} onChange={e => setProfModel(e.target.value)} placeholder="模型 ID（可留空或下拉选择）" />
              <datalist id="dsh-synced-models">
                {allModels.slice(0, 120).map(m => <option key={`${m.providerId}/${m.modelId}`} value={m.modelId} />)}
              </datalist>
              <select className="select" value={profEffort} onChange={e => setProfEffort(e.target.value as typeof profEffort)}>
                <option value="">推理深度：默认</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
                <option value="xhigh">xhigh</option>
              </select>
            </div>
            <div className="topbar-group">
              <input className="input mono" value={profFallback} onChange={e => setProfFallback(e.target.value)} placeholder="语义降级目标（如 ideator，缺席时自动顶上）" />
              {CAP_OPTIONS.map(c => (
                <button key={c} type="button" className={`btn btn-xs${profCaps.includes(c) ? ' btn-primary' : ' btn-ghost'}`} onClick={() => toggleCap(c)}>
                  +{c}
                </button>
              ))}
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void saveProfile()}><Plus size={13} /> 保存预设</button>
            </div>
            {Object.keys(profiles).length > 0 && (
              <div className="gov-list">
                {Object.entries(profiles).map(([id, p]) => (
                  <div key={id} className="gov-row">
                    <div className="gov-row-main">
                      <span className="gov-row-title">
                        <span className="pill mono">{id}</span> {p.label ?? id}
                        {p.fallbackProfile && <span className="pill pill-slate">→ {p.fallbackProfile}</span>}
                      </span>
                      <span className="gov-row-sub mono">
                        {p.harness}{p.provider ? ` · ${p.provider}` : ' · 本机默认'}{p.model ? ` / ${p.model}` : ''}
                        {p.capabilities?.length ? ` · [${p.capabilities.join(', ')}]` : ''}
                      </span>
                    </div>
                    <div className="topbar-group">
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => loadProfileForEdit(id, p)}>编辑</button>
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => void removeProfile(id)}><Trash2 size={12} /></button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {subTab === 'routing' && (
        <SettingsRoutingPanel
          settings={props.settings}
          providers={props.providers}
          harnesses={props.harnesses}
          onMessage={props.onMessage}
          onRefresh={props.onRefresh}
        />
      )}

      {subTab === 'workspaces' && (
        <SettingsWorkspacesPanel
          workspaces={props.settings.workspaces}
          onMessage={props.onMessage}
          onRefresh={props.onRefresh}
        />
      )}

      {subTab === 'ops' && (
        <SettingsOpsPanel
          settings={props.settings}
          onMessage={props.onMessage}
          onRefresh={props.onRefresh}
        />
      )}

      {subTab === 'notifications' && (
        <SettingsNotificationsPanel onMessage={props.onMessage} />
      )}
    </div>
  )
}
