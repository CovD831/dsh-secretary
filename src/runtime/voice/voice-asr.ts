/** 双模可插拔语音识别引擎：复用 Vault BYOK 云端 ASR 或本地离线模型，并基于工作区词表纠偏技术术语。 */
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { ConnectorVault, scrubSecretsFromText } from '../connectors/vault.ts'
import { normUrl, ProviderSecretStore, type StoredProviderConfig } from '../provider-store.ts'

export type VoiceMode = 'auto' | 'cloud' | 'local'
export type LocalVoiceEngine = 'sherpa-onnx' | 'whisper-cli'

export const VoiceConfigSchema = z.object({
  mode: z.enum(['auto', 'cloud', 'local']).default('auto'),
  providerId: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  localEngine: z.enum(['sherpa-onnx', 'whisper-cli']).optional(),
  localBin: z.string().trim().min(1).optional(),
  localModelDir: z.string().trim().min(1).optional(),
  refineTerms: z.boolean().default(true),
})
export type VoiceConfig = z.infer<typeof VoiceConfigSchema>

export interface VoiceStatusView {
  readonly ok: true
  readonly ready: boolean
  readonly activeBackend: 'cloud' | 'local' | 'unconfigured'
  readonly cloudAvailable: boolean
  readonly cloudProviderId?: string
  readonly cloudModel?: string
  readonly localAvailable: boolean
  readonly localEngine?: LocalVoiceEngine
  readonly refineTerms: boolean
  readonly config: VoiceConfig
  readonly reason?: string
}

export interface VoiceTranscribeResult {
  readonly ok: true
  readonly text: string
  readonly rawText: string
  readonly backend: 'cloud' | 'local'
  readonly model: string
  readonly durationMs: number
  readonly matchedTerms: readonly string[]
}

export interface VoiceRuntimeDeps {
  readonly stateDir: string
  readonly vault: ConnectorVault
  readonly fetchImpl?: typeof fetch
  readonly execFileImpl?: typeof execFile
  readonly now?: () => number
  readonly getVaultSecrets?: () => readonly string[]
}

const SENSITIVE_PATH_RE = /(?:^|\/)\.(?:ssh|aws|gnupg|env)(?:$|\/|\.)|connectors\/vault\.|\0/i
const MIME_EXT_MAP: Readonly<Record<string, string>> = {
  'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/ogg': 'ogg', 'audio/flac': 'flac',
}
const MAX_AUDIO_BYTES = 12 * 1024 * 1024
const MIN_AUDIO_BYTES = 64
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'lib', '.dsh', '.pi', '.artifacts', 'coverage'])
const httpErr = (statusCode: number, code: string, msg: string) => Object.assign(new Error(msg), { statusCode, code })
const voiceConfigPath = (stateDir: string) => join(stateDir, 'voice.json')

export function loadVoiceConfig(stateDir: string): VoiceConfig {
  const path = voiceConfigPath(stateDir)
  if (!existsSync(path)) return VoiceConfigSchema.parse({})
  try {
    return VoiceConfigSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return VoiceConfigSchema.parse({})
  }
}

export function saveVoiceConfig(stateDir: string, input: unknown): VoiceConfig {
  const parsed = VoiceConfigSchema.safeParse(input)
  if (!parsed.success) throw httpErr(400, 'invalid_voice_config', parsed.error.issues[0]?.message ?? '语音配置格式非法')
  const cfg = parsed.data
  if (cfg.localBin && SENSITIVE_PATH_RE.test(cfg.localBin.replace(/\\/g, '/'))) throw httpErr(400, 'forbidden_path', 'localBin 路径触及受保护敏感目录')
  if (cfg.localModelDir && SENSITIVE_PATH_RE.test(cfg.localModelDir.replace(/\\/g, '/'))) throw httpErr(400, 'forbidden_path', 'localModelDir 路径触及受保护敏感目录')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const target = voiceConfigPath(stateDir), tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, target)
  chmodSync(target, 0o600)
  return cfg
}

function findBinInPath(names: readonly string[]): { readonly engine: LocalVoiceEngine; readonly bin: string } | undefined {
  const dirs = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean)
  for (const name of names) {
    for (const dir of dirs) {
      const full = join(dir, name)
      if (existsSync(full)) return { engine: name.includes('whisper') ? 'whisper-cli' : 'sherpa-onnx', bin: full }
    }
  }
  return undefined
}

function resolveCloudTarget(stateDir: string, vault: ConnectorVault, cfg: VoiceConfig): { readonly provider: StoredProviderConfig; readonly apiKey: string; readonly model: string } | undefined {
  const store = new ProviderSecretStore(join(stateDir, 'models'), vault)
  const providers = store.loadProviders()
  const usable = providers.filter(p => {
    if (p.api !== 'openai-completions' && p.api !== 'openai-responses') return false
    const hasKey = store.resolveEnabledKeys(p).some(k => Boolean(k.apiKey))
    const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(p.baseUrl)
    return hasKey || isLocal
  })
  const inferModel = (p: StoredProviderConfig): string => {
    if (cfg.model) return cfg.model
    const url = p.baseUrl.toLowerCase()
    if (url.includes('siliconflow.cn')) return 'FunAudioLLM/SenseVoiceSmall'
    if (url.includes('groq.com')) return 'whisper-large-v3-turbo'
    return p.models.find(m => /(?:sensevoice|whisper|paraformer|asr|transcribe)/i.test(m.id))?.id ?? 'whisper-1'
  }
  if (cfg.providerId) {
    const picked = usable.find(p => p.id === cfg.providerId)
    if (!picked) return undefined
    const key = store.resolveEnabledKeys(picked).find(k => Boolean(k.apiKey))?.apiKey ?? 'local-no-key'
    return { provider: picked, apiKey: key, model: inferModel(picked) }
  }
  const picked = usable.find(p => p.baseUrl.toLowerCase().includes('siliconflow.cn'))
    ?? usable.find(p => p.baseUrl.toLowerCase().includes('groq.com'))
    ?? usable.find(p => p.models.some(m => /(?:sensevoice|whisper|paraformer|asr|transcribe)/i.test(m.id)))
    ?? usable[0]
  if (!picked) return undefined
  const key = store.resolveEnabledKeys(picked).find(k => Boolean(k.apiKey))?.apiKey ?? 'local-no-key'
  return { provider: picked, apiKey: key, model: inferModel(picked) }
}

function resolveLocalTarget(stateDir: string, cfg: VoiceConfig): { readonly engine: LocalVoiceEngine; readonly bin: string; readonly modelDir: string } | undefined {
  const engineHint = cfg.localEngine
  const binInfo = cfg.localBin
    ? (existsSync(cfg.localBin) ? { engine: engineHint ?? (cfg.localBin.includes('whisper') ? 'whisper-cli' : 'sherpa-onnx'), bin: cfg.localBin } : undefined)
    : findBinInPath(engineHint === 'whisper-cli' ? ['whisper-cli', 'sherpa-onnx-offline'] : ['sherpa-onnx-offline', 'whisper-cli'])
  const modelDir = cfg.localModelDir ?? join(stateDir, 'models', 'sensevoice')
  const hasModel = existsSync(modelDir) && (statSync(modelDir).isFile() || readdirSync(modelDir).length > 0)
  if (!binInfo || !hasModel) return undefined
  return { engine: engineHint ?? binInfo.engine, bin: binInfo.bin, modelDir }
}

export function probeVoiceStatus(stateDir: string, vault: ConnectorVault): VoiceStatusView {
  const cfg = loadVoiceConfig(stateDir), cloud = resolveCloudTarget(stateDir, vault, cfg), local = resolveLocalTarget(stateDir, cfg)
  const cloudAvailable = Boolean(cloud), localAvailable = Boolean(local)
  let activeBackend: VoiceStatusView['activeBackend'] = 'unconfigured'
  if (cfg.mode === 'local' && localAvailable) activeBackend = 'local'
  else if (cfg.mode === 'cloud' && cloudAvailable) activeBackend = 'cloud'
  else if (cfg.mode === 'auto') activeBackend = cloudAvailable ? 'cloud' : (localAvailable ? 'local' : 'unconfigured')
  const reason = activeBackend === 'unconfigured'
    ? (cfg.mode === 'local' ? '未检测到本地 sherpa-onnx-offline / whisper-cli 或离线语音模型目录' : '尚未配置支持语音识别的云端接口（如硅基流动 SiliconFlow / OpenAI）或本地离线语音模型')
    : undefined
  return {
    ok: true, ready: activeBackend !== 'unconfigured', activeBackend, cloudAvailable,
    ...(cloud ? { cloudProviderId: cloud.provider.id, cloudModel: cloud.model } : {}),
    localAvailable, ...(local ? { localEngine: local.engine } : {}),
    refineTerms: cfg.refineTerms, config: cfg, ...(reason ? { reason } : {}),
  }
}

export function collectWorkspaceTerms(workDir?: string, maxTerms = 48): string[] {
  if (!workDir || !existsSync(workDir)) return []
  const seen = new Set<string>()
  const walk = (dir: string, depth: number) => {
    if (depth > 2 || seen.size >= maxTerms) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (seen.size >= maxTerms) break
      if (ent.name.startsWith('.') || IGNORED_DIRS.has(ent.name)) continue
      const stem = ent.isFile() ? ent.name.slice(0, ent.name.length - extname(ent.name).length) : ent.name
      if (/^[A-Za-z][A-Za-z0-9._-]{2,39}$/.test(stem)) seen.add(stem)
      if (ent.isDirectory()) walk(join(dir, ent.name), depth + 1)
    }
  }
  walk(workDir, 0)
  return [...seen]
}

export function alignTranscriptWithTerms(rawText: string, terms: readonly string[]): { readonly text: string; readonly matchedTerms: readonly string[] } {
  let out = rawText
  const matched: string[] = []
  const ordered = [...terms].sort((a, b) => b.length - a.length)
  for (const term of ordered) {
    const tokens = term.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[-_.\s]+/).filter(Boolean)
    if (tokens.length < 2) continue
    const sep = term.includes('-') || term.includes('_') || term.includes('.') ? '[\\s_-]+' : '[\\s_-]*'
    const pattern = `(?<![A-Za-z0-9])${tokens.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(sep)}(?![A-Za-z0-9])`
    const re = new RegExp(pattern, 'gi')
    let hit = false
    const next = out.replace(re, cur => { hit = true; return cur === term ? cur : term })
    if (hit) { out = next; matched.push(term) }
  }
  return { text: out, matchedTerms: matched }
}

function runLocalExec(impl: typeof execFile, bin: string, args: readonly string[]): Promise<string> {
  return new Promise((resolveOut, rejectOut) => {
    impl(bin, [...args], { timeout: 25_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) rejectOut(new Error(String(stderr || err.message || err)))
      else resolveOut(String(stdout ?? ''))
    })
  })
}

export async function transcribeVoiceAudio(
  deps: VoiceRuntimeDeps,
  input: { readonly audioBase64: string; readonly mimeType: string; readonly language?: string; readonly workDir?: string },
): Promise<VoiceTranscribeResult> {
  const startedAt = (deps.now ?? Date.now)()
  const baseMime = input.mimeType.split(';')[0]!.trim().toLowerCase()
  const ext = MIME_EXT_MAP[baseMime]
  if (!ext) throw httpErr(400, 'unsupported_audio_mime', `不支持的音频格式: ${input.mimeType}`)
  const cleanB64 = input.audioBase64.replace(/^data:[^,]+;base64,/i, '').trim()
  const buf = Buffer.from(cleanB64, 'base64')
  if (buf.byteLength < MIN_AUDIO_BYTES) throw httpErr(400, 'audio_too_short', '录音片段过短或内容为空，请按住多说几句再试')
  if (buf.byteLength > MAX_AUDIO_BYTES) throw httpErr(413, 'audio_too_large', '单段语音超出 12MB 上限')

  const cfg = loadVoiceConfig(deps.stateDir), status = probeVoiceStatus(deps.stateDir, deps.vault)
  const secrets = deps.getVaultSecrets?.() ?? deps.vault.allValues()
  if (status.activeBackend === 'unconfigured') throw httpErr(503, 'voice_unconfigured', status.reason ?? '语音识别后端尚未配置')

  const terms = cfg.refineTerms ? collectWorkspaceTerms(input.workDir) : []
  let rawText = '', modelUsed = ''
  if (status.activeBackend === 'cloud') {
    const target = resolveCloudTarget(deps.stateDir, deps.vault, cfg)!
    modelUsed = target.model
    const form = new FormData()
    form.append('file', new Blob([buf], { type: baseMime }), `voice.${ext}`)
    form.append('model', target.model)
    if (input.language?.trim()) form.append('language', input.language.trim())
    if (terms.length > 0) form.append('prompt', `代码与项目术语: ${terms.slice(0, 32).join(', ')}`)
    const res = await (deps.fetchImpl ?? fetch)(`${normUrl(target.provider.baseUrl)}/audio/transcriptions`, {
      method: 'POST', headers: { authorization: `Bearer ${target.apiKey}` }, body: form, signal: AbortSignal.timeout(20_000),
    })
    const bodyText = await res.text()
    if (!res.ok) throw httpErr(502, 'voice_upstream_error', scrubSecretsFromText(`语音转写接口返回 ${res.status}: ${bodyText.slice(0, 240)}`, secrets))
    try {
      const parsed = JSON.parse(bodyText) as { text?: unknown }
      rawText = typeof parsed.text === 'string' ? parsed.text.trim() : bodyText.trim()
    } catch { rawText = bodyText.trim() }
  } else {
    const local = resolveLocalTarget(deps.stateDir, cfg)!
    modelUsed = local.engine
    const dir = mkdtempSync(join(tmpdir(), 'dsh-voice-'))
    const file = join(dir, `voice.${ext}`)
    try {
      writeFileSync(file, buf)
      const args = local.engine === 'whisper-cli'
        ? ['-m', local.modelDir, '-f', file, '-nt']
        : [`--model-dir=${local.modelDir}`, file]
      rawText = (await runLocalExec(deps.execFileImpl ?? execFile, local.bin, args)).trim()
    } catch (err) {
      throw httpErr(502, 'voice_local_error', scrubSecretsFromText(`本地语音识别失败: ${err instanceof Error ? err.message : String(err)}`, secrets))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }

  const aligned = cfg.refineTerms ? alignTranscriptWithTerms(rawText, terms) : { text: rawText, matchedTerms: [] }
  const cleanText = scrubSecretsFromText(aligned.text, secrets), cleanRaw = scrubSecretsFromText(rawText, secrets)
  return { ok: true, text: cleanText, rawText: cleanRaw, backend: status.activeBackend, model: modelUsed, durationMs: Math.max(0, (deps.now ?? Date.now)() - startedAt), matchedTerms: aligned.matchedTerms }
}
