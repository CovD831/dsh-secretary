/** DirectThread 交付动作 HTTP 路由：行内 Diff 批注返工、批注解决、检查点回滚与变基解冲突。 */
import {
  batchCommentAndReworkThread, resolveThreadComment, rollbackThreadCheckpoint, rebaseResolveThreadConflicts,
  type BatchCommentInputItem, type DirectThreadManager,
} from '../runtime/direct-threads/index.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from './http-server.ts'
import { formatHttpError } from './workspace-helper.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const safeDecode = (raw: string): string => { try { return decodeURIComponent(raw) } catch { throw httpErr(400, '无效路径编码') } }

function parseBatchComments(body: Record<string, unknown>): BatchCommentInputItem[] {
  const rawList = body.comments !== undefined ? body.comments : [body]
  if (!Array.isArray(rawList)) throw httpErr(400, 'comments 必须是数组')
  return rawList.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw httpErr(400, '每条批注必须是对象')
    const r = item as Record<string, unknown>
    return {
      path: typeof r.path === 'string' ? r.path : '',
      line: typeof r.line === 'number' ? r.line : NaN,
      ...(r.side !== undefined ? { side: r.side as 'old' | 'new' } : {}),
      comment: typeof r.comment === 'string' ? r.comment : '',
    }
  })
}

export function createV4ThreadDeliveryRoutes(host: SecretaryHost, threads?: DirectThreadManager): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    if (!threads) return false
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname
    const deps = { threads, getSettings: () => host.getSettings(), appender: host.appender }

    try {
      const commentsMatch = /^\/api\/threads\/([^/]+)\/comments$/.exec(path)
      if (method === 'POST' && commentsMatch) {
        const id = safeDecode(commentsMatch[1]!)
        const body = await readJson<Record<string, unknown>>()
        sendJson(202, await batchCommentAndReworkThread(deps, id, parseBatchComments(body)))
        return true
      }

      const resolveMatch = /^\/api\/threads\/([^/]+)\/comments\/([^/]+)$/.exec(path)
      if (method === 'PATCH' && resolveMatch) {
        const id = safeDecode(resolveMatch[1]!)
        const commentId = safeDecode(resolveMatch[2]!)
        const body = await readJson<{ resolved?: unknown }>()
        if (typeof body.resolved !== 'boolean') throw httpErr(400, 'resolved 必须为布尔值')
        sendJson(200, resolveThreadComment(deps, id, commentId, body.resolved))
        return true
      }

      const rollbackMatch = /^\/api\/threads\/([^/]+)\/rollback$/.exec(path)
      if (method === 'POST' && rollbackMatch) {
        const id = safeDecode(rollbackMatch[1]!)
        const body = await readJson<{ ref?: unknown }>()
        const ref = typeof body.ref === 'string' ? body.ref.trim() : ''
        if (!ref) throw httpErr(400, '检查点引用 ref 不能为空')
        sendJson(200, await rollbackThreadCheckpoint(deps, id, ref))
        return true
      }

      const rebaseMatch = /^\/api\/threads\/([^/]+)\/rebase-resolve$/.exec(path)
      if (method === 'POST' && rebaseMatch) {
        const id = safeDecode(rebaseMatch[1]!)
        const out = await rebaseResolveThreadConflicts(deps, id)
        sendJson(out.rebasedCleanly ? 200 : 202, out.thread)
        return true
      }

      return false
    } catch (err) {
      const { status, message } = formatHttpError(err)
      sendJson(status, { error: message })
      return true
    }
  }
}
