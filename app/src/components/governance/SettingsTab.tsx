import { Plus, Trash2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { WORKER_HARNESS_IDS, type AgentProfile, type AppSettings, type CapabilityId, type HarnessProbe, type ProviderSummary, type WorkerHarnessId } from '../../types'
import { ModelPickerPopover } from '../model-picker/ModelPickerPopover'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'
import { SettingsHarnessesPanel } from './SettingsHarnessesPanel'
import { SettingsNotificationsPanel } from './SettingsNotificationsPanel'
import { SettingsOpsPanel } from './SettingsOpsPanel'
import { SettingsRoutingPanel } from './SettingsRoutingPanel'
import { SettingsWorkspacesPanel } from './SettingsWorkspacesPanel'

type SettingsSubTab = 'harnesses' | 'routing' | 'workspaces' | 'ops' | 'notifications'
const CAP_OPTIONS: readonly CapabilityId[] = ['gflow', 'colab', 'web', 'github', 'cloudflare', 'ego', 'desktop']
const CAP_LABELS: Partial<Record<CapabilityId, string>> = { ego: '受控浏览器', desktop: '受控桌面' }
const ROLE_PRESETS = ['lead', 'ideator', 'executor', 'reviewer'] as const
const EFFORT_OPTIONS: readonly SegmentedOption<'' | 'low' | 'medium' | 'high' | 'xhigh'>[] = [
  { value: '', label: '默认' }, { value: 'low', label: 'low' }, { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' }, { value: 'xhigh', label: 'xhigh' },
]

export function SettingsTab(props: {
  readonly initialSubTab?: SettingsSubTab
  readonly hideSubTabs?: boolean
  readonly settings: AppSettings
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const [subTab, setSubTab] = useState<SettingsSubTab>(props.initialSubTab ?? 'harnesses')
  const [profId, setProfId] = useState('lead')
  const [profLabel, setProfLabel] = useState('主帅')
  const [profHarness, setProfHarness] = useState<WorkerHarnessId>('claude')
  const [profProvider, setProfProvider] = useState('')
  const [profModel, setProfModel] = useState('')
  const [profEffort, setProfEffort] = useState<'low' | 'medium' | 'high' | 'xhigh' | 'max' | ''>('medium')
  const [profFallback, setProfFallback] = useState('')
  const [profStrict, setProfStrict] = useState(false)
  const [profCaps, setProfCaps] = useState<CapabilityId[]>([])

  const profiles = props.settings.profiles ?? {}
  const scopedProviders = useMemo(
    () => (profProvider ? props.providers.filter(p => p.id === profProvider) : props.providers),
    [props.providers, profProvider],
  )

  const loadProfileForEdit = (id: string, p?: AgentProfile) => {
    setProfId(id); setProfLabel(p?.label ?? id); setProfHarness(p?.harness ?? 'pi')
    setProfProvider(p?.provider ?? ''); setProfModel(p?.model ?? ''); setProfEffort(p?.effort ?? '')
    setProfFallback(p?.fallbackProfile ?? ''); setProfStrict(Boolean(p?.strictIsolation)); setProfCaps([...(p?.capabilities ?? [])])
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
        ...(profStrict ? { strictIsolation: true } : {}),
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
      {!props.hideSubTabs && (
        <div className="gov-subtabs" role="tablist">
          {([
            ['harnesses', '执行器'],
            ['routing', '模型与审批'],
            ['workspaces', `工作区 (${props.settings.workspaces.length})`],
            ['ops', '体检 · 联网 · 巡检'],
            ['notifications', '推送通知'],
          ] as const).map(([k, label]) => (
            <button key={k} type="button" role="tab" className={`btn btn-xs btn-ghost${subTab === k ? ' is-active' : ''}`} onClick={() => setSubTab(k)}>
              {label}
            </button>
          ))}
        </div>
      )}

      {subTab === 'harnesses' && (
        <>
          <SettingsHarnessesPanel
            settings={props.settings}
            providers={props.providers}
            harnesses={props.harnesses}
            onMessage={props.onMessage}
            onRefresh={props.onRefresh}
          />
          <details className="gov-details">
            <summary>高级：跨角色工位预设 Profiles（{Object.keys(profiles).length}）</summary>
            <div className="gov-details-body">
              <div className="wf-chip-bar">
                {ROLE_PRESETS.map(r => (
                  <button key={r} type="button" className={`btn btn-xs btn-ghost${profId === r ? ' is-active' : ''}`} onClick={() => loadProfileForEdit(r, profiles[r])}>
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
                  {WORKER_HARNESS_IDS.map(h => <option key={h} value={h}>Harness: {h}</option>)}
                </select>
                <select className="select" value={profProvider} onChange={e => setProfProvider(e.target.value)}>
                  <option value="">模型源：跟随执行器原生 / 默认</option>
                  {props.providers.map(p => <option key={p.id} value={p.id}>{p.name ?? p.id} ({p.models.length})</option>)}
                </select>
              </div>
              <div className="field-row">
                <ModelPickerPopover
                  testId="profile-model-picker"
                  ariaLabel="预设模型 ID"
                  valueMode="bare-model"
                  allowCustomInput
                  emptyLabel="跟随执行器默认模型"
                  value={profModel}
                  providers={scopedProviders}
                  onChange={setProfModel}
                />
                <div className="gov-role-controls">
                  <span className="field-label">推理深度</span>
                  <SegmentedControl
                    size="xs"
                    testId="profile-effort"
                    ariaLabel="预设推理深度"
                    options={EFFORT_OPTIONS}
                    value={profEffort}
                    onChange={setProfEffort}
                  />
                </div>
              </div>
              <div className="topbar-group gov-preset-bar">
                <input className="input mono" value={profFallback} onChange={e => setProfFallback(e.target.value)} placeholder="语义降级目标（如 ideator）" />
                <label className="check-label">
                  <input type="checkbox" checked={profStrict} onChange={e => setProfStrict(e.target.checked)} />
                  严格沙箱隔离
                </label>
                {CAP_OPTIONS.map(c => (
                  <button key={c} type="button" className={`btn btn-xs btn-ghost${profCaps.includes(c) ? ' is-active' : ''}`} title={CAP_LABELS[c] ? '受控浏览器桥接' : undefined} onClick={() => toggleCap(c)}>
                    +{CAP_LABELS[c] ?? c}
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
                          {p.harness}{p.provider ? ` · ${p.provider}` : ' · 原生/默认'}{p.model ? ` / ${p.model}` : ''}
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
          </details>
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
