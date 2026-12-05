/** 模块热加载、Playbook 热创建与渐进阶段控制 HTTP 路由适配器（挂入 SecretaryHttpServer.extraRoutes）。 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtraRouteHandler } from '../server/http-server.ts'
import type { ModuleManager } from './loader.ts'
import type { ModuleStage } from './types.ts'

const VALID_STAGES = new Set<ModuleStage>(['shadow', 'observe', 'active', 'enforce', 'disabled'])
const PLAYBOOK_STAGES = new Set<ModuleStage>(['shadow', 'observe', 'active', 'disabled'])
const PLAYBOOK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,60}$/i

const yamlScalar = (v: string): string => JSON.stringify(v.replace(/[\r\n]+/g, ' ').trim())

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
      const id = body.id?.trim() ?? ''
      const content = body.content?.trim() ?? ''
      if (!PLAYBOOK_ID_RE.test(id)) {
        sendJson(400, { error: '非法 Playbook id（仅允许字母、数字、下划线和连字符，长度 1–61）' })
        return true
      }
      if (!content) {
        sendJson(400, { error: 'Playbook 正文 content 不能为空' })
        return true
      }
      const rawStage = body.stage?.trim() || 'active'
      if (!PLAYBOOK_STAGES.has(rawStage as ModuleStage)) {
        sendJson(400, { error: `Playbook 仅支持 shadow / observe / active / disabled，收到: ${rawStage}` })
        return true
      }
      const targetDir = modules.getModuleDirs()[0]
      if (!targetDir) {
        sendJson(500, { error: '未配置可写模块目录' })
        return true
      }
      mkdirSync(targetDir, { recursive: true })
      const fmLines = ['---', `id: ${yamlScalar(id)}`, `stage: ${rawStage}`]
      if (body.name?.trim()) fmLines.push(`name: ${yamlScalar(body.name)}`)
      if (body.description?.trim()) fmLines.push(`description: ${yamlScalar(body.description)}`)
      fmLines.push('---', '', content, '')
      writeFileSync(join(targetDir, `${id}.md`), fmLines.join('\n'), 'utf8')
      const items = await modules.reload()
      sendJson(200, { ok: true, module: modules.get(id), items, moduleDirs: modules.getModuleDirs() })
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
