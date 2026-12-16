/** RFC 6455 WebSocket 实时事件流（/api/events/ws）：支持断线重放、双向心跳、Bearer/Query/Cookie 鉴权与吊销踢断。 */
import type { Server } from 'node:http'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import { authorizeLoopbackFallback, type MobileAuthService } from './mobile-auth.ts'
import { upgradeToWebSocket, type WsConnection } from './ws-codec.ts'

export interface EventsWsController {
  attach(server: Server): void
  broadcastEvent(evJson: string): void
  disconnectDevice(targetId: string): void
  closeAll(): void
}

const WS_PING_INTERVAL_MS = 20_000

export function createEventsWsController(opts: {
  readonly host: SecretaryHost
  readonly mobileAuth?: MobileAuthService
  readonly onError?: (err: unknown) => void
}): EventsWsController {
  const clients = new Map<WsConnection, { readonly deviceId?: string; readonly timer: ReturnType<typeof setInterval> }>()

  const removeClient = (ws: WsConnection) => {
    const entry = clients.get(ws)
    if (!entry) return
    clearInterval(entry.timer)
    clients.delete(ws)
  }

  return {
    attach(server: Server): void {
      server.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname !== '/api/events/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return
        }
        const gate = opts.mobileAuth ? opts.mobileAuth.authorizeWsUpgrade(req, url) : authorizeLoopbackFallback(req, 'GET')
        if (!gate.ok) {
          const reason = gate.status === 403 ? 'Forbidden' : 'Unauthorized'
          socket.write(`HTTP/1.1 ${gate.status} ${reason}\r\nConnection: close\r\n\r\n`); socket.destroy(); return
        }
        const ws = upgradeToWebSocket(req, socket, head)
        if (!ws) {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); socket.destroy(); return
        }
        const timer = setInterval(() => { if (ws.isOpen()) ws.ping() }, WS_PING_INTERVAL_MS)
        timer.unref()
        clients.set(ws, { ...(gate.device?.id ? { deviceId: gate.device.id } : {}), timer })
        ws.on('close', () => removeClient(ws))
        ws.on('error', err => { opts.onError?.(err); removeClient(ws) })

        ws.sendText(JSON.stringify({ kind: 'connected', latestSeq: opts.host.bus.latestSeq() }))
        const sinceRaw = Number(url.searchParams.get('sinceSeq') ?? 0)
        for (const ev of opts.host.bus.since(Number.isFinite(sinceRaw) ? sinceRaw : 0)) {
          if (!ws.isOpen()) break
          ws.sendText(JSON.stringify(ev))
        }
      })
    },
    broadcastEvent(evJson: string): void {
      for (const ws of clients.keys()) {
        try { if (ws.isOpen()) ws.sendText(evJson) } catch { removeClient(ws) }
      }
    },
    disconnectDevice(targetId: string): void {
      for (const [ws, meta] of clients) {
        if (meta.deviceId && (targetId === 'all' || meta.deviceId === targetId)) {
          removeClient(ws)
          ws.close(4401, 'revoked')
        }
      }
    },
    closeAll(): void {
      for (const ws of [...clients.keys()]) {
        removeClient(ws)
        ws.close(1001, 'server closed')
      }
    },
  }
}

export function attachEventsWebSocket(
  server: Server,
  opts: { readonly host: SecretaryHost; readonly mobileAuth?: MobileAuthService; readonly onError?: (err: unknown) => void },
): EventsWsController {
  const ctrl = createEventsWsController(opts)
  ctrl.attach(server)
  const unsub = opts.host.bus.subscribe(ev => ctrl.broadcastEvent(JSON.stringify(ev)))
  server.once('close', () => { unsub(); ctrl.closeAll() })
  return ctrl
}
