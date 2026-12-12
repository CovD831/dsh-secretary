/** 轻量出站通知 HTTP 路由：渠道列表、配置保存/删除与连通性测试。 */
import type {
  NotificationChannelKind, NotificationDispatcher, NotificationEventKind, UpsertNotificationPayload,
} from '../runtime/notifications.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function parseUpsertBody(b: Record<string, unknown>): UpsertNotificationPayload {
  const kind = optStr(b.kind) as NotificationChannelKind | undefined
  if (!kind) throw httpErr(400, '缺少通知渠道 kind')
  if (!Array.isArray(b.events)) throw httpErr(400, 'events 必须为事件数组')
  const events = b.events.filter((e): e is NotificationEventKind => typeof e === 'string')
  return {
    ...(optStr(b.name) ? { name: optStr(b.name) } : {}),
    kind,
    ...(typeof b.enabled === 'boolean' ? { enabled: b.enabled } : {}),
    ...(typeof b.allowPrivateHost === 'boolean' ? { allowPrivateHost: b.allowPrivateHost } : {}),
    events,
    ...(typeof b.webhookUrl === 'string' && b.webhookUrl.trim() ? { webhookUrl: b.webhookUrl.trim() } : {}),
    ...(typeof b.secret === 'string' && b.secret.trim() ? { secret: b.secret.trim() } : {}),
    ...(b.clearSecret === true ? { clearSecret: true } : {}),
    ...(typeof b.chatId === 'string' ? { chatId: b.chatId } : {}),
  }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createNotificationRoutes(notifier: NotificationDispatcher): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      if (method === 'GET' && path === '/api/notifications') {
        sendJson(200, { items: notifier.list(), logs: notifier.listLogs() })
        return true
      }

      const testMatch = /^\/api\/notifications\/([^/]+)\/test$/.exec(path)
      if (method === 'POST' && testMatch) {
        const id = safeDecode(testMatch[1]!)
        const result = await notifier.testChannel(id)
        sendJson(200, result)
        return true
      }

      const itemMatch = /^\/api\/notifications\/([^/]+)$/.exec(path)
      if (itemMatch) {
        const id = safeDecode(itemMatch[1]!)
        if (method === 'PUT') {
          const b = await readJson<Record<string, unknown>>()
          const channel = notifier.upsert(id, parseUpsertBody(b))
          sendJson(200, { channel, items: notifier.list() })
          return true
        }
        if (method === 'DELETE') {
          if (!notifier.remove(id)) throw httpErr(404, `未找到通知渠道: ${id}`)
          sendJson(200, { ok: true, items: notifier.list() })
          return true
        }
      }
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }

    return false
  }
}
