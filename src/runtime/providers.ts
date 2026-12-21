/** 隔离态 BYOK 模型与厂商管理器（基于 Pi 1.8.0 ModelRuntime，正交分离模型发现与真实探活）。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Api, Model, ModelCost } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { ExternalHarnessId } from './cli-adapters/types.ts'
import type { TextCompletionFn } from '../memory/dreamer-llm.ts'
import type { RoleModel, Settings } from '../policy.ts'
import { redactValue } from '../spine/redact.ts'
import { hydrateByokModelMetadata } from './model-catalog.ts'

export type ProviderApiProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai'

export interface StoredProviderModel {
  readonly id: string; readonly name: string; readonly reasoning?: boolean
  readonly input?: readonly ('text' | 'image')[]; readonly contextWindow?: number; readonly maxTokens?: number; readonly cost?: ModelCost
}
export interface StoredProviderConfig {
  readonly id: string; readonly name: string; readonly api: ProviderApiProtocol
  readonly baseUrl: string; readonly apiKey?: string; readonly models: readonly StoredProviderModel[]
}
export interface PublicProviderView {
  readonly id: string; readonly name: string; readonly api: ProviderApiProtocol
  readonly baseUrl: string; readonly keyConfigured: boolean; readonly keyMasked?: string
  readonly models: readonly StoredProviderModel[]
}
export interface ProbeResult { readonly ok: boolean; readonly latencyMs: number; readonly status?: number; readonly model: string; readonly error?: string }

function maskKey(key?: string): string | undefined {
  const s = key?.trim() ?? ''
  if (!s) return undefined
  if (s.length <= 8) return '***'
  return `${s.slice(0, 4)}***${s.slice(-4)}`
}

const normUrl = (url: string): string => url.trim().replace(/\/+$/, '')
const REASONING_MODEL_RE = /(?:^|\/|-)(?:o[134](?:\b|-)|r1\b|reasoner|thinking|deepseek-v4|glm-5|kimi-k[23]|qwen3|gpt-[56]|claude-(?:3\.7|4|opus|sonnet)|gemini-(?:2\.5|3|4))/i
const LIGHTWEIGHT_MODEL_RE = /(?:^|\/|-)(?:mini|nano|flash|lite|haiku|small|fast|turbo|chat|8b|7b|3b)(?:\b|-)/i
const FLAGSHIP_MODEL_RE = /(?:^|\/|-)(?:opus|pro|max|ultra|reasoner|o[134](?:\b|-)|r1\b|gpt-5(?!-mini|-nano))/i
const NON_CHAT_MODEL_RE = /\b(embedding|embed|tts|whisper|audio|transcribe|image|video|dall-e|moderation|rerank|realtime|speech)\b/i

export type ModelTier = 'configured' | 'lightweight' | 'flagship' | 'fallback'
export interface ResolvedRoleModel {
  readonly model: Model<Api>; readonly roleConfig?: RoleModel; readonly tier: ModelTier
  readonly fallbackToFlagship: boolean; readonly warning?: string
}

/** 推断模型是否支持 reasoning.effort 档位控制（显式配置优先，避免 BYOK 拉取清单缺失标志导致 thinkingLevel 静默失效）。 */
export function inferModelReasoning(modelId: string, explicit?: boolean): boolean {
  return explicit !== undefined ? Boolean(explicit) : REASONING_MODEL_RE.test(modelId)
}

export class ProviderManager {
  readonly modelsDir: string
  private readonly providersPath: string
  private providers = new Map<string, StoredProviderConfig>()
  private revision = 0

  getRevision(): number { return this.revision }
  private constructor(readonly runtime: ModelRuntime, modelsDir: string) {
    this.modelsDir = modelsDir
    this.providersPath = join(modelsDir, 'byok-providers.json')
  }

  static async create(stateDir: string): Promise<ProviderManager> {
    const modelsDir = join(stateDir, 'models')
    mkdirSync(modelsDir, { recursive: true, mode: 0o700 })
    const runtime = await ModelRuntime.create({ authPath: join(modelsDir, 'auth.json'), modelsPath: join(modelsDir, 'models.json'), allowModelNetwork: false, refreshOnCreate: false })
    const mgr = new ProviderManager(runtime, modelsDir)
    mgr.loadFromDisk()
    return mgr
  }

  private loadFromDisk(): void {
    if (!existsSync(this.providersPath)) return
    try {
      const list = JSON.parse(readFileSync(this.providersPath, 'utf8')) as StoredProviderConfig[]
      if (Array.isArray(list)) for (const p of list) this.registerIntoRuntime(p)
    } catch { /* ignore corrupted file */ }
  }

  private saveToDisk(): void {
    writeFileSync(this.providersPath, JSON.stringify([...this.providers.values()], null, 2), { encoding: 'utf8', mode: 0o600 })
  }

  private registerIntoRuntime(cfg: StoredProviderConfig): void {
    this.providers.set(cfg.id, cfg)
    this.runtime.registerProvider(cfg.id, {
      name: cfg.name, baseUrl: normUrl(cfg.baseUrl), apiKey: cfg.apiKey?.trim() || 'local-no-key', api: cfg.api,
      models: cfg.models.map(m => {
        const h = hydrateByokModelMetadata(cfg, m)
        return {
          id: m.id, name: h.name, reasoning: m.reasoning !== undefined ? Boolean(m.reasoning) : (h.reasoning ?? inferModelReasoning(m.id)),
          input: h.input, cost: h.cost, contextWindow: h.contextWindow, maxTokens: h.maxTokens,
          ...(h.compat ? { compat: h.compat } : {}), ...(h.promptCache ? { promptCache: h.promptCache } : {}),
        }
      }),
    })
  }

  upsertProvider(input: StoredProviderConfig): PublicProviderView {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(input.id)) throw Object.assign(new Error(`非法接口 ID "${input.id}"（仅允许小写字母开头，后接小写字母、数字或连字符）`), { statusCode: 400 })
    if (!/^https?:\/\/\S+$/i.test(input.baseUrl.trim())) throw Object.assign(new Error(`非法 Base URL "${input.baseUrl}"（需以 http:// 或 https:// 开头）`), { statusCode: 400 })
    const prev = this.providers.get(input.id)
    const merged: StoredProviderConfig = { ...input, baseUrl: normUrl(input.baseUrl), apiKey: input.apiKey !== undefined ? input.apiKey.trim() : prev?.apiKey }
    this.registerIntoRuntime(merged); this.revision += 1; this.saveToDisk()
    return this.toPublicView(merged)
  }

  removeProvider(id: string): boolean {
    if (!this.providers.has(id)) return false
    this.providers.delete(id); this.runtime.unregisterProvider(id); this.revision += 1; this.saveToDisk()
    return true
  }

  listProviders(): PublicProviderView[] { return [...this.providers.values()].map(p => this.toPublicView(p)) }
  private toPublicView(p: StoredProviderConfig): PublicProviderView {
    const masked = maskKey(p.apiKey)
    return { id: p.id, name: p.name, api: p.api, baseUrl: p.baseUrl, keyConfigured: Boolean(p.apiKey?.trim()), ...(masked ? { keyMasked: masked } : {}), models: p.models }
  }

  private findLightweightModel(exclude?: RoleModel, refCostInput?: number): Model<Api> | undefined {
    const ordered = [...this.providers.values()].sort((a, b) => (a.id === exclude?.provider ? -1 : b.id === exclude?.provider ? 1 : 0))
    const hits: Array<{ m: Model<Api>; sameProvider: boolean }> = []
    for (const p of ordered) {
      for (const spec of p.models) {
        if (exclude && p.id === exclude.provider && spec.id === exclude.model) continue
        if (NON_CHAT_MODEL_RE.test(spec.id)) continue
        const m = this.runtime.getModel(p.id, spec.id)
        if (!m) continue
        const byName = LIGHTWEIGHT_MODEL_RE.test(m.id) && !FLAGSHIP_MODEL_RE.test(m.id)
        const byCost = Boolean(refCostInput && refCostInput > 0 && m.cost.input > 0 && m.cost.input <= refCostInput * 0.4)
        if (byName || byCost) hits.push({ m, sameProvider: p.id === exclude?.provider })
      }
    }
    const priced = hits.filter(h => h.m.cost.input > 0)
    const pool = priced.length > 0 ? priced : hits
    pool.sort((a, b) => Number(b.sameProvider) - Number(a.sameProvider) || a.m.cost.input - b.m.cost.input)
    return pool[0]?.m
  }

  /** 分层解析角色模型：fastWorker/dreamer 未配置时优先自动匹配轻量模型，仅无轻量备选时回退旗舰并附告警。 */
  resolveRoleModelDetailed(role: keyof Settings['models'], settings: Settings): ResolvedRoleModel | undefined {
    const explicit = settings.models[role]
    if (explicit) {
      const m = this.runtime.getModel(explicit.provider, explicit.model)
      if (m) return { model: m, roleConfig: explicit, tier: 'configured', fallbackToFlagship: false }
    }
    const sec = settings.models.secretary
    const secModel = sec ? this.runtime.getModel(sec.provider, sec.model) : undefined
    if (role === 'fastWorker' || role === 'dreamer') {
      if (secModel && LIGHTWEIGHT_MODEL_RE.test(secModel.id) && !NON_CHAT_MODEL_RE.test(secModel.id)) {
        return { model: secModel, roleConfig: sec, tier: 'lightweight', fallbackToFlagship: false }
      }
      const light = this.findLightweightModel(sec, secModel?.cost.input)
      if (light) return { model: light, tier: 'lightweight', fallbackToFlagship: false }
      if (secModel) {
        return {
          model: secModel, roleConfig: sec, tier: 'flagship', fallbackToFlagship: true,
          warning: `角色 ${role} 未配置且未找到轻量模型，已回退到旗舰模型 ${secModel.provider}/${secModel.id}`,
        }
      }
    } else if (secModel) {
      return { model: secModel, roleConfig: sec, tier: 'flagship', fallbackToFlagship: role !== 'secretary' }
    }
    for (const p of this.providers.values()) {
      for (const spec of p.models) {
        if (NON_CHAT_MODEL_RE.test(spec.id)) continue
        const m = this.runtime.getModel(p.id, spec.id)
        if (m) return { model: m, tier: 'fallback', fallbackToFlagship: false }
      }
    }
    return undefined
  }

  resolveRoleModel(role: keyof Settings['models'], settings: Settings): { model: Model<Api>; roleConfig?: RoleModel } | undefined {
    const res = this.resolveRoleModelDetailed(role, settings)
    return res ? { model: res.model, ...(res.roleConfig ? { roleConfig: res.roleConfig } : {}) } : undefined
  }

  /** 按显式 (provider?, model) 精准解析 Pi Model（支持 "provider/model" 复合串与跨源查找）。 */
  resolveExplicitModel(providerId: string | undefined, modelId: string | undefined): Model<Api> | undefined {
    const rawModel = modelId?.trim()
    if (!rawModel) return undefined
    const pid = providerId?.trim()
    if (pid) {
      return this.runtime.getModel(pid, rawModel)
        ?? (rawModel.startsWith(`${pid}/`) ? this.runtime.getModel(pid, rawModel.slice(pid.length + 1)) : undefined)
    }
    const slash = rawModel.indexOf('/')
    if (slash > 0) {
      const prefix = rawModel.slice(0, slash)
      if (this.providers.has(prefix)) {
        const hit = this.runtime.getModel(prefix, rawModel.slice(slash + 1))
        if (hit) return hit
      }
    }
    for (const p of this.providers.values()) {
      const hit = this.runtime.getModel(p.id, rawModel)
      if (hit) return hit
    }
    return undefined
  }

  /** 提供给 MemoryDreamer 的纯单轮无工具文本补全函数。 */
  createTextCompletionFn(getSettings: () => Settings, role: keyof Settings['models'] = 'dreamer'): TextCompletionFn {
    return async ({ system, user, maxTokens, temperature, signal }) => {
      const resolved = this.resolveRoleModel(role, getSettings())
      if (!resolved) return undefined
      const msg = await this.runtime.completeSimple(
        resolved.model,
        { systemPrompt: system, messages: [{ role: 'user', content: [{ type: 'text', text: user }], timestamp: Date.now() }] },
        { ...(maxTokens ? { maxTokens } : {}), ...(temperature !== undefined ? { temperature } : {}), ...(signal ? { signal } : {}) },
      )
      const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      const u = msg.usage
      const usage = u ? {
        input: u.input, output: u.output, total: u.totalTokens,
        ...(u.cacheRead ? { cacheRead: u.cacheRead } : {}), ...(u.cacheWrite ? { cacheWrite: u.cacheWrite } : {}),
        ...(u.cost?.total !== undefined ? { costTotal: u.cost.total } : {}),
      } : undefined
      const out = { text, model: `${resolved.model.provider}/${resolved.model.id}`, ...(usage ? { usage } : {}) }
      return out
    }
  }

  /** 正交动作①：仅向 `/models` 拉取模型清单（绝不冒充连通探活）。 */
  async fetchModels(input: { readonly providerId?: string; readonly baseUrl: string; readonly apiKey?: string }): Promise<{ readonly ok: boolean; readonly models: readonly StoredProviderModel[]; readonly error?: string }> {
    if (!/^https?:\/\/\S+$/i.test(input.baseUrl?.trim() ?? '')) return { ok: false, models: [], error: '请先填写合法的 http(s):// Base URL' }
    const key = input.apiKey?.trim() || (input.providerId ? this.providers.get(input.providerId)?.apiKey : undefined)
    try {
      const res = await fetch(`${normUrl(input.baseUrl)}/models`, { method: 'GET', headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(10_000) })
      if (!res.ok) return { ok: false, models: [], error: `HTTP ${res.status}` }
      const body = await res.json() as { data?: Array<{ id?: string; name?: string }> }
      const models: StoredProviderModel[] = (body.data ?? []).filter(i => typeof i?.id === 'string' && i.id.trim()).map(i => ({ id: i.id!.trim(), name: (i.name?.trim() || i.id!.trim()) }))
      return { ok: true, models }
    } catch (err) {
      return { ok: false, models: [], error: String(redactValue(err instanceof Error ? err.message : String(err)).value) }
    }
  }

  /** 正交动作②：向目标端点发送最小 1-token 真实对话探活并返回实测毫秒延迟。 */
  /** 为外部 CLI 子进程构造进程级环境变量增量覆写（绝不落盘、绝不改写本机 ~/.claude / ~/.codex 全局配置）。 */
  resolveExternalCliEnv(providerId: string, harness: ExternalHarnessId): Record<string, string> | undefined {
    const p = this.providers.get(providerId)
    if (!p) return undefined
    const key = p.apiKey?.trim()
    const base = normUrl(p.baseUrl)
    if (harness === 'claude') {
      const anthropicBase = base.replace(/\/v1(?:\/messages)?$/i, '')
      return { ANTHROPIC_BASE_URL: anthropicBase, ...(key ? { ANTHROPIC_AUTH_TOKEN: key } : {}) }
    }
    if (harness === 'codex') {
      return { OPENAI_BASE_URL: base, ...(key ? { OPENAI_API_KEY: key } : {}) }
    }
    if (harness === 'omp' || harness === 'opencode') {
      const anthropicBase = base.replace(/\/v1(?:\/messages)?$/i, '')
      return p.api === 'anthropic-messages'
        ? { ANTHROPIC_BASE_URL: anthropicBase, ...(key ? { ANTHROPIC_API_KEY: key } : {}) }
        : { OPENAI_BASE_URL: base, ...(key ? { OPENAI_API_KEY: key } : {}) }
    }
    if (harness === 'mcode') {
      return key ? { MINIMAX_API_KEY: key, MCODE_PROVIDER_API_KEY: key } : undefined
    }
    if (harness === 'gemini') {
      const out: Record<string, string> = {}
      if (key) out.GEMINI_API_KEY = key
      if (base && !/generativelanguage\.googleapis\.com/i.test(base)) out.GOOGLE_GEMINI_BASE_URL = base
      return Object.keys(out).length > 0 ? out : undefined
    }
    return undefined
  }

  /** 正交动作②：向目标端点发送最小 1-token 真实对话探活并返回实测毫秒延迟。 */
  async probeModel(input: { readonly providerId?: string; readonly baseUrl: string; readonly apiKey?: string; readonly model: string; readonly api?: ProviderApiProtocol }): Promise<ProbeResult> {
    const t0 = Date.now()
    if (!/^https?:\/\/\S+$/i.test(input.baseUrl?.trim() ?? '')) return { ok: false, latencyMs: 0, model: input.model, error: '请先填写合法的 http(s):// Base URL' }
    const key = input.apiKey?.trim() || (input.providerId ? this.providers.get(input.providerId)?.apiKey : undefined)
    const base = normUrl(input.baseUrl), proto = input.api ?? 'openai-completions', headers: Record<string, string> = { 'content-type': 'application/json' }
    let url = `${base}/chat/completions`, payload: Record<string, unknown> = { model: input.model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
    if (proto === 'anthropic-messages') {
      url = `${base}/messages`
      if (key) { headers['x-api-key'] = key; headers['anthropic-version'] = '2023-06-01' }
    } else if (proto === 'google-generative-ai') {
      url = `${base}/models/${encodeURIComponent(input.model)}:generateContent`
      if (key) headers['x-goog-api-key'] = key
      payload = { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 1 } }
    } else if (proto === 'openai-responses') {
      url = `${base}/responses`
      if (key) headers['authorization'] = `Bearer ${key}`
      payload = { model: input.model, input: 'ping', max_output_tokens: 16 }
    } else if (key) { headers['authorization'] = `Bearer ${key}` }
    try {
      const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) })
      const latencyMs = Date.now() - t0
      if (!res.ok) return { ok: false, latencyMs, status: res.status, model: input.model, error: `HTTP ${res.status}: ${String(redactValue((await res.text().catch(() => '')).slice(0, 200)).value)}` }
      return { ok: true, latencyMs, status: res.status, model: input.model }
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, model: input.model, error: String(redactValue(err instanceof Error ? err.message : String(err)).value) }
    }
  }
}
