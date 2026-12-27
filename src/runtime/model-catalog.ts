/** BYOK 模型目录补全与 ≤180K 软压缩预算守卫（基于 Pi 内置厂商目录补齐成本、窗口、compat 与 promptCache）。 */
import type { AnthropicMessagesCompat, Api, Model, ModelCost, ModelInputModality, ModelPromptCache, OpenAICompletionsCompat } from '@earendil-works/pi-ai'
import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all'
import type { StoredProviderConfig, StoredProviderModel } from './providers.ts'

export const SOFT_COMPACTION_CAP_TOKENS = 180_000
export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384
export const DEFAULT_CONTEXT_WINDOW = 128_000
export const DEFAULT_MAX_TOKENS = 6144

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const CANONICAL_PROVIDERS = ['anthropic', 'openai', 'google', 'deepseek', 'openrouter', 'xai', 'moonshotai', 'zai', 'mistral', 'groq', 'together', 'fireworks'] as const
const URL_PROVIDER_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/openrouter\.ai/i, 'openrouter'], [/api\.anthropic\.com/i, 'anthropic'], [/api\.openai\.com/i, 'openai'],
  [/generativelanguage\.googleapis\.com/i, 'google'], [/api\.deepseek\.com/i, 'deepseek'], [/api\.moonshot\.ai/i, 'moonshotai'],
  [/api\.moonshot\.cn/i, 'moonshotai-cn'], [/api\.z\.ai/i, 'zai'], [/open\.bigmodel\.cn/i, 'zai-coding-cn'],
  [/api\.x\.ai/i, 'xai'], [/api\.groq\.com/i, 'groq'], [/api\.mistral\.ai/i, 'mistral'],
  [/api\.together\.(?:ai|xyz)/i, 'together'], [/api\.fireworks\.ai/i, 'fireworks'], [/ai-gateway\.vercel\.sh/i, 'vercel-ai-gateway'],
]
const VENDOR_ALIASES: Record<string, string> = {
  anthropic: 'anthropic', openai: 'openai', google: 'google', deepseek: 'deepseek',
  'x-ai': 'xai', xai: 'xai', 'z-ai': 'zai', zai: 'zai',
  moonshotai: 'moonshotai', mistralai: 'mistral', mistral: 'mistral', minimax: 'minimax',
}

export interface HydratedByokModelMetadata {
  readonly id: string; readonly name: string; readonly reasoning?: boolean
  readonly input: ModelInputModality[]; readonly cost: ModelCost
  readonly rawContextWindow: number; readonly contextWindow: number
  readonly softCompactionBudget: number; readonly maxTokens: number
  readonly compat?: Model<Api>['compat']; readonly promptCache?: ModelPromptCache
  readonly matchedCatalogId?: string; readonly matchedCatalogProvider?: string
}

interface CatalogIndex {
  readonly providers: Set<string>
  readonly byProvider: Map<string, Map<string, Model<Api>>>
  readonly allByKey: Map<string, Model<Api>[]>
}

let cachedIndex: CatalogIndex | undefined

function getCatalogIndex(): CatalogIndex {
  if (cachedIndex) return cachedIndex
  const providers = new Set<string>()
  const byProvider = new Map<string, Map<string, Model<Api>>>()
  const allByKey = new Map<string, Model<Api>[]>()
  for (const p of getBuiltinProviders()) {
    providers.add(p)
    const map = new Map<string, Model<Api>>()
    byProvider.set(p, map)
    for (const model of getBuiltinModels(p)) {
      const k = model.id.toLowerCase()
      if (!map.has(k)) map.set(k, model)
      const list = allByKey.get(k)
      if (list) list.push(model)
      else allByKey.set(k, [model])
    }
  }
  return (cachedIndex = { providers, byProvider, allByKey })
}

const normalizeWindow = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_CONTEXT_WINDOW)
const normalizeReserve = (n: number): number => Math.max(0, Math.floor(n))

/** 计算自动压缩触发阈值（上限 180K，防止 1M/400K 模型跨入 200K/272K 2× 长上下文计费悬崖）。 */
export function computeSoftCompactionBudget(rawContextWindow: number, reserveTokens = DEFAULT_COMPACTION_RESERVE_TOKENS): number {
  const raw = normalizeWindow(rawContextWindow), reserve = normalizeReserve(reserveTokens)
  return raw <= reserve ? Math.max(1, Math.floor(raw * 0.75)) : Math.min(raw - reserve, SOFT_COMPACTION_CAP_TOKENS)
}

/** 计算写入 Pi Model.contextWindow 的有效窗口：在默认 reserveTokens(16,384) 下使触发线 ≤180K，同时不破坏小窗口模型。 */
export function computeEffectiveContextWindow(rawContextWindow: number, reserveTokens = DEFAULT_COMPACTION_RESERVE_TOKENS): number {
  return Math.min(normalizeWindow(rawContextWindow), SOFT_COMPACTION_CAP_TOKENS + normalizeReserve(reserveTokens))
}

function buildIdCandidates(rawId: string): string[] {
  const out: string[] = []
  const push = (s: string) => { if (s && !out.includes(s)) out.push(s) }
  const expand = (s: string) => { push(s); push(s.replace(/(\d)-(\d)/g, '$1.$2')); push(s.replace(/(\d)\.(\d)/g, '$1-$2')) }
  const lower = rawId.trim().toLowerCase()
  const noBracket = lower.replace(/\[[^\]]+\]$/, '')
  expand(lower)
  expand(noBracket)
  const slash = noBracket.indexOf('/')
  if (slash >= 0) expand(noBracket.slice(slash + 1))
  const colon = noBracket.lastIndexOf(':')
  if (colon > slash && !noBracket.endsWith(':free')) {
    const noTag = noBracket.slice(0, colon)
    expand(noTag)
    if (slash >= 0) expand(noTag.slice(slash + 1))
  }
  return out
}

function inferProviderPriority(cfg: Pick<StoredProviderConfig, 'id' | 'baseUrl'>, modelId: string, idx: CatalogIndex): string[] {
  const order: string[] = []
  const add = (p?: string) => { if (p && idx.providers.has(p) && !order.includes(p)) order.push(p) }
  const pid = cfg.id.trim().toLowerCase()
  add(pid)
  for (const [re, target] of URL_PROVIDER_RULES) {
    if (re.test(cfg.baseUrl) || re.test(pid)) add(target)
  }
  const slash = modelId.indexOf('/')
  if (slash > 0) {
    const vendor = modelId.slice(0, slash).trim().toLowerCase().replace(/^~/, '')
    add(VENDOR_ALIASES[vendor] ?? vendor)
  }
  for (const p of CANONICAL_PROVIDERS) add(p)
  return order
}

function findCatalogModel(cfg: Pick<StoredProviderConfig, 'id' | 'api' | 'baseUrl'>, modelId: string): { primary?: Model<Api>; canonical?: Model<Api> } {
  const idx = getCatalogIndex()
  const keys = buildIdCandidates(modelId)
  const score = (m: Model<Api>): number => (m.api === cfg.api ? 4 : 0) + (m.cost.input > 0 ? 2 : 0) + (m.promptCache ? 1 : 0)
  let primary: Model<Api> | undefined
  for (const p of inferProviderPriority(cfg, modelId, idx)) {
    const map = idx.byProvider.get(p)
    primary = map ? keys.map(k => map.get(k)).find(Boolean) : undefined
    if (primary) break
  }
  if (!primary) {
    const hits = keys.map(k => idx.allByKey.get(k)).find(list => list && list.length > 0)
    primary = hits ? [...hits].sort((a, b) => score(b) - score(a))[0] : undefined
  }
  const anth = primary && !primary.promptCache ? idx.byProvider.get('anthropic') : undefined
  const canonical = anth ? keys.map(k => anth.get(k)).find(m => Boolean(m?.promptCache)) : undefined
  return { primary, canonical }
}

const isOpenRouterCfg = (cfg: Pick<StoredProviderConfig, 'id' | 'baseUrl'>): boolean =>
  /openrouter\.ai/i.test(cfg.baseUrl) || cfg.id.toLowerCase().includes('openrouter')

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])

export function isRemoteByokGateway(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase().replace(/\.+$/, '')
    return Boolean(host) && !LOOPBACK_HOSTS.has(host) && !host.endsWith('.localhost')
  } catch {
    return false
  }
}

const isAnthropicModel = (modelId: string, matched?: Model<Api>): boolean =>
  matched?.provider === 'anthropic' || /^~?anthropic\//i.test(modelId.trim()) || /(?:^|\/)claude[-_.]/i.test(modelId.trim())

function resolveCompat(cfg: Pick<StoredProviderConfig, 'id' | 'api' | 'baseUrl'>, modelId: string, matched?: Model<Api>): Model<Api>['compat'] {
  const isOR = isOpenRouterCfg(cfg)
  if (cfg.api === 'openai-completions') {
    const base: OpenAICompletionsCompat = matched?.api === 'openai-completions' && matched.compat ? { ...(matched.compat as OpenAICompletionsCompat) } : {}
    if (isOR) { base.thinkingFormat ??= 'openrouter'; base.sendSessionAffinityHeaders ??= true; base.sessionAffinityFormat ??= 'openrouter' }
    else if (isRemoteByokGateway(cfg.baseUrl)) { base.sendSessionAffinityHeaders ??= true }
    if (isAnthropicModel(modelId, matched)) base.cacheControlFormat = 'anthropic'
    return Object.keys(base).length > 0 ? base : undefined
  }
  if (cfg.api === 'anthropic-messages') {
    const base: AnthropicMessagesCompat = matched?.api === 'anthropic-messages' && matched.compat ? { ...(matched.compat as AnthropicMessagesCompat) } : {}
    delete base.allowedFallbackModels
    if (isOR) { base.sendSessionAffinityHeaders ??= true; base.sessionAffinityFormat ??= 'openrouter' }
    return Object.keys(base).length > 0 ? base : undefined
  }
  return matched?.api === cfg.api && matched.compat ? { ...matched.compat } : undefined
}

const cloneCost = (c: ModelCost): ModelCost => ({
  input: c.input, output: c.output, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite,
  ...(c.imageOutput !== undefined ? { imageOutput: c.imageOutput } : {}),
  ...(c.tiers?.length ? { tiers: c.tiers.map(t => ({ ...t })) } : {}),
})

export function hydrateByokModelMetadata(cfg: Pick<StoredProviderConfig, 'id' | 'api' | 'baseUrl'>, modelCfg: StoredProviderModel): HydratedByokModelMetadata {
  const { primary, canonical } = findCatalogModel(cfg, modelCfg.id)
  const rawContextWindow = modelCfg.contextWindow && modelCfg.contextWindow > 0 ? Math.floor(modelCfg.contextWindow) : (primary?.contextWindow ?? DEFAULT_CONTEXT_WINDOW)
  const contextWindow = computeEffectiveContextWindow(rawContextWindow)
  const softCompactionBudget = computeSoftCompactionBudget(rawContextWindow)
  const maxTokens = modelCfg.maxTokens && modelCfg.maxTokens > 0
    ? Math.floor(modelCfg.maxTokens)
    : (primary?.maxTokens ? Math.min(primary.maxTokens, contextWindow) : DEFAULT_MAX_TOKENS)
  const cost = modelCfg.cost ? cloneCost(modelCfg.cost) : (primary?.cost ? cloneCost(primary.cost) : { ...ZERO_COST })
  const promptCache = primary?.promptCache ? { ...primary.promptCache } : (canonical?.promptCache ? { ...canonical.promptCache } : undefined)
  const compat = resolveCompat(cfg, modelCfg.id, primary)
  return {
    id: modelCfg.id,
    name: modelCfg.name || primary?.name || modelCfg.id,
    ...(modelCfg.reasoning !== undefined ? { reasoning: Boolean(modelCfg.reasoning) } : (primary ? { reasoning: primary.reasoning } : {})),
    input: modelCfg.input?.length ? [...modelCfg.input] : (primary?.input?.length ? [...primary.input] : ['text']),
    cost, rawContextWindow, contextWindow, softCompactionBudget, maxTokens,
    ...(compat ? { compat } : {}),
    ...(promptCache ? { promptCache } : {}),
    ...(primary ? { matchedCatalogId: primary.id, matchedCatalogProvider: primary.provider } : {}),
  }
}
