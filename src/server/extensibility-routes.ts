/** Skill 与 MCP 管理面 HTTP 控制路由（只读配置发现、白名单导入、启停与受控连接配置）。 */
import type { Settings } from '../policy.ts'
import { HOST_ORIGINS, McpRegistry, type HostMcpOrigin, type UpsertMcpServerInput } from '../runtime/mcp-registry.ts'
import type { SkillRegistry } from '../runtime/skill-registry.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const decodeSeg = (raw: string) => { try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') } }

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createExtensibilityRoutes(opts: {
  readonly skills: SkillRegistry
  readonly mcp: McpRegistry
  readonly getSettings: () => Settings
}): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname
    try {
      if (method === 'GET' && path === '/api/skills') {
        const wss = opts.getSettings().workspaces
        const wsId = url.searchParams.get('workspaceId')?.trim()
        const picked = wsId ? wss.find(w => w.id === wsId) : wss[0]
        if (wsId && !picked) throw httpErr(404, `未找到工作区: ${wsId}`)
        sendJson(200, {
          skills: opts.skills.listForWorkspace(picked?.repository),
          workspaces: wss.map(w => ({ id: w.id, repository: w.repository })),
        })
        return true
      }

      if (method === 'GET' && path === '/api/skills/discover') {
        sendJson(200, { candidates: opts.skills.discoverHostSkills() })
        return true
      }

      if (method === 'POST' && path === '/api/skills/import') {
        const b = await readJson<{ dir?: string }>()
        sendJson(200, { skill: opts.skills.importSkillDir(String(b.dir ?? '')) })
        return true
      }

      if (method === 'DELETE' && path === '/api/skills/imported') {
        let dir = url.searchParams.get('dir')?.trim() ?? ''
        if (!dir) {
          const b = await readJson<{ dir?: string }>().catch(() => ({}))
          dir = String((b as { dir?: string }).dir ?? '').trim()
        }
        if (!dir) throw httpErr(400, '缺少 dir 参数')
        sendJson(200, opts.skills.removeImportedDir(dir))
        return true
      }

      const skillToggle = /^\/api\/skills\/([^/]+)\/enabled$/.exec(path)
      if (method === 'POST' && skillToggle) {
        const name = decodeSeg(skillToggle[1]!).trim()
        const b = await readJson<{ enabled?: unknown }>()
        if (typeof b.enabled !== 'boolean') throw httpErr(400, 'enabled 必须为布尔值')
        sendJson(200, { config: opts.skills.setSkillEnabled(name, b.enabled) })
        return true
      }

      if (method === 'GET' && path === '/api/mcp/servers') {
        sendJson(200, opts.mcp.listServers())
        return true
      }

      if (method === 'GET' && path === '/api/mcp/discover') {
        sendJson(200, { candidates: opts.mcp.discoverHostServers() })
        return true
      }

      if (method === 'POST' && path === '/api/mcp/import') {
        const b = await readJson<{ name?: unknown; origin?: unknown }>()
        const origin = String(b.origin ?? '') as HostMcpOrigin
        if (!HOST_ORIGINS.has(origin)) throw httpErr(400, `非法宿主来源: ${String(b.origin ?? '')}`)
        const server = opts.mcp.importHostServer(String(b.name ?? ''), origin)
        sendJson(200, { server, ...opts.mcp.listServers() })
        return true
      }

      const mcpEnable = /^\/api\/mcp\/servers\/([^/]+)\/enabled$/.exec(path)
      if (method === 'POST' && mcpEnable) {
        const name = decodeSeg(mcpEnable[1]!).trim()
        const b = await readJson<{ enabled?: unknown }>()
        if (typeof b.enabled !== 'boolean') throw httpErr(400, 'enabled 必须为布尔值')
        const server = opts.mcp.setEnabled(name, b.enabled)
        sendJson(200, { server, ...opts.mcp.listServers() })
        return true
      }

      const mcpSingle = /^\/api\/mcp\/servers\/([^/]+)$/.exec(path)
      if (mcpSingle) {
        const name = decodeSeg(mcpSingle[1]!).trim()
        if (method === 'PUT') {
          const b = await readJson<UpsertMcpServerInput>()
          const server = opts.mcp.upsertServer(name, b)
          sendJson(200, { server, ...opts.mcp.listServers() })
          return true
        }
        if (method === 'DELETE') {
          const del = opts.mcp.deleteServer(name)
          sendJson(200, { ...del, ...opts.mcp.listServers() })
          return true
        }
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
