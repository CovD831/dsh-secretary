/** 模块热加载、Playbook/声明式 Guard 热创建与渐进阶段控制 HTTP 路由适配器。 */
import type { ExtraRouteHandler } from '../server/http-server.ts'
import { createDeclarativeGuardModule, createPlaybookModule, type CreateGuardInput } from './depositor.ts'
import type { ModuleManager } from './loader.ts'
import type { ModuleStage } from './types.ts'

const VALID_STAGES = new Set<ModuleStage>(['shadow', 'observe', 'active', 'enforce', 'disabled'])

export function createModuleRoutes(modules: ModuleManager): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const p = url.pathname
    if (method === 'GET' && p === '/api/modules') {
      sendJson(200, { items: modules.list(), moduleDirs: modules.getModuleDirs() })
      return true
    }
    if (method === 'POST' && p === '/api/modules/reload') {
      sendJson(200, { items: await modules.reload(), moduleDirs: modules.getModuleDirs() })
      return true
    }
    if (method === 'POST' && p === '/api/modules/playbook') {
      const body = await readJson<{ id?: string; name?: string; description?: string; content?: string; stage?: string }>()
      const res = await createPlaybookModule(modules, {
        id: body.id ?? '', content: body.content ?? '',
        ...(body.name ? { name: body.name } : {}),
        ...(body.description ? { description: body.description } : {}),
        ...(body.stage ? { stage: body.stage as ModuleStage } : {}),
      })
      sendJson(200, { ...res, moduleDirs: modules.getModuleDirs() })
      return true
    }
    if (method === 'POST' && p === '/api/modules/guard') {
      const body = await readJson<CreateGuardInput>()
      const res = await createDeclarativeGuardModule(modules, body)
      sendJson(res.ok ? 200 : 400, { ...res, moduleDirs: modules.getModuleDirs() })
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
    const modMatch = /^\/api\/modules\/([^/]+)$/.exec(p)
    if (method === 'GET' && modMatch) {
      const found = modules.inspect(decodeURIComponent(modMatch[1]!))
      if (!found) { sendJson(404, { error: '模块不存在' }); return true }
      sendJson(200, found)
      return true
    }
    if (method === 'DELETE' && modMatch) {
      const res = await modules.remove(decodeURIComponent(modMatch[1]!))
      sendJson(res.ok ? 200 : 400, res)
      return true
    }
    return false
  }
}
