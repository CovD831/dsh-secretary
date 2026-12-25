import { randomBytes, randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { redactValue } from '../../spine/redact.ts'
import { ConnectorVault, scrubSecretsFromText } from '../connectors/vault.ts'
import {
  assertSafePublicUrl, createPinnedLookup, isBlockedIp, readStreamWithCap,
  type LookupEntry, type LookupFn,
} from '../web-ssrf.ts'
import { A2A_DEFAULT_MAX_HOPS, A2A_HARD_MAX_HOPS, type AgentCard, type OutboundPeerRef } from './types.ts'

const MAX_RESPONSE_BYTES = 256 * 1024
const MAX_REDIRECTS = 3
const DEFAULT_TIMEOUT_MS = 10_000

const defaultLookup: LookupFn = async hostname => dnsLookup(hostname, { all: true })

export function wrapUntrustedPeerReply(text: string): string {
  const nonce = randomBytes(8).toString('hex')
  const safe = text.replace(/<(\/?untrusted_peer_agent_reply\b)/gi, '&lt;$1')
  return `<untrusted_peer_agent_reply nonce="${nonce}">\n${safe}\n</untrusted_peer_agent_reply nonce="${nonce}">`
}

export interface PeerUrlCheckOptions {
  readonly allowPrivateHost?: boolean
  readonly selfPort?: number
  readonly lookupFn?: LookupFn
}

function isLoopbackOrUnspecifiedHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '').split('%')[0] ?? ''
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::' || host === '::1') return true
  if (/^(?:127|0)\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (host.startsWith('::ffff:')) {
    const rest = host.slice(7)
    if (/^(?:127|0)\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(rest)) return true
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest)
    if (hex) {
      const hi = Number.parseInt(hex[1]!, 16)
      if ((hi >> 8) === 127 || (hi === 0 && Number.parseInt(hex[2]!, 16) === 0)) return true
    }
  }
  if (isIP(host) === 6) {
    try {
      const norm = new URL(`http://[${host}]/`).hostname.replace(/^\[|\]$/g, '')
      if (norm !== host) return isLoopbackOrUnspecifiedHost(norm)
    } catch { return false }
  }
  return false
}

function isSelfLoopbackTarget(url: URL, selfPort?: number): boolean {
  if (!selfPort || selfPort <= 0) return false
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80)
  return port === selfPort && isLoopbackOrUnspecifiedHost(url.hostname)
}

export async function assertSafePeerUrl(
  rawUrl: string,
  opts: PeerUrlCheckOptions = {},
): Promise<{ readonly url: URL; readonly addrs?: readonly LookupEntry[] }> {
  let url: URL
  try { url = new URL(rawUrl) } catch { throw new Error(`非法 Peer URL: ${rawUrl}`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`禁止非 HTTP(S) 协议: ${url.protocol}`)
  if (url.username || url.password) throw new Error('禁止 URL 内嵌凭据')
  if (isSelfLoopbackTarget(url, opts.selfPort)) throw new Error(`禁止访问本机自身监听端口 (${opts.selfPort})`)
  if (opts.allowPrivateHost) return { url }
  const lookupFn = opts.lookupFn ?? defaultLookup
  const safeUrl = await assertSafePublicUrl(rawUrl, lookupFn)
  const host = safeUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  const ipKind = isIP(host)
  const addrs = ipKind !== 0 ? [{ address: host, family: ipKind }] : await lookupFn(host)
  if (!addrs.length) throw new Error(`DNS 无解析结果: ${host}`)
  for (const a of addrs) {
    if (isBlockedIp(a.address) && !(a.address.startsWith('198.18.') || a.address.startsWith('198.19.'))) {
      throw new Error(`SSRF 拦截目标 IP ${a.address} (${host})`)
    }
  }
  return { url: safeUrl, addrs }
}

function sendPinnedRequest(
  url: URL,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  signal: AbortSignal,
  addrs?: readonly LookupEntry[],
  body?: string,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:'
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const finalHeaders: Record<string, string> = { ...headers }
    if (body !== undefined) finalHeaders['content-length'] = String(Buffer.byteLength(body, 'utf8'))
    const reqOpts: RequestOptions = {
      protocol: url.protocol,
      hostname: host,
      port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      headers: finalHeaders,
      signal,
      ...(addrs ? { lookup: createPinnedLookup(addrs) as unknown as RequestOptions['lookup'] } : {}),
    }
    const req = (isHttps ? httpsRequest : httpRequest)({
      ...reqOpts,
      ...(isHttps && isIP(host) === 0 ? { servername: host } : {}),
    }, res => {
      const status = res.statusCode ?? 0
      const resHeaders = new Headers()
      for (const [k, v] of Object.entries(res.headers)) {
        for (const item of (Array.isArray(v) ? v : v !== undefined ? [v] : [])) resHeaders.append(k, item)
      }
      if (status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400 && resHeaders.has('location'))) {
        res.destroy(); resolve(new Response(null, { status, headers: resHeaders })); return
      }
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers: resHeaders }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function fetchWithPeerGuard(
  rawUrl: string,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  opts: PeerUrlCheckOptions & { readonly timeoutMs?: number; readonly body?: string },
): Promise<{ readonly url: string; readonly status: number; readonly body: string }> {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const reqHeaders = { ...headers }
  for (let hop = 0, cur = rawUrl; ; hop += 1) {
    const { url, addrs } = await assertSafePeerUrl(cur, opts)
    const res = await sendPinnedRequest(url, method, reqHeaders, signal, addrs, opts.body)
    const loc = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel().catch(() => undefined)
      if (hop >= MAX_REDIRECTS) throw new Error(`重定向超过上限 (${MAX_REDIRECTS})`)
      const next = new URL(loc, url)
      if (next.origin !== url.origin) {
        for (const k of Object.keys(reqHeaders)) {
          if (/^(?:authorization|cookie|proxy-authorization)$/i.test(k)) delete reqHeaders[k]
        }
      }
      cur = next.toString()
      continue
    }
    const { body } = await readStreamWithCap(res, MAX_RESPONSE_BYTES)
    return { url: url.toString(), status: res.status, body }
  }
}

export async function peerDiscover(
  cardUrl: string,
  opts: PeerUrlCheckOptions & { readonly timeoutMs?: number; readonly vault?: ConnectorVault } = {},
): Promise<AgentCard> {
  const secrets = opts.vault?.allValues() ?? []
  try {
    const res = await fetchWithPeerGuard(cardUrl, 'GET', { accept: 'application/json' }, opts)
    if (res.status < 200 || res.status >= 300) throw new Error(`获取 AgentCard 失败 (HTTP ${res.status})`)
    const raw = JSON.parse(res.body) as Record<string, unknown>
    const rawCardUrl = typeof raw['url'] === 'string' ? raw['url'].trim() : ''
    if (!rawCardUrl) throw new Error('AgentCard 缺少 url 字段')
    const basePrefix = res.url.replace(/\/\.well-known\/agent-card\.json(?:\?.*)?$/, '')
    const urlStr = /^https?:\/\//i.test(rawCardUrl)
      ? rawCardUrl
      : rawCardUrl.startsWith('/')
        ? `${basePrefix}${rawCardUrl}`
        : new URL(rawCardUrl, res.url).toString()
    await assertSafePeerUrl(urlStr, opts)
    const scrub = (s: unknown, max: number) => scrubSecretsFromText(String(redactValue(String(s ?? '')).value), secrets).slice(0, max)
    const skills = Array.isArray(raw['skills'])
      ? raw['skills'].slice(0, 20).map(s => {
        const o = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>
        return { id: scrub(o['id'], 48), name: scrub(o['name'], 64), description: scrub(o['description'], 200) }
      })
      : []
    return {
      name: scrub(raw['name'] || '外部节点', 64),
      description: scrub(raw['description'], 300),
      url: urlStr,
      version: scrub(raw['version'] || '1.0', 24),
      protocolVersion: '0.2',
      capabilities: { streaming: false, pushNotifications: false },
      defaultEnvoyId: scrub(raw['defaultEnvoyId'] || 'default', 48),
      skills,
    }
  } catch (err) {
    throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets))
  }
}

export interface PeerCallInput {
  readonly peer: OutboundPeerRef
  readonly method: 'message/send' | 'tasks/get' | 'tasks/cancel'
  readonly text?: string
  readonly taskId?: string
  readonly contextId?: string
  readonly currentHop?: number
  readonly currentTrace?: readonly string[]
  readonly selfNodeId: string
  readonly selfPort?: number
  readonly maxHops?: number
  readonly timeoutMs?: number
  readonly lookupFn?: LookupFn
  readonly vault: ConnectorVault
}

export interface PeerCallResult {
  readonly ok: boolean
  readonly status: number
  readonly taskId?: string
  readonly taskStatus?: string
  readonly wrappedReply?: string
  readonly rawResult?: Record<string, unknown>
  readonly error?: string
}

export async function peerCall(input: PeerCallInput): Promise<PeerCallResult> {
  const secrets = input.vault.allValues()
  const maxHops = Math.min(A2A_HARD_MAX_HOPS, input.maxHops ?? A2A_DEFAULT_MAX_HOPS)
  const nextHop = (input.currentHop ?? -1) + 1
  if (!Number.isInteger(nextHop) || nextHop < 0 || nextHop >= maxHops) {
    return { ok: false, status: 400, error: `A2A 跳数超限或非法 (nextHop=${nextHop}, maxHops=${maxHops})` }
  }
  const traceList = [...(input.currentTrace ?? [])].filter(Boolean)
  if (traceList.includes(input.selfNodeId)) {
    return { ok: false, status: 400, error: `检测到 A2A 环路: ${input.selfNodeId}` }
  }
  const nextTrace = [...traceList, input.selfNodeId].join(',')
  const bearer = input.vault.get(input.peer.secretRefId)
  if (!bearer) return { ok: false, status: 401, error: `凭据库未找到出站密钥引用: ${input.peer.secretRefId}` }

  const rpcId = randomUUID().slice(0, 12)
  const params = input.method === 'message/send'
    ? {
      message: { role: 'user', parts: [{ type: 'text', text: input.text ?? '' }] },
      ...(input.contextId ? { contextId: input.contextId } : {}),
    }
    : { id: input.taskId ?? '' }
  const payload = JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: input.method, params })
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${bearer}`,
    'x-dsh-a2a-hop': String(nextHop),
    'x-dsh-a2a-trace': nextTrace,
  }
  try {
    const res = await fetchWithPeerGuard(input.peer.envoyUrl, 'POST', headers, {
      allowPrivateHost: input.peer.allowPrivateHost,
      selfPort: input.selfPort,
      lookupFn: input.lookupFn,
      timeoutMs: input.timeoutMs ?? 20_000,
      body: payload,
    })
    const safeBody = scrubSecretsFromText(res.body, secrets)
    let parsed: Record<string, unknown> = {}
    try { parsed = JSON.parse(safeBody) as Record<string, unknown> } catch { /* non-json */ }
    if (res.status < 200 || res.status >= 300 || parsed['error']) {
      const errObj = parsed['error'] as { message?: string } | undefined
      return { ok: false, status: res.status, error: scrubSecretsFromText(errObj?.message ?? (safeBody.slice(0, 240) || `HTTP ${res.status}`), secrets) }
    }
    const result = (parsed['result'] && typeof parsed['result'] === 'object' ? parsed['result'] : {}) as Record<string, unknown>
    const statusObj = (result['status'] && typeof result['status'] === 'object' ? result['status'] : {}) as Record<string, unknown>
    const replyText = extractA2aReplyText(result)
    return {
      ok: true,
      status: res.status,
      ...(typeof result['id'] === 'string' ? { taskId: result['id'] } : {}),
      ...(typeof statusObj['state'] === 'string' ? { taskStatus: statusObj['state'] } : {}),
      ...(replyText ? { wrappedReply: wrapUntrustedPeerReply(scrubSecretsFromText(replyText, secrets)) } : {}),
      rawResult: redactValue(result).value as Record<string, unknown>,
    }
  } catch (err) {
    return { ok: false, status: 502, error: scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets) }
  }
}

function extractA2aReplyText(result: Record<string, unknown>): string {
  const statusObj = (result['status'] && typeof result['status'] === 'object' ? result['status'] : undefined) as Record<string, unknown> | undefined
  const msg = (statusObj?.['message'] && typeof statusObj['message'] === 'object' ? statusObj['message'] : undefined) as Record<string, unknown> | undefined
  const parts = Array.isArray(msg?.['parts']) ? msg['parts'] : []
  const texts = parts
    .filter((p): p is { text: string } => Boolean(p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'))
    .map(p => p.text)
  if (texts.length) return texts.join('\n')
  return typeof result['output'] === 'string' ? result['output'] : ''
}
