/** 首次上手引导浮层：预设一键填 Key 或自定义 URL，「获取模型」与「检测连通」正交拆分，保存自动初始化与子仓库发现。 */
import { type FormEvent, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { ProviderApiProtocol } from '../app/byok-presets.ts'
import type { DirectoryProbeResult } from '../app/system-dialog.ts'
import { DiegeticModal, OFFICE_THEME, officeCall } from './office-api.tsx'
import {
  type BannerTone, DIEGETIC_DARK_INPUT, DIEGETIC_WALNUT_CARD, DS, FIELD_LABEL_STYLE,
  PIXEL_MONO_FONT, SECTION_TITLE_STYLE, chipButtonStyle, nineSliceButtonStyle, statusBannerStyle,
} from './ui-skin.tsx'

type ProvidersView = ApiResponse<'GET providers'>
type BusyAction = 'fetch' | 'probe' | 'pick' | 'submit' | null
const card = { ...DIEGETIC_WALNUT_CARD, display: 'grid', gap: DS.space.md } as const
const inp = { ...DIEGETIC_DARK_INPUT } as const
const firstModel = (raw: string) => raw.split(/[\n,]+/).map(s => s.trim()).find(Boolean) ?? ''

export interface OnboardingWizardProps {
  readonly open: boolean
  readonly providersView: ProvidersView
  readonly onCompleted: () => void
  readonly onSkip: () => void
}

export function OnboardingWizard({ open, providersView, onCompleted, onSkip }: OnboardingWizardProps) {
  const presets = providersView.presets, first = presets[0]!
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
  const [notice, setNotice] = useState<{ tone: BannerTone; text: string } | null>(null)
  const [probeBanner, setProbeBanner] = useState<{ tone: BannerTone; text: string } | null>(null)
  const [action, setAction] = useState<BusyAction>(null)
  const busy = action !== null

  const selectedPreset = presets.find(p => p.id === presetId) ?? first
  const selectPreset = (id: string) => {
    const p = presets.find(x => x.id === id); if (!p) return
    setPresetId(p.id); setApi(p.api); setBaseURL(p.baseURL); setModelId(p.defaultModels[0]?.id ?? '')
    setShowCustomUrl(p.id === 'custom'); setDiscovered([]); setNotice(null); setProbeBanner(null)
  }

  const fetchModels = async () => {
    if (busy) return
    setAction('fetch'); setProbeBanner(null)
    try {
      const res = await officeCall('POST providers/test', { body: { api, baseURL, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) } })
      if (res.ok) {
        setDiscovered(res.discovered)
        if (!modelId.trim() && res.discovered[0]) setModelId(res.discovered[0].id)
        setProbeBanner({ tone: 'ok', text: res.message || `已获取 ${res.discovered.length} 个可用模型` })
      } else {
        setProbeBanner({ tone: 'warn', text: res.error || '未能获取模型列表，可手动填写模型 ID 后点「检测连通」' })
      }
    } catch (err) { setProbeBanner({ tone: 'error', text: err instanceof Error ? err.message : String(err) }) } finally { setAction(null) }
  }

  const probeEndpoint = async () => {
    const targetModel = firstModel(modelId)
    if (busy) return
    if (!targetModel) { setProbeBanner({ tone: 'warn', text: '请先填写或选择一个模型 ID 再检测连通' }); return }
    setAction('probe'); setProbeBanner(null)
    try {
      const res = await officeCall('POST providers/probe', {
        body: { api, baseURL, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), modelId: targetModel },
      })
      setProbeBanner({ tone: res.ok ? 'ok' : 'error', text: res.ok ? (res.message || `连通正常 (${res.latencyMs} ms)`) : (res.error || '连通检测失败') })
    } catch (err) { setProbeBanner({ tone: 'error', text: err instanceof Error ? err.message : String(err) }) } finally { setAction(null) }
  }

  const pickFolder = async () => {
    if (busy) return
    setAction('pick'); setNotice(null)
    try {
      const res = await officeCall('POST system/pick-directory', { body: { prompt: '选择你的首个项目工作区目录（支持左下角新建）' } })
      if (res.cancelled) return
      if (!res.supported || res.busy) { setShowManualWs(true); setNotice({ tone: 'info', text: res.reason || '请手动输入目录路径' }); return }
      if (res.probe) { setWsProbe(res.probe); setWsId(res.probe.suggestedId) }
    } catch (err) { setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) }) } finally { setAction(null) }
  }

  const selectNestedRepo = async (path: string) => {
    if (busy) return
    setAction('pick'); setNotice(null)
    try {
      const probed = await officeCall('POST system/probe-directory', { body: { path } })
      setWsProbe(probed); setWsId(probed.suggestedId)
    } catch (err) { setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) }) } finally { setAction(null) }
  }

  const resolveReadyWorkspace = async (): Promise<DirectoryProbeResult | null> => {
    const manual = manualWsPath.trim()
    let cur = wsProbe
    if (manual && cur?.path !== manual) cur = await officeCall('POST system/probe-directory', { body: { path: manual } })
    if (!cur) return null
    if (!cur.isDirectory) throw new Error(cur.initBlockReason || '所选目录不存在或不是有效文件夹')
    if (!cur.isGitRepo || !cur.hasCommits) {
      if (!cur.canInitGit) throw new Error(cur.initBlockReason || '该目录不允许初始化 Git 仓库，请点选子项目或另选文件夹')
      cur = await officeCall('POST system/init-git-repo', { body: { path: cur.path } })
      setWsProbe(cur)
    }
    return cur
  }

  const isLocal = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)/i.test(baseURL.trim())
  const canSubmit = !busy && /^https?:\/\/\S+$/i.test(baseURL.trim()) && modelId.trim().length > 0 && (Boolean(apiKey.trim()) || isLocal)

  const submitAll = async (e: FormEvent) => {
    e.preventDefault(); if (!canSubmit) return
    setAction('submit'); setNotice(null)
    try {
      const readyWs = await resolveReadyWorkspace()
      const providerId = presetId === 'custom' ? 'custom-api' : presetId, target = modelId.trim()
      const models = selectedPreset.defaultModels.some(m => m.id === target)
        ? selectedPreset.defaultModels : [{ id: target, name: target }, ...selectedPreset.defaultModels]
      await officeCall('PUT providers/:id', {
        id: providerId,
        body: {
          displayName: selectedPreset.name, presetId, api, baseURL: baseURL.trim(),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), models, setAsDefault: true, defaultModel: target,
        },
      })
      if (readyWs) {
        const st = await officeCall('GET settings'), existing = st.blocks.workspaces.value ?? []
        const id = (wsId.trim() || readyWs.suggestedId || 'ws-1').toLowerCase()
        if (!existing.some(w => w.id === id)) {
          await officeCall('PUT settings/:block', {
            block: 'workspaces',
            body: {
              value: [...existing, {
                id, repository: readyWs.gitRoot || readyWs.path, baseBranch: readyWs.baseBranch || 'main',
                branchPrefix: 'agent/', isolation: 'I2',
                ...(readyWs.suggestedVerifyCommands.length ? { verifyCommands: [...readyWs.suggestedVerifyCommands] } : {}),
              }],
              revision: st.blocks.workspaces.revision,
            },
          })
        }
      }
      onCompleted()
    } catch (err) { setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) }) } finally { setAction(null) }
  }

  const needsAutoInit = Boolean(wsProbe && wsProbe.isDirectory && (!wsProbe.isGitRepo || !wsProbe.hasCommits))

  return (
    <DiegeticModal open={open} title="欢迎使用 DSH 私人秘书" subtitle="本地 BYOK · 密钥仅存于本机凭据库" variant="walnut" width={820} onClose={onSkip}>
      <form onSubmit={e => { void submitAll(e) }} style={{ display: 'grid', gap: 14 }}>
        {notice && <div style={statusBannerStyle(notice.tone)}>{notice.text}</div>}

        <section style={card}>
          <strong style={SECTION_TITLE_STYLE}>1. 选择模型服务商（官方预设免填 URL，或选自定义接口）</strong>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {presets.map(p => (
              <button key={p.id} type="button" className="dsh-chip" style={chipButtonStyle(presetId === p.id)} onClick={() => selectPreset(p.id)}>{p.name}</button>
            ))}
          </div>
          <div style={{ fontSize: DS.font.caption, color: OFFICE_THEME.parchmentSoft }}>{selectedPreset.description}</div>

          {!showCustomUrl && presetId !== 'custom' ? (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: DS.radius.md, background: OFFICE_THEME.bgDeep, border: `1px solid ${OFFICE_THEME.borderWood}` }}>
              <span style={{ fontSize: DS.font.caption, color: OFFICE_THEME.parchmentSoft }}>
                已预置地址：<code style={{ fontFamily: PIXEL_MONO_FONT, fontSize: DS.font.mono, color: OFFICE_THEME.inkCream }}>{baseURL}</code>
              </span>
              <button type="button" className="dsh-px-btn dsh-px-ghost" style={nineSliceButtonStyle(false, false, 'ghost', 'sm')} onClick={() => setShowCustomUrl(true)}>自定义地址 / 协议</button>
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 12 }}>
              <label style={FIELD_LABEL_STYLE}>接口地址 Base URL
                <input aria-label="向导 Base URL" className="dsh-px-input" style={{ ...inp, fontFamily: PIXEL_MONO_FONT, fontSize: DS.font.mono }} value={baseURL} onChange={e => setBaseURL(e.target.value)} placeholder="https://api.example.com/v1" />
              </label>
              <label style={FIELD_LABEL_STYLE}>线协议
                <select aria-label="向导协议" className="dsh-px-input" style={inp} value={api} onChange={e => setApi(e.target.value as ProviderApiProtocol)}>
                  <option value="openai-completions">OpenAI 兼容</option><option value="openai-responses">OpenAI Responses</option><option value="anthropic-messages">Anthropic Claude</option><option value="google-generative-ai">Gemini</option>
                </select>
              </label>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto auto', gap: 8, alignItems: 'end' }}>
            <label style={FIELD_LABEL_STYLE}>API Key
              <input aria-label="向导 API Key" className="dsh-px-input" type="password" style={inp} value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={isLocal ? '本地服务可留空' : 'sk-...'} />
            </label>
            <label style={FIELD_LABEL_STYLE}>默认模型 ID
              <input aria-label="向导模型 ID" className="dsh-px-input" list="wizard-model-opts" style={{ ...inp, fontFamily: PIXEL_MONO_FONT, fontSize: DS.font.mono }} value={modelId} onChange={e => setModelId(e.target.value)} placeholder="deepseek-chat" />
            </label>
            <button type="button" className="dsh-px-btn" disabled={busy || !baseURL.trim()} style={nineSliceButtonStyle(false, busy || !baseURL.trim(), 'wood')} onClick={() => { void fetchModels() }}>
              {action === 'fetch' ? '获取中…' : '获取模型'}
            </button>
            <button type="button" className="dsh-px-btn" disabled={busy || !baseURL.trim() || !modelId.trim()} style={nineSliceButtonStyle(false, busy || !baseURL.trim() || !modelId.trim(), 'wood')} onClick={() => { void probeEndpoint() }}>
              {action === 'probe' ? '检测中…' : '检测连通'}
            </button>
          </div>
          <datalist id="wizard-model-opts">
            {(discovered.length ? discovered : selectedPreset.defaultModels).map(m => <option key={m.id} value={m.id} label={m.name} />)}
          </datalist>
          {discovered.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {discovered.slice(0, 12).map(m => (
                <button key={m.id} type="button" className="dsh-chip" style={chipButtonStyle(modelId === m.id)} onClick={() => setModelId(m.id)}>{m.id}</button>
              ))}
            </div>
          )}
          {probeBanner && <div style={statusBannerStyle(probeBanner.tone)}>{probeBanner.tone === 'ok' ? '● ' : ''}{probeBanner.text}</div>}
        </section>

        <section style={card}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <strong style={SECTION_TITLE_STYLE}>2. 绑定第一个项目目录（可选）</strong>
              <div style={{ fontSize: DS.font.caption, color: OFFICE_THEME.parchmentSoft, marginTop: 4 }}>
                {wsProbe ? <code style={{ fontFamily: PIXEL_MONO_FONT, fontSize: DS.font.mono, color: OFFICE_THEME.inkCream }}>{wsProbe.path}</code> : '稍后在「门牌簿 / 机要柜」也可随时添加'}
              </div>
              {needsAutoInit && wsProbe?.canInitGit && wsProbe.isEmpty && (
                <div style={{ fontSize: DS.font.caption, color: OFFICE_THEME.parchmentSoft, marginTop: 4 }}>
                  空白目录 · 完成配置时将自动初始化本地 Git 仓库
                </div>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'wood')} onClick={() => { void pickFolder() }}>选择文件夹…</button>
              <button type="button" className="dsh-px-btn dsh-px-ghost" style={nineSliceButtonStyle(showManualWs, false, 'ghost')} onClick={() => setShowManualWs(v => !v)}>手动填路径</button>
            </div>
          </div>
          {needsAutoInit && !wsProbe?.canInitGit && (wsProbe?.nestedGitRepos?.length ? (
            <div style={{ ...statusBannerStyle('info'), display: 'grid', gap: 8 }}>
              <span style={{ color: OFFICE_THEME.inkCream }}>当前文件夹本身不是 Git 仓库，但在其下检测到 {wsProbe.nestedGitRepos.length} 个 Git 项目，点选即可直接绑定：</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {wsProbe.nestedGitRepos.map(repo => (
                  <button key={repo.path} type="button" className="dsh-chip" disabled={busy} style={chipButtonStyle(false, busy)} onClick={() => { void selectNestedRepo(repo.path) }}>{repo.name}</button>
                ))}
              </div>
            </div>
          ) : (
            <div style={statusBannerStyle('error')}>{wsProbe?.initBlockReason || '该目录不允许自动初始化 Git 仓库'}</div>
          ))}
          {needsAutoInit && wsProbe?.canInitGit && !wsProbe.isEmpty && (
            <div style={statusBannerStyle('info')}>该目录已有文件且未初始化 Git；完成配置时将自动建空基线，原有未提交文件不会进入工蜂工作树</div>
          )}
          {showManualWs && (
            <input aria-label="向导项目目录" className="dsh-px-input" style={{ ...inp, fontFamily: PIXEL_MONO_FONT, fontSize: DS.font.mono }} value={manualWsPath} onChange={e => setManualWsPath(e.target.value)} placeholder="/Users/.../my-project" />
          )}
        </section>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 4 }}>
          <button type="button" className="dsh-px-btn dsh-px-ghost" disabled={busy} style={nineSliceButtonStyle(false, busy, 'ghost')} onClick={onSkip}>稍后再配</button>
          <button type="submit" className="dsh-px-btn" disabled={!canSubmit} style={nineSliceButtonStyle(false, !canSubmit, 'gold')}>完成配置并进入办公室</button>
        </div>
      </form>
    </DiegeticModal>
  )
}
