/** 回环代理纯 HTTP/SSE 辅助：Token 恒定时间比对、/v1 路径去重、SSE 首内容分帧与尾部用量嗅探。 */
import { timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import type { ExternalHarnessId } from './cli-adapters/types.ts'
import type { ProviderApiProtocol } from './provider-store.ts'

export interface ResolveExternalCliEnvOptions {
  readonly token?: string
  readonly threadId?: string
  readonly taskId?: string
  readonly workspaceId?: string
}

export function buildCliEnvForTarget(
  harness: ExternalHarnessId, api: ProviderApiProtocol, base: string, anthBase: string, gemBase: string, tok?: string,
): Record<string, string> | undefined {
  if (harness === 'claude') return { ANTHROPIC_BASE_URL: anthBase, ...(tok ? { ANTHROPIC_AUTH_TOKEN: tok } : {}) }
  if (harness === 'codex') return { OPENAI_BASE_URL: base, ...(tok ? { OPENAI_API_KEY: tok } : {}) }
  if (harness === 'omp' || harness === 'opencode') return api === 'anthropic-messages' ? { ANTHROPIC_BASE_URL: anthBase, ...(tok ? { ANTHROPIC_API_KEY: tok } : {}) } : { OPENAI_BASE_URL: base, ...(tok ? { OPENAI_API_KEY: tok } : {}) }
  if (harness === 'gemini') {
    const out: Record<string, string> = {}
    if (tok) out.GEMINI_API_KEY = tok
    if (gemBase && (tok || !/generativelanguage\.googleapis\.com/i.test(gemBase))) out.GOOGLE_GEMINI_BASE_URL = gemBase
    return Object.keys(out).length > 0 ? out : undefined
  }
  return undefined
}

export const HOP_HEADERS = new Set(['host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade', 'content-length', 'authorization', 'x-api-key', 'x-goog-api-key', 'accept-encoding'])

export function tokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8'), bb = Buffer.from(b, 'utf8')
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

export function extractAuthToken(headers: IncomingHttpHeaders): string {
  const auth = typeof headers.authorization === 'string' ? headers.authorization.trim() : ''
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim()
  const xApi = typeof headers['x-api-key'] === 'string' ? headers['x-api-key'].trim() : ''
  if (xApi) return xApi
  return typeof headers['x-goog-api-key'] === 'string' ? headers['x-goog-api-key'].trim() : ''
}

export function joinUpstreamUrl(baseUrl: string, suffixWithQuery: string, api: ProviderApiProtocol, reqModel: string, mappedModel: string): URL {
  const qIdx = suffixWithQuery.indexOf('?')
  let suffixPath = qIdx >= 0 ? suffixWithQuery.slice(0, qIdx) : suffixWithQuery
  const query = qIdx >= 0 ? suffixWithQuery.slice(qIdx) : ''
  suffixPath = suffixPath.replace(/^\/(v1|v1beta)\/\1(\/|$)/i, '/$1$2')
  if (api === 'google-generative-ai' && reqModel && mappedModel && reqModel !== mappedModel) {
    const mm = /\/models\/([^/:?]+)(?=:|$)/i.exec(suffixPath)
    if (mm) {
      let decoded = mm[1]!
      try { decoded = decodeURIComponent(mm[1]!) } catch { /* raw */ }
      if (decoded === reqModel) {
        suffixPath = `${suffixPath.slice(0, mm.index)}/models/${encodeURIComponent(mappedModel)}${suffixPath.slice(mm.index + mm[0].length)}`
      }
    }
  }
  const base = new URL(baseUrl.trim()), basePath = base.pathname.replace(/\/+$/, '')
  const verMatch = /\/(v\d+(?:alpha|beta)?)$/i.exec(basePath)
  if (verMatch) {
    const verSeg = `/${verMatch[1]!.toLowerCase()}`
    if (suffixPath.toLowerCase() === verSeg) suffixPath = ''
    else if (suffixPath.toLowerCase().startsWith(`${verSeg}/`)) suffixPath = suffixPath.slice(verSeg.length)
  } else if (api === 'anthropic-messages' && /^\/messages(?:\/|$)/i.test(suffixPath)) {
    suffixPath = `/v1${suffixPath}`
  }
  const out = new URL(base.toString())
  out.pathname = `${basePath}${suffixPath.startsWith('/') || !suffixPath ? suffixPath : `/${suffixPath}`}` || '/'
  if (query) {
    for (const [k, v] of new URLSearchParams(query.slice(1)).entries()) out.searchParams.set(k, v)
  }
  return out
}

export function findSseBoundary(buf: Buffer, offset: number): number {
  for (let i = offset; i + 1 < buf.length; i++) {
    if (buf[i] !== 10) continue
    if (buf[i + 1] === 10) return i + 2
    if (buf[i + 1] === 13 && i + 2 < buf.length && buf[i + 2] === 10) return i + 3
  }
  return -1
}

function streamStatusFromMsg(msg: string): number {
  const l = msg.toLowerCase()
  if (l.includes('overloaded')) return 529
  if (/(?:insufficient|balance|credit|billing|余额|欠费)/i.test(msg) && !l.includes('rate')) return 402
  if (/(?:rate[_ ]?limit|too many|quota|resource[_ ]?exhausted|额度|限流)/i.test(msg)) return 429
  if (/(?:model.*not|invalid|context_length|too long)/i.test(msg)) return 400
  return 502
}

export function classifySseEvent(rawEvent: string): { readonly kind: 'lead' | 'content' | 'error'; readonly status?: number; readonly message?: string } {
  let evName = ''
  const dataLines: string[] = []
  for (const line of rawEvent.split(/\r?\n/)) {
    if (line.startsWith('event:')) evName = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
  }
  const data = dataLines.join('\n')
  if (!evName && !data) return { kind: 'lead' }
  if (data === '[DONE]') return { kind: 'content' }
  let v: Record<string, unknown>
  try { v = JSON.parse(data) as Record<string, unknown> } catch { return { kind: 'content' } }
  const typ = (typeof v.type === 'string' && v.type) || evName
  const respErr = v.response && typeof v.response === 'object' ? (v.response as Record<string, unknown>).error : undefined
  const errObj = respErr ?? v.error
  if (typ === 'error' || typ === 'response.failed' || (errObj !== undefined && errObj !== null)) {
    const msg = typeof errObj === 'string' ? errObj : JSON.stringify(errObj ?? v.message ?? 'stream_error')
    const rawCode = errObj && typeof errObj === 'object' ? (errObj as { code?: unknown }).code : undefined
    const status = typeof rawCode === 'number' && rawCode >= 400 && rawCode <= 599 ? rawCode : streamStatusFromMsg(msg)
    return { kind: 'error', status, message: msg }
  }
  if (typ === 'content_block_start') {
    const cb = v.content_block && typeof v.content_block === 'object' ? (v.content_block as Record<string, unknown>) : undefined
    if (cb && (cb.type === 'text' || cb.type === 'thinking') && !cb.text && !cb.thinking) return { kind: 'lead' }
    return { kind: 'content' }
  }
  if (typ === 'ping' || typ === 'message_start' || typ === 'response.created' || typ === 'response.in_progress' || typ === 'response.queued') {
    return { kind: 'lead' }
  }
  if ((!typ || typ === 'chat.completion.chunk') && Array.isArray(v.choices)) {
    for (const c of v.choices as Array<Record<string, unknown>>) {
      if (c.finish_reason !== undefined && c.finish_reason !== null) return { kind: 'content' }
      const d = c.delta as Record<string, unknown> | undefined
      if (d && Object.entries(d).some(([k, val]) => k !== 'role' && val !== null && val !== undefined && val !== '')) return { kind: 'content' }
    }
    return { kind: 'lead' }
  }
  return { kind: 'content' }
}

function parseUsageFields(text: string): { readonly input: number; readonly output: number; readonly cacheRead: number } {
  const pick = (re: RegExp): number => {
    const m = [...text.matchAll(re)]
    return m.length ? Number(m[m.length - 1]![1] ?? 0) : 0
  }
  return {
    input: pick(/"(?:input_tokens|prompt_tokens|promptTokenCount)"\s*:\s*(\d+)/g),
    output: pick(/"(?:output_tokens|completion_tokens|candidatesTokenCount)"\s*:\s*(\d+)/g),
    cacheRead: pick(/"(?:cache_read_input_tokens|cached_tokens|cachedContentTokenCount)"\s*:\s*(\d+)/g),
  }
}

export function parseUsageTail(tail: string): { readonly tokens: number; readonly cacheRead: number } {
  const u = parseUsageFields(tail)
  return { tokens: u.input + u.output, cacheRead: u.cacheRead }
}

export function parseStreamUsage(head: string, tail: string): { readonly tokens: number; readonly cacheRead: number } {
  const h = parseUsageFields(head), t = parseUsageFields(tail)
  return { tokens: (t.input || h.input) + (t.output || h.output), cacheRead: Math.max(h.cacheRead, t.cacheRead) }
}

export function filterRespHeaders(src: IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue
    const low = k.toLowerCase()
    if (low === 'transfer-encoding' || low === 'connection' || low === 'keep-alive') continue
    out[k] = v
  }
  return out
}
