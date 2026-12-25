/** Phase 2 焦点控制面路由：审批作用域授权清单/撤销（/api/grants）与追踪关注事项 CRUD/核查（/api/watches）。 */
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { WatchFeedback, WatchKind, WatchManager, WatchUrgency } from '../runtime/watches.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const VALID_KINDS = new Set<WatchKind>(['reminder', 'thread', 'url', 'command'])
const VALID_ACTIONS = new Set(['done', 'cancel', 'reactivate', 'snooze'] as const)

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createFocusRoutes(host: SecretaryHost, watches: WatchManager): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      if (method === 'GET' && path === '/api/grants') {
        sendJson(200, { items: host.rulings.grants.list() })
        return true
      }

      if (method === 'DELETE' && path === '/api/grants') {
        const qp = url.searchParams.get('resetApprovalMode')
        let resetMode = qp === '1' || qp === 'true'
        const ct = String(req.headers['content-type'] ?? '')
        if (qp === null && req.headers['content-length'] !== '0' && ct.toLowerCase().includes('application/json')) {
          const body = await readJson<{ resetApprovalMode?: unknown }>().catch(() => ({} as { resetApprovalMode?: unknown }))
          resetMode = body.resetApprovalMode === true
        }
        const stats = host.rulings.grants.revokeAll()
        if (resetMode) host.updateSettings({ approvalMode: 'smart-auto' })
        sendJson(200, { ok: true, items: host.rulings.grants.list(), ...stats, ...(resetMode ? { approvalMode: host.getSettings().approvalMode } : {}) })
        return true
      }

      const delGrant = /^\/api\/grants\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && delGrant) {
        const id = safeDecode(delGrant[1]!)
        if (!host.rulings.grants.revoke(id)) throw httpErr(404, `未找到授权记录: ${id}`)
        sendJson(200, { ok: true, items: host.rulings.grants.list() })
        return true
      }

      if (method === 'GET' && path === '/api/watches') {
        const includeClosed = url.searchParams.get('includeClosed') === '1' || url.searchParams.get('includeClosed') === 'true'
        sendJson(200, { items: watches.list({ includeClosed }) })
        return true
      }

      if (method === 'POST' && path === '/api/watches') {
        const b = await readJson<Record<string, unknown>>()
        const kind = optStr(b.kind) as WatchKind | undefined
        if (!kind || !VALID_KINDS.has(kind)) throw httpErr(400, 'kind 仅支持 reminder / thread / url / command')
        const urgency = b.urgency === 'digest' ? 'digest' : ('now' as WatchUrgency)
        const intervalMin = typeof b.intervalMinutes === 'number' && Number.isFinite(b.intervalMinutes) ? b.intervalMinutes : undefined
        const ttlDays = typeof b.ttlDays === 'number' && Number.isFinite(b.ttlDays) ? b.ttlDays : undefined
        const watch = watches.create({
          title: typeof b.title === 'string' ? b.title : '',
          kind,
          urgency,
          ...(optStr(b.workspaceId) ? { workspaceId: optStr(b.workspaceId) } : {}),
          ...(optStr(b.workItemId) ? { workItemId: optStr(b.workItemId) } : {}),
          ...(optStr(b.threadId) ? { threadId: optStr(b.threadId) } : {}),
          ...(optStr(b.targetUrl) ? { targetUrl: optStr(b.targetUrl) } : {}),
          ...(optStr(b.checkCommand) ? { checkCommand: optStr(b.checkCommand) } : {}),
          ...(optStr(b.onlyWhen) ? { onlyWhen: optStr(b.onlyWhen) } : {}),
          ...(optStr(b.dueAt) ? { dueAt: optStr(b.dueAt) } : {}),
          ...(optStr(b.expiresAt) ? { expiresAt: optStr(b.expiresAt) } : {}),
          ...(ttlDays !== undefined ? { ttlDays } : {}),
          ...(intervalMin !== undefined ? { intervalMs: Math.max(1, intervalMin) * 60_000 } : {}),
        })
        sendJson(201, { watch })
        return true
      }

      const resolveWatch = /^\/api\/watches\/([^/]+)\/resolve$/.exec(path)
      if (method === 'POST' && resolveWatch) {
        const id = safeDecode(resolveWatch[1]!)
        const b = await readJson<{ action?: unknown; snoozeMinutes?: unknown; feedback?: unknown }>()
        const action = typeof b.action === 'string' ? b.action : ''
        if (!VALID_ACTIONS.has(action as 'done')) throw httpErr(400, 'action 仅支持 done / cancel / reactivate / snooze')
        const feedback: WatchFeedback | undefined = b.feedback === 'useful' || b.feedback === 'not_useful' ? b.feedback : undefined
        const snoozeMs = typeof b.snoozeMinutes === 'number' && Number.isFinite(b.snoozeMinutes) ? Math.max(1, b.snoozeMinutes) * 60_000 : undefined
        const watch = watches.resolve(id, action as 'done' | 'cancel' | 'reactivate' | 'snooze', {
          ...(snoozeMs !== undefined ? { snoozeMs } : {}),
          ...(feedback ? { feedback } : {}),
        })
        sendJson(200, { watch })
        return true
      }

      const checkWatch = /^\/api\/watches\/([^/]+)\/check$/.exec(path)
      if (method === 'POST' && checkWatch) {
        const id = safeDecode(checkWatch[1]!)
        const result = await watches.checkOne(id, true)
        sendJson(200, { result, watch: watches.get(id) })
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
