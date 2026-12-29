/** 角色模型双层容灾解析、目标端非变更就绪探针与模型目录/探活辅助。 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { TextCompletionFn } from '../memory/dreamer-llm.ts'
import type { RoleModel, Settings } from '../policy.ts'
import { redactValue } from '../spine/redact.ts'
import { ConnectorVault, scrubSecretsFromText } from './connectors/vault.ts'
import type { ResolvedProxyTarget } from './model-proxy.ts'
import type { CandidateRuntimeState } from './model-router.ts'
import {
  normUrl, ProviderSecretStore, type ProviderApiProtocol, type RoutingPoolConfig,
  type StoredProviderConfig, type StoredProviderModel,
} from './provider-store.ts'

export interface ProbeResult { readonly ok: boolean; readonly latencyMs: number; readonly status?: number; readonly model: string; readonly error?: string }
export interface ReadinessProbeResult { readonly reachable: boolean; readonly authError?: boolean; readonly status?: number; readonly error?: string }
export type ModelTier = 'configured' | 'lightweight' | 'flagship' | 'fallback'
export interface ResolvedRoleModel {
  readonly model: Model<Api>; readonly roleConfig?: RoleModel; readonly tier: ModelTier
  readonly fallbackToFlagship: boolean; readonly warning?: string; readonly fallbackFrom?: string
}
export interface RoleResolverContext {
  readonly runtime: ModelRuntime; readonly vault: ConnectorVault; readonly secretStore: ProviderSecretStore
  readonly providers: ReadonlyMap<string, StoredProviderConfig>; readonly pools: ReadonlyMap<string, RoutingPoolConfig>
  readonly resolveTarget: (targetId: string, reqModel?: string) => ResolvedProxyTarget | undefined
  readonly getStatesSnapshot: () => Record<string, CandidateRuntimeState & { readonly coolingMs: number }>
}

const REASONING_MODEL_RE = /(?:^|\/|-)(?:o[134](?:\b|-)|r1\b|reasoner|thinking|deepseek-v4|glm-5|kimi-k[23]|qwen3|gpt-[56]|claude-(?:3\.7|4|opus|sonnet)|gemini-(?:2\.5|3|4))/i
const LIGHTWEIGHT_MODEL_RE = /(?:^|\/|-)(?:mini|nano|flash|lite|haiku|small|fast|turbo|chat|8b|7b|3b)(?:\b|-)/i
const FLAGSHIP_MODEL_RE = /(?:^|\/|-)(?:opus|pro|max|ultra|reasoner|o[134](?:\b|-)|r1\b|gpt-5(?!-mini|-nano))/i
const NON_CHAT_MODEL_RE = /\b(embedding|embed|tts|whisper|audio|transcribe|image|video|dall-e|moderation|rerank|realtime|speech)\b/i
const ROLE_FALLBACK_ERR_RE = /\b(?:401|402|403|408|429|500|502|503|504|529)\b|unauthorized|forbidden|invalid[_ ]?(?:api[_ ]?)?key|authentication|insufficient|credit|balance|billing|rate[_ ]?limit|too many requests|quota|overloaded|service unavailable|bad gateway|gateway timeout|econnrefused|econnreset|etimedout|fetch failed|socket|stream.*(?:closed|aborted|error)|terminated/i

export function inferModelReasoning(modelId: string, explicit?: boolean): boolean {
  return explicit !== undefined ? Boolean(explicit) : REASONING_MODEL_RE.test(modelId)
}

export function isRoleFallbackError(msg: string): boolean {
  return ROLE_FALLBACK_ERR_RE.test(msg)
}

export function matchesPoolModelMap(reqModel: string, modelMap?: Readonly<Record<string, string>>): boolean {
  if (!modelMap || !reqModel) return false
  if (Object.hasOwn(modelMap, reqModel)) return true
  return Object.keys(modelMap).some(pat => pat.includes('*')
    && new RegExp(`^${pat.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(reqModel))
}

export function isTargetExhausted(ctx: RoleResolverContext, providerId: string): boolean {
  const target = ctx.resolveTarget(providerId)
  if (!target) return ctx.pools.has(providerId)
  if (target.candidates.length === 0) return true
  const states = ctx.getStatesSnapshot()
  return target.candidates.every(c => {
    const st = states[c.id]
    return Boolean(st && (st.disabled || st.coolingMs > 0))
  })
}

function isSubscriptionBlocked(ctx: RoleResolverContext, role: keyof Settings['models'], targetId: string): boolean {
  if (role !== 'dreamer') return false
  const p = ctx.providers.get(targetId)
  if (p) return p.authMode === 'subscription'
  const pool = ctx.pools.get(targetId)
  if (!pool || pool.members.length === 0) return false
  return pool.members.every(m => ctx.providers.get(m.providerId)?.authMode === 'subscription')
}

function resolveConfiguredWithFallback(ctx: RoleResolverContext, roleCfg: RoleModel, role: keyof Settings['models'] = 'secretary'): ResolvedRoleModel | undefined {
  const blockedPrimary = isSubscriptionBlocked(ctx, role, roleCfg.provider)
  const primary = blockedPrimary ? undefined : ctx.runtime.getModel(roleCfg.provider, roleCfg.model)
  const primaryDown = !primary || isTargetExhausted(ctx, roleCfg.provider)
  if (!primaryDown && primary) return { model: primary, roleConfig: roleCfg, tier: 'configured', fallbackToFlagship: false }
  if (roleCfg.fallback && !isSubscriptionBlocked(ctx, role, roleCfg.fallback.provider)) {
    const fb = ctx.runtime.getModel(roleCfg.fallback.provider, roleCfg.fallback.model)
    if (fb && !isTargetExhausted(ctx, roleCfg.fallback.provider)) {
      const fbCfg: RoleModel = { provider: roleCfg.fallback.provider, model: roleCfg.fallback.model, ...(roleCfg.thinkingLevel ? { thinkingLevel: roleCfg.thinkingLevel } : {}) }
      return { model: fb, roleConfig: fbCfg, tier: 'configured', fallbackToFlagship: false, fallbackFrom: `${roleCfg.provider}/${roleCfg.model}` }
    }
  }
  return primary ? { model: primary, roleConfig: roleCfg, tier: 'configured', fallbackToFlagship: false } : undefined
}

function findLightweightModel(ctx: RoleResolverContext, exclude?: RoleModel, refCostInput?: number, skipSub = false): Model<Api> | undefined {
  const ordered = [...ctx.providers.values()].sort((a, b) => (a.id === exclude?.provider ? -1 : b.id === exclude?.provider ? 1 : 0))
  const hits: Array<{ m: Model<Api>; sameProvider: boolean }> = []
  for (const p of ordered) {
    if (isTargetExhausted(ctx, p.id) || (skipSub && p.authMode === 'subscription')) continue
    for (const spec of p.models) {
      if ((exclude && p.id === exclude.provider && spec.id === exclude.model) || NON_CHAT_MODEL_RE.test(spec.id)) continue
      const m = ctx.runtime.getModel(p.id, spec.id)
      if (!m) continue
      if ((LIGHTWEIGHT_MODEL_RE.test(m.id) && !FLAGSHIP_MODEL_RE.test(m.id)) || Boolean(refCostInput && refCostInput > 0 && m.cost.input > 0 && m.cost.input <= refCostInput * 0.4)) {
        hits.push({ m, sameProvider: p.id === exclude?.provider })
      }
    }
  }
  const priced = hits.filter(h => h.m.cost.input > 0)
  const pool = priced.length > 0 ? priced : hits
  pool.sort((a, b) => Number(b.sameProvider) - Number(a.sameProvider) || a.m.cost.input - b.m.cost.input)
  return pool[0]?.m
}

export function resolveRoleModelDetailed(
  ctx: RoleResolverContext,
  role: keyof Settings['models'],
  settings: Settings,
): ResolvedRoleModel | undefined {
  const skipSub = role === 'dreamer'
  const explicit = role === 'reviewer' ? (settings.models.reviewer ?? settings.models.fastWorker) : settings.models[role]
  if (explicit) {
    const hit = resolveConfiguredWithFallback(ctx, explicit, role)
    if (hit) return hit
  }
  if (role === 'planner') {
    const cw = settings.models.codingWorker ? resolveConfiguredWithFallback(ctx, settings.models.codingWorker, 'codingWorker') : undefined
    if (cw) return { ...cw, tier: 'flagship', fallbackToFlagship: false }
    for (const p of ctx.providers.values()) {
      if (isTargetExhausted(ctx, p.id)) continue
      for (const spec of p.models) {
        if (!NON_CHAT_MODEL_RE.test(spec.id) && FLAGSHIP_MODEL_RE.test(spec.id)) {
          const m = ctx.runtime.getModel(p.id, spec.id)
          if (m) return { model: m, tier: 'flagship', fallbackToFlagship: true }
        }
      }
    }
  }
  const sec = settings.models.secretary
  const secResolved = sec ? resolveConfiguredWithFallback(ctx, sec, role) : undefined
  const secModel = secResolved?.model, secCfg = secResolved?.roleConfig
  if (role === 'fastWorker' || role === 'dreamer' || role === 'reviewer') {
    if (secModel && LIGHTWEIGHT_MODEL_RE.test(secModel.id) && !NON_CHAT_MODEL_RE.test(secModel.id)) {
      return { model: secModel, ...(secCfg ? { roleConfig: secCfg } : {}), tier: 'lightweight', fallbackToFlagship: false, ...(secResolved?.fallbackFrom ? { fallbackFrom: secResolved.fallbackFrom } : {}) }
    }
    const light = findLightweightModel(ctx, secCfg, secModel?.cost.input, skipSub)
    if (light) return { model: light, tier: 'lightweight', fallbackToFlagship: false }
    if (secModel) {
      return {
        model: secModel, ...(secCfg ? { roleConfig: secCfg } : {}), tier: 'flagship', fallbackToFlagship: true,
        ...(secResolved?.fallbackFrom ? { fallbackFrom: secResolved.fallbackFrom } : {}),
        warning: `角色 ${role} 未配置且未找到轻量模型，已回退到旗舰模型 ${secModel.provider}/${secModel.id}`,
      }
    }
  } else if (secModel) {
    return { model: secModel, ...(secCfg ? { roleConfig: secCfg } : {}), tier: 'flagship', fallbackToFlagship: role !== 'secretary' && role !== 'planner', ...(secResolved?.fallbackFrom ? { fallbackFrom: secResolved.fallbackFrom } : {}) }
  }
  for (const skipExhausted of [true, false]) {
    for (const p of ctx.providers.values()) {
      if ((skipExhausted && isTargetExhausted(ctx, p.id)) || (skipSub && p.authMode === 'subscription')) continue
      for (const spec of p.models) {
        if (NON_CHAT_MODEL_RE.test(spec.id)) continue
        const m = ctx.runtime.getModel(p.id, spec.id); if (m) return { model: m, tier: 'fallback', fallbackToFlagship: false }
      }
    }
  }
  return undefined
}

export function resolveRoleFallbackModel(
  ctx: RoleResolverContext,
  role: keyof Settings['models'],
  settings: Settings,
  failedModelId?: string,
): Model<Api> | undefined {
  const roleCfg = role === 'reviewer' ? (settings.models.reviewer ?? settings.models.fastWorker) : settings.models[role]
  const fbCfg = roleCfg?.fallback
  if (!fbCfg || isSubscriptionBlocked(ctx, role, fbCfg.provider)) return undefined
  const fb = ctx.runtime.getModel(fbCfg.provider, fbCfg.model)
  if (!fb || `${fb.provider}/${fb.id}` === failedModelId || isTargetExhausted(ctx, fb.provider)) return undefined
  return fb
}

export function resolveExplicitModel(ctx: RoleResolverContext, providerId: string | undefined, modelId: string | undefined): Model<Api> | undefined {
  const rawModel = modelId?.trim(); if (!rawModel) return undefined
  const pid = providerId?.trim()
  if (pid) return ctx.runtime.getModel(pid, rawModel) ?? (rawModel.startsWith(`${pid}/`) ? ctx.runtime.getModel(pid, rawModel.slice(pid.length + 1)) : undefined)
  const slash = rawModel.indexOf('/')
  if (slash > 0) {
    const prefix = rawModel.slice(0, slash)
    if (ctx.providers.has(prefix) || ctx.pools.has(prefix)) {
      const hit = ctx.runtime.getModel(prefix, rawModel.slice(slash + 1)); if (hit) return hit
    }
  }
  for (const id of [...ctx.pools.keys(), ...ctx.providers.keys()]) {
    const hit = ctx.runtime.getModel(id, rawModel); if (hit) return hit
  }
  return undefined
}

export function createRoleTextCompletionFn(
  ctx: RoleResolverContext,
  getSettings: () => Settings,
  role: keyof Settings['models'] = 'dreamer',
): TextCompletionFn {
  return async ({ system, user, maxTokens, temperature, signal }) => {
    const resolved = resolveRoleModelDetailed(ctx, role, getSettings()); if (!resolved) return undefined
    const run = async (model: Model<Api>) => {
      const msg = await ctx.runtime.completeSimple(model, { systemPrompt: system, messages: [{ role: 'user', content: [{ type: 'text', text: user }], timestamp: Date.now() }] }, { ...(maxTokens ? { maxTokens } : {}), ...(temperature !== undefined ? { temperature } : {}), ...(signal ? { signal } : {}) })
      if (msg.stopReason === 'error') throw new Error(msg.errorMessage?.trim() || '模型请求异常中断')
      const u = msg.usage
      const usage = u ? { input: u.input, output: u.output, total: u.totalTokens, ...(u.cacheRead ? { cacheRead: u.cacheRead } : {}), ...(u.cacheWrite ? { cacheWrite: u.cacheWrite } : {}), ...(u.cost?.total !== undefined ? { costTotal: u.cost.total } : {}) } : undefined
      return { text: msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n'), model: `${model.provider}/${model.id}`, ...(usage ? { usage } : {}) }
    }
    try { return await run(resolved.model) } catch (err) {
      if (signal?.aborted) throw err
      const fb = resolveRoleFallbackModel(ctx, role, getSettings(), `${resolved.model.provider}/${resolved.model.id}`)
      if (!fb) throw err
      return await run(fb)
    }
  }
}

function scrubMsg(ctx: Pick<RoleResolverContext, 'vault'>, raw: string, extraSecrets: readonly string[] = []): string {
  return scrubSecretsFromText(String(redactValue(raw).value), [...ctx.vault.allValues(), ...extraSecrets])
}

function modelsEndpoint(baseUrl: string, api: ProviderApiProtocol, key?: string): { url: string; headers: Record<string, string> } {
  const base = normUrl(baseUrl)
  if (api === 'anthropic-messages') return { url: /\/v1$/i.test(base) ? `${base}/models` : `${base}/v1/models`, headers: { 'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}) } }
  if (api === 'google-generative-ai') return { url: /\/v\d+(?:alpha|beta)?$/i.test(base) ? `${base}/models` : `${base}/v1beta/models`, headers: key ? { 'x-goog-api-key': key } : {} }
  return { url: `${base}/models`, headers: key ? { authorization: `Bearer ${key}` } : {} }
}

export async function fetchProviderModels(
  ctx: RoleResolverContext,
  input: { readonly providerId?: string; readonly baseUrl: string; readonly apiKey?: string; readonly api?: ProviderApiProtocol },
): Promise<{ readonly ok: boolean; readonly models: readonly StoredProviderModel[]; readonly error?: string }> {
  if (!/^https?:\/\/\S+$/i.test(input.baseUrl?.trim() ?? '')) return { ok: false, models: [], error: '请先填写合法的 http(s):// Base URL' }
  const key = input.apiKey?.trim() || (input.providerId ? ctx.secretStore.getPrimaryKey(input.providerId) : undefined)
  const api = input.api ?? (input.providerId ? ctx.providers.get(input.providerId)?.api : undefined) ?? 'openai-completions'
  const { url, headers } = modelsEndpoint(input.baseUrl, api, key)
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(10_000) })
    if (!res.ok) return { ok: false, models: [], error: `HTTP ${res.status}` }
    const body = await res.json() as { data?: Array<{ id?: string; name?: string; display_name?: string }>; models?: Array<{ name?: string; displayName?: string }> }
    if (Array.isArray(body.models) && !Array.isArray(body.data)) {
      return { ok: true, models: body.models.filter(m => typeof m?.name === 'string' && m.name.trim()).map(m => { const id = m.name!.replace(/^models\//i, '').trim(); return { id, name: m.displayName?.trim() || id } }) }
    }
    return { ok: true, models: (body.data ?? []).filter(i => typeof i?.id === 'string' && i.id.trim()).map(i => ({ id: i.id!.trim(), name: (i.display_name?.trim() || i.name?.trim() || i.id!.trim()) })) }
  } catch (err) {
    return { ok: false, models: [], error: scrubMsg(ctx, err instanceof Error ? err.message : String(err), key ? [key] : []) }
  }
}

export async function probeProviderModel(
  ctx: RoleResolverContext,
  input: { readonly providerId?: string; readonly baseUrl: string; readonly apiKey?: string; readonly model: string; readonly api?: ProviderApiProtocol },
): Promise<ProbeResult> {
  const t0 = Date.now()
  if (!/^https?:\/\/\S+$/i.test(input.baseUrl?.trim() ?? '')) return { ok: false, latencyMs: 0, model: input.model, error: '请先填写合法的 http(s):// Base URL' }
  const key = input.apiKey?.trim() || (input.providerId ? ctx.secretStore.getPrimaryKey(input.providerId) : undefined)
  const base = normUrl(input.baseUrl), proto = input.api ?? (input.providerId ? ctx.providers.get(input.providerId)?.api : undefined) ?? 'openai-completions'
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  let url = `${base}/chat/completions`, payload: Record<string, unknown> = { model: input.model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
  if (proto === 'anthropic-messages') {
    url = `${/\/v1$/i.test(base) ? base : `${base}/v1`}/messages`
    headers['anthropic-version'] = '2023-06-01'; if (key) headers['x-api-key'] = key
  } else if (proto === 'google-generative-ai') {
    const gemBase = /\/v\d+(?:alpha|beta)?$/i.test(base) ? base : `${base}/v1beta`
    url = `${gemBase}/models/${encodeURIComponent(input.model)}:generateContent`; if (key) headers['x-goog-api-key'] = key
    payload = { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 1 } }
  } else if (proto === 'openai-responses') {
    url = `${base}/responses`; if (key) headers.authorization = `Bearer ${key}`; payload = { model: input.model, input: 'ping', max_output_tokens: 16 }
  } else if (key) headers.authorization = `Bearer ${key}`
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) }), latencyMs = Date.now() - t0
    if (!res.ok) return { ok: false, latencyMs, status: res.status, model: input.model, error: `HTTP ${res.status}: ${scrubMsg(ctx, (await res.text().catch(() => '')).slice(0, 200), key ? [key] : [])}` }
    return { ok: true, latencyMs, status: res.status, model: input.model }
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - t0, model: input.model, error: scrubMsg(ctx, err instanceof Error ? err.message : String(err), key ? [key] : []) }
  }
}

function getEndpointDirect(urlStr: string, headers: Record<string, string>, timeoutMs: number): Promise<ReadinessProbeResult> {
  let parsed: URL
  try { parsed = new URL(urlStr) } catch (err) { return Promise.resolve({ reachable: false, error: err instanceof Error ? err.message : String(err) }) }
  const requester = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise(resolve => {
    let settled = false
    const done = (v: ReadinessProbeResult) => { if (!settled) { settled = true; resolve(v) } }
    const req = requester(parsed, { method: 'GET', timeout: timeoutMs, headers: { 'user-agent': 'dsh-secretary/1.0', ...headers } }, res => {
      const status = res.statusCode ?? 0; res.resume()
      if (status === 401 || status === 403) return done({ reachable: false, authError: true, status, error: `认证被拒绝 (HTTP ${status})` })
      if (status >= 500 || status === 0) return done({ reachable: false, status, error: `上游异常 (HTTP ${status})` })
      done({ reachable: true, status })
    })
    req.on('timeout', () => { req.destroy(); done({ reachable: false, error: `连接超时 (${timeoutMs}ms)` }) })
    req.on('error', err => done({ reachable: false, error: err.message }))
    req.end()
  })
}

export async function probeTargetReadiness(ctx: RoleResolverContext, targetId: string, timeoutMs = 3500): Promise<ReadinessProbeResult> {
  const target = ctx.resolveTarget(targetId)
  if (!target || target.candidates.length === 0) return { reachable: false, error: `路由目标 ${targetId} 没有可用成员接口` }
  let lastFail: ReadinessProbeResult | undefined
  for (const c of target.candidates) {
    const clean = normUrl(c.baseUrl)
    const { url, headers } = c.api === 'openai-completions' || c.api === 'openai-responses'
      ? { url: /\/v\d+(?:alpha|beta)?$/i.test(clean) ? `${clean}/models` : `${clean}/v1/models`, headers: c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {} }
      : modelsEndpoint(clean, c.api, c.apiKey || undefined)
    const res = await getEndpointDirect(url, headers, timeoutMs)
    if (res.reachable) return res
    lastFail = res.error ? { ...res, error: scrubMsg(ctx, res.error, c.apiKey ? [c.apiKey] : []) } : res
  }
  return lastFail ?? { reachable: false, error: `路由目标 ${targetId} 不可达` }
}
