/** v4 持续模式与休眠唤醒 HTTP 路由：配置/冻结、即时验收验真、人工唤醒。 */
import type { PersistentThreadController } from '../runtime/direct-threads/index.ts'
import type { AcceptanceInput } from '../runtime/work-item-acceptance.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const optStrArr = (v: unknown, field: string): string[] | undefined => {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) throw httpErr(400, `${field} 必须为字符串数组`)
  return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
}
const optNum = (v: unknown, field: string): number | undefined => {
  if (v === undefined) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) throw httpErr(400, `${field} 必须为有效数字`)
  return v
}

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown; blockers?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  const message = err instanceof Error ? err.message : String(err)
  const blockers = Array.isArray(rec?.blockers) ? rec.blockers.map(String) : undefined
  sendJson(status, { error: message, ...(blockers ? { blockers } : {}) })
}

export function createV4PersistentRoutes(persistent: PersistentThreadController): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname
    try {
      const cfgMatch = /^\/api\/threads\/([^/]+)\/persistent$/.exec(path)
      if (method === 'PUT' && cfgMatch) {
        const id = safeDecode(cfgMatch[1]!)
        const b = await readJson<Record<string, unknown>>()
        if (typeof b.enabled !== 'boolean') throw httpErr(400, 'enabled 必须为布尔值')
        if (b.items !== undefined && !Array.isArray(b.items)) throw httpErr(400, 'items 必须为数组')
        const thread = await persistent.configure(id, {
          enabled: b.enabled,
          ...(typeof b.goal === 'string' ? { goal: b.goal } : {}),
          ...(b.commands !== undefined ? { commands: optStrArr(b.commands, 'commands') } : {}),
          ...(b.protectedPaths !== undefined ? { protectedPaths: optStrArr(b.protectedPaths, 'protectedPaths') } : {}),
          ...(b.items !== undefined ? { items: b.items as AcceptanceInput['items'] } : {}),
          ...(b.maxRounds !== undefined ? { maxRounds: optNum(b.maxRounds, 'maxRounds') } : {}),
          ...(b.maxTokenBudget !== undefined ? { maxTokenBudget: optNum(b.maxTokenBudget, 'maxTokenBudget') } : {}),
          ...(b.deadlineMinutes !== undefined ? { deadlineMinutes: optNum(b.deadlineMinutes, 'deadlineMinutes') } : {}),
        })
        sendJson(200, { thread })
        return true
      }

      const verifyMatch = /^\/api\/threads\/([^/]+)\/persistent\/verify$/.exec(path)
      if (method === 'POST' && verifyMatch) {
        const id = safeDecode(verifyMatch[1]!)
        sendJson(200, await persistent.verifyNow(id))
        return true
      }

      const wakeMatch = /^\/api\/threads\/([^/]+)\/persistent\/wake$/.exec(path)
      if (method === 'POST' && wakeMatch) {
        const id = safeDecode(wakeMatch[1]!)
        const b = await readJson<Record<string, unknown>>()
        const thread = await persistent.wake(id, optStr(b.reason) ?? '人工立即唤醒', true)
        sendJson(202, { ok: true, thread })
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
