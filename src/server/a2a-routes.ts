import type { IncomingMessage } from 'node:http'
import type { PeerEnvoyRunner } from '../runtime/interconnect/envoy-runner.ts'
import type { PeerEnvoyStore } from '../runtime/interconnect/envoy-store.ts'
import {
  A2A_HARD_MAX_HOPS, A2A_MAX_MESSAGE_CHARS,
  type A2aTaskRecord, type AgentCard,
} from '../runtime/interconnect/types.ts'
import type { ExtraRouteHandler } from './http-server.ts'
import { parseBearerToken } from './mobile-net.ts'

export interface A2aRoutesOptions {
  readonly store: PeerEnvoyStore
  readonly runner: PeerEnvoyRunner
  readonly nodeId: string
  readonly nodeName?: string
  readonly getPublicBaseUrl?: () => string | undefined
}

const STRICT_NONNEG_INT_RE = /^(0|[1-9]\d*)$/
const A2A_ENVOY_PATH_RE = /^\/a2a\/([a-z][a-z0-9-]{0,47})$/

function toA2aTaskResponse(task: A2aTaskRecord): Record<string, unknown> {
  const msgText = task.status === 'failed'
    ? (task.error ?? 'failed')
    : task.status === 'input-required'
      ? '等待主人人工拍板确认'
      : task.status === 'cancelled'
        ? '任务已取消'
        : (task.result ?? '')
  return {
    id: task.id,
    ...(task.contextId ? { contextId: task.contextId } : {}),
    status: {
      state: task.status,
      timestamp: task.updatedAt,
      ...(msgText ? { message: { role: 'agent', parts: [{ type: 'text', text: msgText }] } } : {}),
    },
    ...(task.status === 'input-required' && task.rulingId ? { metadata: { rulingId: task.rulingId } } : {}),
  }
}

function parseHopAndTrace(
  req: IncomingMessage,
  maxHops: number,
  nodeId: string,
): { readonly ok: true; readonly hop: number; readonly trace: string[] } | { readonly ok: false; readonly error: string } {
  const rawHop = req.headers['x-dsh-a2a-hop']
  let hop = 0
  if (rawHop !== undefined) {
    const str = (Array.isArray(rawHop) ? rawHop[0] : rawHop)?.trim() ?? ''
    if (!STRICT_NONNEG_INT_RE.test(str)) return { ok: false, error: '非法 X-Dsh-A2A-Hop 头（必须为非负整数）' }
    hop = Number(str)
  }
  if (hop < 0 || hop > A2A_HARD_MAX_HOPS || hop >= maxHops) {
    return { ok: false, error: `A2A 跳数超限 (hop=${hop}, maxHops=${maxHops})` }
  }
  const rawTrace = req.headers['x-dsh-a2a-trace']
  const traceStr = (Array.isArray(rawTrace) ? rawTrace.join(',') : rawTrace) ?? ''
  const trace = traceStr.split(',').map(s => s.trim()).filter(Boolean)
  if (trace.includes(nodeId)) {
    return { ok: false, error: '检测到 A2A 环路 (X-Dsh-A2A-Trace 包含本节点)' }
  }
  return { ok: true, hop, trace }
}

function extractMessageText(params: Record<string, unknown>): string {
  const msg = params['message'] as { parts?: Array<{ type?: string; text?: string }> } | undefined
  if (Array.isArray(msg?.parts)) {
    return msg.parts
      .filter(p => p && typeof p.text === 'string' && (!p.type || p.type === 'text'))
      .map(p => p.text!)
      .join('\n')
      .trim()
  }
  return typeof params['text'] === 'string' ? params['text'].trim() : ''
}

function buildAgentCard(opts: A2aRoutesOptions): AgentCard {
  const cfg = opts.store.getConfig()
  const envoys = opts.store.listEnvoys()
  const base = (cfg.publicBaseUrl ?? opts.getPublicBaseUrl?.() ?? '').replace(/\/+$/, '')
  return {
    name: cfg.nodeDisplayName ?? opts.nodeName ?? 'DSH Agent',
    description: '受控 A2A 外交分身节点（仅开放白名单公开能力与异步人工确认）',
    url: base ? `${base}/a2a` : '/a2a',
    version: '1.0.0',
    protocolVersion: '0.2',
    capabilities: { streaming: false, pushNotifications: false },
    defaultEnvoyId: envoys[0]?.id ?? 'default',
    skills: envoys.map(e => ({ id: e.id, name: e.name, description: e.description })),
  }
}

export function createA2aRoutes(opts: A2aRoutesOptions): ExtraRouteHandler {
  return async (req, res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const p = url.pathname

    if (p === '/.well-known/agent-card.json') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('allow', 'GET, HEAD')
        sendJson(405, { error: 'Method Not Allowed' })
        return true
      }
      if (!opts.store.isEnabled()) {
        sendJson(404, { error: 'A2A interconnect is disabled' })
        return true
      }
      sendJson(200, buildAgentCard(opts))
      return true
    }

    const envoyMatch = p === '/a2a' ? null : A2A_ENVOY_PATH_RE.exec(p)
    if (p !== '/a2a' && !envoyMatch) return false

    if (method !== 'POST') {
      res.setHeader('allow', 'POST')
      sendJson(405, { error: 'Method Not Allowed' })
      return true
    }
    if (!opts.store.isEnabled()) {
      sendJson(403, { error: 'A2A interconnect is disabled' })
      return true
    }

    const token = parseBearerToken(req)
    const grant = opts.store.verifyBearerToken(token)
    if (!grant) {
      sendJson(401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } })
      return true
    }

    const targetEnvoyId = envoyMatch ? envoyMatch[1]! : grant.envoyId
    if (envoyMatch && grant.envoyId !== targetEnvoyId) {
      sendJson(403, { jsonrpc: '2.0', id: null, error: { code: -32003, message: 'Grant does not match envoy' } })
      return true
    }
    const envoy = opts.store.getEnvoy(targetEnvoyId)
    if (!envoy) {
      sendJson(404, { jsonrpc: '2.0', id: null, error: { code: -32004, message: 'Envoy not found' } })
      return true
    }

    const cfg = opts.store.getConfig()
    const ht = parseHopAndTrace(req, cfg.maxHops, opts.nodeId)
    if (!ht.ok) {
      sendJson(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: ht.error } })
      return true
    }

    let body: Record<string, unknown>
    try { body = await readJson<Record<string, unknown>>() } catch {
      sendJson(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } })
      return true
    }
    const rpcId = (body['id'] as string | number | null | undefined) ?? null
    if (body['jsonrpc'] !== '2.0' || typeof body['method'] !== 'string') {
      sendJson(400, { jsonrpc: '2.0', id: rpcId, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } })
      return true
    }
    const params = (body['params'] && typeof body['params'] === 'object' ? body['params'] : {}) as Record<string, unknown>

    if (body['method'] === 'message/send') {
      const text = extractMessageText(params)
      if (!text || text.length > A2A_MAX_MESSAGE_CHARS) {
        sendJson(400, { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: '消息正文为空或超出长度限制' } })
        return true
      }
      const quota = opts.store.reserveQuota(grant.id, Math.ceil(text.length / 4))
      if (!quota.ok) {
        sendJson(429, { jsonrpc: '2.0', id: rpcId, error: { code: -32029, message: quota.detail } })
        return true
      }
      const contextId = typeof params['contextId'] === 'string' ? params['contextId'].slice(0, 64) : undefined
      const waitMs = typeof params['waitMs'] === 'number' && Number.isFinite(params['waitMs'])
        ? Math.max(0, Math.min(cfg.defaultWaitMs, params['waitMs']))
        : cfg.defaultWaitMs
      const task = await opts.runner.submitMessage({
        grant: quota.grant, envoy, text, contextId, hop: ht.hop,
        trace: [...ht.trace, opts.nodeId], waitMs,
      })
      sendJson(200, { jsonrpc: '2.0', id: rpcId, result: toA2aTaskResponse(task) })
      return true
    }

    if (body['method'] === 'tasks/get') {
      const taskId = typeof params['id'] === 'string' ? params['id'] : ''
      const task = opts.store.getTaskForGrant(taskId, grant.id)
      if (!task) {
        sendJson(404, { jsonrpc: '2.0', id: rpcId, error: { code: -32004, message: 'Task not found' } })
        return true
      }
      sendJson(200, { jsonrpc: '2.0', id: rpcId, result: toA2aTaskResponse(task) })
      return true
    }

    if (body['method'] === 'tasks/cancel') {
      const taskId = typeof params['id'] === 'string' ? params['id'] : ''
      const task = opts.runner.cancelTask(taskId, grant.id)
      if (!task) {
        sendJson(404, { jsonrpc: '2.0', id: rpcId, error: { code: -32004, message: 'Task not found' } })
        return true
      }
      sendJson(200, { jsonrpc: '2.0', id: rpcId, result: toA2aTaskResponse(task) })
      return true
    }

    sendJson(400, { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Method not found: ${body['method']}` } })
    return true
  }
}
