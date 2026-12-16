/** v4 手机端远程配对与设备管理 HTTP 路由：7 个 /api/mobile/* 端点与 M0 审计事件落脊。 */
import { randomUUID } from 'node:crypto'
import type { SpineAppender } from '../spine/types.ts'
import type { ExtraRouteHandler, SecretaryHttpServer } from './http-server.ts'
import {
  buildClearSessionCookie,
  buildSessionCookie,
  extractClientIp,
  isPhysicalLoopback,
  type MobileAuthService,
} from './mobile-auth.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function safeDecode(raw: string): string {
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
): ExtraRouteHandler {
  return async (req, res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      if (method === 'GET' && path === '/api/mobile/auth-check') {
        sendJson(200, mobileAuth.checkAuth(req))
        return true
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
        if (!outcome.ok) {
          sendJson(outcome.status, { error: outcome.error })
          return true
        }
        res.setHeader('set-cookie', buildSessionCookie(outcome.cookieValue))
        sendJson(200, { ok: true, device: outcome.device })
        return true
      }

      if (method === 'POST' && path === '/api/mobile/logout') {
        const revokedId = mobileAuth.revokeRequestDevice(req)
        if (revokedId) {
          getServer().disconnectDeviceSse(revokedId)
          appender.append({
            id: `mob-rev-${randomUUID()}`,
            stream: 'mobile:auth',
            type: 'mobile.device_revoked',
            source: { kind: 'human', ref: 'mobile' },
            evidence: [],
            taint: 'trusted',
            payload: { targetId: 'self', revokedCount: 1 },
          })
        }
        res.setHeader('set-cookie', buildClearSessionCookie())
        sendJson(200, { ok: true })
        return true
      }

      if (!path.startsWith('/api/mobile/')) return false

      if (!isPhysicalLoopback(req)) {
        sendJson(403, { error: 'Forbidden on non-loopback origin' })
        return true
      }

      const srv = getServer()

      if (method === 'GET' && path === '/api/mobile/status') {
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port()))
        return true
      }

      if (method === 'POST' && path === '/api/mobile/toggle') {
        const b = await readJson<{ enabled?: unknown }>()
        if (typeof b.enabled !== 'boolean') throw httpErr(400, 'enabled 必须为布尔值')
        const nextHost = b.enabled ? '0.0.0.0' : '127.0.0.1'
        await srv.rebind(nextHost)
        mobileAuth.setEnabled(b.enabled)
        appender.append({
          id: `mob-tog-${randomUUID()}`,
          stream: 'mobile:auth',
          type: 'mobile.toggled',
          source: { kind: 'human', ref: 'boss' },
          evidence: [],
          taint: 'trusted',
          payload: { enabled: b.enabled, bindHost: nextHost },
        })
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port()))
        return true
      }

      if (method === 'POST' && path === '/api/mobile/pair/start') {
        const b = await readJson<{ targetOrigin?: unknown }>()
        const validOrigin = mobileAuth.resolvePairOrigin(srv.port(), optStr(b.targetOrigin))
        const wasEnabled = mobileAuth.isEnabled()
        if (!wasEnabled || srv.bindHost() !== '0.0.0.0') {
          await srv.rebind('0.0.0.0')
          mobileAuth.setEnabled(true)
          if (!wasEnabled) {
            appender.append({
              id: `mob-tog-${randomUUID()}`,
              stream: 'mobile:auth',
              type: 'mobile.toggled',
              source: { kind: 'human', ref: 'boss' },
              evidence: [],
              taint: 'trusted',
              payload: { enabled: true, bindHost: '0.0.0.0', autoEnabled: true },
            })
          }
        }
        mobileAuth.startPairing(srv.port(), validOrigin)
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port()))
        return true
      }

      const devMatch = /^\/api\/mobile\/devices\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && devMatch) {
        const id = safeDecode(devMatch[1]!)
        const revokedCount = mobileAuth.revokeDevice(id)
        srv.disconnectDeviceSse(id)
        appender.append({
          id: `mob-rev-${randomUUID()}`,
          stream: 'mobile:auth',
          type: 'mobile.device_revoked',
          source: { kind: 'human', ref: 'boss' },
          evidence: [],
          taint: 'trusted',
          payload: { targetId: id, revokedCount },
        })
        sendJson(200, mobileAuth.getStatus(srv.bindHost(), srv.port()))
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
