/** BYOK 大模型接口管理（模型发现 + 真实对话探活 + `llm-pi-ai` 写入 + `credentials` 密文托管）。 */
import type { Context } from '@deepseek-ai/cordis'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { RoleModel, Settings as AppSettings } from '../policy.ts'
import {
  PROVIDER_PRESETS,
  type ByokModelSpec,
  type ByokProviderPreset,
  type ByokProvidersView,
  type ConfiguredByokProvider,
  type ProbeByokResult,
  type ProviderApiProtocol,
  type SubagentModelSelectionView,
  type UpsertByokProviderInput,
} from './byok-presets.ts'
import type { Settings } from './settings.ts'
import type { Store } from './store.ts'

export { PROVIDER_PRESETS }
export type { ByokModelSpec, ByokProviderPreset, ByokProvidersView, ConfiguredByokProvider, ProbeByokResult, ProviderApiProtocol, SubagentModelSelectionView, UpsertByokProviderInput }

interface SettingsFormsLike {
  readonly writable: boolean
  describe(options?: { redactSecrets?: boolean }): Array<{ ns: string; value: unknown }>
  update(ns: string, patch: object): Promise<void>
  mutate(ns: string, ops: ReadonlyArray<{ op: 'set' | 'unset'; path: readonly string[]; value?: unknown }>): Promise<void>
}
interface CredentialsLike {
  describe(ref: string): Promise<{ configured: boolean; masked?: string }>
  resolve(ref: string): Promise<{ value: string } | undefined>
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

const VALID_PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,40}$/
const OFFICIAL_DEEPSEEK_PROVIDERS = new Set(['deepseek-account', 'deepseek-official'])
export const credentialRefForProvider = (id: string): string => `DSH_BYOK_${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
const normUrl = (url: string): string => url.trim().replace(/\/+$/, '')
const isLocalUrl = (url: string): boolean => /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(url.trim())
const sanitizeSecret = (msg: string, secret?: string): string => {
  let out = secret && secret.trim().length >= 4 ? msg.split(secret.trim()).join('***') : msg
  return out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
}
function servicesOf(ctx: Context | undefined) {
  return {
    settings: ctx?.get?.('settings' as never) as SettingsFormsLike | undefined,
    creds: ctx?.get?.('credentials' as never) as CredentialsLike | undefined,
    llm: ctx?.get?.('llm' as never) as LlmRuntime | undefined,
  }
}
function readSubagentSelection(descriptors: readonly { ns: string; value: unknown }[]): SubagentModelSelectionView {
  const entry = descriptors.find(d => String(d.ns) === 'subagent-model-selection-settings')
  const val = (entry?.value && typeof entry.value === 'object' ? entry.value : {}) as { enabled?: unknown; allowedModels?: Array<{ provider?: unknown; model?: unknown }> }
  const allowedModels = Array.isArray(val.allowedModels)
    ? val.allowedModels.flatMap(item => typeof item?.provider === 'string' && typeof item?.model === 'string' && item.provider && item.model ? [{ provider: item.provider, model: item.model }] : [])
    : []
  return { enabled: val.enabled === true, allowedModels }
}
function readRawProviders(descriptors: readonly { ns: string; value: unknown }[]): Record<string, Record<string, unknown>> {
  const entry = descriptors.find(d => String(d.ns) === 'llm-pi-ai')
  const val = (entry?.value && typeof entry.value === 'object' ? entry.value : {}) as { providers?: unknown }
  return val.providers && typeof val.providers === 'object' && !Array.isArray(val.providers) ? val.providers as Record<string, Record<string, unknown>> : {}
}
const parseModelsList = (modelsRaw: unknown): ByokModelSpec[] => Array.isArray(modelsRaw) ? modelsRaw.flatMap(m => {
  if (!m || typeof m !== 'object') return []
  const item = m as Record<string, unknown>, mid = typeof item['id'] === 'string' ? item['id'].trim() : ''
  if (!mid) return []
  const name = typeof item['name'] === 'string' && item['name'].trim() ? item['name'].trim() : mid
  const re = item['reasoningEfforts'] && typeof item['reasoningEfforts'] === 'object' && !Array.isArray(item['reasoningEfforts']) ? item['reasoningEfforts'] as Record<string, string> : undefined
  return [{ id: mid, name, ...(re ? { reasoningEfforts: re } : {}) }]
}) : []

async function resolveApiKey(ctx: Context | undefined, providerId?: string, rawKey?: string): Promise<string> {
  const direct = rawKey?.trim() ?? ''
  if (direct || !providerId) return direct
  const { settings, creds } = servicesOf(ctx)
  if (!creds) return ''
  const rawProviders = settings ? readRawProviders(settings.describe({ redactSecrets: true })) : {}
  const ref = typeof rawProviders[providerId]?.['apiKeyEnv'] === 'string' ? String(rawProviders[providerId]!['apiKeyEnv']) : credentialRefForProvider(providerId)
  return (await creds.resolve(ref).catch(() => undefined))?.value ?? ''
}

/** 读取当前 DSH profile 中所有自定义/BYOK 模型接口、脱敏凭据状态与子代理选型策略。 */
export async function listByokProviders(ctx: Context | undefined): Promise<ByokProvidersView> {
  const { settings, creds, llm } = servicesOf(ctx)
  const descriptors = settings ? settings.describe({ redactSecrets: true }) : []
  const rawProviders = readRawProviders(descriptors)
  const activeIds = new Set(llm?.listProviders?.().map(p => p.id) ?? [])
  const providers: ConfiguredByokProvider[] = []
  for (const [id, raw] of Object.entries(rawProviders)) {
    if (!raw || typeof raw !== 'object') continue
    const baseURL = typeof raw['baseURL'] === 'string' ? raw['baseURL'] : ''
    const apiKeyEnv = typeof raw['apiKeyEnv'] === 'string' && raw['apiKeyEnv'] ? raw['apiKeyEnv'] : credentialRefForProvider(id)
    const apiRaw = typeof raw['api'] === 'string' ? raw['api'] : 'openai-completions'
    const api = (['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'].includes(apiRaw) ? apiRaw : 'openai-completions') as ProviderApiProtocol
    const credInfo = creds
      ? await creds.describe(apiKeyEnv).catch((): { configured: boolean; masked?: string } => ({ configured: false }))
      : { configured: false }
    const matchedPreset = PROVIDER_PRESETS.find(p => p.id !== 'custom' && (p.id === id || (p.baseURL && normUrl(p.baseURL) === normUrl(baseURL))))
    providers.push({
      id, displayName: typeof raw['displayName'] === 'string' && raw['displayName'] ? raw['displayName'] : (matchedPreset?.name ?? id),
      ...(matchedPreset ? { presetId: matchedPreset.id } : {}), api, baseURL, apiKeyEnv, keyConfigured: credInfo.configured,
      ...(credInfo.masked ? { keyMasked: credInfo.masked } : {}), models: parseModelsList(raw['models']), activeInLlm: activeIds.has(id),
    })
  }
  const writable = Boolean(settings?.writable && creds)
  return {
    writable, presets: PROVIDER_PRESETS, providers, subagentModels: readSubagentSelection(descriptors),
    needsSetup: writable && !providers.some(p => p.models.length > 0 && (p.keyConfigured || isLocalUrl(p.baseURL))),
  }
}

/** 仅向厂商 `/models` 端点拉取可用模型列表，用于“获取模型”按钮。 */
export async function testByokProvider(
  ctx: Context | undefined,
  input: { readonly providerId?: string; readonly api: ProviderApiProtocol; readonly baseURL: string; readonly apiKey?: string },
): Promise<{ readonly ok: boolean; readonly discoveryFailed?: boolean; readonly discovered: readonly ByokModelSpec[]; readonly message?: string; readonly error?: string }> {
  const { llm } = servicesOf(ctx)
  const url = normUrl(input.baseURL)
  if (!/^https?:\/\/\S+$/i.test(url)) return { ok: false, discovered: [], error: '请填写有效的 http(s) 接口地址（Base URL）' }
  if (!llm || typeof llm.discoverModels !== 'function') return { ok: false, discovered: [], error: '当前宿主运行环境未开启模型目录拉取' }
  const key = await resolveApiKey(ctx, input.providerId, input.apiKey)
  try {
    const models = await llm.discoverModels('llm-pi-ai', { baseURL: url, api: input.api, ...(key ? { apiKey: key } : {}) }, AbortSignal.timeout(15_000))
    const discovered = models.map(m => ({ id: m.id, name: m.name || m.id }))
    return { ok: true, discovered, message: `已获取 ${discovered.length} 个可用模型` }
  } catch (err) {
    const rawMsg = sanitizeSecret(err instanceof Error ? err.message : String(err), key)
    if (/\b401\b|\b403\b|unauthorized|invalid.*api.?key|authentication/i.test(rawMsg)) {
      return { ok: false, discoveryFailed: true, discovered: [], error: `API Key 鉴权失败（${rawMsg}）` }
    }
    return { ok: false, discoveryFailed: true, discovered: [], error: `未能获取模型列表（可手动填写模型 ID 后点「检测连通」）：${rawMsg}` }
  }
}

function buildProbeRequest(api: ProviderApiProtocol, url: string, model: string, key: string): { endpoint: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (api === 'anthropic-messages') {
    if (key) headers['x-api-key'] = key
    headers['anthropic-version'] = '2023-06-01'
    const endpoint = url.endsWith('/messages') ? url : url.endsWith('/v1') ? `${url}/messages` : `${url}/v1/messages`
    return { endpoint, headers, body: { model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] } }
  }
  if (api === 'google-generative-ai') {
    if (key) headers['x-goog-api-key'] = key
    const base = /\/v1(?:beta)?$/i.test(url) ? url : `${url}/v1beta`
    return {
      endpoint: `${base}/models/${encodeURIComponent(model)}:generateContent`,
      headers,
      body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1 } },
    }
  }
  if (key) headers['authorization'] = `Bearer ${key}`
  if (api === 'openai-responses') {
    return { endpoint: url.endsWith('/responses') ? url : `${url}/responses`, headers, body: { model, input: 'hi', max_output_tokens: 16, stream: false } }
  }
  return { endpoint: url.endsWith('/chat/completions') ? url : `${url}/chat/completions`, headers, body: { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false } }
}

function extractProbeDetail(raw: string, key: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const parsed = JSON.parse(trimmed) as { error?: { message?: unknown } | string; message?: unknown; detail?: unknown }
    const msg = typeof parsed.error === 'object' && parsed.error !== null && typeof parsed.error.message === 'string' ? parsed.error.message
      : typeof parsed.error === 'string' ? parsed.error
      : typeof parsed.message === 'string' ? parsed.message
      : typeof parsed.detail === 'string' ? parsed.detail : trimmed
    return sanitizeSecret(msg, key).slice(0, 160)
  } catch {
    return sanitizeSecret(trimmed, key).slice(0, 160)
  }
}

function classifyHttpError(status: number, detail: string): string {
  const suffix = detail ? `：${detail}` : ''
  if (status === 401 || status === 403) return `API Key 鉴权失败 (${status}) — 请检查密钥或权限${suffix}`
  if (status === 402) return `账户余额不足 (402) — 请充值后重试${suffix}`
  if (status === 404) return `接口路径或模型不存在 (404) — 请核对 Base URL 与模型 ID${suffix}`
  if (status === 429) return `触发限流或额度耗尽 (429)${suffix}`
  return `服务端返回 ${status}${suffix}`
}

/** 发送最小 1-token 非流式真实请求检测接口+模型连通性，并返回真实毫秒延迟与中文诊断。 */
export async function probeByokConnectivity(
  ctx: Context | undefined,
  input: { readonly providerId?: string; readonly api: ProviderApiProtocol; readonly baseURL: string; readonly apiKey?: string; readonly modelId: string },
  fetchFn: typeof fetch = fetch,
): Promise<ProbeByokResult> {
  const url = normUrl(input.baseURL), model = input.modelId.trim()
  if (!/^https?:\/\/\S+$/i.test(url)) return { ok: false, latencyMs: 0, model, error: '请填写有效的 http(s) 接口地址（Base URL）' }
  if (!model) return { ok: false, latencyMs: 0, model: '', error: '请先填写或选择一个模型 ID 再检测连通' }
  const key = await resolveApiKey(ctx, input.providerId, input.apiKey)
  const req = buildProbeRequest(input.api, url, model, key)
  const send = (payload: Record<string, unknown>) =>
    fetchFn(req.endpoint, { method: 'POST', headers: req.headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) })
  const t0 = Date.now()
  try {
    let res = await send(req.body), rawErr = ''
    if (!res.ok && input.api === 'openai-completions' && res.status === 400) {
      rawErr = await res.text().catch(() => '')
      if (/max_completion_tokens/i.test(rawErr)) {
        res = await send({ model, messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 16, stream: false })
        rawErr = ''
      }
    }
    const latencyMs = Math.max(1, Date.now() - t0)
    if (res.ok) return { ok: true, latencyMs, status: res.status, model, message: `连通正常 · ${model} (${latencyMs} ms)` }
    const detail = extractProbeDetail(rawErr || await res.text().catch(() => ''), key)
    return { ok: false, latencyMs, status: res.status, model, error: classifyHttpError(res.status, detail) }
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - t0)
    const msg = sanitizeSecret(err instanceof Error ? err.message : String(err), key)
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError' || /timeout|timed out|aborted/i.test(msg))
    return { ok: false, latencyMs, model, error: isTimeout ? '请求超时（>15s），请检查网络、代理或接口地址' : `网络或连接失败：${msg}` }
  }
}

const shouldReplaceRoleModel = (cur: RoleModel | null, setAsDefault?: boolean) => Boolean(setAsDefault || !cur?.provider || !cur.model || OFFICIAL_DEEPSEEK_PROVIDERS.has(cur.provider))

/** 写入/更新一个 BYOK 接口与密钥，并按需设为秘书与执行器默认模型。 */
export async function upsertByokProvider(
  ctx: Context | undefined, store: Pick<Store, 'settings' | 'blockRevision'>, settingsSvc: Pick<Settings, 'save'>, input: UpsertByokProviderInput,
): Promise<ByokProvidersView> {
  const { settings, creds, llm } = servicesOf(ctx)
  if (!settings || !creds || !settings.writable) throw new Error('当前运行环境不支持持久化自定义模型接口')
  const id = input.id.trim().toLowerCase()
  if (!VALID_PROVIDER_ID_RE.test(id)) throw new Error('接口标识只允许小写字母开头、数字和连字符（如 deepseek / my-relay）')
  const baseURL = normUrl(input.baseURL)
  if (!/^https?:\/\/\S+$/i.test(baseURL)) throw new Error('接口地址 Base URL 必须以 http:// 或 https:// 开头')
  const models = input.models.map(m => ({ id: m.id.trim(), name: (m.name || m.id).trim(), ...(m.reasoningEfforts ? { reasoningEfforts: m.reasoningEfforts } : {}) })).filter(m => m.id.length > 0)
  if (models.length === 0) throw new Error('请至少配置一个模型 ID（例如 deepseek-chat）')
  const apiKeyEnv = credentialRefForProvider(id), trimmedKey = input.apiKey?.trim() ?? ''
  if (trimmedKey) await creds.set(apiKeyEnv, trimmedKey)
  const preset = PROVIDER_PRESETS.find(p => p.id === input.presetId || p.id === id)
  await settings.mutate('llm-pi-ai', [{
    op: 'set', path: ['providers', id],
    value: { displayName: input.displayName?.trim() || preset?.name || id, api: input.api, baseURL, apiKeyEnv, models, ...(preset?.compat ? { compat: preset.compat } : {}) },
  }])
  const deadline = Date.now() + 800
  while (llm?.listProviders && !llm.listProviders().some(p => p.id === id) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
  const cur: AppSettings = store.settings(), primary = input.defaultModel?.trim() || models[0]!.id, worker = input.executorModel?.trim() || primary
  if (input.setAsDefault) await settings.update('agent-default-model', { provider: id, model: primary }).catch(() => {})
  if (shouldReplaceRoleModel(cur.eval.model, input.setAsDefault)) {
    const effort = cur.eval.model?.reasoningEffort
    await settingsSvc.save('eval', { ...cur.eval, model: { provider: id, model: primary, ...(effort ? { reasoningEffort: effort } : {}) } }, store.blockRevision('eval'), 'panel')
  }
  if (shouldReplaceRoleModel(cur.executor.model, input.setAsDefault)) {
    await settingsSvc.save('executor', { ...cur.executor, model: { provider: id, model: worker } }, store.blockRevision('executor'), 'panel')
  }
  return listByokProviders(ctx)
}

/** 删除一个已接入的 BYOK 接口及对应本地密钥引用。 */
export async function deleteByokProvider(ctx: Context | undefined, rawId: string): Promise<ByokProvidersView> {
  const { settings, creds } = servicesOf(ctx)
  if (!settings || !creds || !settings.writable) throw new Error('当前运行环境不支持删除自定义模型接口')
  const id = rawId.trim().toLowerCase(), rawProviders = readRawProviders(settings.describe({ redactSecrets: true }))
  const apiKeyEnv = typeof rawProviders[id]?.['apiKeyEnv'] === 'string' && rawProviders[id]!['apiKeyEnv'] ? String(rawProviders[id]!['apiKeyEnv']) : credentialRefForProvider(id)
  await settings.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', id] }])
  await creds.unset(apiKeyEnv).catch(() => {})
  return listByokProviders(ctx)
}

/** 更新 DSH 原生子代理可选模型列表策略。 */
export async function updateSubagentModels(ctx: Context | undefined, input: SubagentModelSelectionView): Promise<ByokProvidersView> {
  const { settings } = servicesOf(ctx)
  if (!settings || !settings.writable) throw new Error('当前运行环境不支持更新子代理模型策略')
  await settings.update('subagent-model-selection-settings', { enabled: input.enabled, allowedModels: input.allowedModels })
  return listByokProviders(ctx)
}
