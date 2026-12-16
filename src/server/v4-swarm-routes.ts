/** v4 原生内置蜂群 HTTP 控制面路由：创建蜂群、增删成员、#seq 共享看板发帖/读取、暂停/恢复/结项。 */
import type { WorkerHarnessId } from '../runtime/cli-adapters/types.ts'
import type { CreateSwarmMemberInput, SwarmMemberRole, SwarmOrchestrator } from '../runtime/swarms/index.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

function parseMember(raw: unknown, idx?: number): CreateSwarmMemberInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw httpErr(400, idx !== undefined ? `第 ${idx + 1} 名成员参数格式非法` : '成员参数格式非法')
  }
  const m = raw as Record<string, unknown>
  if (m.wakeOnStart !== undefined && typeof m.wakeOnStart !== 'boolean') throw httpErr(400, 'wakeOnStart 必须为布尔值')
  return {
    name: typeof m.name === 'string' ? m.name : '',
    ...(optStr(m.role) ? { role: optStr(m.role) as SwarmMemberRole } : {}),
    harness: (optStr(m.harness) ?? '') as WorkerHarnessId,
    ...(optStr(m.provider) ? { provider: optStr(m.provider) } : {}),
    ...(optStr(m.model) ? { model: optStr(m.model) } : {}),
    ...(optStr(m.editMode) ? { editMode: optStr(m.editMode) as 'worktree' | 'in-place' } : {}),
    brief: typeof m.brief === 'string' ? m.brief : '',
    ...(typeof m.wakeOnStart === 'boolean' ? { wakeOnStart: m.wakeOnStart } : {}),
  }
}

export function createV4SwarmRoutes(swarms: SwarmOrchestrator): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname
    try {
      if (method === 'GET' && path === '/api/swarms') {
        sendJson(200, { swarms: swarms.listSwarms() })
        return true
      }

      if (method === 'POST' && path === '/api/swarms') {
        const b = await readJson<Record<string, unknown>>()
        if (!Array.isArray(b.members)) throw httpErr(400, 'members 必须为数组')
        const res = await swarms.createSwarm({
          title: typeof b.title === 'string' ? b.title : '',
          workspaceId: typeof b.workspaceId === 'string' ? b.workspaceId : '',
          ...(optStr(b.goal) ? { goal: optStr(b.goal) } : {}),
          ...(b.maxAutoTurns !== undefined ? { maxAutoTurns: b.maxAutoTurns as number } : {}),
          members: b.members.map((m, i) => parseMember(m, i)),
        })
        sendJson(201, res)
        return true
      }

      const singleMatch = /^\/api\/swarms\/([^/]+)$/.exec(path)
      if (method === 'GET' && singleMatch) {
        const sinceSeq = Number(url.searchParams.get('sinceSeq') || 0)
        const limit = Number(url.searchParams.get('limit') || 100)
        sendJson(200, swarms.getSwarm(safeDecode(singleMatch[1]!), { sinceSeq, limit }))
        return true
      }

      const membersMatch = /^\/api\/swarms\/([^/]+)\/members$/.exec(path)
      if (method === 'POST' && membersMatch) {
        const b = await readJson<Record<string, unknown>>()
        sendJson(201, await swarms.addMember(safeDecode(membersMatch[1]!), parseMember(b)))
        return true
      }

      const killMatch = /^\/api\/swarms\/([^/]+)\/members\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && killMatch) {
        const q = url.searchParams.get('cleanupWorktree')
        const cleanupWorktree = q !== '0' && q !== 'false'
        sendJson(200, await swarms.killMember(safeDecode(killMatch[1]!), safeDecode(killMatch[2]!), cleanupWorktree))
        return true
      }

      const postsMatch = /^\/api\/swarms\/([^/]+)\/posts$/.exec(path)
      if (method === 'POST' && postsMatch) {
        const b = await readJson<Record<string, unknown>>()
        const sender = optStr(b.sender) ?? 'boss'
        if (sender !== 'boss' && sender !== 'coordinator') throw httpErr(400, 'sender 仅支持 boss 或 coordinator')
        sendJson(201, await swarms.postToBoard(safeDecode(postsMatch[1]!), {
          text: typeof b.text === 'string' ? b.text : '',
          ...(optStr(b.channel) ? { channel: optStr(b.channel) } : {}),
          sender,
        }))
        return true
      }

      const statusMatch = /^\/api\/swarms\/([^/]+)\/status$/.exec(path)
      if (method === 'POST' && statusMatch) {
        const b = await readJson<Record<string, unknown>>()
        const action = optStr(b.action)
        if (action !== 'pause' && action !== 'resume' && action !== 'complete') {
          throw httpErr(400, 'action 仅支持 pause / resume / complete')
        }
        if (b.cleanupWorktrees !== undefined && typeof b.cleanupWorktrees !== 'boolean') {
          throw httpErr(400, 'cleanupWorktrees 必须为布尔值')
        }
        sendJson(200, {
          swarm: await swarms.updateStatus(safeDecode(statusMatch[1]!), {
            action,
            ...(optStr(b.summary) ? { summary: optStr(b.summary) } : {}),
            ...(typeof b.cleanupWorktrees === 'boolean' ? { cleanupWorktrees: b.cleanupWorktrees } : {}),
          }),
        })
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
