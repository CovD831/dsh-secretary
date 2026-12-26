/** v4 直连工位旁路只读快问 HTTP 路由（POST /api/threads/:id/side-chat，零主线历史写入）。 */
import { randomUUID } from 'node:crypto'
import type { DirectThreadManager, SideChatCompleteFn, SideChatHistoryTurn } from '../runtime/direct-threads/index.ts'
import { runThreadSideChat } from '../runtime/direct-threads/index.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from './http-server.ts'
import { formatHttpError } from './workspace-helper.ts'

export interface V4SideChatRoutesDeps {
  readonly host: SecretaryHost
  readonly threads: DirectThreadManager
  readonly getVaultSecrets?: () => readonly string[]
  readonly sideChatCompleteFn?: SideChatCompleteFn
  readonly acquireWakeLease?: (key: string) => () => void
  readonly now?: () => Date
}

const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw Object.assign(new Error('URL 参数编码非法'), { statusCode: 400 }) }
}

function parseHistory(raw: unknown): SideChatHistoryTurn[] {
  if (!Array.isArray(raw)) return []
  const out: SideChatHistoryTurn[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = (item as { role?: unknown }).role, t = (item as { text?: unknown }).text
    if ((r === 'user' || r === 'assistant') && typeof t === 'string' && t.trim()) out.push({ role: r, text: t })
  }
  return out
}

export function createV4SideChatRoutes(deps: V4SideChatRoutesDeps): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    if ((req.method ?? 'GET').toUpperCase() !== 'POST') return false
    const match = /^\/api\/threads\/([^/]+)\/side-chat$/.exec(url.pathname)
    if (!match) return false

    let releaseWake: (() => void) | undefined
    try {
      const id = safeDecode(match[1]!)
      const th = deps.threads.get(id)
      if (!th) { sendJson(404, { error: `未找到线程: ${id}` }); return true }
      const body = await readJson<{ question?: unknown; focusPath?: unknown; history?: unknown }>()
      const question = typeof body.question === 'string' ? body.question : ''
      const focusPath = optStr(body.focusPath)
      const history = parseHistory(body.history)
      const rows = deps.threads.getTimeline(id, { limit: 60 }).rows
      releaseWake = deps.acquireWakeLease?.(`side-chat:${randomUUID().slice(0, 8)}`)
      const result = await runThreadSideChat({
        thread: th, rows, question, ...(focusPath ? { focusPath } : {}), history,
        stateDir: deps.host.stateDir, providers: deps.host.providers,
        getSettings: () => deps.host.getSettings(), appender: deps.host.appender,
        ...(deps.getVaultSecrets ? { getVaultSecrets: deps.getVaultSecrets } : {}),
        ...(deps.sideChatCompleteFn ? { completeFn: deps.sideChatCompleteFn } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      })
      sendJson(200, result)
      return true
    } catch (err) {
      const { status, message } = formatHttpError(err)
      sendJson(status, { error: message })
      return true
    } finally {
      releaseWake?.()
    }
  }
}
