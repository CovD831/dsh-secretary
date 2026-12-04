/** 模块热加载与渐进阶段控制 HTTP 路由适配器（挂入 SecretaryHttpServer.extraRoutes）。 */
import type { ExtraRouteHandler } from '../server/http-server.ts'
import type { ModuleManager } from './loader.ts'
import type { ModuleStage } from './types.ts'

const VALID_STAGES = new Set<ModuleStage>(['shadow', 'observe', 'active', 'enforce', 'disabled'])

export function createModuleRoutes(modules: ModuleManager): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const p = url.pathname
    if (method === 'GET' && p === '/api/modules') {
      sendJson(200, { items: modules.list() })
      return true
    }
    if (method === 'POST' && p === '/api/modules/reload') {
      sendJson(200, { items: await modules.reload() })
      return true
    }
    const stageMatch = /^\/api\/modules\/([^/]+)\/stage$/.exec(p)
    if (method === 'POST' && stageMatch) {
      const id = decodeURIComponent(stageMatch[1]!)
      const body = await readJson<{ stage?: string }>()
      if (!body.stage || !VALID_STAGES.has(body.stage as ModuleStage)) {
        sendJson(400, { error: `非法 stage: ${String(body.stage)}` })
        return true
      }
      const res = await modules.setStage(id, body.stage as ModuleStage)
      sendJson(res.ok ? 200 : 400, res)
      return true
    }
    return false
  }
}
