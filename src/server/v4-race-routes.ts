/** v4 多模型赛马 HTTP 路由：启动赛马、横向对比与选定胜出合入。 */
import type { RaceContenderInput, ThreadRaceManager } from '../runtime/direct-threads/index.ts'
import type { WorkerHarnessId } from '../runtime/cli-adapters/types.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const optStrArr = (v: unknown, field: string): string[] | undefined => {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) throw httpErr(400, `${field} 必须为字符串数组`)
  return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
}
const optNum = (v: unknown, field: string): number | undefined => {
  if (v === undefined) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) throw httpErr(400, `${field} 必须为有效数字`)
  return v
}

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown; blockers?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  const message = err instanceof Error ? err.message : String(err)
  const blockers = Array.isArray(rec?.blockers) ? rec.blockers.map(String) : undefined
  sendJson(status, { error: message, ...(blockers ? { blockers } : {}) })
}

function parsePersistent(raw: unknown) {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpErr(400, 'persistent 必须为对象')
  const p = raw as Record<string, unknown>
  if (p.enabled !== undefined && typeof p.enabled !== 'boolean') throw httpErr(400, 'persistent.enabled 必须为布尔值')
  return {
    ...(typeof p.enabled === 'boolean' ? { enabled: p.enabled } : {}),
    ...(typeof p.goal === 'string' ? { goal: p.goal } : {}),
    ...(p.commands !== undefined ? { commands: optStrArr(p.commands, 'persistent.commands') } : {}),
    ...(p.protectedPaths !== undefined ? { protectedPaths: optStrArr(p.protectedPaths, 'persistent.protectedPaths') } : {}),
    ...(p.maxRounds !== undefined ? { maxRounds: optNum(p.maxRounds, 'persistent.maxRounds') } : {}),
  }
}

function parseContenders(raw: unknown): RaceContenderInput[] {
  if (!Array.isArray(raw)) throw httpErr(400, 'contenders 必须为数组')
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw httpErr(400, `第 ${idx + 1} 位选手参数格式非法`)
    const c = item as Record<string, unknown>
    return {
      harness: (optStr(c.harness) ?? '') as WorkerHarnessId,
      ...(optStr(c.provider) ? { provider: optStr(c.provider) } : {}),
      ...(optStr(c.model) ? { model: optStr(c.model) } : {}),
      ...(optStr(c.profileId) ? { profileId: optStr(c.profileId) } : {}),
      ...(optStr(c.effort) ? { effort: optStr(c.effort) } : {}),
      ...(optStr(c.label) ? { label: optStr(c.label) } : {}),
    }
  })
}

export function createV4RaceRoutes(races: ThreadRaceManager): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname
    try {
      if (method === 'POST' && path === '/api/races') {
        const b = await readJson<Record<string, unknown>>()
        const workspaceId = optStr(b.workspaceId)
        if (!workspaceId) throw httpErr(400, '缺少 workspaceId')
        const prompt = typeof b.prompt === 'string' ? b.prompt : ''
        const res = await races.startRace({
          workspaceId,
          prompt,
          ...(optStr(b.title) ? { title: optStr(b.title) } : {}),
          ...(b.files !== undefined ? { files: optStrArr(b.files, 'files') } : {}),
          ...(b.attachmentIds !== undefined ? { attachmentIds: optStrArr(b.attachmentIds, 'attachmentIds') } : {}),
          ...(b.persistent !== undefined ? { persistent: parsePersistent(b.persistent) } : {}),
          contenders: parseContenders(b.contenders),
        })
        sendJson(201, res)
        return true
      }

      const cmpMatch = /^\/api\/races\/([^/]+)\/compare$/.exec(path)
      if (method === 'GET' && cmpMatch) {
        sendJson(200, await races.compareRace(safeDecode(cmpMatch[1]!)))
        return true
      }

      const pickMatch = /^\/api\/races\/([^/]+)\/pick$/.exec(path)
      if (method === 'POST' && pickMatch) {
        const b = await readJson<Record<string, unknown>>()
        const winnerThreadId = optStr(b.winnerThreadId)
        if (!winnerThreadId) throw httpErr(400, '缺少 winnerThreadId')
        if (b.action !== undefined && b.action !== 'merge' && b.action !== 'keep') throw httpErr(400, 'action 仅支持 merge 或 keep')
        if (b.cleanupLosers !== undefined && typeof b.cleanupLosers !== 'boolean') throw httpErr(400, 'cleanupLosers 必须为布尔值')
        sendJson(200, await races.pickWinner(safeDecode(pickMatch[1]!), {
          winnerThreadId,
          ...(b.action ? { action: b.action } : {}),
          ...(typeof b.cleanupLosers === 'boolean' ? { cleanupLosers: b.cleanupLosers } : {}),
        }))
        return true
      }

      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
