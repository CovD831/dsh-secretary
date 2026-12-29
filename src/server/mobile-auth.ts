/** 手机端远程配对与零信任双轨门禁：物理回环校验、Bearer/Cookie 双认证、节点标识与持久化配置。 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { hostname } from 'node:os'
import type { StateStore } from '../storage/state-store.ts'
import type { MobileTunnelStatusView } from './cloudflared-tunnel.ts'
import {
  authorizeLoopbackFallback, COOKIE_NAME, detectLocalEndpoints, extractClientIp,
  hasForbiddenCsrfCt, hasSameOrigin, isA2aPublicPath, isInboundWebhookPath, isLoopbackOnlyPath, isMuseMcpPath, isPhysicalLoopback,
  MUTATING_METHODS, parseBearerToken, parseCookie,
  type GateResult, type MobileDeviceView, type MobileNodeIdentityView, type MobileReachableEndpoint,
} from './mobile-net.ts'
import { toQrSvgDataUrl } from './qr-svg.ts'
import type { MobileRelayStatusView } from './relay-client.ts'

export {
  authorizeLoopbackFallback, buildClearSessionCookie, buildSessionCookie,
  extractClientIp, isPhysicalLoopback, isSecureProxyRequest,
  type GateResult, type MobileDeviceView, type MobileNodeIdentityView, type MobileReachableEndpoint,
} from './mobile-net.ts'

export interface ActivePairingView {
  readonly expiresAt: string; readonly pin: string; readonly pairUrl: string; readonly qrSvgDataUrl: string
}
export interface MobileStatusView {
  readonly enabled: boolean; readonly bindHost: '127.0.0.1' | '0.0.0.0'; readonly port: number
  readonly node: MobileNodeIdentityView
  readonly tunnel?: MobileTunnelStatusView
  readonly relay?: MobileRelayStatusView
  readonly endpoints: readonly MobileReachableEndpoint[]; readonly devices: readonly MobileDeviceView[]
  readonly activePairing: ActivePairingView | null
}
export interface MobileAuthCheckView {
  readonly ok: true; readonly isLoopback: boolean; readonly mobileEnabled: boolean
  readonly authenticated: boolean; readonly deviceId?: string; readonly deviceName?: string
  readonly node: MobileNodeIdentityView
}
export type AuthChannel = 'bearer' | 'query' | 'cookie'
export type WanContextProvider = () => { readonly tunnel?: MobileTunnelStatusView; readonly relay?: MobileRelayStatusView; readonly getRelayE2eKey?: () => string }

interface StoredMobileConfig { readonly enabled?: boolean; readonly nodeId?: string; readonly nodeName?: string }
interface StoredMobileDevice extends MobileDeviceView { readonly tokenHash: string }
interface PendingChallenge {
  readonly tokenHash: Buffer; readonly pinHash: Buffer; readonly pin: string
  readonly pairUrl: string; readonly qrSvgDataUrl: string
  readonly expiresAt: string; readonly expiresAtMs: number; attempts: number
}

const KV_MOBILE_CONFIG = 'v4-mobile-config'
const KV_MOBILE_DEVICES = 'v4-mobile-devices'
const PAIR_TTL_MS = 5 * 60_000
const MAX_PAIR_ATTEMPTS = 5
const sha256Buf = (raw: string): Buffer => createHash('sha256').update(raw, 'utf8').digest()
const toView = ({ tokenHash: _h, ...view }: StoredMobileDevice): MobileDeviceView => view

export class MobileAuthService {
  private readonly store: StateStore
  private readonly now: () => Date
  private activeChallenge: PendingChallenge | null = null
  private wanProvider?: WanContextProvider
  private a2aEnabledChecker?: () => boolean
  private inboundRemoteChecker?: () => boolean
  private museRemoteChecker?: () => boolean

  constructor(opts: { readonly store: StateStore; readonly now?: () => Date }) {
    this.store = opts.store
    this.now = opts.now ?? (() => new Date())
  }

  setWanContext(provider: WanContextProvider): void { this.wanProvider = provider }
  setA2aEnabledChecker(checker: () => boolean): void { this.a2aEnabledChecker = checker }
  isA2aEnabled(): boolean { return Boolean(this.a2aEnabledChecker?.()) }
  setInboundRemoteChecker(checker: () => boolean): void { this.inboundRemoteChecker = checker }
  isInboundRemoteEnabled(): boolean { return Boolean(this.inboundRemoteChecker?.()) }
  setMuseRemoteChecker(checker: () => boolean): void { this.museRemoteChecker = checker }
  isMuseRemoteEnabled(): boolean { return Boolean(this.museRemoteChecker?.()) }

  private readConfig(): StoredMobileConfig { return this.store.getRaw<StoredMobileConfig>(KV_MOBILE_CONFIG) ?? {} }

  getNodeIdentity(): MobileNodeIdentityView {
    const cfg = this.readConfig()
    let nodeId = cfg.nodeId?.trim()
    if (!nodeId) {
      nodeId = `node_${randomBytes(6).toString('hex')}`
      this.store.setRaw(KV_MOBILE_CONFIG, { ...cfg, nodeId })
    }
    return {
      nodeId,
      nodeName: cfg.nodeName?.trim() || hostname().slice(0, 48) || '本机工作站',
      hostname: hostname(),
      platform: process.platform,
    }
  }

  setNodeName(name: string): MobileNodeIdentityView {
    const clean = name.trim()
    if (!clean || clean.length > 48) throw Object.assign(new Error('设备名称需为 1–48 个字符'), { statusCode: 400 })
    const cur = this.getNodeIdentity()
    this.store.setRaw(KV_MOBILE_CONFIG, { ...this.readConfig(), nodeId: cur.nodeId, nodeName: clean })
    return this.getNodeIdentity()
  }

  isEnabled(): boolean { return Boolean(this.readConfig().enabled) }
  setEnabled(enabled: boolean): void {
    if (!enabled) this.activeChallenge = null
    this.store.setRaw(KV_MOBILE_CONFIG, { ...this.readConfig(), enabled })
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

  detectEndpoints(port: number): MobileReachableEndpoint[] {
    const raw: Array<Omit<MobileReachableEndpoint, 'recommended'>> = []
    const wan = this.wanProvider?.()
    if (wan?.tunnel?.state === 'running' && wan.tunnel.publicOrigin) {
      raw.push({ kind: 'tunnel', ip: 'cloudflare', iface: 'https', origin: wan.tunnel.publicOrigin.replace(/\/+$/, ''), wanReady: true })
    }
    if (wan?.relay?.state === 'connected' && wan.relay.publicOrigin) {
      const node = this.getNodeIdentity()
      raw.push({
        kind: 'relay', ip: 'relay', iface: 'ws',
        origin: `${wan.relay.publicOrigin.replace(/\/+$/, '')}/d/${node.nodeId}`, wanReady: true, nodeId: node.nodeId,
      })
    }
    raw.push(...detectLocalEndpoints(port))
    return raw.map((ep, idx) => ({ ...ep, recommended: idx === 0 }))
  }

  getStatus(bindHost: '127.0.0.1' | '0.0.0.0', port: number): MobileStatusView {
    const ch = this.pruneChallenge(), wan = this.wanProvider?.()
    return {
      enabled: this.isEnabled(), bindHost, port, node: this.getNodeIdentity(),
      ...(wan?.tunnel ? { tunnel: wan.tunnel } : {}),
      ...(wan?.relay ? { relay: wan.relay } : {}),
      endpoints: this.detectEndpoints(port),
      devices: this.listDevices(),
      activePairing: ch ? { expiresAt: ch.expiresAt, pin: ch.pin, pairUrl: ch.pairUrl, qrSvgDataUrl: ch.qrSvgDataUrl } : null,
    }
  }

  resolvePairOrigin(port: number, targetOrigin?: string): string {
    const endpoints = this.detectEndpoints(port)
    if (!targetOrigin?.trim()) return endpoints[0]?.origin ?? `http://127.0.0.1:${port}`
    const normalized = targetOrigin.trim().replace(/\/+$/, '')
    const wan = this.wanProvider?.()
    const relayBase = wan?.relay?.state === 'connected' && wan.relay.publicOrigin ? wan.relay.publicOrigin.replace(/\/+$/, '') : undefined
    const allowed = endpoints.some(e => e.origin === normalized)
      || (relayBase !== undefined && normalized === relayBase)
      || (endpoints.length === 0 && normalized === `http://127.0.0.1:${port}`)
    if (!allowed) throw Object.assign(new Error('目标配对地址不在本机可达网卡或活跃隧道列表中'), { statusCode: 400 })
    return normalized
  }

  startPairing(port: number, targetOrigin?: string): ActivePairingView {
    const origin = this.resolvePairOrigin(port, targetOrigin)
    const token = randomBytes(24).toString('base64url')
    const pin = randomInt(0, 1_000_000).toString().padStart(6, '0')
    const wan = this.wanProvider?.(), node = this.getNodeIdentity()
    const relayBase = wan?.relay?.state === 'connected' && wan.relay.publicOrigin ? wan.relay.publicOrigin.replace(/\/+$/, '') : undefined
    const e2eKey = relayBase ? wan?.getRelayE2eKey?.() : undefined
    const pairUrl = relayBase && (origin === relayBase || origin === `${relayBase}/d/${node.nodeId}`)
      ? `${relayBase}/#node=${encodeURIComponent(node.nodeId)}&pair=${token}${e2eKey ? `&e2e=${encodeURIComponent(e2eKey)}` : ''}`
      : (origin.startsWith('https://') ? `${origin}/#pair=${token}` : `${origin}/?pair=${token}`)
    const expiresAtMs = this.now().getTime() + PAIR_TTL_MS, expiresAt = new Date(expiresAtMs).toISOString()
    const qrSvgDataUrl = toQrSvgDataUrl(pairUrl)
    this.activeChallenge = { tokenHash: sha256Buf(token), pinHash: sha256Buf(pin), pin, pairUrl, qrSvgDataUrl, expiresAt, expiresAtMs, attempts: 0 }
    return { expiresAt, pin, pairUrl, qrSvgDataUrl }
  }

  claimPairing(input: {
    readonly token?: string; readonly pin?: string; readonly deviceName?: string
    readonly clientIp: string; readonly userAgent: string
  }): { readonly ok: true; readonly device: MobileDeviceView; readonly cookieValue: string; readonly sessionToken: string; readonly node: MobileNodeIdentityView }
    | { readonly ok: false; readonly status: number; readonly error: string } {
    const ch = this.pruneChallenge()
    if (!ch) return { ok: false, status: 401, error: '配对码不存在或已过期，请在电脑端重新生成' }
    const tokenOk = typeof input.token === 'string' && input.token.trim().length > 0 && timingSafeEqual(sha256Buf(input.token.trim()), ch.tokenHash)
    const pinOk = typeof input.pin === 'string' && input.pin.trim().length > 0 && timingSafeEqual(sha256Buf(input.pin.trim()), ch.pinHash)
    if (!tokenOk && !pinOk) {
      ch.attempts += 1
      if (ch.attempts >= MAX_PAIR_ATTEMPTS) {
        this.activeChallenge = null
        return { ok: false, status: 429, error: '配对失败次数过多，当前配对码已立即作废' }
      }
      return { ok: false, status: 401, error: '配对码或口令无效' }
    }
    this.activeChallenge = null
    const id = `mob_${randomBytes(6).toString('hex')}`, secret = randomBytes(32).toString('base64url')
    const nowIso = this.now().toISOString()
    const rec: StoredMobileDevice = {
      id, name: input.deviceName?.trim().slice(0, 48) || '移动设备', tokenHash: sha256Buf(secret).toString('hex'),
      lastIp: input.clientIp, userAgent: input.userAgent.slice(0, 160), pairedAt: nowIso, lastSeenAt: nowIso,
    }
    this.store.setRaw(KV_MOBILE_DEVICES, [...this.readDevices(), rec])
    const sessionToken = `${id}.${secret}`
    return { ok: true, device: toView(rec), cookieValue: sessionToken, sessionToken, node: this.getNodeIdentity() }
  }

  private verifyRawToken(raw: string | undefined, req: IncomingMessage): MobileDeviceView | null {
    const dot = raw ? raw.indexOf('.') : -1
    if (!raw || dot <= 0 || dot >= raw.length - 1) return null
    const id = raw.slice(0, dot), secret = raw.slice(dot + 1), devices = this.readDevices()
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

  authenticateRequest(
    req: IncomingMessage,
    opts?: { readonly allowQueryToken?: string; readonly allowCookie?: boolean },
  ): { readonly device: MobileDeviceView; readonly authVia: AuthChannel } | null {
    const bearer = parseBearerToken(req)
    if (bearer !== undefined) { const dev = this.verifyRawToken(bearer, req); return dev ? { device: dev, authVia: 'bearer' } : null }
    if (opts?.allowQueryToken) { const dev = this.verifyRawToken(opts.allowQueryToken, req); return dev ? { device: dev, authVia: 'query' } : null }
    if (opts?.allowCookie === false) return null
    const dev = this.verifyRawToken(parseCookie(req.headers.cookie, COOKIE_NAME), req)
    return dev ? { device: dev, authVia: 'cookie' } : null
  }

  revokeDevice(id: string): number {
    const devices = this.readDevices()
    if (id === 'all') { this.store.setRaw(KV_MOBILE_DEVICES, []); return devices.length }
    const next = devices.filter(d => d.id !== id)
    if (next.length === devices.length) return 0
    this.store.setRaw(KV_MOBILE_DEVICES, next)
    return devices.length - next.length
  }

  revokeRequestDevice(req: IncomingMessage): string | null {
    const auth = this.authenticateRequest(req)
    if (!auth || (auth.authVia === 'cookie' && !hasSameOrigin(req))) return null
    return this.revokeDevice(auth.device.id) > 0 ? auth.device.id : null
  }

  checkAuth(req: IncomingMessage): MobileAuthCheckView {
    const isLoopback = isPhysicalLoopback(req), mobileEnabled = this.isEnabled(), node = this.getNodeIdentity()
    if (isLoopback) return { ok: true, isLoopback: true, mobileEnabled, authenticated: true, node }
    const auth = this.authenticateRequest(req)
    return {
      ok: true, isLoopback: false, mobileEnabled, authenticated: Boolean(auth), node,
      ...(auth ? { deviceId: auth.device.id, deviceName: auth.device.name } : {}),
    }
  }

  authorizeWsUpgrade(req: IncomingMessage, url: URL): GateResult {
    if (isPhysicalLoopback(req)) return { ok: true, isLoopback: true }
    if (!this.isEnabled()) return { ok: false, status: 403, body: { error: 'Mobile remote access is disabled' } }
    const qTok = url.searchParams.get('mob_token')?.trim() || undefined
    const auth = this.authenticateRequest(req, { ...(qTok ? { allowQueryToken: qTok } : {}), allowCookie: !req.headers.origin || hasSameOrigin(req) })
    if (!auth) return { ok: false, status: 401, body: { error: '需要手机扫码配对授权', mobileLocked: true } }
    return { ok: true, isLoopback: false, device: auth.device }
  }

  authorizeRequest(req: IncomingMessage, method: string, pathname: string): GateResult {
    if (isA2aPublicPath(pathname)) {
      if (hasForbiddenCsrfCt(req, method)) return { ok: false, status: 415, body: { error: 'Unsupported Media Type' } }
      if (isPhysicalLoopback(req)) return { ok: true, isLoopback: true }
      if (!this.a2aEnabledChecker?.()) return { ok: false, status: 403, body: { error: 'A2A interconnect is disabled' } }
      return { ok: true, isLoopback: false }
    }
    if (isInboundWebhookPath(pathname)) {
      if (hasForbiddenCsrfCt(req, method)) return { ok: false, status: 415, body: { error: 'Unsupported Media Type' } }
      if (isPhysicalLoopback(req)) return { ok: true, isLoopback: true }
      if (!this.inboundRemoteChecker?.()) return { ok: false, status: 403, body: { error: 'Inbound remote webhook is disabled' } }
      return { ok: true, isLoopback: false }
    }
    if (isMuseMcpPath(pathname)) {
      if (hasForbiddenCsrfCt(req, method)) return { ok: false, status: 415, body: { error: 'Unsupported Media Type' } }
      if (isPhysicalLoopback(req)) return { ok: true, isLoopback: true }
      if (!this.museRemoteChecker?.()) return { ok: false, status: 403, body: { error: 'Muse remote MCP is disabled' } }
      return { ok: true, isLoopback: false }
    }
    if (isPhysicalLoopback(req)) {
      if (hasForbiddenCsrfCt(req, method)) return { ok: false, status: 415, body: { error: 'Unsupported Media Type' } }
      return { ok: true, isLoopback: true }
    }
    if (!this.isEnabled()) return { ok: false, status: 403, body: { error: 'Mobile remote access is disabled' } }
    if (isLoopbackOnlyPath(pathname)) return { ok: false, status: 403, body: { error: 'Forbidden on non-loopback origin' } }
    const isApi = pathname === '/api' || pathname.startsWith('/api/')
    if (method === 'OPTIONS' && isApi) return { ok: true, isLoopback: false }
    if ((method === 'GET' || method === 'HEAD') && !isApi) return { ok: true, isLoopback: false }
    if (method === 'GET' && pathname === '/api/mobile/auth-check') return { ok: true, isLoopback: false }
    if (method === 'POST' && (pathname === '/api/mobile/pair/claim' || pathname === '/api/mobile/logout')) {
      if (hasForbiddenCsrfCt(req, method)) return { ok: false, status: 415, body: { error: 'Unsupported Media Type' } }
      return { ok: true, isLoopback: false }
    }
    const auth = this.authenticateRequest(req)
    if (!auth) return { ok: false, status: 401, body: { error: '需要手机扫码配对授权', mobileLocked: true } }
    if (MUTATING_METHODS.has(method)) {
      if (hasForbiddenCsrfCt(req, method)) return { ok: false, status: 415, body: { error: 'Unsupported Media Type' } }
      if (auth.authVia === 'cookie' && !hasSameOrigin(req)) return { ok: false, status: 403, body: { error: 'Forbidden cross-origin request' } }
    }
    return { ok: true, isLoopback: false, device: auth.device }
  }
}
