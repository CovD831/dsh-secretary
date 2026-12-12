/** 设置与工位预设页签：Magpie/中转站一键发现同步、正交工位 Profile (Harness×模型×能力包) 与工作区管理。 */
import { FolderPlus, Plug, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { api } from '../../lib/api'
import type { AgentProfile, AppSettings, CapabilityId, HarnessProbe, ProviderSummary, WorkerHarnessId, WorkspaceDef } from '../../types'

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

  const [wsId, setWsId] = useState('')
  const [wsRepo, setWsRepo] = useState('')
  const [wsBranch, setWsBranch] = useState('main')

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
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally { setGwBusy(false) }
  }

  const loadProfileForEdit = (id: string, p?: AgentProfile) => {
    setProfId(id)
    setProfLabel(p?.label ?? id)
    setProfHarness(p?.harness ?? 'pi')
    setProfProvider(p?.provider ?? '')
    setProfModel(p?.model ?? '')
    setProfEffort(p?.effort ?? '')
    setProfFallback(p?.fallbackProfile ?? '')
    setProfCaps([...(p?.capabilities ?? [])])
  }

  const toggleCap = (c: CapabilityId) => {
    setProfCaps(prev => (prev.includes(c) ? prev.filter(x => x !== c) : [...prev, c]))
  }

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

  const addWorkspace = async () => {
    if (!wsId.trim() || !wsRepo.trim()) return
    try {
      const next: WorkspaceDef[] = [...props.settings.workspaces, { id: wsId.trim(), repository: wsRepo.trim(), baseBranch: wsBranch.trim() || 'main', editMode: 'worktree' }]
      await api.patchSettings({ workspaces: next })
      setWsId(''); setWsRepo(''); props.onMessage('已保存工作区'); props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const pickRepoDir = async () => {
    try {
      const r = await api.pickDirectory()
      if (r.path) { setWsRepo(r.path); if (!wsId) setWsId(r.path.split('/').filter(Boolean).pop() ?? '') }
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  return (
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

      <div className="field">
        <span className="field-label">工作区管理 ({props.settings.workspaces.length})</span>
        <div className="field-row">
          <input className="input" value={wsId} onChange={e => setWsId(e.target.value)} placeholder="工作区别名（如 my-app）" />
          <input className="input" value={wsBranch} onChange={e => setWsBranch(e.target.value)} placeholder="基线分支（默认 main）" />
        </div>
        <div className="topbar-group">
          <input className="input" value={wsRepo} onChange={e => setWsRepo(e.target.value)} placeholder="仓库绝对路径" />
          <button type="button" className="btn btn-sm" onClick={() => void pickRepoDir()}>选目录</button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void addWorkspace()}><FolderPlus size={13} /> 添加</button>
        </div>
        <div className="gov-list">
          {props.settings.workspaces.map(w => (
            <div key={w.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">{w.id} <span className="pill mono">{w.baseBranch}</span></span>
                <span className="gov-row-sub mono">{w.repository}</span>
              </div>
              <span className="pill">{w.editMode ?? 'worktree'}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="field">
        <span className="field-label">本机执行器 ({props.harnesses.filter(h => h.available).length}/{props.harnesses.length}) 与模型接口 ({props.providers.length})</span>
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
          {props.providers.map(p => (
            <div key={p.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">{p.name ?? p.id} <span className="pill mono">{p.api ?? 'openai'}</span></span>
                <span className="gov-row-sub mono">{p.baseUrl} · {p.models.length} 个模型</span>
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="nav-row-meta">
        完整高阶配置（联网检索 / 巡检任务 / 温度校准）也可访问 <a href="/?legacy=1">经典配置视图</a>。
      </div>
    </>
  )
}
