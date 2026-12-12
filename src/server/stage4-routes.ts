/** Stage 4 控制面扩展路由：WorkItem 事项管理、行内 Diff 批注返工与外部 CLI Harness 探测。 */
import { probeHarnesses } from '../runtime/cli-adapters/registry.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from './http-server.ts'

function safeDecode(raw: string): string | undefined {
  try { return decodeURIComponent(raw) } catch { return undefined }
}

function readStatusError(err: unknown): { readonly status: number; readonly message: string; readonly blockers?: readonly string[] } {
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown; message?: unknown; blockers?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' ? rec.statusCode : 500
  const message = err instanceof Error ? err.message : String(err)
  const blockers = Array.isArray(rec?.blockers) ? rec.blockers.map(String) : undefined
  return { status, message, ...(blockers ? { blockers } : {}) }
}

export function createStage4Routes(host: SecretaryHost): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const path = url.pathname
    const method = req.method ?? 'GET'

    if (method === 'GET' && path === '/api/work-items') {
      sendJson(200, { items: host.workItems.list() })
      return true
    }

    if (method === 'POST' && path === '/api/work-items') {
      const body = await readJson<{ title?: unknown; doneMeans?: unknown; workspaceId?: unknown; taskId?: unknown }>()
      const title = typeof body.title === 'string' ? body.title.trim() : ''
      if (!title) {
        sendJson(400, { error: '事项标题 title 不能为空' })
        return true
      }
      const item = host.workItems.create({
        title,
        ...(typeof body.doneMeans === 'string' && body.doneMeans.trim() ? { doneMeans: body.doneMeans.trim() } : {}),
        ...(typeof body.workspaceId === 'string' && body.workspaceId.trim() ? { workspaceId: body.workspaceId.trim() } : {}),
        ...(typeof body.taskId === 'string' && body.taskId.trim() ? { taskId: body.taskId.trim() } : {}),
      })
      if (item.taskIds.length > 0) {
        host.workItems.syncFromState(host.tasks.list(), host.rulings.list())
      }
      sendJson(201, host.workItems.get(item.id) ?? item)
      return true
    }

    const closeMatch = /^\/api\/work-items\/([^/]+)\/close$/.exec(path)
    if (method === 'POST' && closeMatch) {
      const id = safeDecode(closeMatch[1]!)
      if (!id) { sendJson(400, { error: 'URL 参数编码非法' }); return true }
      const body = await readJson<{ note?: unknown; cancel?: unknown }>()
      try {
        const closed = host.workItems.close(id, {
          tasks: host.tasks.list(),
          rulings: host.rulings.list(),
          ...(typeof body.note === 'string' && body.note.trim() ? { note: body.note.trim() } : {}),
          ...(body.cancel === true ? { cancel: true } : {}),
        })
        sendJson(200, closed)
      } catch (err) {
        const parsed = readStatusError(err)
        if (parsed.status === 409) {
          sendJson(409, { error: parsed.message, blockers: parsed.blockers ?? [] })
        } else {
          sendJson(parsed.status, { error: parsed.message })
        }
      }
      return true
    }

    const commentMatch = /^\/api\/tasks\/([^/]+)\/comment$/.exec(path)
    if (method === 'POST' && commentMatch) {
      const id = safeDecode(commentMatch[1]!)
      if (!id) { sendJson(400, { error: 'URL 参数编码非法' }); return true }
      const body = await readJson<{ path?: unknown; line?: unknown; comment?: unknown }>()
      const filePath = typeof body.path === 'string' ? body.path.trim() : ''
      const line = typeof body.line === 'number' && Number.isInteger(body.line) && body.line > 0 ? body.line : 0
      const comment = typeof body.comment === 'string' ? body.comment.trim() : ''
      const validPath = Boolean(filePath) && !filePath.startsWith('/') && !/[\r\n\0]/.test(filePath) && !filePath.split(/[\\/]+/).includes('..')
      if (!validPath || line <= 0 || !comment) {
        sendJson(400, { error: '必须提供有效的相对文件路径 path、正整数行号 line 与非空批注 comment' })
        return true
      }
      const updated = await host.tasks.commentAndRework(id, { path: filePath, line, comment })
      sendJson(202, updated)
      return true
    }

    const distillMatch = /^\/api\/tasks\/([^/]+)\/distill$/.exec(path)
    if (method === 'POST' && distillMatch) {
      const id = safeDecode(distillMatch[1]!)
      if (!id) { sendJson(400, { error: 'URL 参数编码非法' }); return true }
      const rec = host.tasks.get(id)
      if (!rec) { sendJson(404, { error: `未找到任务: ${id}` }); return true }
      if (rec.status !== 'completed' || !rec.delivery) { sendJson(409, { error: '仅已完成的任务支持提炼简报' }); return true }
      const body = await readJson<{ force?: unknown }>().catch(() => ({} as { force?: unknown }))
      const updated = await host.distillTask(id, body.force === true)
      sendJson(200, { ok: true, task: updated ?? rec })
      return true
    }

    const briefMatch = /^\/api\/tasks\/([^/]+)\/brief$/.exec(path)
    if (method === 'POST' && briefMatch) {
      const id = safeDecode(briefMatch[1]!)
      if (!id) { sendJson(400, { error: 'URL 参数编码非法' }); return true }
      const rec = host.tasks.get(id)
      if (!rec) { sendJson(404, { error: `未找到任务: ${id}` }); return true }
      if (host.isChatInFlight()) { sendJson(409, { error: '秘书正在回复中，请稍候再解读' }); return true }
      if (!host.providers.resolveRoleModel('secretary', host.getSettings())) {
        sendJson(400, { error: '尚未配置可用秘书模型接口' }); return true
      }
      void host.briefTask(id).catch(() => undefined)
      sendJson(202, { ok: true, taskId: id })
      return true
    }

    const steerMatch = /^\/api\/tasks\/([^/]+)\/steer$/.exec(path)
    if (method === 'POST' && steerMatch) {
      const id = safeDecode(steerMatch[1]!)
      if (!id) { sendJson(400, { error: 'URL 参数编码非法' }); return true }
      const body = await readJson<{ message?: unknown; mode?: unknown }>()
      const message = typeof body.message === 'string' ? body.message.trim() : ''
      if (!message) { sendJson(400, { error: '引导消息 message 不能为空' }); return true }
      if (body.mode !== undefined && body.mode !== 'steer' && body.mode !== 'followUp') {
        sendJson(400, { error: "mode 仅支持 'steer' 或 'followUp'" })
        return true
      }
      const mode = body.mode === 'followUp' ? 'followUp' : 'steer'
      try {
        const result = await host.tasks.steer(id, message, mode)
        sendJson(202, result)
      } catch (err) {
        const parsed = readStatusError(err)
        sendJson(parsed.status, { error: parsed.message })
      }
      return true
    }

    if (method === 'GET' && path === '/api/harnesses') {
      const refresh = url.searchParams.get('refresh')
      const force = url.searchParams.get('force')
      const forceRefresh = refresh === '1' || refresh === 'true' || force === '1' || force === 'true'
      const items = await probeHarnesses(host.getSettings().harnesses?.overrides, forceRefresh ? { forceRefresh: true } : undefined)
      sendJson(200, { items })
      return true
    }

    return false
  }
}
