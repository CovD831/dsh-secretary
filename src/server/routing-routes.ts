/** 多中转路由池与实时故障转移状态/轨迹 HTTP 控制面路由。 */
import type { AffinityMode, ProviderApiProtocol, RoutingPoolConfig, RoutingStrategy } from '../runtime/providers.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function sendError(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createRoutingRoutes(host: SecretaryHost): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      if (method === 'GET' && path === '/api/routing/pools') {
        sendJson(200, { items: host.providers.listPools() })
        return true
      }

      const poolMatch = /^\/api\/routing\/pools\/([^/]+)$/.exec(path)
      if (poolMatch) {
        const id = safeDecode(poolMatch[1]!).trim().toLowerCase()
        if (method === 'PUT') {
          const b = await readJson<Record<string, unknown>>()
          const pool: RoutingPoolConfig = {
            id,
            name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : id,
            api: b.api as ProviderApiProtocol,
            strategy: (typeof b.strategy === 'string' ? b.strategy : 'order') as RoutingStrategy,
            affinity: (typeof b.affinity === 'string' ? b.affinity : 'auto') as AffinityMode,
            members: Array.isArray(b.members) ? b.members as RoutingPoolConfig['members'] : [],
            ...(b.modelMap && typeof b.modelMap === 'object' && !Array.isArray(b.modelMap) ? { modelMap: b.modelMap as Record<string, string> } : {}),
            ...(Array.isArray(b.models) ? { models: b.models as RoutingPoolConfig['models'] } : {}),
          }
          const saved = await host.providers.upsertPool(pool)
          host.bus.emit('providers.updated', { pools: host.providers.listPools() })
          sendJson(200, { ok: true, pool: saved, pools: host.providers.listPools(), providers: host.providers.listProviders() })
          return true
        }
        if (method === 'DELETE') {
          const ok = host.providers.removePool(id)
          if (ok) host.bus.emit('providers.updated', { pools: host.providers.listPools() })
          sendJson(200, { ok, pools: host.providers.listPools() })
          return true
        }
      }

      if (method === 'GET' && path === '/api/routing/status') {
        sendJson(200, { ...host.providers.getRoutingStatus(), providers: host.providers.listProviders() })
        return true
      }

      if (method === 'POST' && path === '/api/routing/reset') {
        const b = await readJson<{ candidateId?: unknown }>().catch(() => ({} as { candidateId?: unknown }))
        const candidateId = typeof b.candidateId === 'string' && b.candidateId.trim() ? b.candidateId.trim() : undefined
        host.providers.resetRoutingState(candidateId)
        sendJson(200, { ok: true, ...host.providers.getRoutingStatus() })
        return true
      }
    } catch (err) {
      sendError(sendJson, err)
      return true
    }

    return false
  }
}
