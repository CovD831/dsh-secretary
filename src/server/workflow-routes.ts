/** 网关自动发现/同步、工位预设 Profile 与声明式多步工作流 HTTP 控制面路由。 */
import { AgentProfileSchema } from '../policy.ts'
import type { DirectThreadManager } from '../runtime/direct-threads/index.ts'
import { discoverLocalGateway, syncGatewayProvider } from '../runtime/gateway-discovery.ts'
import type { ProviderApiProtocol } from '../runtime/providers.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import { WORKFLOW_ID_RE, WorkflowRecipeSchema, type WorkflowRunner } from '../runtime/workflows/index.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const PROFILE_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/i
const VALID_APIS = new Set<ProviderApiProtocol>(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'])
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown; issues?: unknown }) : undefined
  if (Array.isArray(rec?.issues)) {
    const detail = (rec.issues as Array<{ path?: unknown[]; message?: string }>)
      .map(i => `${Array.isArray(i.path) && i.path.length ? `${i.path.join('.')}: ` : ''}${i.message ?? 'invalid'}`)
      .join('; ')
    sendJson(400, { error: detail || '参数校验失败' })
    return
  }
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createWorkflowRoutes(
  host: SecretaryHost,
  workflows: WorkflowRunner,
  threads: DirectThreadManager,
  opts?: { readonly fetchImpl?: typeof fetch; readonly magpieConfigDir?: string },
): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      // 1. 网关只读发现与一键同步（Magpie / 任意自定义中转站）
      if (method === 'GET' && path === '/api/gateways/discover') {
        const baseUrl = optStr(url.searchParams.get('baseUrl'))
        const discovery = await discoverLocalGateway({
          ...(baseUrl ? { baseUrl } : {}),
          ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
          ...(opts?.magpieConfigDir ? { configDir: opts.magpieConfigDir } : {}),
        })
        sendJson(200, { discovery })
        return true
      }

      if (method === 'POST' && path === '/api/gateways/sync') {
        const b = await readJson<Record<string, unknown>>()
        const apiRaw = optStr(b.api) as ProviderApiProtocol | undefined
        if (apiRaw && !VALID_APIS.has(apiRaw)) throw httpErr(400, `不支持的接口协议：${apiRaw}`)
        const res = await syncGatewayProvider(host.providers, {
          ...(optStr(b.baseUrl) ? { baseUrl: optStr(b.baseUrl) } : {}),
          ...(optStr(b.providerId) ? { providerId: optStr(b.providerId) } : {}),
          ...(optStr(b.name) ? { name: optStr(b.name) } : {}),
          ...(apiRaw ? { api: apiRaw } : {}),
          ...(typeof b.apiKey === 'string' ? { apiKey: b.apiKey } : {}),
          ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
          ...(opts?.magpieConfigDir ? { configDir: opts.magpieConfigDir } : {}),
        })
        if (!res.discovery.ok) {
          sendJson(502, { ok: false, error: res.discovery.error || '网关不可达', discovery: res.discovery })
          return true
        }
        sendJson(200, { ok: true, discovery: res.discovery, provider: res.provider, providers: host.providers.listProviders() })
        return true
      }

      // 2. 工位预设 Profile CRUD
      if (method === 'GET' && path === '/api/profiles') {
        sendJson(200, { profiles: host.getSettings().profiles ?? {} })
        return true
      }

      const profMatch = /^\/api\/profiles\/([^/]+)$/.exec(path)
      if (profMatch) {
        const id = safeDecode(profMatch[1]!).trim()
        if (!PROFILE_ID_RE.test(id)) throw httpErr(400, `非法 Profile ID: ${id}`)
        if (method === 'PUT') {
          const parsed = AgentProfileSchema.parse(await readJson<Record<string, unknown>>())
          const cur = host.getSettings().profiles ?? {}
          const updated = host.updateSettings({ profiles: { ...cur, [id]: parsed } })
          sendJson(200, { id, profile: parsed, profiles: updated.profiles ?? {} })
          return true
        }
        if (method === 'DELETE') {
          const cur = { ...(host.getSettings().profiles ?? {}) }
          const existed = id in cur
          delete cur[id]
          const updated = host.updateSettings({ profiles: cur })
          sendJson(200, { ok: existed, profiles: updated.profiles ?? {} })
          return true
        }
      }

      // 3. 工作流配方（Workflow Recipes）CRUD + 沉淀草稿 + 执行
      if (method === 'GET' && path === '/api/workflows') {
        sendJson(200, { recipes: workflows.listRecipes() })
        return true
      }

      if (method === 'POST' && path === '/api/workflows/precipitate') {
        const b = await readJson<Record<string, unknown>>()
        const runId = optStr(b.workflowRunId)
        const threadId = optStr(b.threadId)
        const customId = optStr(b.id)
        const customName = optStr(b.name)
        const saveNow = b.save === true

        let draft
        if (runId) {
          const run = workflows.getRun(runId)
          if (!run) throw httpErr(404, `未找到工作流运行记录：${runId}`)
          draft = workflows.wfStore.buildDraftFromRun(run, customId, customName)
        } else if (threadId) {
          const thread = threads.get(threadId)
          if (!thread) throw httpErr(404, `未找到直连线程：${threadId}`)
          const tl = threads.getTimeline(threadId, { limit: 120 })
          draft = workflows.wfStore.buildDraftFromThread(thread, tl.rows.map(r => r.item), customId, customName)
        } else {
          throw httpErr(400, '需要提供 workflowRunId 或 threadId')
        }
        const saved = saveNow ? workflows.saveRecipe(draft) : undefined
        sendJson(200, { draft, ...(saved ? { recipe: saved } : {}) })
        return true
      }

      const wfEnableTrigger = /^\/api\/workflows\/([^/]+)\/enabled$/.exec(path)
      if (method === 'POST' && wfEnableTrigger) {
        const recipeId = safeDecode(wfEnableTrigger[1]!).trim().toLowerCase()
        if (!WORKFLOW_ID_RE.test(recipeId)) throw httpErr(400, `非法工作流 ID: ${recipeId}`)
        const b = await readJson<Record<string, unknown>>()
        if (typeof b.enabled !== 'boolean') throw httpErr(400, 'enabled 必须为布尔值')
        sendJson(200, { recipe: workflows.wfStore.setRecipeEnabled(recipeId, b.enabled) })
        return true
      }

      const wfRunTrigger = /^\/api\/workflows\/([^/]+)\/run$/.exec(path)
      if (method === 'POST' && wfRunTrigger) {
        const recipeId = safeDecode(wfRunTrigger[1]!)
        const b = await readJson<Record<string, unknown>>()
        const run = await workflows.start({
          recipeId,
          input: typeof b.input === 'string' ? b.input : '',
          workspaceId: optStr(b.workspaceId),
          cwd: optStr(b.cwd),
        })
        sendJson(202, { run })
        return true
      }

      const wfSingle = /^\/api\/workflows\/([^/]+)$/.exec(path)
      if (wfSingle) {
        const id = safeDecode(wfSingle[1]!).trim().toLowerCase()
        if (!WORKFLOW_ID_RE.test(id)) throw httpErr(400, `非法工作流 ID: ${id}`)
        if (method === 'GET') {
          const recipe = workflows.getRecipe(id)
          if (!recipe) throw httpErr(404, `未找到工作流：${id}`)
          sendJson(200, { recipe })
          return true
        }
        if (method === 'PUT') {
          const b = await readJson<Record<string, unknown>>()
          const parsed = WorkflowRecipeSchema.parse({ ...b, id, enabled: b.enabled === undefined ? true : b.enabled })
          sendJson(200, { recipe: workflows.saveRecipe(parsed) })
          return true
        }
        if (method === 'DELETE') {
          sendJson(200, workflows.deleteRecipe(id))
          return true
        }
      }

      // 4. 工作流运行实例查询与中止
      if (method === 'GET' && path === '/api/workflow-runs') {
        const limit = Number(url.searchParams.get('limit') || 50)
        sendJson(200, { runs: workflows.listRuns(limit) })
        return true
      }

      const runCancel = /^\/api\/workflow-runs\/([^/]+)\/cancel$/.exec(path)
      if (method === 'POST' && runCancel) {
        const id = safeDecode(runCancel[1]!)
        sendJson(200, { ok: workflows.cancel(id), run: workflows.getRun(id) })
        return true
      }

      const runSingle = /^\/api\/workflow-runs\/([^/]+)$/.exec(path)
      if (method === 'GET' && runSingle) {
        const id = safeDecode(runSingle[1]!)
        const run = workflows.getRun(id)
        if (!run) throw httpErr(404, `未找到工作流运行记录：${id}`)
        sendJson(200, { run })
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
