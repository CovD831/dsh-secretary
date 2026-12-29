/** Muse 远端窄白名单 MCP (/mcp/muse) 与管理 HTTP 路由（含过渡期隧道开关与 L1/L2 任务派发）。 */
import type { MuseBridge } from '../runtime/muse/muse-bridge.ts'
import type { ExtraRouteHandler } from './http-server.ts'

export function createMuseRoutes(deps: {
  readonly muse: MuseBridge
  readonly onToggleRemote?: () => Promise<void>
}): ExtraRouteHandler {
  return async (req, res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase(), path = url.pathname

    if (path === '/mcp/muse') {
      if (method !== 'POST') { sendJson(405, { error: 'Method Not Allowed' }); return true }
      const auth = typeof req.headers.authorization === 'string'
        ? /^Bearer\s+(.+)$/i.exec(req.headers.authorization.trim())?.[1]
        : undefined
      let rpc: Record<string, unknown>
      try { rpc = await readJson<Record<string, unknown>>() } catch {
        sendJson(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } })
        return true
      }
      const out = deps.muse.handleLocalMcpRequest(auth, rpc)
      if (out.status === 202) { res.writeHead(202); res.end(); return true }
      sendJson(out.status, out.body ?? {}); return true
    }

    if (path === '/api/muse/status' && method === 'GET') {
      sendJson(200, deps.muse.getStatus()); return true
    }

    if (path === '/api/muse/config' && method === 'PUT') {
      const b = await readJson<{ allowRemote?: unknown }>()
      deps.muse.setRemoteAllowed(Boolean(b.allowRemote))
      await deps.onToggleRemote?.()
      sendJson(200, deps.muse.getStatus()); return true
    }

    if (path === '/api/muse/peers' && method === 'POST') {
      const b = await readJson<{ name?: unknown }>()
      const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : 'Muse'
      const issued = deps.muse.issuePeer(name)
      sendJson(201, { ok: true, ...issued, status: deps.muse.getStatus() }); return true
    }

    const peerMatch = /^\/api\/muse\/peers\/([^/]+)$/.exec(path)
    if (peerMatch && method === 'DELETE') {
      const ok = deps.muse.revokePeer(decodeURIComponent(peerMatch[1]!))
      if (!ok) { sendJson(404, { error: '未找到 Muse 节点' }); return true }
      sendJson(200, { ok: true, status: deps.muse.getStatus() }); return true
    }

    if (path === '/api/muse/tasks' && method === 'POST') {
      const b = await readJson<{ title?: unknown; prompt?: unknown; peerId?: unknown }>()
      const title = typeof b.title === 'string' ? b.title : '', prompt = typeof b.prompt === 'string' ? b.prompt : ''
      if (!title.trim() || !prompt.trim()) { sendJson(400, { error: 'title 与 prompt 不能为空' }); return true }
      const task = deps.muse.assignTask({ title, prompt, ...(typeof b.peerId === 'string' && b.peerId.trim() ? { peerId: b.peerId.trim() } : {}) })
      sendJson(201, { ok: true, task, status: deps.muse.getStatus() }); return true
    }

    const cancelMatch = /^\/api\/muse\/tasks\/([^/]+)\/cancel$/.exec(path)
    if (cancelMatch && method === 'POST') {
      const task = deps.muse.cancelTask(decodeURIComponent(cancelMatch[1]!))
      if (!task) { sendJson(404, { error: '未找到 Muse 任务' }); return true }
      sendJson(200, { ok: true, task, status: deps.muse.getStatus() }); return true
    }

    if (path === '/api/muse/sync' && method === 'POST') {
      const resSync = await deps.muse.syncWithRelayHub()
      sendJson(200, { ...resSync, status: deps.muse.getStatus() }); return true
    }

    return false
  }
}
