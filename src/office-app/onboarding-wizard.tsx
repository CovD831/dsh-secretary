/** 首次上手引导浮层：直选 DeepSeek/Kimi/GLM 等预设（仅填 API Key）或自定义 URL，并可选在访达绑定首个项目目录。 */
import { type FormEvent, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { ProviderApiProtocol } from '../app/byok-presets.ts'
import type { DirectoryProbeResult } from '../app/system-dialog.ts'
import { DiegeticModal, OFFICE_THEME, officeCall } from './office-api.tsx'
import { DIEGETIC_DARK_INPUT, DIEGETIC_WALNUT_CARD, PIXEL_MONO_FONT, nineSliceButtonStyle } from './ui-skin.tsx'

type ProvidersView = ApiResponse<'GET providers'>
const card = { ...DIEGETIC_WALNUT_CARD, padding: 10, display: 'grid', gap: 8 } as const
const inp = DIEGETIC_DARK_INPUT

export interface OnboardingWizardProps {
  readonly open: boolean
  readonly providersView: ProvidersView
  readonly onCompleted: () => void
  readonly onSkip: () => void
}

export function OnboardingWizard({ open, providersView, onCompleted, onSkip }: OnboardingWizardProps) {
  const presets = providersView.presets
  const first = presets[0]!
  const [presetId, setPresetId] = useState(first.id)
  const [api, setApi] = useState<ProviderApiProtocol>(first.api)
  const [baseURL, setBaseURL] = useState(first.baseURL)
  const [showCustomUrl, setShowCustomUrl] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [modelId, setModelId] = useState(first.defaultModels[0]?.id ?? 'deepseek-chat')
  const [discovered, setDiscovered] = useState<readonly { id: string; name: string }[]>([])
  const [wsProbe, setWsProbe] = useState<DirectoryProbeResult | null>(null)
  const [wsId, setWsId] = useState('')
  const [manualWsPath, setManualWsPath] = useState('')
  const [showManualWs, setShowManualWs] = useState(false)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  const selectedPreset = presets.find(p => p.id === presetId) ?? first
  const selectPreset = (id: string) => {
    const p = presets.find(x => x.id === id); if (!p) return
    setPresetId(p.id); setApi(p.api); setBaseURL(p.baseURL)
    setModelId(p.defaultModels[0]?.id ?? '')
    setShowCustomUrl(p.id === 'custom')
    setDiscovered([]); setNotice('')
  }

  const testEndpoint = async () => {
    if (busy) return
    setBusy(true); setNotice('')
    try {
      const res = await officeCall('POST providers/test', { body: { api, baseURL, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) } })
      if (res.ok) {
        setDiscovered(res.discovered)
        if (!modelId.trim() && res.discovered[0]) setModelId(res.discovered[0].id)
        setNotice(res.message || `连通成功，已拉取 ${res.discovered.length} 个模型`)
      } else {
        setNotice(res.error || '探测未返回模型列表，可手动填模型 ID 继续保存')
      }
    } catch (err) { setNotice(err instanceof Error ? err.message : String(err)) } finally { setBusy(false) }
  }

  const pickFolder = async () => {
    if (busy) return
    setBusy(true); setNotice('')
    try {
      const res = await officeCall('POST system/pick-directory', { body: { prompt: '选择你的首个项目工作区目录（支持左下角新建）' } })
      if (res.cancelled) return
      if (!res.supported || res.busy) { setShowManualWs(true); setNotice(res.reason || '请手动输入目录路径'); return }
      if (res.probe) { setWsProbe(res.probe); setWsId(res.probe.suggestedId) }
    } catch (err) { setNotice(err instanceof Error ? err.message : String(err)) } finally { setBusy(false) }
  }

  const initGit = async () => {
    if (!wsProbe || busy) return
    setBusy(true); setNotice('')
    try {
      const next = await officeCall('POST system/init-git-repo', { body: { path: wsProbe.path } })
      setWsProbe(next); setNotice(`已初始化 Git 仓库并建立初始分支 ${next.baseBranch}`)
    } catch (err) { setNotice(err instanceof Error ? err.message : String(err)) } finally { setBusy(false) }
  }

  const isLocal = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)/i.test(baseURL.trim())
  const canSubmit = !busy && /^https?:\/\/\S+$/i.test(baseURL.trim()) && modelId.trim().length > 0 && (Boolean(apiKey.trim()) || isLocal)

  const submitAll = async (e: FormEvent) => {
    e.preventDefault()
    if (!canSubmit) return
    setBusy(true); setNotice('')
    try {
      const providerId = presetId === 'custom' ? 'custom-api' : presetId
      const models = (selectedPreset.defaultModels.some(m => m.id === modelId.trim()) ? selectedPreset.defaultModels : [{ id: modelId.trim(), name: modelId.trim() }, ...selectedPreset.defaultModels])
      await officeCall('PUT providers/:id', {
        id: providerId,
        body: {
          displayName: selectedPreset.name, presetId, api, baseURL: baseURL.trim(),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          models, setAsDefault: true, defaultModel: modelId.trim(),
        },
      })
      const repoPath = (wsProbe?.gitRoot || wsProbe?.path || manualWsPath.trim())
      if (repoPath) {
        const st = await officeCall('GET settings')
        const existing = st.blocks.workspaces.value ?? []
        const id = (wsId.trim() || wsProbe?.suggestedId || 'ws-1').toLowerCase()
        if (!existing.some(w => w.id === id)) {
          await officeCall('PUT settings/:block', {
            block: 'workspaces',
            body: {
              value: [...existing, {
                id, repository: repoPath, baseBranch: wsProbe?.baseBranch || 'main', branchPrefix: 'agent/', isolation: 'I2',
                ...(wsProbe?.suggestedVerifyCommands.length ? { verifyCommands: [...wsProbe.suggestedVerifyCommands] } : {}),
              }],
              revision: st.blocks.workspaces.revision,
            },
          })
        }
      }
      onCompleted()
    } catch (err) { setNotice(err instanceof Error ? err.message : String(err)) } finally { setBusy(false) }
  }

  return (
    <DiegeticModal open={open} title="欢迎使用 DSH 私人秘书" subtitle="本地 BYOK · 密钥仅存于本机凭据库" variant="walnut" width={780} onClose={onSkip}>
      <form onSubmit={e => { void submitAll(e) }} style={{ display: 'grid', gap: 12 }}>
        {notice && <div style={{ ...DIEGETIC_WALNUT_CARD, backgroundColor: OFFICE_THEME.bgDeep, fontSize: 12, color: OFFICE_THEME.borderGold }}>{notice}</div>}
        <div style={card}>
          <strong style={{ fontSize: 13, color: OFFICE_THEME.borderGold }}>1. 选择模型服务商（官方预设免填 URL，或选自定义接口）</strong>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {presets.map(p => (
              <button key={p.id} type="button" className="dsh-px-btn" style={nineSliceButtonStyle(presetId === p.id)} onClick={() => selectPreset(p.id)}>{p.name}</button>
            ))}
          </div>
          <div style={{ fontSize: 11, opacity: 0.85 }}>{selectedPreset.description}</div>
          {!showCustomUrl && presetId !== 'custom' ? (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, opacity: 0.85 }}>
              <span>已预置地址：<code style={{ fontFamily: PIXEL_MONO_FONT }}>{baseURL}</code></span>
              <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(false)} onClick={() => setShowCustomUrl(true)}>自定义地址 / 协议</button>
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
              <label style={{ fontSize: 11 }}>接口地址 Base URL<input aria-label="向导 Base URL" style={{ ...inp, fontFamily: PIXEL_MONO_FONT }} value={baseURL} onChange={e => setBaseURL(e.target.value)} placeholder="https://api.example.com/v1" /></label>
              <label style={{ fontSize: 11 }}>协议<select aria-label="向导协议" style={inp} value={api} onChange={e => setApi(e.target.value as ProviderApiProtocol)}>
                <option value="openai-completions">OpenAI 兼容</option><option value="openai-responses">OpenAI Responses</option><option value="anthropic-messages">Anthropic Claude</option><option value="google-generative-ai">Gemini</option>
              </select></label>
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 8, alignItems: 'end' }}>
            <label style={{ fontSize: 11 }}>API Key
              <input aria-label="向导 API Key" type="password" style={inp} value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={isLocal ? '本地服务可留空' : 'sk-...'} />
            </label>
            <label style={{ fontSize: 11 }}>默认模型 ID
              <input aria-label="向导模型 ID" list="wizard-model-opts" style={{ ...inp, fontFamily: PIXEL_MONO_FONT }} value={modelId} onChange={e => setModelId(e.target.value)} placeholder="deepseek-chat" />
            </label>
            <button type="button" className="dsh-px-btn" disabled={busy || !baseURL.trim()} style={nineSliceButtonStyle(false, busy)} onClick={() => { void testEndpoint() }}>验证并拉取</button>
          </div>
          <datalist id="wizard-model-opts">
            {(discovered.length ? discovered : selectedPreset.defaultModels).map(m => <option key={m.id} value={m.id} label={m.name} />)}
          </datalist>
        </div>

        <div style={card}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12 }}><strong>2. 绑定第一个项目目录（可选）</strong> — {wsProbe ? `${wsProbe.path}` : '稍后在「门牌簿 / 机要柜」也可随时添加'}</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy)} onClick={() => { void pickFolder() }}>选择文件夹…</button>
              <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(showManualWs)} onClick={() => setShowManualWs(v => !v)}>手动填路径</button>
            </div>
          </div>
          {wsProbe && !wsProbe.isGitRepo && wsProbe.canInitGit && (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11 }}>
              <span style={{ color: OFFICE_THEME.stuck }}>所选目录尚未初始化 Git 仓库</span>
              <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'warn')} onClick={() => { void initGit() }}>一键初始化 Git</button>
            </div>
          )}
          {showManualWs && (
            <input aria-label="向导项目目录" style={{ ...inp, fontFamily: PIXEL_MONO_FONT }} value={manualWsPath} onChange={e => setManualWsPath(e.target.value)} placeholder="/Users/.../my-project" />
          )}
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false)} onClick={onSkip}>稍后再配</button>
          <button type="submit" className="dsh-px-btn" disabled={!canSubmit} style={nineSliceButtonStyle(false, !canSubmit, 'gold')}>完成配置并进入办公室</button>
        </div>
      </form>
    </DiegeticModal>
  )
}
