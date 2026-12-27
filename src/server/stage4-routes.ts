/** Stage 4 控制面扩展路由：WorkItem 事项管理、行内 Diff 批注返工与外部 CLI Harness 探测/握手测通。 */
import { CliHarnessOverrideSchema, WorkerHarnessIdSchema } from '../policy.ts'
import { testHarnessHandshake } from '../runtime/cli-adapters/handshake-probe.ts'
import { probeHarnesses } from '../runtime/cli-adapters/registry.ts'
import type { AcceptanceInput } from '../runtime/work-item-acceptance.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { WatchManager } from '../runtime/watches.ts'
import type { ExtraRouteHandler } from './http-server.ts'

function safeDecode(raw: string): string | undefined {
  try { return decodeURIComponent(raw) } catch { return undefined }
}

function readStatusError(err: unknown): { readonly status: number; readonly message: string; readonly blockers?: readonly string[] } {
  if (err instanceof SyntaxError) return { status: 400, message: `JSON 请求体格式非法：${err.message}` }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown; message?: unknown; blockers?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' ? rec.statusCode : 500
  const message = err instanceof Error ? err.message : String(err)
  const blockers = Array.isArray(rec?.blockers) ? rec.blockers.map(String) : undefined
  return { status, message, ...(blockers ? { blockers } : {}) }
}

export function createStage4Routes(host: SecretaryHost, watches?: Pick<WatchManager, 'list'>): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const path = url.pathname
    const method = req.method ?? 'GET'

    if (method === 'GET' && path === '/api/work-items') {
      sendJson(200, { items: host.workItems.list() })
      return true
    }

    if (method === 'POST' && path === '/api/work-items') {
      try {
        const body = await readJson<Record<string, unknown>>()
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        if (!title) { sendJson(400, { error: '事项标题 title 不能为空' }); return true }
        const kind = body.kind === 'matter' ? 'matter' : (body.kind === undefined || body.kind === 'code' ? undefined : (() => { throw Object.assign(new Error('kind 仅支持 code 或 matter'), { statusCode: 400 }) })())
        const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : undefined
        const explicitSpaceKind = body.spaceKind === 'general' || body.spaceKind === 'workspace' ? body.spaceKind : undefined
        const spaceKind = explicitSpaceKind ?? (workspaceId && host.getSettings().workspaces.find(w => w.id === workspaceId)?.kind === 'space' ? 'general' : undefined)
        const ttlDays = typeof body.ttlDays === 'number' && Number.isFinite(body.ttlDays) ? body.ttlDays : undefined
        const item = host.workItems.create({
          title, ...(kind ? { kind } : {}), ...(spaceKind ? { spaceKind } : {}),
          ...(typeof body.doneMeans === 'string' && body.doneMeans.trim() ? { doneMeans: body.doneMeans.trim() } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(typeof body.taskId === 'string' && body.taskId.trim() ? { taskId: body.taskId.trim() } : {}),
          ...(typeof body.expiresAt === 'string' && body.expiresAt.trim() ? { expiresAt: body.expiresAt.trim() } : {}),
          ...(ttlDays !== undefined ? { ttlDays } : {}),
          ...(typeof body.note === 'string' && body.note.trim() ? { note: body.note.trim() } : {}),
        })
        if (item.taskIds.length > 0) host.workItems.syncFromState(host.tasks.list(), host.rulings.list())
        sendJson(201, host.workItems.get(item.id) ?? item)
      } catch (err) {
        const parsed = readStatusError(err)
        sendJson(parsed.status, { error: parsed.message })
      }
      return true
    }

    const noteMatch = /^\/api\/work-items\/([^/]+)\/notes$/.exec(path)
    if (method === 'POST' && noteMatch) {
      const id = safeDecode(noteMatch[1]!)
      if (!id) { sendJson(400, { error: 'URL 参数编码非法' }); return true }
      let body: { text?: unknown }
      try { body = req.headers['content-length'] === '0' ? {} : await readJson<{ text?: unknown }>() }
      catch (err) { const parsed = readStatusError(err); sendJson(parsed.status, { error: parsed.message }); return true }
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (!text) { sendJson(400, { error: '笔记内容 text 不能为空' }); return true }
      const updated = host.workItems.appendNote(id, { source: 'boss', text })
      if (!updated) { sendJson(404, { error: `未找到事项: ${id}` }); return true }
      sendJson(200, { workItem: updated })
      return true
    }

    const closeMatch = /^\/api\/work-items\/([^/]+)\/close$/.exec(path)
    if (method === 'POST' && closeMatch) {
      const id = safeDecode(closeMatch[1]!)
      if (!id) { sendJson(400, { error: 'URL 参数编码非法' }); return true }
      try {
        const body = req.headers['content-length'] === '0' ? {} : await readJson<{ note?: unknown; cancel?: unknown; force?: unknown }>()
        const closed = host.workItems.close(id, {
          tasks: host.tasks.list(),
          rulings: host.rulings.list(),
          ...(watches ? { watches: watches.list({ includeClosed: false }) } : {}),
          ...(typeof body.note === 'string' && body.note.trim() ? { note: body.note.trim() } : {}),
          ...(body.cancel === true ? { cancel: true } : {}),
          ...(body.force === true ? { force: true } : {}),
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

    const accMatch = /^\/api\/work-items\/([^/]+)\/(acceptance|reverify)$/.exec(path)
    if (accMatch && ((method === 'PATCH' && accMatch[2] === 'acceptance') || (method === 'POST' && accMatch[2] === 'reverify'))) {
      const id = safeDecode(accMatch[1]!)
      if (!id) { sendJson(400, { error: 'URL 参数编码非法' }); return true }
      const item = host.workItems.get(id)
      if (!item) { sendJson(404, { error: `未找到事项: ${id}` }); return true }
      try {
        const body = req.headers['content-length'] === '0' ? {} : await readJson<Record<string, unknown>>()
        const taskId = typeof (body['rerunTaskId'] ?? body['taskId']) === 'string' ? String(body['rerunTaskId'] ?? body['taskId']).trim() : (accMatch[2] === 'reverify' ? item.primaryWorktreeTaskId : undefined)
        if (accMatch[2] === 'reverify') {
          if (!item.acceptance) { sendJson(400, { error: '该事项尚未配置验收单' }); return true }
          if (!taskId || !item.taskIds.includes(taskId)) { sendJson(400, { error: '缺少属于该事项的 worktree 任务（taskId 或 primaryWorktreeTaskId）' }); return true }
          const task = await host.tasks.reverifyAcceptance(taskId)
          sendJson(202, { workItem: host.workItems.get(id) ?? item, task })
          return true
        }
        const strs = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined)
        const items = Array.isArray(body['items']) ? body['items'] as AcceptanceInput['items'] : undefined
        const updated = host.workItems.updateAcceptance(id, {
          ...(typeof body['doneMeans'] === 'string' ? { doneMeans: body['doneMeans'] } : {}), ...(items ? { items } : {}),
          ...(strs(body['commands']) ? { commands: strs(body['commands'])! } : {}), ...(strs(body['protectedPaths']) ? { protectedPaths: strs(body['protectedPaths'])! } : {}),
          ...(typeof body['maxReworkRounds'] === 'number' ? { maxReworkRounds: body['maxReworkRounds'] } : {}),
        })
        const idle = taskId && item.taskIds.includes(taskId) && !host.tasks.isTaskBusy(taskId)
        const task = idle ? await host.tasks.reverifyAcceptance(taskId, '老板修改了验收单，请对照最新验收标准复查并补齐缺口。') : undefined
        sendJson(200, { workItem: host.workItems.get(id) ?? updated, ...(task ? { task } : {}) })
      } catch (err) {
        const parsed = readStatusError(err)
        sendJson(parsed.status, { error: parsed.message })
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
      let body: { force?: unknown }
      try { body = req.headers['content-length'] === '0' ? {} : await readJson<{ force?: unknown }>() }
      catch (err) { const parsed = readStatusError(err); sendJson(parsed.status, { error: parsed.message }); return true }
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
      const hasProviders = host.providers.listProviders().length > 0
      const items = await probeHarnesses(host.getSettings().harnesses?.overrides, { ...(forceRefresh ? { forceRefresh: true } : {}), hasProviders })
      sendJson(200, { items })
      return true
    }

    const harnessTestMatch = /^\/api\/harnesses\/([^/]+)\/test$/.exec(path)
    if (method === 'POST' && harnessTestMatch) {
      const idParsed = WorkerHarnessIdSchema.safeParse(safeDecode(harnessTestMatch[1]!) ?? '')
      if (!idParsed.success) { sendJson(400, { error: '不支持的执行器标识' }); return true }
      const body = await readJson<{ override?: unknown }>()
      const parsedOverride = body.override !== undefined ? CliHarnessOverrideSchema.safeParse(body.override) : undefined
      if (parsedOverride && !parsedOverride.success) {
        sendJson(400, { error: '执行器覆盖参数格式非法' })
        return true
      }
      const settings = host.getSettings()
      const workDir = settings.workspaces[0]?.repository ?? process.cwd()
      const res = await testHarnessHandshake({
        harness: idParsed.data,
        ...(parsedOverride?.data ? { override: parsedOverride.data } : {}),
        providers: host.providers,
        settings,
        workDir,
        stateDir: host.stateDir,
      })
      sendJson(200, res)
      return true
    }

    return false
  }
}
