/** 轻量路由纯规则引擎：失败分型、流控响应头解析、模型映射与会话/工具链上下文识别。 */
import { createHash } from 'node:crypto'

export const RATE_BACKOFF_BASE_MS = 60_000
export const RATE_BACKOFF_MAX_MS = 30 * 60_000
export const TRANSIENT_COOLDOWN_MS = 15_000
export const TRANSIENT_MAX_MS = 10 * 60_000
export const CREDIT_COOLDOWN_MS = 30 * 60_000
export const QUOTA_COOLDOWN_MS = 15 * 60_000
export const HEADER_COOLDOWN_CAP_MS = 60 * 60_000

export type FailureVerdict =
  | { readonly action: 'final' }
  | { readonly action: 'switch'; readonly kind: 'auth' }
  | { readonly action: 'switch'; readonly kind: 'credit' | 'rate' | 'transient'; readonly cooldownMs: number; readonly fromHeaders?: boolean }

export interface RequestContextInfo { readonly sessionKey: string; readonly withinTurn: boolean }
export type HttpHeaderBag = Readonly<Record<string, string | readonly string[] | undefined>>

const CREDIT_RE = /insufficient[_ ]?(?:balance|funds|credit)|credit balance|billing|payment required|arrear|overdue|suspended|余额|欠费|充值/i
const QUOTA_RE = /quota|usage.?limit|limit.?reached|hit your .*limit|exceeded.*(?:plan|limit|current)|rate.?limit|too many requests|overloaded|resource[_ ]?exhausted|额度|用量|套餐|上限|限流/i
const CLIENT_400_RE = /context[_ ]?length|max[_ ]?(?:context|tokens)|prompt is too long|token limit (?:exceeded|for model)|上下文(?:长度)?(?:超限|超出|过长|上限)|invalid[_ ]?(?:temperature|top_p|max_tokens|tool|schema|json|argument)|temperature.*(?:range|invalid)|messages?\b.*(?:empty|required)/i
const UNSERVED_MODEL_RE = /model.{0,60}(?:not (?:supported|accessible|available|found|enabled|allowed)|unsupported|does ?(?:not|n['’]?t) exist)|model(?:\s+["'`]?[a-z0-9._:/-]+["'`]?)?\s+(?:is\s+)?(?:unknown|invalid)|invalid model|unknown model|model_not_found|模型.{0,12}(?:不存在|不支持|无权|未开通)/i

function hdr1(h: HttpHeaderBag, key: string): string | undefined {
  const target = key.toLowerCase()
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() === target) return Array.isArray(v) ? v[0] : (v as string | undefined)
  }
  return undefined
}

export function parseDurationMs(raw: string): number | null {
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/gi
  let total = 0, hit = false, m: RegExpExecArray | null
  while ((m = re.exec(raw))) {
    hit = true
    const u = m[2]!.toLowerCase()
    total += Number(m[1]) * (u === 'ms' ? 1 : u === 's' ? 1000 : u === 'm' ? 60_000 : 3_600_000)
  }
  return hit ? total : null
}

export function cooldownFromHeaders(h: HttpHeaderBag, now = Date.now()): number | null {
  const ra = hdr1(h, 'retry-after')?.trim()
  if (ra) {
    if (/^-\d+(?:\.\d+)?$/.test(ra)) return null
    if (/^\d+(?:\.\d+)?$/.test(ra)) return Math.min(HEADER_COOLDOWN_CAP_MS, Math.max(0, Number(ra) * 1000))
    const ts = Date.parse(ra)
    if (!Number.isNaN(ts)) return Math.min(HEADER_COOLDOWN_CAP_MS, Math.max(0, ts - now))
  }
  const exhausted: number[] = [], all: number[] = []
  for (const kind of ['requests', 'tokens', 'input-tokens', 'output-tokens']) {
    const ar = hdr1(h, `anthropic-ratelimit-${kind}-reset`)
    if (ar) {
      const ts = Date.parse(ar)
      if (!Number.isNaN(ts)) { const d = Math.max(0, ts - now); all.push(d); if (hdr1(h, `anthropic-ratelimit-${kind}-remaining`) === '0') exhausted.push(d) }
    }
    const xr = hdr1(h, `x-ratelimit-reset-${kind}`)
    if (xr) {
      const d = parseDurationMs(xr)
      if (d !== null) { all.push(d); if (hdr1(h, `x-ratelimit-remaining-${kind}`) === '0') exhausted.push(d) }
    }
  }
  const picked = exhausted.length ? Math.max(...exhausted) : (all.length ? Math.min(...all) : null)
  return picked !== null ? Math.min(HEADER_COOLDOWN_CAP_MS, Math.max(0, picked)) : null
}

export function classifyUpstreamFailure(status: number, headers: HttpHeaderBag, bodyText: string, strikes: number, now = Date.now()): FailureVerdict {
  if (status === 401 || status === 403) return { action: 'switch', kind: 'auth' }
  if ((status === 400 || status === 422) && CLIENT_400_RE.test(bodyText)) return { action: 'final' }
  if (status === 402 || (status >= 400 && status < 500 && status !== 429 && CREDIT_RE.test(bodyText))) {
    return { action: 'switch', kind: 'credit', cooldownMs: CREDIT_COOLDOWN_MS }
  }
  if (status === 429 || (status >= 400 && status < 500 && QUOTA_RE.test(bodyText))) {
    const fromHeaders = cooldownFromHeaders(headers, now)
    if (fromHeaders !== null) return { action: 'switch', kind: 'rate', cooldownMs: fromHeaders, fromHeaders: true }
    const ms = status === 429 ? Math.min(RATE_BACKOFF_MAX_MS, RATE_BACKOFF_BASE_MS * 2 ** Math.max(0, strikes)) : QUOTA_COOLDOWN_MS
    return { action: 'switch', kind: 'rate', cooldownMs: ms, fromHeaders: false }
  }
  if (status === 0 || status === 408 || status >= 500) {
    return { action: 'switch', kind: 'transient', cooldownMs: Math.min(TRANSIENT_MAX_MS, TRANSIENT_COOLDOWN_MS * 2 ** Math.min(Math.max(0, strikes), 6)) }
  }
  if ((status === 400 || status === 404 || status === 422) && UNSERVED_MODEL_RE.test(bodyText)) return { action: 'switch', kind: 'transient', cooldownMs: 5_000 }
  return { action: 'final' }
}

export function mapModel(requestedModel: string, memberModel?: string, modelMap?: Readonly<Record<string, string>>): string {
  if (!requestedModel.trim()) return memberModel?.trim() || requestedModel
  if (!modelMap) return requestedModel
  if (Object.hasOwn(modelMap, requestedModel) && modelMap[requestedModel]) return modelMap[requestedModel]!
  for (const [pattern, target] of Object.entries(modelMap)) {
    if (!pattern.includes('*') || !target) continue
    const re = new RegExp(`^${pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i')
    if (re.test(requestedModel)) return target
  }
  return requestedModel
}

export function modelFamilyOf(model: string): string {
  const bare = model.trim().toLowerCase().replace(/^.*\//, '')
  if (bare.startsWith('claude')) return 'claude'
  if (/^(?:gpt-|o[1-9](?:-|\b)|chatgpt|codex)/.test(bare)) return 'gpt'
  if (bare.startsWith('gemini')) return 'gemini'
  if (bare.startsWith('deepseek')) return 'deepseek'
  if (/^(?:glm-|chatglm)/.test(bare)) return 'glm'
  if (/^(?:kimi|moonshot)/.test(bare)) return 'kimi'
  if (bare.startsWith('qwen')) return 'qwen'
  if (bare.startsWith('minimax')) return 'minimax'
  if (bare.startsWith('grok')) return 'grok'
  if (bare.startsWith('llama')) return 'llama'
  if (bare.startsWith('mistral')) return 'mistral'
  return bare
}

function extractTextFromContent(content: unknown): { text: string; hasToolResult: boolean } {
  if (typeof content === 'string') return { text: content, hasToolResult: false }
  if (!Array.isArray(content)) return { text: '', hasToolResult: false }
  const texts: string[] = []
  let hasToolResult = false
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const rec = part as Record<string, unknown>
    if (rec.type === 'tool_result' || rec.type === 'function_call_output' || rec.functionResponse !== undefined) hasToolResult = true
    if (typeof rec.text === 'string') texts.push(rec.text)
    else if (typeof rec.content === 'string') texts.push(rec.content)
  }
  return { text: texts.join('\n'), hasToolResult }
}

export function inspectRequestContext(headers: HttpHeaderBag, parsedBody: unknown): RequestContextInfo {
  const sid = hdr1(headers, 'x-session-id') || hdr1(headers, 'x-conversation-id') || hdr1(headers, 'anthropic-session-id') || ''
  const sub = hdr1(headers, 'x-claude-code-agent-id') || hdr1(headers, 'x-openai-subagent') || ''
  const prefix = sub ? `${sid || 'anon'}:${sub}` : (sid || 'anon')
  let withinTurn = false, firstUserText = ''
  const rec = parsedBody && typeof parsedBody === 'object' ? (parsedBody as Record<string, unknown>) : undefined
  const items = Array.isArray(rec?.messages) ? rec.messages : (Array.isArray(rec?.input) ? rec.input : (Array.isArray(rec?.contents) ? rec.contents : []))
  for (let i = 0; i < items.length; i++) {
    const m = items[i]
    if (!m || typeof m !== 'object') continue
    const mr = m as Record<string, unknown>, isLast = i === items.length - 1
    if (mr.role === 'tool' || mr.type === 'function_call_output') { if (isLast) withinTurn = true; continue }
    if (mr.role === 'user' || Array.isArray(mr.parts)) {
      const ext = extractTextFromContent(mr.parts ?? mr.content)
      if (isLast && ext.hasToolResult) withinTurn = true
      const clean = ext.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim()
      if (!firstUserText && clean && (mr.role === 'user' || (mr.role === undefined && Array.isArray(mr.parts)))) {
        firstUserText = clean.slice(0, 512)
      }
    }
  }
  const hash = firstUserText ? createHash('sha256').update(firstUserText).digest('hex').slice(0, 12) : 'empty'
  return { sessionKey: `${prefix}|${hash}`, withinTurn }
}
