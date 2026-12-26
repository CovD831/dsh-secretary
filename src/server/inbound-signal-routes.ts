/** 群聊情报入站数据面 (/inbound/signals*) 与本机物理回环控制面 (/api/inbound-signals*) 路由。 */
import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { InboundSignalManager, InboundSourceKind } from '../runtime/inbound-signals.ts'
import type { McpRegistry } from '../runtime/mcp-registry.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import { scrubVaultAndRedact } from '../runtime/vault-scrub.ts'
import type { ExtraRouteHandler, SecretaryHttpServer } from './http-server.ts'
import type { MobileAuthService } from './mobile-auth.ts'
import { isInboundWebhookPath, isPhysicalLoopback, parseBearerToken } from './mobile-net.ts'

export interface InboundSignalRoutesDeps {
  readonly host: SecretaryHost
  readonly inboundSignals: InboundSignalManager
  readonly mcp: McpRegistry
  readonly mobileAuth: MobileAuthService
  readonly getServer: () => SecretaryHttpServer
  readonly getBlockedLocalPorts: () => readonly number[]
  readonly onToggleRemote: () => Promise<void>
  readonly fetchImpl?: typeof fetch
  readonly now?: () => Date
}

const MAX_INBOUND_BODY_BYTES = 64 * 1024
const CHANNEL_ID_PATH_RE = /^\/inbound\/signals\/([a-z0-9-]{3,40})$/
const CTRL_CH_RE = /^\/api\/inbound-signals\/channels\/([^/]+)$/
const CTRL_ROTATE_RE = /^\/api\/inbound-signals\/channels\/([^/]+)\/rotate$/
const HUMAN_REVEAL_HDR = 'x-dsh-human-reveal'
const LOOPBACK_ERR = '群聊情报与入站控制面仅限本机物理回环访问'
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function asRecord(val: unknown): Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) throw httpErr(400, '请求体必须为 JSON 对象')
  return val as Record<string, unknown>
}

function isLoopbackHostName(rawHost: string): boolean {
  const h = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.startsWith('127.')
}

function normalizeGatewayUrl(rawUrl: unknown, blockedPorts: readonly number[], defaultPath: string): URL {
  const raw = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : `http://127.0.0.1:8765${defaultPath}`
  let u: URL
  try { u = new URL(raw) } catch { throw httpErr(400, `网关地址格式非法: ${raw}`) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw httpErr(400, '仅支持 http 或 https 协议')
  if (u.username || u.password) throw httpErr(400, '禁止在网关地址中嵌入账号或密钥')
  const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80)
  if (isLoopbackHostName(u.hostname) && blockedPorts.includes(port)) {
    throw httpErr(400, `拒绝访问本机受保护服务端口 :${port}`)
  }
  if (defaultPath && (u.pathname === '' || u.pathname === '/')) u.pathname = defaultPath
  return u
}

async function readInboundJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if ((size += buf.length) > MAX_INBOUND_BODY_BYTES) throw httpErr(413, '入站信号请求体超出 64KB 限制')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try { return JSON.parse(text) } catch { throw httpErr(400, 'JSON 请求体格式非法') }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createInboundSignalRoutes(deps: InboundSignalRoutesDeps): ExtraRouteHandler {
  const now = deps.now ?? (() => new Date())
  const appendAudit = (type: `${string}.${string}`, payload: Record<string, unknown>) => {
    const at = now()
    deps.host.appender.append({
      id: `inbound:${type}:${at.getTime()}:${randomBytes(3).toString('hex')}`, at: at.toISOString(),
      stream: 'inbound:human', type, source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload,
    })
  }

  return async (req, res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase(), p = url.pathname

    if (isInboundWebhookPath(p)) {
      if (method !== 'POST') { res.setHeader('allow', 'POST'); sendJson(405, { error: 'Method Not Allowed' }); return true }
      const chMatch = p === '/inbound/signals' ? null : CHANNEL_ID_PATH_RE.exec(p)
      if (p !== '/inbound/signals' && !chMatch) { sendJson(404, { error: '入站路径不存在' }); return true }
      const ct = (req.headers['content-type'] ?? '').toLowerCase()
      if (!ct.includes('application/json')) { sendJson(415, { error: 'Content-Type 必须为 application/json' }); return true }
      const auth = deps.inboundSignals.verifyBearerToken(parseBearerToken(req), chMatch?.[1])
      if (!auth.ok) { sendJson(auth.status, { error: auth.error }); return true }
      try {
        const body = await readInboundJson(req)
        sendJson(200, deps.inboundSignals.ingest(auth.channelId, body))
      } catch (err) { sendCaught(sendJson, err) }
      return true
    }

    if (p !== '/api/inbound-signals' && !p.startsWith('/api/inbound-signals/')) return false
    if (!isPhysicalLoopback(req)) { sendJson(403, { error: LOOPBACK_ERR }); return true }

    try {
      if (method === 'GET' && p === '/api/inbound-signals/overview') {
        const port = deps.getServer().port()
        const lanOrigins = deps.mobileAuth.detectEndpoints(port).filter(e => e.kind === 'lan' || e.kind === 'tailscale').map(e => e.origin)
        const srv = deps.mcp.listServers().servers.find(s => s.name === 'im-gateway')
        const matters = deps.host.workItems.list().filter(w => w.kind === 'matter' && w.status !== 'done' && w.status !== 'cancelled')
          .map(w => ({ id: w.id, title: w.title, status: w.status }))
        sendJson(200, {
          config: deps.inboundSignals.getConfig(), channels: deps.inboundSignals.listChannels(),
          loopbackBase: `http://127.0.0.1:${port}`, lanOrigins, matters,
          imGatewayMcp: { configured: Boolean(srv), enabled: Boolean(srv?.enabled), url: srv?.url ?? 'http://127.0.0.1:8765/mcp' },
        })
        return true
      }

      if (method === 'PATCH' && p === '/api/inbound-signals/config') {
        const body = asRecord(await readJson())
        if (typeof body.allowRemote !== 'boolean') throw httpErr(400, 'allowRemote 必须为布尔值')
        const config = deps.inboundSignals.updateConfig({ allowRemote: body.allowRemote })
        appendAudit('inbound.config_updated', { allowRemote: config.allowRemote })
        await deps.onToggleRemote()
        sendJson(200, { config }); return true
      }

      if (method === 'POST' && p === '/api/inbound-signals/channels') {
        if (req.headers[HUMAN_REVEAL_HDR] !== '1') { sendJson(403, { error: '签发入站令牌需要人工确认请求头' }); return true }
        const body = asRecord(await readJson())
        if (typeof body.name !== 'string') throw httpErr(400, 'name 必须为字符串')
        if (body.workItemId !== undefined && typeof body.workItemId !== 'string') throw httpErr(400, 'workItemId 必须为字符串')
        if (body.dailyLimit !== undefined && typeof body.dailyLimit !== 'number') throw httpErr(400, 'dailyLimit 必须为数字')
        const issued = deps.inboundSignals.issueChannel({
          name: body.name,
          ...(typeof body.sourceKind === 'string' ? { sourceKind: body.sourceKind as InboundSourceKind } : {}),
          ...(body.workItemId !== undefined ? { workItemId: body.workItemId } : {}),
          ...(body.dailyLimit !== undefined ? { dailyLimit: body.dailyLimit } : {}),
        })
        appendAudit('inbound.channel_issued', { channelId: issued.channel.id, name: issued.channel.name, ...(issued.channel.workItemId ? { workItemId: issued.channel.workItemId } : {}) })
        sendJson(201, { ...issued, webhookPath: `/inbound/signals/${issued.channel.id}` }); return true
      }

      const rotMatch = CTRL_ROTATE_RE.exec(p)
      if (method === 'POST' && rotMatch) {
        if (req.headers[HUMAN_REVEAL_HDR] !== '1') { sendJson(403, { error: '轮换入站令牌需要人工确认请求头' }); return true }
        const id = safeDecode(rotMatch[1]!)
        const issued = deps.inboundSignals.rotateChannelToken(id)
        appendAudit('inbound.channel_rotated', { channelId: id })
        sendJson(200, { ...issued, webhookPath: `/inbound/signals/${id}` }); return true
      }

      const chMatch = CTRL_CH_RE.exec(p)
      if (chMatch && method === 'PATCH') {
        const id = safeDecode(chMatch[1]!), body = asRecord(await readJson())
        if (body.name !== undefined && typeof body.name !== 'string') throw httpErr(400, 'name 必须为字符串')
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw httpErr(400, 'enabled 必须为布尔值')
        if (body.workItemId !== undefined && body.workItemId !== null && typeof body.workItemId !== 'string') throw httpErr(400, 'workItemId 必须为字符串或 null')
        if (body.dailyLimit !== undefined && typeof body.dailyLimit !== 'number') throw httpErr(400, 'dailyLimit 必须为数字')
        const channel = deps.inboundSignals.updateChannel(id, {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.workItemId !== undefined ? { workItemId: body.workItemId as string | null } : {}),
          ...(body.dailyLimit !== undefined ? { dailyLimit: body.dailyLimit } : {}),
        })
        appendAudit('inbound.channel_updated', { channelId: id, enabled: channel.enabled })
        sendJson(200, { channel }); return true
      }

      if (chMatch && method === 'DELETE') {
        const id = safeDecode(chMatch[1]!)
        if (!deps.inboundSignals.deleteChannel(id)) { sendJson(404, { error: `未找到入站通道: ${id}` }); return true }
        appendAudit('inbound.channel_deleted', { channelId: id })
        sendJson(200, { ok: true }); return true
      }

      if (method === 'POST' && p === '/api/inbound-signals/im-gateway/setup-mcp') {
        const body = asRecord(await readJson())
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw httpErr(400, 'enabled 必须为布尔值')
        const mcpUrl = normalizeGatewayUrl(body.url, deps.getBlockedLocalPorts(), '/mcp')
        const token = typeof body.bearerToken === 'string' ? body.bearerToken.trim() : ''
        const server = deps.mcp.upsertServer('im-gateway', {
          type: 'streamable-http', url: mcpUrl.toString(),
          ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
          description: '查询微信、QQ、Telegram 群聊高优告警信号、定时摘要、活跃群与历史消息检索',
          exposure: 'deferred', toolRisk: { trigger_digest_now: 'ask' }, enabled: body.enabled ?? true,
        })
        appendAudit('inbound.mcp_configured', { server: 'im-gateway', url: mcpUrl.toString(), enabled: server.enabled })
        sendJson(200, { ok: true, server }); return true
      }

      if (method === 'POST' && p === '/api/inbound-signals/im-gateway/probe') {
        const body = asRecord(await readJson())
        const base = normalizeGatewayUrl(body.url, deps.getBlockedLocalPorts(), '')
        const healthUrl = `${base.origin}/api/health`
        const token = typeof body.bearerToken === 'string' ? body.bearerToken.trim() : ''
        const t0 = Date.now()
        try {
          const r = await (deps.fetchImpl ?? fetch)(healthUrl, {
            method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(3000),
            ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
          })
          await r.body?.cancel().catch(() => undefined)
          sendJson(200, { ok: r.status >= 200 && r.status < 300, status: r.status, latencyMs: Date.now() - t0 })
        } catch (err) {
          const msg = scrubVaultAndRedact(err instanceof Error ? err.message : String(err), () => deps.host.vault.allValues())
          sendJson(200, { ok: false, latencyMs: Date.now() - t0, error: msg })
        }
        return true
      }

      sendJson(404, { error: `Not Found: ${method} ${p}` }); return true
    } catch (err) { sendCaught(sendJson, err); return true }
  }
}
