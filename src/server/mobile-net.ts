/** 公网代理防伪造回环校验、多通道 CORS/CSRF 辅助与网卡端点探测。 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'

export interface MobileNodeIdentityView {
  readonly nodeId: string; readonly nodeName: string; readonly hostname: string; readonly platform: string
}
export interface MobileReachableEndpoint {
  readonly kind: 'tunnel' | 'relay' | 'tailscale' | 'lan'
  readonly ip: string; readonly iface: string; readonly origin: string
  readonly recommended: boolean; readonly wanReady: boolean; readonly nodeId?: string
}
export interface MobileDeviceView {
  readonly id: string; readonly name: string; readonly lastIp: string
  readonly userAgent: string; readonly pairedAt: string; readonly lastSeenAt: string
}
export type GateResult =
  | { readonly ok: true; readonly isLoopback: boolean; readonly device?: MobileDeviceView }
  | { readonly ok: false; readonly status: number; readonly body: Record<string, unknown> }

export const COOKIE_NAME = 'dsh_mob_sid'
const COOKIE_MAX_AGE_SEC = 2_592_000
export const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const FORBIDDEN_CSRF_CT = ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']
const PROXY_HEADERS = [
  'cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'x-forwarded-host',
  'x-forwarded-proto', 'x-real-ip', 'x-dsh-relay-hop', 'forwarded', 'via',
] as const
const LOOPBACK_ONLY_EXACT = new Set([
  '/api/mobile/status', '/api/mobile/toggle', '/api/mobile/pair/start',
  '/api/mobile/tunnel', '/api/mobile/relay', '/api/mobile/node', '/api/mobile/tailscale',
  '/api/workspaces/pick', '/api/open-external',
])

export const isLoopbackOnlyPath = (p: string): boolean =>
  LOOPBACK_ONLY_EXACT.has(p) || p === '/api/mobile/devices' || p.startsWith('/api/mobile/devices/')
  || (p.startsWith('/api/vault/items/') && p.endsWith('/reveal'))

export const isA2aPublicPath = (p: string): boolean =>
  p === '/.well-known/agent-card.json' || p === '/a2a' || p.startsWith('/a2a/')

export const isInboundWebhookPath = (p: string): boolean =>
  p === '/inbound/signals' || p.startsWith('/inbound/signals/')

export const isMuseMcpPath = (p: string): boolean =>
  p === '/mcp/muse'

const firstHeaderVal = (v: string | string[] | undefined): string => {
  const s = Array.isArray(v) ? (v[0] ?? '') : (v ?? '')
  return s.split(',')[0]?.trim() ?? ''
}

export const hasProxyHeaders = (req: IncomingMessage): boolean =>
  PROXY_HEADERS.some(h => req.headers[h] !== undefined)

export function extractClientIp(req: IncomingMessage): string {
  const forwarded = firstHeaderVal(req.headers['cf-connecting-ip'])
    || firstHeaderVal(req.headers['x-forwarded-for'])
    || firstHeaderVal(req.headers['x-real-ip'])
  const raw = forwarded || (req.socket.remoteAddress ?? '')
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw
}
export function isLoopbackIp(addr?: string): boolean {
  const clean = (addr ?? '').trim().toLowerCase()
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1'
}
export function isLoopbackHost(header?: string): boolean {
  return Boolean(header && /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i.test(header.trim()))
}
export function isLoopbackOrigin(origin?: string): boolean {
  if (origin === undefined) return true
  try {
    const u = new URL(origin)
    const hn = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return u.protocol === 'http:' && (hn === '127.0.0.1' || hn === 'localhost' || hn === '::1')
  } catch { return false }
}
export const isPhysicalLoopback = (req: IncomingMessage): boolean =>
  !hasProxyHeaders(req) && isLoopbackIp(req.socket.remoteAddress) && isLoopbackHost(req.headers.host) && isLoopbackOrigin(req.headers.origin)

export const isSecureProxyRequest = (req: IncomingMessage): boolean =>
  req.headers['cf-ray'] !== undefined || firstHeaderVal(req.headers['x-forwarded-proto']).toLowerCase() === 'https'

export function hasForbiddenCsrfCt(req: IncomingMessage, method: string): boolean {
  if (!MUTATING_METHODS.has(method)) return false
  const ct = (req.headers['content-type'] ?? '').toLowerCase().trim()
  return FORBIDDEN_CSRF_CT.some(prefix => ct.startsWith(prefix))
}
export function hasSameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin, reqHost = req.headers.host
  if (!origin || !reqHost) return false
  try {
    const u = new URL(origin)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.host.toLowerCase() === reqHost.trim().toLowerCase()
  } catch { return false }
}
export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim()
  }
  return undefined
}
export function parseBearerToken(req: IncomingMessage): string | undefined {
  const raw = req.headers.authorization
  if (typeof raw !== 'string') return undefined
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim())
  return m ? m[1]!.trim() || undefined : undefined
}
export const buildSessionCookie = (value: string, secure = false): string =>
  `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SEC}${secure ? '; Secure' : ''}`
export const buildClearSessionCookie = (secure = false): string =>
  `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`

export function applyMobileCorsHeaders(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
  if (!origin || isLoopbackOnlyPath(pathname)) return
  res.setHeader('access-control-allow-origin', origin)
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
  res.setHeader('access-control-allow-headers', 'Content-Type, Authorization, X-DSH-Operation-Id, Idempotency-Key')
  res.setHeader('access-control-expose-headers', 'X-DSH-Idempotent-Replay')
  res.setHeader('access-control-max-age', '600')
  res.setHeader('vary', 'Origin')
}

export function authorizeLoopbackFallback(req: IncomingMessage, method: string): GateResult {
  if (!isPhysicalLoopback(req)) return { ok: false, status: 403, body: { error: 'Forbidden host or origin' } }
  if (hasForbiddenCsrfCt(req, method)) return { ok: false, status: 415, body: { error: 'Unsupported Media Type' } }
  return { ok: true, isLoopback: true }
}

export function detectLocalEndpoints(port: number): Omit<MobileReachableEndpoint, 'recommended'>[] {
  const seen = new Set<string>()
  const raw: Omit<MobileReachableEndpoint, 'recommended'>[] = []
  for (const [iface, entries] of Object.entries(networkInterfaces())) {
    for (const e of entries ?? []) {
      if (!e || e.internal || e.family !== 'IPv4' || e.address.startsWith('169.254.') || seen.has(e.address)) continue
      seen.add(e.address)
      const [a = 0, b = 0] = e.address.split('.').map(Number)
      const isTs = a === 100 && b >= 64 && b <= 127
      raw.push({ kind: isTs ? 'tailscale' : 'lan', ip: e.address, iface, origin: `http://${e.address}:${port}`, wanReady: isTs })
    }
  }
  raw.sort((x, y) => (x.kind === y.kind ? x.ip.localeCompare(y.ip) : x.kind === 'tailscale' ? -1 : 1))
  return raw
}
