/** 连接器回环代签共享原语：安全卡解析、Token 提取、跨分包滑动窗口脱敏与静态提示词。 */
import type { IncomingHttpHeaders, RequestOptions } from 'node:http'
import { Transform, type TransformCallback } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { redactValue } from '../../spine/redact.ts'
import { outboundHttpRequest, type LookupEntry } from '../outbound-http.ts'
import { mtlsHttpsFetch, type MtlsCredentials } from './mtls-fetch.ts'
import {
  CONNECTOR_PRESETS, deriveConnectorFromUrl, normalizeBaseUrl,
  type ConnectorAuthKind, type ConnectorHttpMethod, type ConnectorKind, type ConnectorPresetId,
} from './presets.ts'
import { scrubSecretsFromText } from './vault.ts'

const VALID_PRESETS = new Set<ConnectorPresetId>(['github', 'gitee', 'zentao', 'cloudflare', 'vercel', 'relay', 'custom'])
const VALID_AUTH = new Set<ConnectorAuthKind>(['bearer', 'header', 'query', 'basic', 'key_secret_headers'])
const STRIP_RESP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'upgrade', 'set-cookie'])

export interface ConnectorPromptInput {
  readonly kind?: string; readonly preset?: string; readonly connectorId?: string; readonly name?: string
  readonly baseUrl?: string; readonly authKind?: string; readonly reason?: string; readonly readOnly?: boolean
  readonly sshHost?: string; readonly sshPort?: number; readonly sshUser?: string; readonly sshAuthType?: string
  readonly envVarName?: string; readonly tokenFormat?: string; readonly serviceHint?: string
}

export function toSlug(raw: string, fallback = 'card'): string {
  let s = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!/^[a-z]/.test(s)) s = `svc-${s || fallback}`
  return (s.length < 2 ? `${s}-01` : s).slice(0, 32)
}

export function resolvePromptCard(p: ConnectorPromptInput): { error?: string; card?: Record<string, unknown> } {
  const kind = (p.kind ?? 'http') as ConnectorKind
  if (kind !== 'http' && kind !== 'ssh' && kind !== 'token' && kind !== 'tls') return { error: 'kind 仅支持 http / ssh / token / tls' }
  const reason = p.reason?.trim()
  const readOnly = p.readOnly ?? false
  const serviceHint = p.serviceHint?.trim().slice(0, 120) || undefined
  if (p.authKind && !VALID_AUTH.has(p.authKind as ConnectorAuthKind)) return { error: 'authKind 非法' }

  if (kind === 'ssh') {
    const sshHost = p.sshHost?.trim() ?? '', sshUser = p.sshUser?.trim() || 'root', sshPort = p.sshPort ?? 22
    if (!/^[a-zA-Z0-9._:-]{1,253}$/.test(sshHost) || sshHost.startsWith('-')) return { error: 'SSH 安全卡必须提供合法的 sshHost' }
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(sshUser) || sshUser.startsWith('-')) return { error: 'sshUser 非法' }
    if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) return { error: 'sshPort 须为 1–65535 整数' }
    const sshAuthType = p.sshAuthType === 'password' ? 'password' : 'private_key'
    const id = p.connectorId?.trim() || toSlug(`ssh-${sshHost}`)
    return {
      card: {
        id, name: p.name?.trim() || `SSH · ${sshUser}@${sshHost}`, kind, preset: 'custom', baseUrl: `ssh://${sshUser}@${sshHost}:${sshPort}`,
        authKind: 'none', readOnly, allowPrivateHost: false, sshHost, sshPort, sshUser, sshAuthType,
        ...(serviceHint ? { serviceHint } : {}), ...(reason ? { reason } : {}),
        tokenHint: sshAuthType === 'password' ? '填入 SSH 登录密码（仅本地 AES-256-GCM 加密）' : '粘贴 SSH 私钥（PEM / OpenSSH，仅本地 AES-256-GCM 加密）',
      },
    }
  }
  if (kind === 'token') {
    const envVarName = p.envVarName?.trim() || undefined
    if (envVarName && !/^[A-Z_][A-Z0-9_]{1,63}$/.test(envVarName)) return { error: '环境变量名须为大写字母/数字/下划线' }
    const id = p.connectorId?.trim() || toSlug(envVarName || serviceHint || 'token-card')
    let baseUrl = `vault://token/${id}`
    if (p.baseUrl?.trim()) { try { baseUrl = normalizeBaseUrl(p.baseUrl) } catch (e) { return { error: e instanceof Error ? e.message : String(e) } } }
    const tokenFormat = p.tokenFormat === 'json' ? 'json' : 'token'
    return {
      card: {
        id, name: p.name?.trim() || serviceHint || envVarName || id, kind, preset: 'custom', baseUrl,
        authKind: (p.authKind as ConnectorAuthKind | undefined) ?? 'bearer', readOnly, allowPrivateHost: false,
        ...(envVarName ? { envVarName } : {}), tokenFormat, ...(serviceHint ? { serviceHint } : {}), ...(reason ? { reason } : {}),
        tokenHint: tokenFormat === 'json' ? '粘贴 JSON 格式凭据（本地 AES-256-GCM 加密）' : '填入 Token / API Key（本地 AES-256-GCM 加密）',
      },
    }
  }
  if (kind === 'tls') {
    const id = p.connectorId?.trim() || toSlug(serviceHint || 'tls-cert')
    return {
      card: {
        id, name: p.name?.trim() || serviceHint || 'TLS 客户端证书', kind, preset: 'custom', baseUrl: `vault://tls/${id}`,
        authKind: 'none', readOnly, allowPrivateHost: false, ...(serviceHint ? { serviceHint } : {}), ...(reason ? { reason } : {}),
        tokenHint: '分别填入 PEM 私钥与 X.509 证书（本地 AES-256-GCM 加密）',
      },
    }
  }
  if (p.preset && !VALID_PRESETS.has(p.preset as ConnectorPresetId)) return { error: `不支持的 preset: ${p.preset}` }
  const derived = p.baseUrl ? deriveConnectorFromUrl(p.baseUrl) : undefined
  const lockedId: ConnectorPresetId | undefined = (p.preset && p.preset !== 'custom') ? (p.preset as ConnectorPresetId) : (derived && derived.preset !== 'custom' ? derived.preset : undefined)
  const presetObj = CONNECTOR_PRESETS.find(item => item.id === (lockedId ?? 'custom'))!
  if (!lockedId && !derived) return { error: '自定义连接器必须提供合法的 http/https baseUrl（严禁内嵌账号密码）' }
  const preset: ConnectorPresetId = lockedId ? presetObj.id : 'custom'
  const baseUrl = lockedId ? (presetObj.baseUrl || derived?.baseUrl || '') : derived!.baseUrl
  if (!baseUrl) return { error: `${presetObj.name} 必须提供有效的部署 Base URL` }
  const defaultId = (lockedId && presetObj.baseUrl) ? presetObj.id : derived!.id
  const defaultName = (lockedId && presetObj.baseUrl) ? presetObj.name : derived!.name
  return {
    card: {
      id: p.connectorId?.trim() || defaultId, name: p.name?.trim() || defaultName, kind: 'http', preset, baseUrl,
      authKind: (p.authKind as ConnectorAuthKind | undefined) ?? (lockedId ? presetObj.authKind : derived!.authKind),
      readOnly, allowPrivateHost: derived ? derived.allowPrivateHost : false,
      ...(serviceHint ? { serviceHint } : {}), ...(reason ? { reason } : {}),
      tokenHint: presetObj.tokenHint, ...(presetObj.permissionsHint ? { permissionsHint: presetObj.permissionsHint } : {}),
    },
  }
}

export function extractProxyToken(headers: IncomingHttpHeaders): string {
  const first = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? '') : (v ?? '')).trim()
  const custom = first(headers['x-dsh-proxy-token'])
  if (custom) return custom
  const auth = first(headers.authorization)
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim()
  return first(headers['x-api-key']) || first(headers['x-goog-api-key'])
}

export function isTextualContentType(ct: string | undefined, status: number): boolean {
  const base = (ct ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (!base) return status >= 400
  return base.startsWith('text/') || base === 'application/json' || base === 'application/xml'
    || base === 'application/javascript' || base === 'application/x-javascript'
    || base.endsWith('+json') || base.endsWith('+xml') || base === 'application/x-www-form-urlencoded'
}

export function collectConnectorSecrets(authKind: ConnectorAuthKind, secret?: string, key?: string, mtlsKey?: string): string[] {
  const out: string[] = []
  if (secret?.trim()) out.push(secret.trim())
  if (key?.trim()) out.push(key.trim())
  if (authKind === 'basic' && key?.trim() && secret?.trim()) {
    const pair = `${key.trim()}:${secret.trim()}`
    out.push(pair, Buffer.from(pair, 'utf8').toString('base64'))
  }
  if (mtlsKey?.trim()) out.push(mtlsKey.trim())
  return out
}

export function createSecretScrubStream(secrets: readonly string[]): Transform {
  const variants = new Set<string>()
  for (const raw of secrets) {
    const s = raw.trim()
    if (s.length < 6) continue
    for (const v of [s, encodeURIComponent(s), Buffer.from(s, 'utf8').toString('base64')]) {
      if (v.length >= 6) variants.add(v)
    }
  }
  const sorted = [...variants].sort((a, b) => b.length - a.length)
  const holdChars = sorted.length > 0 ? Math.min(4096, Math.max(0, sorted[0]!.length - 1)) : 0
  const scrubExact = (text: string): string => {
    let out = text
    for (const v of sorted) if (out.includes(v)) out = out.split(v).join('[REDACTED_SECRET]')
    return out
  }
  const decoder = new StringDecoder('utf8')
  let carry = ''
  return new Transform({
    transform(chunk: Buffer | string, _enc: BufferEncoding, cb: TransformCallback) {
      carry = scrubExact(carry + (typeof chunk === 'string' ? chunk : decoder.write(chunk)))
      if (carry.length > holdChars) {
        const cut = carry.length - holdChars
        const emitPart = carry.slice(0, cut)
        carry = carry.slice(cut)
        this.push(Buffer.from(String(redactValue(emitPart).value), 'utf8'))
      }
      cb()
    },
    flush(cb: TransformCallback) {
      carry = scrubExact(carry + decoder.end())
      if (carry) this.push(Buffer.from(String(redactValue(carry).value), 'utf8'))
      cb()
    },
  })
}

export function filterAndScrubProxyRespHeaders(headers: Headers, secrets: readonly string[], streamingText: boolean): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    const low = key.toLowerCase()
    if (STRIP_RESP_HEADERS.has(low)) return
    if (streamingText && (low === 'content-length' || low === 'content-encoding')) return
    out[key] = scrubSecretsFromText(value, secrets)
  })
  return out
}

export function buildConnectorProxyHint(): string {
  return [
    '已挂载本机零明文凭据代签网关（`$DSH_CONNECTOR_PROXY` + `$DSH_CONNECTOR_TOKEN`）：',
    '- 查看已连接安全卡目录：`curl -sH "Authorization: Bearer $DSH_CONNECTOR_TOKEN" "$DSH_CONNECTOR_PROXY/c"`；',
    '- 调用已存网站/中转站 API：直接用 `curl`、Python 或 SDK 指向 `"$DSH_CONNECTOR_PROXY/c/<id>/<path>"` 并带 `Authorization: Bearer $DSH_CONNECTOR_TOKEN`（宿主自动代签真密钥并脱敏回包）；',
    '- 缺少 API Key 或中转站时，严禁让老板在聊天框发明文，调 `POST "$DSH_CONNECTOR_PROXY/c-prompt"`（JSON：`{ kind, preset, name, baseUrl, authKind, reason }`）在工位内弹出加密安全卡。',
  ].join('\n')
}

export interface ConnectorProxyIssuer {
  getOrigin(): string | undefined
  issueToken(scope: { readonly threadId?: string; readonly taskId?: string; readonly workspaceId?: string; readonly readOnlyOnly?: boolean }): string
  revokeToken(token: string): boolean
}

export interface ConnectorProxyLease {
  readonly origin: string
  readonly token: string
  readonly env: Readonly<Record<string, string>>
  readonly hint: string
  readonly revoke: () => void
}

export interface DispatchPreparedHttpTarget {
  readonly cfg: { readonly allowPrivateHost: boolean }
  readonly method: ConnectorHttpMethod
  readonly url: URL
  readonly headers: Record<string, string>
  readonly mtls?: MtlsCredentials
  readonly addrs?: readonly LookupEntry[]
  readonly pinnedLookup?: RequestOptions['lookup']
  readonly validateRemoteIp?: (ip: string) => void
}

export function dispatchPreparedHttp(
  prep: DispatchPreparedHttpTarget,
  opts: { readonly body?: string | Buffer; readonly signal: AbortSignal; readonly fetchImpl?: typeof fetch },
): Promise<Response> {
  if (opts.fetchImpl) {
    return opts.fetchImpl(prep.url.toString(), {
      method: prep.method, headers: prep.headers,
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      redirect: 'manual', signal: opts.signal, ...(prep.mtls ? { mtls: prep.mtls } : {}),
    } as RequestInit)
  }
  if (prep.mtls) {
    return mtlsHttpsFetch(prep.url, {
      method: prep.method, headers: prep.headers, ...(opts.body !== undefined ? { body: opts.body } : {}),
      signal: opts.signal, mtls: prep.mtls, allowPrivateHost: prep.cfg.allowPrivateHost,
      ...(prep.addrs ? { addrs: prep.addrs } : {}), ...(prep.pinnedLookup ? { lookup: prep.pinnedLookup } : {}),
      ...(prep.validateRemoteIp ? { validateRemoteIp: prep.validateRemoteIp } : {}),
    })
  }
  return outboundHttpRequest(prep.url, {
    method: prep.method, headers: prep.headers, ...(opts.body !== undefined ? { body: opts.body } : {}),
    signal: opts.signal, ...(prep.addrs ? { addrs: prep.addrs } : {}),
    ...(prep.pinnedLookup ? { lookup: prep.pinnedLookup } : {}),
    ...(prep.validateRemoteIp ? { validateIp: prep.validateRemoteIp } : {}),
  })
}

export function mergeEnvWithProxyLease(
  baseEnv: Record<string, string> | undefined,
  lease: ConnectorProxyLease | undefined,
): Record<string, string> | undefined {
  if (!baseEnv && !lease) return undefined
  return { ...(baseEnv ?? {}), ...(lease ? lease.env : {}) }
}

export function acquireConnectorProxyLease(
  proxy: ConnectorProxyIssuer | undefined,
  scope: { readonly threadId?: string; readonly taskId?: string; readonly workspaceId?: string; readonly readOnlyOnly?: boolean },
): ConnectorProxyLease | undefined {
  const origin = proxy?.getOrigin()
  if (!proxy || !origin) return undefined
  const token = proxy.issueToken(scope)
  return {
    origin,
    token,
    env: { DSH_CONNECTOR_PROXY: origin, DSH_CONNECTOR_TOKEN: token },
    hint: buildConnectorProxyHint(),
    revoke: () => { proxy.revokeToken(token) },
  }
}
