/** 本机异构执行器管理面板：三态分层（已就绪 / 需登录 / 折叠未安装）、原生登录优先、内联 BYOK 覆盖与一键真实握手测通。 */
import { Play, RefreshCw, Save, SlidersHorizontal } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import type { AppSettings, HarnessHandshakeResult, HarnessProbe, HarnessReadiness, ProviderSummary, WorkerHarnessId } from '../../types'
import { HarnessIcon, harnessDisplayName } from '../HarnessIcon'

const DEFAULT_ROLES: ReadonlyArray<readonly ['coding' | 'readonly' | 'diffReview', string]> = [
  ['coding', '编码实施默认'],
  ['readonly', '只读探索默认'],
  ['diffReview', 'Diff 审查默认'],
]

function readinessOf(h: HarnessProbe): HarnessReadiness {
  if (h.readiness) return h.readiness
  if (h.reason === 'disabled by config') return 'disabled'
  return h.available ? 'ready' : 'uninstalled'
}

function rankReadiness(r: HarnessReadiness): number {
  return r === 'ready' ? 0 : r === 'needs_auth' ? 1 : r === 'disabled' ? 2 : 3
}

export function SettingsHarnessesPanel(props: {
  readonly settings: AppSettings
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const [probes, setProbes] = useState<readonly HarnessProbe[]>(props.harnesses)
  const [scanning, setScanning] = useState(false)
  const [testingId, setTestingId] = useState<WorkerHarnessId | null>(null)
  const [testResults, setTestResults] = useState<Partial<Record<WorkerHarnessId, HarnessHandshakeResult>>>({})
  const [editingId, setEditingId] = useState<WorkerHarnessId | null>(null)
  const [draftProvider, setDraftProvider] = useState('')
  const [draftModel, setDraftModel] = useState('')
  const [draftEffort, setDraftEffort] = useState('')
  const [saving, setSaving] = useState(false)
  const [defaults, setDefaults] = useState<Record<string, string>>(() => ({
    coding: props.settings.harnesses?.defaults?.coding ?? '',
    readonly: props.settings.harnesses?.defaults?.readonly ?? '',
    diffReview: props.settings.harnesses?.defaults?.diffReview ?? '',
  }))

  useEffect(() => { setProbes(props.harnesses) }, [props.harnesses])
  useEffect(() => {
    setDefaults({
      coding: props.settings.harnesses?.defaults?.coding ?? '',
      readonly: props.settings.harnesses?.defaults?.readonly ?? '',
      diffReview: props.settings.harnesses?.defaults?.diffReview ?? '',
    })
  }, [props.settings.harnesses?.defaults])

  const overrides = props.settings.harnesses?.overrides ?? {}
  const sorted = useMemo(
    () => [...probes].sort((a, b) => rankReadiness(readinessOf(a)) - rankReadiness(readinessOf(b))),
    [probes],
  )
  const primary = sorted.filter(h => readinessOf(h) !== 'uninstalled')
  const uninstalled = sorted.filter(h => readinessOf(h) === 'uninstalled')
  const readyCount = primary.filter(h => readinessOf(h) === 'ready').length
  const attentionCount = primary.filter(h => readinessOf(h) === 'needs_auth').length

  const rescan = async () => {
    setScanning(true); props.onMessage('')
    try {
      const next = await api.listHarnesses(true)
      setProbes(next); props.onRefresh()
      props.onMessage(`已重新扫描本机执行器：${next.filter(x => readinessOf(x) === 'ready').length} 个就绪`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setScanning(false) }
  }

  const openEditor = (id: WorkerHarnessId) => {
    if (editingId === id) { setEditingId(null); return }
    const cur = overrides[id]
    setEditingId(id)
    setDraftProvider(cur?.providerId ?? '')
    setDraftModel(cur?.model ?? '')
    setDraftEffort(cur?.effort ?? '')
  }

  const runTest = async (id: WorkerHarnessId) => {
    setTestingId(id); props.onMessage('')
    const draft = editingId === id
      ? { ...(overrides[id] ?? {}), ...(draftProvider ? { providerId: draftProvider } : { providerId: undefined }), ...(draftModel.trim() ? { model: draftModel.trim() } : { model: undefined }), ...(draftEffort ? { effort: draftEffort } : { effort: undefined }) }
      : undefined
    try {
      const res = await api.testHarness(id, draft)
      setTestResults(prev => ({ ...prev, [id]: res }))
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally { setTestingId(null) }
  }

  const saveOverride = async (id: WorkerHarnessId, resetNative = false) => {
    setSaving(true); props.onMessage('')
    try {
      const nextOverrides = { ...overrides }
      const existing = nextOverrides[id]
      if (resetNative) {
        delete nextOverrides[id]
      } else {
        const merged: Record<string, unknown> = { ...(existing ?? {}) }
        if (draftProvider) merged.providerId = draftProvider; else delete merged.providerId
        if (draftModel.trim()) merged.model = draftModel.trim(); else delete merged.model
        if (draftEffort) merged.effort = draftEffort; else delete merged.effort
        if (Object.keys(merged).length === 0) delete nextOverrides[id]
        else nextOverrides[id] = merged as typeof existing
      }
      await api.patchSettings({ harnesses: { defaults: props.settings.harnesses?.defaults ?? {}, overrides: nextOverrides } })
      const refreshed = await api.listHarnesses(true)
      setProbes(refreshed); props.onRefresh()
      if (resetNative) { setDraftProvider(''); setDraftModel(''); setDraftEffort(''); setEditingId(null) }
      props.onMessage(resetNative ? `已将 ${harnessDisplayName(id)} 恢复为原生登录与默认配置` : `已保存 ${harnessDisplayName(id)} 配置`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setSaving(false) }
  }

  const saveDefaults = async () => {
    setSaving(true); props.onMessage('')
    const clean: Record<string, WorkerHarnessId> = {}
    for (const [role] of DEFAULT_ROLES) if (defaults[role]) clean[role] = defaults[role] as WorkerHarnessId
    try {
      await api.patchSettings({ harnesses: { defaults: clean, overrides } })
      props.onRefresh()
      props.onMessage('已保存各场景默认执行器')
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    finally { setSaving(false) }
  }

  return (
    <div className="gov-section">
      <div className="gov-section-head">
        <span className="gov-section-title">
          本机执行器（{readyCount} 就绪{attentionCount > 0 ? ` · ${attentionCount} 待登录` : ''}{uninstalled.length > 0 ? ` · ${uninstalled.length} 未安装` : ''}）
        </span>
        <button type="button" className="btn btn-ghost btn-xs" disabled={scanning} onClick={() => void rescan()}>
          <RefreshCw size={12} /> {scanning ? '扫描中…' : '重新扫描'}
        </button>
      </div>

      <div className="gov-list">
        {primary.map(h => {
          const r = readinessOf(h), ov = overrides[h.id], isByok = Boolean(ov?.providerId) || h.authSource === 'byok'
          const testRes = testResults[h.id], isEdit = editingId === h.id
          const badgeCls = r === 'ready' ? 'pill-sage' : r === 'needs_auth' ? 'pill-brass' : ''
          const badgeText = r === 'ready' ? (h.id === 'pi' ? '内置 · 就绪' : isByok ? '已就绪 · 自定义' : '已就绪 · 原生') : r === 'needs_auth' ? '需登录 / 配置' : '已停用'
          const subText = ov?.providerId
            ? `当前覆盖：${ov.providerId}${ov.model ? ` / ${ov.model}` : ''}${ov.effort ? ` · ${ov.effort}` : ''}`
            : [h.detectedConfig?.model ? `默认模型 ${h.detectedConfig.model}` : '', h.authHint ?? h.reason ?? '就绪'].filter(Boolean).join(' · ')
          const modelSuggestions = draftProvider
            ? (props.providers.find(p => p.id === draftProvider)?.models.map(m => m.id) ?? [])
            : [...(h.detectedConfig?.availableModels ?? [])]
          return (
            <div key={h.id} className="harness-card" data-testid={`harness-card-${h.id}`}>
              <div className="harness-card-head">
                <div className="gov-row-main">
                  <div className="harness-card-meta">
                    <HarnessIcon harness={h.id} size={14} />
                    <strong className="gov-row-title">{harnessDisplayName(h.id)}</strong>
                    {h.version && <span className="pill mono">{h.version}</span>}
                    <span className={`pill ${badgeCls}`}>{badgeText}</span>
                  </div>
                  <span className="gov-row-sub">{subText}</span>
                </div>
                <div className="topbar-group">
                  <button type="button" className="btn btn-xs" data-testid={`harness-test-${h.id}`} disabled={testingId === h.id} onClick={() => void runTest(h.id)}>
                    <Play size={11} /> {testingId === h.id ? '测通中…' : '测通'}
                  </button>
                  {h.id !== 'pi' && (
                    <button type="button" className={`btn btn-xs btn-ghost${isEdit ? ' is-active' : ''}`} data-testid={`harness-config-${h.id}`} onClick={() => openEditor(h.id)}>
                      <SlidersHorizontal size={11} /> {isEdit ? '收起' : '自定义'}
                    </button>
                  )}
                </div>
              </div>

              {testRes && (
                <div className={testRes.ok ? 'harness-test-ok' : testRes.status === 'needs_auth' || testRes.status === 'unreachable' ? 'harness-test-warn' : 'harness-test-err'}>
                  <span>{testRes.ok ? '✓' : testRes.status === 'error' ? '✕' : '!'} {testRes.summary}{testRes.detail ? `（${testRes.detail}）` : ''} · <span className="mono tabular">{testRes.latencyMs}ms</span></span>
                </div>
              )}

              {isEdit && (
                <div className="harness-card-editor">
                  <div className="field-row">
                    <label className="field">
                      <span className="field-label">认证与模型来源</span>
                      <select className="select" value={draftProvider} onChange={e => setDraftProvider(e.target.value)}>
                        <option value="">使用原生登录与配置（默认，保留官方订阅/折扣）</option>
                        {props.providers.map(p => <option key={p.id} value={p.id}>自定义接口：{p.name ?? p.id} ({p.models.length})</option>)}
                      </select>
                    </label>
                    <label className="field">
                      <span className="field-label">指定模型 ID（可留空）</span>
                      <input className="input mono" list={`dsh-hm-${h.id}`} value={draftModel} onChange={e => setDraftModel(e.target.value)} placeholder="留空沿用客户端默认模型" />
                      <datalist id={`dsh-hm-${h.id}`}>
                        {modelSuggestions.slice(0, 80).map(m => <option key={m} value={m} />)}
                      </datalist>
                    </label>
                  </div>
                  <div className="harness-card-head">
                    <select className="select select-sm" value={draftEffort} onChange={e => setDraftEffort(e.target.value)}>
                      <option value="">推理强度：默认</option>
                      <option value="low">low</option><option value="medium">medium</option><option value="high">high</option><option value="xhigh">xhigh</option>
                    </select>
                    <div className="topbar-group">
                      {ov && (
                        <button type="button" className="btn btn-ghost btn-xs" disabled={saving} onClick={() => void saveOverride(h.id, true)}>
                          恢复原生默认
                        </button>
                      )}
                      <button type="button" className="btn btn-primary btn-xs" disabled={saving} onClick={() => void saveOverride(h.id, false)}>
                        <Save size={11} /> 保存配置
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>

      <div className="gov-section">
        <div className="gov-section-head">
          <span className="field-label">各场景默认执行器（不指定工位引擎时自动选用）</span>
          <button type="button" className="btn btn-xs" disabled={saving} onClick={() => void saveDefaults()}><Save size={11} /> 保存默认</button>
        </div>
        <div className="field-row">
          {DEFAULT_ROLES.map(([role, label]) => (
            <label key={role} className="field">
              <span className="field-label">{label}</span>
              <select className="select select-sm" value={defaults[role] ?? ''} onChange={e => setDefaults(prev => ({ ...prev, [role]: e.target.value }))}>
                <option value="">自动（Pi 内置）</option>
                {primary.filter(h => readinessOf(h) !== 'disabled').map(h => (
                  <option key={h.id} value={h.id}>{harnessDisplayName(h.id)}{readinessOf(h) === 'needs_auth' ? '（待登录）' : ''}</option>
                ))}
              </select>
            </label>
          ))}
        </div>
      </div>

      {uninstalled.length > 0 && (
        <details className="gov-details" data-testid="uninstalled-harnesses-details">
          <summary>未安装的执行器（{uninstalled.length}）— {uninstalled.map(u => u.id).join('、')}</summary>
          <div className="gov-details-body">
            {uninstalled.map(h => (
              <div key={h.id} className="harness-uninstalled-row">
                <span className="topbar-group"><HarnessIcon harness={h.id} size={13} /> <strong>{harnessDisplayName(h.id)}</strong></span>
                <span className="gov-row-sub mono">{h.installHint ?? h.reason ?? '未安装'}</span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  )
}
