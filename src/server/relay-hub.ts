/** 多设备中继中心（Relay Hub）：聚合多台出站连接的宿主，按 /d/<nodeId>/ 透明复用 HTTP API、Cookie 与 WS 事件流。 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { readJsonBody, writeJson } from './http-helpers.ts'
import { isInboundWebhookPath } from './mobile-net.ts'
import { RelayEdgeMailbox, type EdgePeerRecord } from './relay-edge-mailbox.ts'
import { createWebStaticRoute } from './web-static.ts'
import { upgradeToWebSocket, type WsConnection } from './ws-codec.ts'

export interface RelayHubOptions {
  readonly port?: number; readonly host?: string; readonly enrollKey?: string; readonly webDir?: string
  readonly tlsCertPath?: string; readonly tlsKeyPath?: string; readonly dataDir?: string; readonly mailbox?: RelayEdgeMailbox
}

export interface RelayNodeSummaryView {
  readonly nodeId: string; readonly nodeName: string; readonly platform: string
  readonly online: boolean; readonly connectedAt?: string; readonly lastSeenAt?: string
}
export interface RelayHubServer {
  start(port?: number, host?: string): Promise<number>; close(): Promise<void>
  port(): number; listNodes(): RelayNodeSummaryView[]; getMailbox(): RelayEdgeMailbox
}
interface PendingHttp {
  readonly timer: ReturnType<typeof setTimeout>
  readonly resolve: (res: { status: number; headers: Record<string, string | string[]>; bodyBase64: string }) => void
  readonly reject: (err: Error) => void
}
interface NodeRecord {
  readonly nodeId: string; nodeName: string; platform: string; online: boolean
  connectedAt: string; lastSeenAt: string; ws?: WsConnection; hb?: ReturnType<typeof setInterval>
  readonly pendingHttp: Map<string, PendingHttp>; readonly streams: Map<string, WsConnection>
}

const HOP_DROP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions'])
const NODE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/
const MAX_RELAY_WS_FRAME_BYTES = 1024 * 1024
const sha256 = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest()
const safeDecode = (s: string): string => { try { return decodeURIComponent(s) } catch { return s } }

function applyHubCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
  if (!origin) return
  res.setHeader('access-control-allow-origin', origin)
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
  res.setHeader('access-control-allow-headers', 'Content-Type, Authorization')
  res.setHeader('access-control-max-age', '600')
  res.setHeader('vary', 'Origin')
}

function sanitizeHeaders(raw: IncomingMessage['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const lk = k.toLowerCase()
    if (!HOP_DROP.has(lk) && v !== undefined) out[lk] = Array.isArray(v) ? v.join(', ') : v
  }
  out['x-dsh-relay-hop'] = '1'
  return out
}

const rewriteSetCookie = (val: string | string[], nodeId: string): string[] =>
  (Array.isArray(val) ? val : [val]).map(c => c.replace(/(\bPath=)\/(?=;|$)/gi, `$1/d/${nodeId}/`))

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c)
    if ((size += b.length) > 2 * 1024 * 1024) throw new Error('Body exceeds 2MB')
    chunks.push(b)
  }
  return Buffer.concat(chunks)
}

export function createRelayHubServer(opts: RelayHubOptions = {}): RelayHubServer {
  let server: Server | HttpsServer | undefined, boundPort = 0
  const nodes = new Map<string, NodeRecord>()
  const mailbox = opts.mailbox ?? new RelayEdgeMailbox({ ...(opts.dataDir ? { dataDir: opts.dataDir } : {}) })
  const webDir = opts.webDir?.trim()
  const staticHandler = createWebStaticRoute(webDir ? { webDir } : undefined)
  const listNodes = (): RelayNodeSummaryView[] => [...nodes.values()].map(n => ({
    nodeId: n.nodeId, nodeName: n.nodeName, platform: n.platform, online: n.online, connectedAt: n.connectedAt, lastSeenAt: n.lastSeenAt,
  }))
  const broadcastMailboxEvent = () => {
    const frame = JSON.stringify({ kind: 'mailbox_event', latestSeq: mailbox.latestSeq() })
    for (const r of nodes.values()) if (r.online && r.ws?.isOpen()) try { r.ws.sendText(frame) } catch { /* ignore */ }
  }

  function disconnectNode(rec: NodeRecord, code = 1000, reason = 'closed'): void {
    if (rec.hb) { clearInterval(rec.hb); rec.hb = undefined }
    rec.online = false
    for (const [id, p] of rec.pendingHttp) { clearTimeout(p.timer); rec.pendingHttp.delete(id); p.reject(new Error('Node disconnected')) }
    for (const [sid, cws] of rec.streams) { rec.streams.delete(sid); cws.close(1001, 'node offline') }
    const oldWs = rec.ws; rec.ws = undefined; oldWs?.close(code, reason)
  }

  function handleNodeUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const key = opts.enrollKey?.trim()
    if (key) {
      const provided = typeof req.headers['x-dsh-relay-key'] === 'string' ? req.headers['x-dsh-relay-key'] : ''
      if (!provided || !timingSafeEqual(sha256(provided), sha256(key))) { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return }
    }
    const nodeId = String(req.headers['x-dsh-node-id'] ?? '').trim()
    if (!NODE_ID_RE.test(nodeId)) { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); socket.destroy(); return }
    const ws = upgradeToWebSocket(req, socket, head)
    if (!ws) { socket.destroy(); return }
    const prev = nodes.get(nodeId)
    if (prev?.ws) disconnectNode(prev, 1000, 'replaced')
    const nowIso = new Date().toISOString()
    const rec: NodeRecord = prev ?? { nodeId, nodeName: nodeId, platform: 'unknown', online: true, connectedAt: nowIso, lastSeenAt: nowIso, pendingHttp: new Map(), streams: new Map() }
    rec.nodeName = safeDecode(String(req.headers['x-dsh-node-name'] ?? nodeId)).slice(0, 64) || nodeId
    rec.platform = String(req.headers['x-dsh-node-platform'] ?? 'unknown').slice(0, 32)
    rec.online = true; rec.connectedAt = nowIso; rec.lastSeenAt = nowIso; rec.ws = ws; nodes.set(nodeId, rec)
    rec.hb = setInterval(() => { if (ws.isOpen()) ws.ping() }, 15_000); rec.hb.unref()

    ws.on('message', (raw: string) => {
      rec.lastSeenAt = new Date().toISOString()
      let msg: Record<string, unknown>
      try { msg = JSON.parse(raw) as Record<string, unknown> } catch { return }
      const kind = msg['kind'], sid = String(msg['streamId'] ?? '')
      if (kind === 'http_res') {
        const p = rec.pendingHttp.get(String(msg['reqId'] ?? ''))
        if (!p) return
        clearTimeout(p.timer); rec.pendingHttp.delete(String(msg['reqId'] ?? ''))
        p.resolve({ status: Number(msg['status'] ?? 502), headers: (msg['headers'] as Record<string, string | string[]>) ?? {}, bodyBase64: String(msg['bodyBase64'] ?? '') })
      } else if (kind === 'ws_reject') {
        const cws = rec.streams.get(sid); if (!cws) return
        rec.streams.delete(sid); const st = Number(msg['status'] ?? 401)
        cws.close(st === 401 || st === 403 ? 4401 : 1008, String(msg['reason'] ?? 'unauthorized'))
      } else if (kind === 'ws_frame') { rec.streams.get(sid)?.sendText(String(msg['data'] ?? '')) }
      else if (kind === 'ws_close') {
        const cws = rec.streams.get(sid); if (!cws) return
        rec.streams.delete(sid); cws.close(Number(msg['code'] ?? 1000), String(msg['reason'] ?? ''))
      } else if (kind === 'mailbox_sync_peers' && Array.isArray(msg['peers'])) {
        mailbox.syncPeers(msg['peers'] as EdgePeerRecord[])
      } else if (kind === 'mailbox_enqueue_task' && msg['task'] && typeof msg['task'] === 'object') {
        const t = msg['task'] as { id?: string; peerId?: string; title?: string; prompt?: string; createdAt?: string }
        if (t.title && t.prompt) mailbox.enqueueTask({ id: t.id, peerId: t.peerId, title: t.title, prompt: t.prompt, createdAt: t.createdAt })
      } else if (kind === 'mailbox_cancel_task') {
        mailbox.cancelTask(String(msg['taskId'] ?? ''))
      } else if (kind === 'mailbox_pull_since') {
        const diff = mailbox.getChangesSince(Number(msg['sinceSeq'] ?? 0))
        try { ws.sendText(JSON.stringify({ kind: 'mailbox_sync_res', reqId: msg['reqId'], ...diff })) } catch { /* ignore */ }
      }
    })
    ws.on('close', () => { if (rec.ws === ws) disconnectNode(rec) })
    ws.on('error', () => { if (rec.ws === ws) disconnectNode(rec) })
  }

  function handleClientWsUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, nodeId: string, subPath = '/api/events/ws'): void {
    if (!NODE_ID_RE.test(nodeId)) { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); socket.destroy(); return }
    const rec = nodes.get(nodeId)
    if (!rec || !rec.online || !rec.ws?.isOpen()) { socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); socket.destroy(); return }
    const cws = upgradeToWebSocket(req, socket, head)
    if (!cws) { socket.destroy(); return }
    const streamId = randomUUID()
    rec.streams.set(streamId, cws)
    try {
      rec.ws.sendText(JSON.stringify({ kind: 'ws_open', streamId, path: `${subPath}${url.search}`, headers: sanitizeHeaders(req.headers) }))
    } catch { rec.streams.delete(streamId); cws.close(1009, 'Open request too large'); return }
    cws.on('message', (data: string) => {
      if (Buffer.byteLength(data, 'utf8') > MAX_RELAY_WS_FRAME_BYTES) { cws.close(1009, 'Frame too large'); return }
      if (rec.online && rec.ws?.isOpen()) {
        try { rec.ws.sendText(JSON.stringify({ kind: 'ws_frame', streamId, data })) } catch { cws.close(1009, 'Frame too large') }
      }
    })
    cws.on('close', (code: number, reason: string) => {
      if (rec.streams.delete(streamId) && rec.online && rec.ws?.isOpen()) {
        try { rec.ws.sendText(JSON.stringify({ kind: 'ws_close', streamId, code, reason })) } catch { /* ignore */ }
      }
    })
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1'), p = url.pathname, method = (req.method ?? 'GET').toUpperCase()
    applyHubCors(req, res)
    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }
    if (method === 'GET' && p === '/api/relay/info') {
      const all = listNodes()
      writeJson(res, 200, { ok: true, isRelayHub: true, edgeMailbox: true, nodesOnline: all.filter(n => n.online).length, totalNodes: all.length }); return
    }
    if (method === 'GET' && p === '/api/relay/nodes') { writeJson(res, 200, { ok: true, nodes: listNodes() }); return }
    if (/^(?:\/d\/[^/]+)?\/mcp\/muse$/.test(p)) {
      if (method !== 'POST') { writeJson(res, 405, { error: 'Method Not Allowed' }); return }
      const auth = typeof req.headers.authorization === 'string' ? /^Bearer\s+(.+)$/i.exec(req.headers.authorization.trim())?.[1] : undefined
      const peer = mailbox.verifyPeerToken(auth)
      if (!peer) { writeJson(res, 401, { error: 'Unauthorized Muse peer token' }); return }
      const rpc = await readJsonBody<Record<string, unknown>>(req).catch(() => null)
      if (!rpc) { writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); return }
      const out = mailbox.handleMcpRpc(peer, rpc)
      if (out.mutated) broadcastMailboxEvent()
      if (out.status === 202) { res.writeHead(202); res.end(); return }
      writeJson(res, out.status, out.body); return
    }

    const dm = /^\/d\/([^/]+)(\/.*)?$/.exec(p)
    if (dm) {
      const nodeId = safeDecode(dm[1]!), sub = dm[2] || '/'
      if (!NODE_ID_RE.test(nodeId)) { writeJson(res, 400, { error: 'Invalid nodeId' }); return }
      if (sub === '/.well-known/agent-card.json' || sub === '/a2a' || sub.startsWith('/a2a/') || sub === '/api' || sub.startsWith('/api/') || isInboundWebhookPath(sub)) {
        const rec = nodes.get(nodeId)
        if (!rec || !rec.online || !rec.ws?.isOpen()) { writeJson(res, 502, { error: '目标设备当前离线', nodeOffline: true, nodeId }); return }
        const bodyBuf = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readRawBody(req), reqId = randomUUID()
        const fwd = await new Promise<{ status: number; headers: Record<string, string | string[]>; bodyBase64: string }>((resP, rejP) => {
          const timer = setTimeout(() => { rec.pendingHttp.delete(reqId); rejP(Object.assign(new Error('Relay forward timeout'), { status: 504 })) }, 30_000)
          timer.unref(); rec.pendingHttp.set(reqId, { timer, resolve: resP, reject: rejP })
          try {
            rec.ws!.sendText(JSON.stringify({ kind: 'http_req', reqId, method, path: `${sub}${url.search}`, headers: sanitizeHeaders(req.headers), bodyBase64: bodyBuf.toString('base64') }))
          } catch { clearTimeout(timer); rec.pendingHttp.delete(reqId); rejP(Object.assign(new Error('Request exceeds relay frame limit'), { status: 413 })) }
        }).catch((err: Error & { status?: number }) => { writeJson(res, err.status ?? 502, { error: err.message, nodeOffline: (err.status ?? 502) === 502, nodeId }); return null })
        if (!fwd) return
        for (const [k, v] of Object.entries(fwd.headers)) {
          const lk = k.toLowerCase()
          if (lk === 'transfer-encoding' || lk === 'content-length' || lk === 'connection' || lk.startsWith('access-control-')) continue
          res.setHeader(lk, lk === 'set-cookie' ? rewriteSetCookie(v, nodeId) : v)
        }
        applyHubCors(req, res)
        const outBuf = Buffer.from(fwd.bodyBase64, 'base64')
        res.writeHead(fwd.status, { 'content-length': String(outBuf.length) })
        res.end(method === 'HEAD' ? undefined : outBuf); return
      }
      req.url = `${sub === '/' ? '/' : sub}${url.search}`
      if (await staticHandler(req, res, new URL(req.url, 'http://127.0.0.1'), () => readJsonBody(req), (st, b) => writeJson(res, st, b))) return
    }
    if (await staticHandler(req, res, url, () => readJsonBody(req), (st, b) => writeJson(res, st, b))) return
    writeJson(res, 404, { error: `Not Found: ${method} ${p}` })
  }

  return {
    port: () => boundPort, listNodes, getMailbox: () => mailbox,
    async start(port = opts.port ?? 0, host = opts.host ?? '0.0.0.0'): Promise<number> {
      if (server) return boundPort
      const certPath = opts.tlsCertPath?.trim(), keyPath = opts.tlsKeyPath?.trim()
      if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('启用原生 TLS 需同时提供 tlsCertPath 与 tlsKeyPath')
      const onReq = (req: IncomingMessage, res: ServerResponse) => {
        void handleHttp(req, res).catch(err => { if (!res.headersSent) writeJson(res, 500, { error: err instanceof Error ? err.message : String(err) }) })
      }
      const srv: Server | HttpsServer = certPath && keyPath
        ? createHttpsServer({ cert: readFileSync(certPath), key: readFileSync(keyPath) }, onReq)
        : createServer(onReq)
      srv.on('upgrade', (req, socket, head) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (u.pathname === '/relay/connect') { handleNodeUpgrade(req, socket, head); return }
        const wm = /^\/d\/([^/]+)\/(api\/(?:events|e2e)\/ws)$/.exec(u.pathname)
        if (wm) { handleClientWsUpgrade(req, socket, head, u, safeDecode(wm[1]!), `/${wm[2]!}`); return }
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy()
      })
      await new Promise<void>((resStart, rejStart) => { srv.once('error', rejStart); srv.listen(port, host, () => { srv.off('error', rejStart); resStart() }) })
      server = srv; boundPort = (srv.address() as AddressInfo).port; return boundPort
    },
    async close(): Promise<void> {
      for (const rec of nodes.values()) disconnectNode(rec, 1001, 'hub shutdown')
      nodes.clear(); const srv = server; server = undefined; boundPort = 0
      if (srv) await new Promise<void>(r => { srv.closeAllConnections?.(); srv.close(() => r()) })
    },
  }
}
