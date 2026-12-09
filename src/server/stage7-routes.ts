/** Stage 7 HTTP 控制面路由：联网搜索设置与测试、Guard 飞轮草案、误拦记录、校准、SOP 草案、记忆可信指标/回滚与巡检调度。 */
import {
  computeGovernanceSopDrafts, computeMemoryHealthReport, fitAndPersistCalibration,
  getCalibrationStatus, recordModuleOverrideReject,
} from '../eval/governance-roi.ts'
import { listMemoryCommits, revertMemoryCommit } from '../memory/git-revert.ts'
import { draftGuardFromDiffComment, draftGuardFromRsiProposal } from '../modules/flywheel.ts'
import type { ModuleManager } from '../modules/loader.ts'
import type { PatrolScheduler } from '../runtime/patrol-scheduler.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import { executeWebSearch, type WebSearchProvider } from '../runtime/web-tools.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const optStrArr = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : undefined

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createStage7Routes(host: SecretaryHost, _modules: ModuleManager, patrol: PatrolScheduler): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      if (method === 'GET' && path === '/api/web-search') {
        sendJson(200, host.webSearch.getPublicView())
        return true
      }

      if (method === 'PUT' && path === '/api/web-search') {
        const b = await readJson<Record<string, unknown>>()
        if (b.enabled !== undefined && typeof b.enabled !== 'boolean') throw httpErr(400, 'enabled 必须为布尔值')
        if (b.provider !== undefined && typeof b.provider !== 'string') throw httpErr(400, 'provider 必须为字符串')
        if (b.baseUrl !== undefined && typeof b.baseUrl !== 'string') throw httpErr(400, 'baseUrl 必须为字符串')
        if (b.apiKey !== undefined && typeof b.apiKey !== 'string') throw httpErr(400, 'apiKey 必须为字符串')
        if (b.clearApiKey !== undefined && typeof b.clearApiKey !== 'boolean') throw httpErr(400, 'clearApiKey 必须为布尔值')
        try {
          sendJson(200, host.webSearch.update({
            ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
            ...(b.provider !== undefined ? { provider: b.provider as WebSearchProvider } : {}),
            ...(b.baseUrl !== undefined ? { baseUrl: b.baseUrl } : {}),
            ...(b.apiKey !== undefined ? { apiKey: b.apiKey } : {}),
            ...(b.clearApiKey !== undefined ? { clearApiKey: b.clearApiKey } : {}),
          }))
        } catch (err) {
          throw httpErr(400, err instanceof Error ? err.message : String(err))
        }
        return true
      }

      if (method === 'POST' && path === '/api/web-search/test') {
        const b = await readJson<{ query?: unknown }>()
        const query = optStr(b.query) ?? '南京天气'
        const t0 = Date.now()
        const res = await executeWebSearch(query, {
          configStore: host.webSearch,
          appender: host.appender,
          now: () => new Date(),
          ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}),
        })
        sendJson(200, {
          ok: res.ok,
          provider: res.provider,
          count: res.results.length,
          durationMs: Date.now() - t0,
          results: res.results,
          ...(res.error ? { error: res.error } : {}),
        })
        return true
      }

      if (method === 'POST' && path === '/api/eval/proposals/draft-guard') {
        const b = await readJson<Record<string, unknown>>()
        const key = optStr(b.key), rootKind = optStr(b.rootKind), category = optStr(b.category), summary = optStr(b.summary)
        const loci = optStrArr(b.loci), sharedLoci = optStrArr(b.sharedLoci)
        sendJson(200, {
          draft: draftGuardFromRsiProposal({
            ...(key ? { key } : {}),
            ...(rootKind ? { rootKind } : {}),
            ...(category ? { category } : {}),
            ...(loci ? { loci } : {}),
            ...(sharedLoci ? { sharedLoci } : {}),
            ...(summary ? { summary } : {}),
          }),
        })
        return true
      }

      const commentDraftMatch = /^\/api\/tasks\/([^/]+)\/comments\/([^/]+)\/draft-guard$/.exec(path)
      if (method === 'POST' && commentDraftMatch) {
        const taskId = safeDecode(commentDraftMatch[1]!)
        const commentId = safeDecode(commentDraftMatch[2]!)
        const task = host.tasks.get(taskId)
        if (!task) throw httpErr(404, `未找到任务: ${taskId}`)
        const comment = (task.comments ?? []).find(c => c.id === commentId)
        if (!comment) throw httpErr(404, `未找到批注: ${commentId}`)
        sendJson(200, {
          draft: draftGuardFromDiffComment({
            path: comment.path,
            line: comment.line,
            comment: comment.comment,
            taskTitle: task.title,
          }),
        })
        return true
      }

      const rejectModMatch = /^\/api\/eval\/modules\/([^/]+)\/reject$/.exec(path)
      if (method === 'POST' && rejectModMatch) {
        const moduleId = safeDecode(rejectModMatch[1]!)
        const b = await readJson<{ taskId?: unknown; reason?: unknown }>()
        const taskId = optStr(b.taskId), reason = optStr(b.reason)
        const recordedAt = new Date().toISOString()
        recordModuleOverrideReject({
          appender: host.appender,
          moduleId,
          ...(taskId ? { taskId } : {}),
          ...(reason ? { reason } : {}),
          now: () => new Date(recordedAt),
        })
        sendJson(200, { ok: true, moduleId, recordedAt })
        return true
      }

      if (method === 'GET' && path === '/api/eval/calibration') {
        sendJson(200, await getCalibrationStatus({ db: host.store.db, memoryDir: host.memoryDir, store: host.store }))
        return true
      }

      if (method === 'POST' && path === '/api/eval/calibration/fit') {
        const b = await readJson<{ minSamples?: unknown }>()
        sendJson(200, await fitAndPersistCalibration({
          db: host.store.db,
          memoryDir: host.memoryDir,
          store: host.store,
          appender: host.appender,
          ...(b.minSamples !== undefined ? { minSamples: b.minSamples as number } : {}),
        }))
        return true
      }

      if (method === 'GET' && path === '/api/eval/sop-drafts') {
        const rawMin = url.searchParams.get('minSupport')
        const parsed = rawMin ? Number(rawMin) : undefined
        const minSupport = parsed !== undefined && Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : undefined
        sendJson(200, await computeGovernanceSopDrafts({
          db: host.store.db,
          memoryDir: host.memoryDir,
          traceStore: host.traceStore,
          ...(minSupport ? { minSupport } : {}),
        }))
        return true
      }

      if (method === 'GET' && path === '/api/memory/metrics') {
        sendJson(200, await computeMemoryHealthReport({ memoryDir: host.memoryDir, db: host.store.db }))
        return true
      }

      if (method === 'GET' && path === '/api/memory/history') {
        const rawLimit = Number(url.searchParams.get('limit') ?? 20)
        const limit = Number.isFinite(rawLimit) ? rawLimit : 20
        sendJson(200, { items: await listMemoryCommits(host.memoryDir, host.gitLock, limit) })
        return true
      }

      if (method === 'POST' && path === '/api/memory/revert') {
        const b = await readJson<{ commitHash?: unknown; reason?: unknown }>()
        const commitHash = typeof b.commitHash === 'string' ? b.commitHash : ''
        const reason = optStr(b.reason)
        const res = await revertMemoryCommit({
          memoryDir: host.memoryDir,
          lock: host.gitLock,
          commitHash,
          appender: host.appender,
          ...(reason ? { reason } : {}),
        })
        await host.ftsIndex.rebuild().catch(() => undefined)
        host.epochInjector.markResidentDirty()
        sendJson(200, res)
        return true
      }

      if (method === 'GET' && path === '/api/patrol') {
        sendJson(200, patrol.status())
        return true
      }

      if (method === 'POST' && path === '/api/patrol/run') {
        const b = await readJson<{ jobId?: unknown; force?: unknown; ignoreCooldown?: unknown }>()
        const jobId = optStr(b.jobId)
        sendJson(200, await patrol.tick({
          ...(jobId ? { jobId } : {}),
          force: b.force !== false,
          ...(b.ignoreCooldown === true ? { ignoreCooldown: true } : {}),
        }))
        return true
      }

      if (method === 'POST' && path === '/api/patrol/jobs') {
        const b = await readJson<Record<string, unknown>>()
        const job = patrol.upsertCustomJob({
          ...(optStr(b.id) ? { id: optStr(b.id) } : {}),
          name: typeof b.name === 'string' ? b.name : '',
          workspaceId: typeof b.workspaceId === 'string' ? b.workspaceId : '',
          precheckCommand: typeof b.precheckCommand === 'string' ? b.precheckCommand : '',
          ...(typeof b.intervalMs === 'number' ? { intervalMs: b.intervalMs } : {}),
          ...(typeof b.cooldownMs === 'number' ? { cooldownMs: b.cooldownMs } : {}),
          ...(typeof b.enabled === 'boolean' ? { enabled: b.enabled } : {}),
          ...(b.action === 'notify' || b.action === 'readonly_task' ? { action: b.action } : {}),
          ...(optStr(b.taskPrompt) ? { taskPrompt: optStr(b.taskPrompt) } : {}),
        })
        sendJson(200, { job, status: patrol.status() })
        return true
      }

      const deleteJobMatch = /^\/api\/patrol\/jobs\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && deleteJobMatch) {
        const jobId = safeDecode(deleteJobMatch[1]!)
        const removed = patrol.removeCustomJob(jobId)
        if (!removed) throw httpErr(404, `未找到自定义巡检任务: ${jobId}`)
        sendJson(200, { ok: true, removed: true, status: patrol.status() })
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
