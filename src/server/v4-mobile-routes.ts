/** v4 手机端远程配对、公网穿透与多设备中继 HTTP 路由（/api/mobile/*）与 M0 审计落脊。 */
import { randomUUID } from 'node:crypto'
import type { EventType, SpineAppender } from '../spine/types.ts'
import type { ExtraRouteHandler, SecretaryHttpServer } from './http-server.ts'
import {
  buildClearSessionCookie, buildSessionCookie, extractClientIp, isPhysicalLoopback,
  isSecureProxyRequest, type MobileAuthService,
} from './mobile-auth.ts'
import type { MobileWanManager } from './mobile-wan.ts'
import { probeTailscaleStatus, type TailscaleStatusView } from './tailscale-probe.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const safeDecode = (raw: string): string => {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createV4MobileRoutes(
  mobileAuth: MobileAuthService,
  getServer: () => SecretaryHttpServer,
  appender: SpineAppender,
  mobileWan?: MobileWanManager,
  probeTailscale: () => Promise<TailscaleStatusView> = () => probeTailscaleStatus(),
): ExtraRouteHandler {
  const appendEvent = (prefix: string, type: EventType, ref: string, payload: Record<string, unknown>) => {
    appender.append({
      id: `${prefix}-${randomUUID()}`, stream: 'mobile:auth', type,
      source: { kind: 'human', ref }, evidence: [], taint: 'trusted', payload,
    })
  }

  return async (req, res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      if (method === 'GET' && path === '/api/mobile/auth-check') {
        sendJson(200, mobileAuth.checkAuth(req)); return true
      }

      if (method === 'POST' && path === '/api/mobile/pair/claim') {
        const b = await readJson<{ token?: unknown; pin?: unknown; deviceName?: unknown }>()
        const outcome = mobileAuth.claimPairing({
          token: typeof b.token === 'string' ? b.token : undefined,
          pin: typeof b.pin === 'string' ? b.pin : undefined,
          deviceName: optStr(b.deviceName),
          clientIp: extractClientIp(req),
          userAgent: String(req.headers['user-agent'] ?? ''),
        })
        if (!outcome.ok) { sendJson(outcome.status, { error: outcome.error }); return true }
        res.setHeader('set-cookie', buildSessionCookie(outcome.cookieValue, isSecureProxyRequest(req)))
        sendJson(200, { ok: true, device: outcome.device, sessionToken: outcome.sessionToken, node: outcome.node })
        return true
      }

      if (method === 'POST' && path === '/api/mobile/logout') {
        const revokedId = mobileAuth.revokeRequestDevice(req)
        if (revokedId) {
          getServer().disconnectDeviceSse(revokedId)
          appendEvent('mob-rev', 'mobile.device_revoked', 'mobile', { targetId: 'self', revokedCount: 1 })
        }
        res.setHeader('set-cookie', buildClearSessionCookie(isSecureProxyRequest(req)))
        sendJson(200, { ok: true }); return true
      }

      if (!path.startsWith('/api/mobile/')) return false
      if (!isPhysicalLoopback(req)) { sendJson(403, { error: 'Forbidden on non-loopback origin' }); return true }

      const srv = getServer()

      if (method === 'GET' && path === '/api/mobile/status') {
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port())); return true
      }

      if (method === 'GET' && path === '/api/mobile/tailscale') {
        sendJson(200, await probeTailscale()); return true
      }

      if (method === 'POST' && path === '/api/mobile/toggle') {
        const b = await readJson<{ enabled?: unknown }>()
        if (typeof b.enabled !== 'boolean') throw httpErr(400, 'enabled 必须为布尔值')
        const nextHost = (b.enabled || mobileAuth.isA2aEnabled() || mobileAuth.isInboundRemoteEnabled()) ? '0.0.0.0' : '127.0.0.1'
        await srv.rebind(nextHost)
        mobileAuth.setEnabled(b.enabled)
        appendEvent('mob-tog', 'mobile.toggled', 'boss', { enabled: b.enabled, bindHost: nextHost })
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port())); return true
      }

      if (method === 'POST' && path === '/api/mobile/pair/start') {
        const b = await readJson<{ targetOrigin?: unknown }>()
        const validOrigin = mobileAuth.resolvePairOrigin(srv.port(), optStr(b.targetOrigin))
        const eps = mobileAuth.detectEndpoints(srv.port())
        const ep = eps.find(e => e.origin === validOrigin)
        const isWan = ep?.kind === 'tunnel' || ep?.kind === 'relay' || validOrigin.startsWith('https://')
        const wasEnabled = mobileAuth.isEnabled()
        if (!isWan && (!wasEnabled || srv.bindHost() !== '0.0.0.0')) {
          await srv.rebind('0.0.0.0')
          mobileAuth.setEnabled(true)
          if (!wasEnabled) appendEvent('mob-tog', 'mobile.toggled', 'boss', { enabled: true, bindHost: '0.0.0.0', autoEnabled: true })
        } else if (isWan && !wasEnabled) {
          mobileAuth.setEnabled(true)
          appendEvent('mob-tog', 'mobile.toggled', 'boss', { enabled: true, bindHost: srv.bindHost(), autoEnabled: true })
        }
        mobileAuth.startPairing(srv.port(), validOrigin)
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port())); return true
      }

      if (method === 'POST' && path === '/api/mobile/tunnel') {
        if (!mobileWan) throw httpErr(501, 'Tunnel manager unavailable')
        const b = await readJson<{ mode?: unknown; token?: unknown; clearToken?: unknown; publicOrigin?: unknown; autoPair?: unknown }>()
        if (b.mode !== 'off' && b.mode !== 'quick' && b.mode !== 'named') throw httpErr(400, 'mode 必须为 off / quick / named')
        const st = await mobileWan.configureTunnel(srv.port(), {
          mode: b.mode,
          ...(optStr(b.token) ? { token: optStr(b.token)! } : {}),
          ...(b.clearToken === true ? { clearToken: true } : {}),
          ...(optStr(b.publicOrigin) ? { publicOrigin: optStr(b.publicOrigin)! } : {}),
          ...(b.autoPair === true ? { autoPair: true } : {}),
        })
        appendEvent('mob-tun', 'mobile.tunnel_configured', 'boss', {
          mode: b.mode, state: st.state, ...(st.publicOrigin ? { publicOrigin: st.publicOrigin } : {}),
        })
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port())); return true
      }

      if (method === 'POST' && path === '/api/mobile/relay') {
        if (!mobileWan) throw httpErr(501, 'Relay client unavailable')
        const b = await readJson<{ enabled?: unknown; relayUrl?: unknown; relayKey?: unknown; clearRelayKey?: unknown; nodeName?: unknown; autoPair?: unknown; e2eOnly?: unknown; rotateE2eKey?: unknown }>()
        if (typeof b.enabled !== 'boolean') throw httpErr(400, 'enabled 必须为布尔值')
        const st = await mobileWan.configureRelay(srv.port(), {
          enabled: b.enabled,
          ...(optStr(b.relayUrl) ? { relayUrl: optStr(b.relayUrl)! } : {}),
          ...(optStr(b.relayKey) ? { relayKey: optStr(b.relayKey)! } : {}),
          ...(b.clearRelayKey === true ? { clearRelayKey: true } : {}),
          ...(typeof b.e2eOnly === 'boolean' ? { e2eOnly: b.e2eOnly } : {}),
          ...(b.rotateE2eKey === true ? { rotateE2eKey: true } : {}),
          ...(optStr(b.nodeName) ? { nodeName: optStr(b.nodeName)! } : {}),
          ...(b.autoPair === true ? { autoPair: true } : {}),
        })
        appendEvent('mob-rel', 'mobile.relay_configured', 'boss', {
          enabled: b.enabled, state: st.state, ...(st.relayUrl ? { relayUrl: st.relayUrl } : {}),
        })
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port())); return true
      }

      if (method === 'PATCH' && path === '/api/mobile/node') {
        const b = await readJson<{ nodeName?: unknown }>()
        if (typeof b.nodeName !== 'string') throw httpErr(400, 'nodeName 必须为字符串')
        mobileAuth.setNodeName(b.nodeName)
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port())); return true
      }

      const devMatch = /^\/api\/mobile\/devices\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && devMatch) {
        const id = safeDecode(devMatch[1]!)
        const revokedCount = mobileAuth.revokeDevice(id)
        srv.disconnectDeviceSse(id)
        appendEvent('mob-rev', 'mobile.device_revoked', 'boss', { targetId: id, revokedCount })
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port())); return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err); return true
    }
  }
}
