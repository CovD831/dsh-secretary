/** 手机端远程配对与零信任 Fail-Closed 门禁：物理回环校验、SHA-256 会话哈希存储、5 次爆破熔断与同源 CSRF 防护。 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { networkInterfaces } from 'node:os'
import type { StateStore } from '../storage/state-store.ts'
import { toQrSvgDataUrl } from './qr-svg.ts'

export interface MobileReachableEndpoint {
  readonly kind: 'tailscale' | 'lan'; readonly ip: string; readonly iface: string
  readonly origin: string; readonly recommended: boolean
}
export interface MobileDeviceView {
  readonly id: string; readonly name: string; readonly lastIp: string
  readonly userAgent: string; readonly pairedAt: string; readonly lastSeenAt: string
}
export interface ActivePairingView {
  readonly expiresAt: string; readonly pin: string; readonly pairUrl: string; readonly qrSvgDataUrl: string
}
export interface MobileStatusView {
  readonly enabled: boolean; readonly bindHost: '127.0.0.1' | '0.0.0.0'; readonly port: number
  readonly endpoints: readonly MobileReachableEndpoint[]; readonly devices: readonly MobileDeviceView[]
  readonly activePairing: ActivePairingView | null
}
export interface MobileAuthCheckView {
  readonly ok: true; readonly isLoopback: boolean; readonly mobileEnabled: boolean
  readonly authenticated: boolean; readonly deviceId?: string; readonly deviceName?: string
}
interface StoredMobileDevice extends MobileDeviceView { readonly tokenHash: string }
interface PendingChallenge {
  readonly tokenHash: Buffer; readonly pinHash: Buffer; readonly pin: string
  readonly pairUrl: string; readonly qrSvgDataUrl: string
  readonly expiresAt: string; readonly expiresAtMs: number; attempts: number
}
export type GateResult =
  | { readonly ok: true; readonly isLoopback: boolean; readonly device?: MobileDeviceView }
  | { readonly ok: false; readonly status: number; readonly body: Record<string, unknown> }

const KV_MOBILE_CONFIG = 'v4-mobile-config'
const KV_MOBILE_DEVICES = 'v4-mobile-devices'
const COOKIE_NAME = 'dsh_mob_sid'
const COOKIE_MAX_AGE_SEC = 2_592_000
const PAIR_TTL_MS = 5 * 60_000
const MAX_PAIR_ATTEMPTS = 5
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const FORBIDDEN_CSRF_CT = ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']
const LOOPBACK_ONLY_EXACT = new Set([
  '/api/mobile/status', '/api/mobile/toggle', '/api/mobile/pair/start', '/api/workspaces/pick', '/api/open-external',
])

const sha256Buf = (raw: string): Buffer => createHash('sha256').update(raw, 'utf8').digest()
const toView = ({ tokenHash: _h, ...view }: StoredMobileDevice): MobileDeviceView => view
const isLoopbackOnlyPath = (p: string): boolean =>
  LOOPBACK_ONLY_EXACT.has(p) || p === '/api/mobile/devices' || p.startsWith('/api/mobile/devices/')

export function extractClientIp(req: IncomingMessage): string {
  const addr = req.socket.remoteAddress ?? ''
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr
}
export function isLoopbackIp(addr?: string): boolean {
  const clean = (addr ?? '').trim().toLowerCase()
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1'
}
export function isLoopbackHost(header?: string): boolean {
  if (!header) return false
  const h = header.trim().toLowerCase()
  const host = h.startsWith('[')
    ? (h.indexOf(']') > 0 ? h.slice(1, h.indexOf(']')) : '')
    : (h.includes(':') ? h.slice(0, h.indexOf(':')) : h)
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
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
  isLoopbackIp(req.socket.remoteAddress) && isLoopbackHost(req.headers.host) && isLoopbackOrigin(req.headers.origin)

function hasForbiddenCsrfCt(req: IncomingMessage, method: string): boolean {
  if (!MUTATING_METHODS.has(method)) return false
  const ct = (req.headers['content-type'] ?? '').toLowerCase().trim()
  return FORBIDDEN_CSRF_CT.some(prefix => ct.startsWith(prefix))
}
function hasSameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin, reqHost = req.headers.host
  if (!origin || !reqHost) return false
  try {
    const u = new URL(origin)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.host.toLowerCase() === reqHost.trim().toLowerCase()
  } catch { return false }
}
function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim()
  }
  return undefined
}
export const buildSessionCookie = (value: string): string =>
  `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SEC}`
export const buildClearSessionCookie = (): string =>
  `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`

export function authorizeLoopbackFallback(req: IncomingMessage, method: string): GateResult {
  if (!isLoopbackIp(req.socket.remoteAddress) || !isLoopbackHost(req.headers.host)) {
    return { ok: false, status: 403, body: { error: 'Forbidden host' } }
  }
  if (!isLoopbackOrigin(req.headers.origin)) return { ok: false, status: 403, body: { error: 'Forbidden origin' } }
  if (hasForbiddenCsrfCt(req, method)) return { ok: false, status: 415, body: { error: 'Unsupported Media Type' } }
  return { ok: true, isLoopback: true }
}

export function detectReachableEndpoints(port: number): MobileReachableEndpoint[] {
  const seen = new Set<string>()
  const raw: Array<Omit<MobileReachableEndpoint, 'recommended'>> = []
  for (const [iface, entries] of Object.entries(networkInterfaces())) {
    for (const e of entries ?? []) {
      if (!e || e.internal || e.family !== 'IPv4' || e.address.startsWith('169.254.') || seen.has(e.address)) continue
      seen.add(e.address)
      const [a = 0, b = 0] = e.address.split('.').map(Number)
      const kind: 'tailscale' | 'lan' = a === 100 && b >= 64 && b <= 127 ? 'tailscale' : 'lan'
      raw.push({ kind, ip: e.address, iface, origin: `http://${e.address}:${port}` })
    }
  }
  raw.sort((x, y) => (x.kind === y.kind ? x.ip.localeCompare(y.ip) : x.kind === 'tailscale' ? -1 : 1))
  return raw.map((ep, idx) => ({ ...ep, recommended: idx === 0 }))
}

export class MobileAuthService {
  private readonly store: StateStore
  private readonly now: () => Date
  private activeChallenge: PendingChallenge | null = null

  constructor(opts: { readonly store: StateStore; readonly now?: () => Date }) {
    this.store = opts.store
    this.now = opts.now ?? (() => new Date())
  }
  isEnabled(): boolean { return Boolean(this.store.getRaw<{ enabled?: boolean }>(KV_MOBILE_CONFIG)?.enabled) }
  setEnabled(enabled: boolean): void {
    if (!enabled) this.activeChallenge = null
    this.store.setRaw(KV_MOBILE_CONFIG, { enabled })
  }
  private readDevices(): StoredMobileDevice[] {
    const raw = this.store.getRaw<StoredMobileDevice[]>(KV_MOBILE_DEVICES)
    return Array.isArray(raw) ? raw : []
  }
  private pruneChallenge(): PendingChallenge | null {
    if (this.activeChallenge && this.now().getTime() > this.activeChallenge.expiresAtMs) this.activeChallenge = null
    return this.activeChallenge
  }
  listDevices(): MobileDeviceView[] { return this.readDevices().map(toView) }

  getStatus(bindHost: '127.0.0.1' | '0.0.0.0', port: number): MobileStatusView {
    const ch = this.pruneChallenge()
    return {
      enabled: this.isEnabled(), bindHost, port,
      endpoints: detectReachableEndpoints(port),
      devices: this.listDevices(),
      activePairing: ch ? { expiresAt: ch.expiresAt, pin: ch.pin, pairUrl: ch.pairUrl, qrSvgDataUrl: ch.qrSvgDataUrl } : null,
    }
  }

  startPairing(port: number, targetOrigin?: string): ActivePairingView {
    const endpoints = detectReachableEndpoints(port)
    let origin = endpoints.find(e => e.recommended)?.origin ?? endpoints[0]?.origin ?? `http://127.0.0.1:${port}`
    if (targetOrigin?.trim()) {
      const normalized = targetOrigin.trim().replace(/\/+$/, '')
      const allowed = endpoints.some(e => e.origin === normalized) || (endpoints.length === 0 && normalized === `http://127.0.0.1:${port}`)
      if (!allowed) throw Object.assign(new Error('目标配对地址不在本机可达网卡列表中'), { statusCode: 400 })
      origin = normalized
    }
    const token = randomBytes(24).toString('base64url')
    const pin = randomInt(0, 1_000_000).toString().padStart(6, '0')
    const pairUrl = `${origin}/?pair=${token}`
    const expiresAtMs = this.now().getTime() + PAIR_TTL_MS
    const expiresAt = new Date(expiresAtMs).toISOString()
    const qrSvgDataUrl = toQrSvgDataUrl(pairUrl)
    this.activeChallenge = {
      tokenHash: sha256Buf(token), pinHash: sha256Buf(pin), pin, pairUrl, qrSvgDataUrl, expiresAt, expiresAtMs, attempts: 0,
    }
    return { expiresAt, pin, pairUrl, qrSvgDataUrl }
  }

  claimPairing(input: {
    readonly token?: string; readonly pin?: string; readonly deviceName?: string
    readonly clientIp: string; readonly userAgent: string
  }): { readonly ok: true; readonly device: MobileDeviceView; readonly cookieValue: string } | { readonly ok: false; readonly status: number; readonly error: string } {
    const ch = this.pruneChallenge()
    if (!ch) return { ok: false, status: 401, error: '配对码不存在或已过期，请在电脑端重新生成' }
    const tokenOk = typeof input.token === 'string' && input.token.trim().length > 0
      && timingSafeEqual(sha256Buf(input.token.trim()), ch.tokenHash)
    const pinOk = typeof input.pin === 'string' && input.pin.trim().length > 0
      && timingSafeEqual(sha256Buf(input.pin.trim()), ch.pinHash)
    if (!tokenOk && !pinOk) {
      ch.attempts += 1
      if (ch.attempts >= MAX_PAIR_ATTEMPTS) {
        this.activeChallenge = null
        return { ok: false, status: 429, error: '配对失败次数过多，当前配对码已立即作废' }
      }
      return { ok: false, status: 401, error: '配对码或口令无效' }
    }
    this.activeChallenge = null
    const id = `mob_${randomBytes(6).toString('hex')}`
    const secret = randomBytes(32).toString('base64url')
    const nowIso = this.now().toISOString()
    const rec: StoredMobileDevice = {
      id, name: input.deviceName?.trim().slice(0, 48) || '移动设备', tokenHash: sha256Buf(secret).toString('hex'),
      lastIp: input.clientIp, userAgent: input.userAgent.slice(0, 160), pairedAt: nowIso, lastSeenAt: nowIso,
    }
    this.store.setRaw(KV_MOBILE_DEVICES, [...this.readDevices(), rec])
    return { ok: true, device: toView(rec), cookieValue: `${id}.${secret}` }
  }

  authenticateRequest(req: IncomingMessage): MobileDeviceView | null {
    const raw = parseCookie(req.headers.cookie, COOKIE_NAME)
    const dot = raw ? raw.indexOf('.') : -1
    if (!raw || dot <= 0 || dot >= raw.length - 1) return null
    const id = raw.slice(0, dot), secret = raw.slice(dot + 1)
    const devices = this.readDevices()
    const idx = devices.findIndex(d => d.id === id)
    if (idx < 0) return null
    const rec = devices[idx]!, expected = Buffer.from(rec.tokenHash, 'hex'), actual = sha256Buf(secret)
    if (expected.length !== actual.length || !timingSafeEqual(actual, expected)) return null
    const nowMs = this.now().getTime(), clientIp = extractClientIp(req), lastMs = Date.parse(rec.lastSeenAt)
    if (!Number.isFinite(lastMs) || nowMs - lastMs >= 60_000 || rec.lastIp !== clientIp) {
      devices[idx] = { ...rec, lastIp: clientIp, lastSeenAt: new Date(nowMs).toISOString() }
      this.store.setRaw(KV_MOBILE_DEVICES, devices)
    }
    return toView(devices[idx]!)
  }

  revokeDevice(id: string): number {
    const devices = this.readDevices()
    if (id === 'all') { this.store.setRaw(KV_MOBILE_DEVICES, []); return devices.length }
    const next = devices.filter(d => d.id !== id)
    if (next.length === devices.length) return 0
    this.store.setRaw(KV_MOBILE_DEVICES, next)
    return devices.length - next.length
  }

  revokeRequestDevice(req: IncomingMessage): number {
    const dev = this.authenticateRequest(req)
    return dev ? this.revokeDevice(dev.id) : 0
  }

  checkAuth(req: IncomingMessage): MobileAuthCheckView {
    const isLoopback = isPhysicalLoopback(req), mobileEnabled = this.isEnabled()
    if (isLoopback) return { ok: true, isLoopback: true, mobileEnabled, authenticated: true }
    const dev = this.authenticateRequest(req)
    return {
      ok: true, isLoopback: false, mobileEnabled, authenticated: Boolean(dev),
      ...(dev ? { deviceId: dev.id, deviceName: dev.name } : {}),
    }
  }

  authorizeRequest(req: IncomingMessage, method: string, pathname: string): GateResult {
    if (isPhysicalLoopback(req)) {
      if (hasForbiddenCsrfCt(req, method)) return { ok: false, status: 415, body: { error: 'Unsupported Media Type' } }
      return { ok: true, isLoopback: true }
    }
    if (!this.isEnabled()) return { ok: false, status: 403, body: { error: 'Mobile remote access is disabled' } }
    if (isLoopbackOnlyPath(pathname)) return { ok: false, status: 403, body: { error: 'Forbidden on non-loopback origin' } }
    if (MUTATING_METHODS.has(method)) {
      if (hasForbiddenCsrfCt(req, method)) return { ok: false, status: 415, body: { error: 'Unsupported Media Type' } }
      if (!hasSameOrigin(req)) return { ok: false, status: 403, body: { error: 'Forbidden cross-origin request' } }
    }
    const isApi = pathname === '/api' || pathname.startsWith('/api/')
    if ((method === 'GET' || method === 'HEAD') && !isApi) return { ok: true, isLoopback: false }
    if (method === 'GET' && pathname === '/api/mobile/auth-check') return { ok: true, isLoopback: false }
    if (method === 'POST' && (pathname === '/api/mobile/pair/claim' || pathname === '/api/mobile/logout')) {
      return { ok: true, isLoopback: false }
    }
    const dev = this.authenticateRequest(req)
    if (!dev) return { ok: false, status: 401, body: { error: '需要手机扫码配对授权', mobileLocked: true } }
    return { ok: true, isLoopback: false, device: dev }
  }
}
