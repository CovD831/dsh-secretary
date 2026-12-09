/** SSRF 防护、DNS 固定传输、安全重定向抓取与文本提取工具。 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'

export interface LookupEntry { readonly address: string; readonly family?: number }
export type LookupFn = (hostname: string) => Promise<readonly LookupEntry[]>
export interface SafeFetchOptions {
  readonly timeoutMs?: number; readonly maxBytes?: number; readonly maxRedirects?: number
  readonly signal?: AbortSignal; readonly headers?: Record<string, string>
  readonly fetchImpl?: typeof fetch; readonly lookupFn?: LookupFn
}
export interface SafeFetchResult {
  readonly url: string; readonly status: number; readonly contentType: string
  readonly body: string; readonly bytes: number; readonly truncated: boolean
}

const DEFAULT_TIMEOUT_MS = 8000, DEFAULT_MAX_BYTES = 512 * 1024, DEFAULT_MAX_REDIRECTS = 3

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  const nums = parts.map(p => (/^\d{1,3}$/.test(p) ? Number(p) : -1))
  return nums.some(n => n < 0 || n > 255) ? undefined : [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function isTunFakeIp(rawIp: string): boolean {
  const octets = parseIpv4Octets(rawIp.trim())
  return Boolean(octets && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19))
}

function isBlockedIpv4([a, b]: readonly [number, number, number, number]): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19))
}

function parseIpv6Groups(ip: string): number[] | undefined {
  let work = ip
  const lastColon = work.lastIndexOf(':')
  if (lastColon >= 0 && work.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(work.slice(lastColon + 1))
    if (!v4) return undefined
    work = `${work.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`
  }
  const halves = work.split('::')
  if (halves.length > 2) return undefined
  const parseSide = (s: string) => (s === '' ? [] : s.split(':').map(h => (/^[0-9a-fA-F]{1,4}$/.test(h) ? Number.parseInt(h, 16) : -1)))
  const left = parseSide(halves[0]!), right = halves.length === 2 ? parseSide(halves[1]!) : []
  if (left.some(n => n < 0) || right.some(n => n < 0)) return undefined
  if (halves.length === 1) return left.length === 8 ? left : undefined
  const missing = 8 - left.length - right.length
  return missing < 1 ? undefined : [...left, ...Array<number>(missing).fill(0), ...right]
}

export function isBlockedIp(rawIp: string): boolean {
  const clean = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0] ?? ''
  const kind = isIP(clean)
  if (kind === 4) { const octets = parseIpv4Octets(clean); return !octets || isBlockedIpv4(octets) }
  if (kind !== 6) return true
  const g = parseIpv6Groups(clean)
  if (!g || g.every(x => x === 0) || (g.slice(0, 7).every(x => x === 0) && g[7] === 1)) return true
  if ((g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0
    || (g[0]! & 0xff00) === 0xff00 || g[0] === 0x2002 || (g[0] === 0x2001 && g[1] === 0)) return true
  const isEmbedded4 = (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff)
    || (g.slice(0, 4).every(x => x === 0) && g[4] === 0xffff && g[5] === 0)
    || g.slice(0, 6).every(x => x === 0) || (g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0))
  return isEmbedded4 ? isBlockedIpv4([g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff]) : false
}

const defaultLookup: LookupFn = async hostname => dnsLookup(hostname, { all: true })

async function resolveSafePublicUrl(rawUrl: string, lookupFn: LookupFn = defaultLookup): Promise<{ url: URL; addrs: readonly LookupEntry[] }> {
  let url: URL; try { url = new URL(rawUrl) } catch { throw new Error(`Invalid URL: ${rawUrl}`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Blocked protocol: ${url.protocol}`)
  if (url.username || url.password) throw new Error('Blocked URL credentials')
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) throw new Error('Missing hostname')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new Error(`Blocked hostname: ${host}`)
  const ipKind = isIP(host)
  if (ipKind !== 0) { if (isBlockedIp(host)) throw new Error(`Blocked IP address: ${host}`); return { url, addrs: [{ address: host, family: ipKind }] } }
  if (!host.includes('.')) throw new Error(`Blocked hostname: ${host}`)
  const addrs = await lookupFn(host)
  if (!addrs.length) throw new Error(`DNS returned no addresses for ${host}`)
  for (const entry of addrs) {
    if (isBlockedIp(entry.address) && !isTunFakeIp(entry.address)) throw new Error(`Blocked resolved IP ${entry.address} for ${host}`)
  }
  return { url, addrs }
}
export async function assertSafePublicUrl(rawUrl: string, lookupFn: LookupFn = defaultLookup): Promise<URL> { return (await resolveSafePublicUrl(rawUrl, lookupFn)).url }
export function createPinnedLookup(addrs: readonly LookupEntry[]) {
  const list = addrs.map(a => ({ address: a.address, family: (a.family === 6 || isIP(a.address) === 6 ? 6 : 4) as 4 | 6 }))
  return (_host: string, opts: { all?: boolean }, cb: (err: NodeJS.ErrnoException | null, addr: never, family?: number) => void): void => {
    if (opts?.all) { cb(null, list as never); return }
    cb(null, list[0]!.address as never, list[0]!.family)
  }
}

export function pinnedFetch(url: URL, addrs: readonly LookupEntry[], headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:', host = url.hostname.replace(/^\[|\]$/g, '')
    const req = (isHttps ? httpsRequest : httpRequest)({
      protocol: url.protocol, hostname: host, port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`, method: 'GET', headers, signal,
      lookup: createPinnedLookup(addrs) as unknown as RequestOptions['lookup'],
      ...(isHttps && isIP(host) === 0 ? { servername: host } : {}),
    }, res => {
      try {
        const status = res.statusCode ?? 0
        if (status < 200 || status > 599) {
          res.destroy()
          reject(new Error(`非法上游 HTTP 状态码: ${status}`))
          return
        }
        const resHeaders = new Headers()
        for (const [k, v] of Object.entries(res.headers)) (Array.isArray(v) ? v : v !== undefined ? [v] : []).forEach(x => resHeaders.append(k, x))
        if (status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400 && resHeaders.has('location'))) {
          res.destroy(); resolve(new Response(null, { status, headers: resHeaders })); return
        }
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers: resHeaders }))
      } catch (err) {
        res.destroy()
        reject(err)
      }
    })
    req.on('error', reject); req.end()
  })
}

export async function readStreamWithCap(res: Response, maxBytes: number): Promise<{ body: string; bytes: number; truncated: boolean }> {
  const decoder = new TextDecoder('utf-8', { fatal: false })
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer()), truncated = buf.byteLength > maxBytes, slice = truncated ? buf.subarray(0, maxBytes) : buf
    return { body: decoder.decode(slice), bytes: slice.byteLength, truncated }
  }
  const reader = res.body.getReader(), chunks: Uint8Array[] = []
  let total = 0, truncated = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(value.subarray(0, remaining))
        total = maxBytes; truncated = true; await reader.cancel().catch(() => undefined); break
      }
      chunks.push(value); total += value.byteLength
    }
  } finally { reader.releaseLock() }
  const merged = new Uint8Array(total); let offset = 0
  for (const c of chunks) { merged.set(c, offset); offset += c.byteLength }
  return { body: decoder.decode(merged), bytes: total, truncated }
}

export async function safePublicFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES, maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal
  const reqHeaders: Record<string, string> = { ...(opts.headers ?? {}) }
  for (let hop = 0, currentUrl = rawUrl; ; hop += 1) {
    const { url: parsed, addrs } = await resolveSafePublicUrl(currentUrl, opts.lookupFn)
    const res = opts.fetchImpl
      ? await opts.fetchImpl(parsed.toString(), { method: 'GET', redirect: 'manual', signal, headers: reqHeaders })
      : await pinnedFetch(parsed, addrs, reqHeaders, signal)
    const loc = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel().catch(() => undefined)
      if (hop >= maxRedirects) throw new Error(`Too many redirects (max ${maxRedirects})`)
      const nextUrl = new URL(loc, parsed)
      if (nextUrl.origin !== parsed.origin) {
        for (const k of Object.keys(reqHeaders)) { if (/^(?:authorization|cookie|proxy-authorization)$/i.test(k)) delete reqHeaders[k] }
      }
      currentUrl = nextUrl.toString(); continue
    }
    const { body, bytes, truncated } = await readStreamWithCap(res, maxBytes)
    return { url: parsed.toString(), status: res.status, contentType: res.headers.get('content-type') ?? '', body, bytes, truncated }
  }
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ' }
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp|ensp|emsp);/gi, (m, code: string) => {
    const low = code.toLowerCase()
    if (low in NAMED_ENTITIES) return NAMED_ENTITIES[low]!
    const n = low.startsWith('#x') ? Number.parseInt(low.slice(2), 16) : Number.parseInt(low.slice(1), 10)
    return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m
  })
}

const clipReadable = (text: string, maxChars: number): string => text.length > maxChars ? `${text.slice(0, maxChars)}…[truncated]` : text
function htmlToPlain(html: string): string {
  const spaced = html.replace(/<\/?(?:br|p|div|li|tr|td|th|h[1-6]|section|blockquote|pre)\b[^>]*>/gi, ' ')
  return decodeHtmlEntities(spaced.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

export function extractReadableText(body: string, contentType: string, maxChars = 6000): string {
  const ct = contentType.toLowerCase()
  if (ct.includes('json')) { try { return clipReadable(JSON.stringify(JSON.parse(body), null, 2), maxChars) } catch { /* fallback */ } }
  if (ct.includes('html') || /^\s*(?:<!doctype\s+html|<html\b)/i.test(body)) {
    const stripped = body.replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|nav|header|footer|aside|noscript|svg)\b[^>]*\/>/gi, ' ')
      .replace(/<(script|style|nav|header|footer|aside|noscript|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<(?:script|style)\b[^>]*>[\s\S]*$/gi, ' ')
    const mainMatch = stripped.match(/<main\b[^>]*>([\s\S]*?)<\/main\s*>/i) ?? stripped.match(/<article\b[^>]*>([\s\S]*?)<\/article\s*>/i)
    const focused = mainMatch?.[1] ? htmlToPlain(mainMatch[1]) : ''
    return clipReadable(focused.length > 120 ? focused : htmlToPlain(stripped), maxChars)
  }
  return clipReadable(body.replace(/\s+/g, ' ').trim(), maxChars)
}

export function parseBingHtmlResults(html: string, limit: number): Array<{ title: string; url: string; snippet: string }> {
  const items: Array<{ title: string; url: string; snippet: string }> = []
  for (const m of html.matchAll(/<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi)) {
    const b = m[1] ?? ''
    const a = /<h2[^>]*>[\s\S]*?<a\b[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(b)
    if (!a) continue
    const p = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(b)
    const title = htmlToPlain(a[2] ?? ''), url = decodeHtmlEntities(a[1] ?? ''), snippet = htmlToPlain(p?.[1] ?? '')
    if (title || url) items.push({ title, url, snippet })
    if (items.length >= limit) break
  }
  return items
}
