/** 连接器预设目录与公开/内部 DTO 契约（覆盖 GitHub、Cloudflare、Vercel 与自定义 Token 服务器）。 */

import { isIP } from 'node:net'
import { isBlockedIp } from '../web-ssrf.ts'

export type ConnectorKind = 'http' | 'ssh' | 'token' | 'tls'
export type ConnectorAuthKind = 'bearer' | 'header' | 'query' | 'basic' | 'key_secret_headers' | 'none'
export type ConnectorPresetId = 'github' | 'gitee' | 'zentao' | 'cloudflare' | 'vercel' | 'relay' | 'custom'
export type ConnectorHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface ConnectorRefTarget {
  readonly kind: 'connector' | 'mcp'
  readonly id: string
  readonly name: string
}

export interface ConnectorPreset {
  readonly id: ConnectorPresetId
  readonly name: string
  readonly description: string
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly authKeyHeaderName?: string
  readonly authSecretHeaderName?: string
  readonly authQueryParam?: string
  readonly defaultHeaders?: Readonly<Record<string, string>>
  readonly probePath: string
  readonly tokenHint: string
  readonly permissionsHint?: string
}

export interface StoredConnectorConfig {
  readonly id: string
  readonly name: string
  readonly kind?: ConnectorKind
  readonly preset: ConnectorPresetId
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly authKeyHeaderName?: string
  readonly authSecretHeaderName?: string
  readonly authQueryParam?: string
  readonly defaultHeaders?: Readonly<Record<string, string>>
  readonly probePath?: string
  readonly sshHost?: string
  readonly sshPort?: number
  readonly sshUser?: string
  readonly sshAuthType?: 'private_key' | 'password'
  readonly sshProxyJump?: string
  readonly envVarName?: string
  readonly tokenFormat?: 'token' | 'json'
  readonly serviceHint?: string
  readonly secretRefId?: string
  readonly tlsRefId?: string
  readonly allowPrivateHost: boolean
  readonly readOnly: boolean
  readonly enabled: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PublicConnectorView extends StoredConnectorConfig {
  readonly kind: ConnectorKind
  readonly secretConfigured: boolean
  readonly secretMasked?: string
  readonly secondaryConfigured?: boolean
  readonly secondaryMasked?: string
  readonly caConfigured?: boolean
  readonly caMasked?: string
  readonly referencedBy?: readonly ConnectorRefTarget[]
}

export interface UpsertConnectorInput {
  readonly id: string
  readonly name?: string
  readonly kind?: ConnectorKind
  readonly preset?: ConnectorPresetId
  readonly baseUrl?: string
  readonly authKind?: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly authKeyHeaderName?: string
  readonly authSecretHeaderName?: string
  readonly authQueryParam?: string
  readonly defaultHeaders?: Readonly<Record<string, string>>
  readonly probePath?: string
  readonly sshHost?: string
  readonly sshPort?: number
  readonly sshUser?: string
  readonly sshAuthType?: 'private_key' | 'password'
  readonly sshProxyJump?: string
  readonly envVarName?: string
  readonly tokenFormat?: 'token' | 'json'
  readonly serviceHint?: string
  readonly secretRefId?: string
  readonly clearSecretRef?: boolean
  readonly tlsRefId?: string
  readonly clearTlsRef?: boolean
  readonly allowPrivateHost?: boolean
  readonly readOnly?: boolean
  readonly enabled?: boolean
  readonly secret?: string
  readonly clearSecret?: boolean
  readonly secondarySecret?: string
  readonly clearSecondarySecret?: boolean
  readonly caSecret?: string
  readonly clearCaSecret?: boolean
}

export interface ConnectorCallInput {
  readonly connectorId: string
  readonly method: ConnectorHttpMethod
  readonly path: string
  readonly query?: Readonly<Record<string, string | number | boolean>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: unknown
  readonly reason?: string
}

export interface ConnectorCallResult {
  readonly ok: boolean
  readonly connectorId: string
  readonly method: ConnectorHttpMethod
  readonly path: string
  readonly status?: number
  readonly contentType?: string
  readonly latencyMs: number
  readonly body: string
  readonly wrapped: string
  readonly error?: string
}

export const CONNECTOR_PRESETS: readonly ConnectorPreset[] = [
  { id: 'github', name: 'GitHub API', description: '查仓、PR、Issue、Actions 与仓库管理（Personal Access Token）', baseUrl: 'https://api.github.com', authKind: 'bearer', defaultHeaders: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'dsh-secretary' }, probePath: '/user', tokenHint: '填入 GitHub Fine-grained PAT 或 ghp_ Token', permissionsHint: 'Fine-grained PAT 只读勾选：Issues / Pull requests / Actions / Commit statuses' },
  { id: 'gitee', name: 'Gitee API', description: '码云仓库、PR 评论、Issue 与测试状态查询（私人令牌）', baseUrl: 'https://gitee.com/api/v5', authKind: 'bearer', probePath: '/user', tokenHint: '填入 Gitee 私人令牌（Personal Access Token）', permissionsHint: '只读拉单勾选 user_info / projects / pull_requests / issues' },
  { id: 'zentao', name: '禅道 API v1', description: '禅道需求/任务/缺陷拉单与进度回写（REST API v1 Token 头）', baseUrl: '', authKind: 'header', authHeaderName: 'Token', probePath: '/user', tokenHint: '填入禅道 API v1 Token（放入 Token 请求头；Base URL 填 https://<host>/api.php/v1）', permissionsHint: '建议使用最小权限协同账号，严禁自动合主干或关单' },
  { id: 'cloudflare', name: 'Cloudflare API', description: 'DNS 记录、Zones、Workers、缓存与隧道管理（API Token）', baseUrl: 'https://api.cloudflare.com/client/v4', authKind: 'bearer', probePath: '/user/tokens/verify', tokenHint: '填入 Cloudflare API Token（Bearer）', permissionsHint: '只读排查建议：Zone / DNS / Workers Scripts Read' },
  { id: 'vercel', name: 'Vercel API', description: '项目部署状态、域名与环境变量只读排查（Access Token）', baseUrl: 'https://api.vercel.com', authKind: 'bearer', probePath: '/v2/user', tokenHint: '填入 Vercel Account / Team Token', permissionsHint: '建议选择对应 Team 作用域（只读/部署状态查看）' },
  { id: 'relay', name: 'AI 模型 / API 中转站', description: 'OpenAI / Anthropic 兼容中转站（生图、语音、Embedding 或多模型 REST API）', baseUrl: '', authKind: 'bearer', probePath: '/v1/models', tokenHint: '填入中转站 API Key（本地 AES-256-GCM 加密，工位仅拿到本机代签地址）' },
  { id: 'custom', name: '自定义服务器 / REST API', description: '任意带 Bearer / Header / Query Token 的云面板、自建服务器或业务 API', baseUrl: '', authKind: 'bearer', probePath: '/', tokenHint: '填入该服务的 API Token / Key' },
]

const KNOWN_PRESET_HOSTS: Readonly<Record<string, Exclude<ConnectorPresetId, 'custom'>>> = {
  'api.github.com': 'github', 'github.com': 'github',
  'gitee.com': 'gitee', 'api.gitee.com': 'gitee',
  'api.cloudflare.com': 'cloudflare', 'cloudflare.com': 'cloudflare',
  'api.vercel.com': 'vercel', 'vercel.com': 'vercel',
}

export interface DerivedConnectorInfo {
  readonly preset: ConnectorPresetId
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly allowPrivateHost: boolean
  readonly authKind: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly probePath: string
}

export function deriveConnectorFromUrl(rawUrl: string): DerivedConnectorInfo | undefined {
  let u: URL
  try { u = new URL(rawUrl.trim()) } catch { return undefined }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return undefined
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) return undefined
  const knownId = KNOWN_PRESET_HOSTS[host]
  if (knownId) {
    const p = CONNECTOR_PRESETS.find(item => item.id === knownId)!
    return { preset: p.id, id: p.id, name: p.name, baseUrl: p.baseUrl, allowPrivateHost: false, authKind: p.authKind, probePath: p.probePath }
  }
  const allowPrivateHost = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || (isIP(host) !== 0 && isBlockedIp(host))
  if (host.includes('zentao') || u.pathname.toLowerCase().includes('/api.php/v1')) {
    const trimmedPath = u.pathname.replace(/\/+$/, '')
    const basePath = trimmedPath.toLowerCase().includes('/api.php/v1') ? trimmedPath : `${trimmedPath}/api.php/v1`
    return { preset: 'zentao', id: 'zentao', name: '禅道 API v1', baseUrl: `${u.origin}${basePath}`, allowPrivateHost, authKind: 'header', authHeaderName: 'Token', probePath: '/user' }
  }
  let slug = host.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!/^[a-z]/.test(slug)) slug = `svc-${slug || 'api'}`
  if (slug.length < 2) slug = `${slug}-svc`
  return { preset: 'custom', id: slug.slice(0, 32), name: host, baseUrl: `${u.origin}${u.pathname.replace(/\/+$/, '')}`, allowPrivateHost, authKind: 'bearer', probePath: '/' }
}

const REF_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
export function normalizeBaseUrl(raw: string): string {
  let u: URL
  try { u = new URL(raw.trim()) } catch { throw httpErr(400, `无效的 Base URL: ${raw}`) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw httpErr(400, 'Base URL 仅支持 http/https')
  if (u.username || u.password) throw httpErr(400, 'Base URL 严禁内嵌账号密码')
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
}

function resolveRefField(label: string, selfId: string, clear: boolean | undefined, next: string | undefined, prev: string | undefined): string | undefined {
  if (clear || next === '') return undefined
  const val = (next !== undefined ? next : prev)?.trim().toLowerCase() || undefined
  if (!val) return undefined
  if (val === selfId) throw httpErr(400, `禁止自引用 ${label}`)
  if (!REF_ID_RE.test(val)) throw httpErr(400, `${label} 格式非法`)
  return val
}

export function buildStoredConnector(id: string, input: UpsertConnectorInput, existing: StoredConnectorConfig | undefined, nowIso: string): StoredConnectorConfig {
  const kind: ConnectorKind = input.kind ?? existing?.kind ?? 'http'
  if (kind !== 'http' && kind !== 'ssh' && kind !== 'token' && kind !== 'tls') throw httpErr(400, `不支持的连接器类型: ${String(kind)}`)
  const presetId: ConnectorPresetId = input.preset ?? existing?.preset ?? 'custom', preset = CONNECTOR_PRESETS.find(p => p.id === presetId)
  const serviceHint = (input.serviceHint !== undefined ? input.serviceHint : existing?.serviceHint)?.trim().slice(0, 120) || undefined
  const secretRefId = resolveRefField('secretRefId', id, input.clearSecretRef, input.secretRefId, existing?.secretRefId)
  const tlsRefId = resolveRefField('tlsRefId', id, input.clearTlsRef, input.tlsRefId, existing?.tlsRefId)
  if (secretRefId && kind !== 'http' && kind !== 'ssh') throw httpErr(400, '仅 http / ssh 连接器支持 secretRefId')
  if (tlsRefId && kind !== 'http') throw httpErr(400, '仅 http 连接器支持 tlsRefId')
  const base = { id, kind, preset: presetId, allowPrivateHost: input.allowPrivateHost ?? existing?.allowPrivateHost ?? false, readOnly: input.readOnly ?? existing?.readOnly ?? false, enabled: input.enabled ?? existing?.enabled ?? true, createdAt: existing?.createdAt ?? nowIso, updatedAt: nowIso, ...(serviceHint ? { serviceHint } : {}) }
  if (kind === 'ssh') {
    const sshHost = (input.sshHost ?? existing?.sshHost ?? '').trim(), sshUser = (input.sshUser ?? existing?.sshUser ?? 'root').trim(), sshPort = input.sshPort ?? existing?.sshPort ?? 22, sshAuthType = input.sshAuthType ?? existing?.sshAuthType ?? 'private_key', sshProxyJump = (input.sshProxyJump !== undefined ? input.sshProxyJump : existing?.sshProxyJump)?.trim() || undefined
    if (!/^[a-zA-Z0-9._:-]{1,253}$/.test(sshHost) || sshHost.startsWith('-')) throw httpErr(400, 'SSH 主机名非法（禁止以 - 开头或含特殊字符）')
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(sshUser) || sshUser.startsWith('-')) throw httpErr(400, 'SSH 用户名非法')
    if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) throw httpErr(400, 'SSH 端口须为 1–65535 整数')
    if (sshAuthType !== 'private_key' && sshAuthType !== 'password') throw httpErr(400, 'sshAuthType 仅支持 private_key / password')
    if (sshProxyJump && (!/^[a-zA-Z0-9._@:-]{1,253}$/.test(sshProxyJump) || sshProxyJump.startsWith('-'))) throw httpErr(400, 'SSH ProxyJump 非法')
    return { ...base, name: (input.name?.trim() || existing?.name || `${sshUser}@${sshHost}`).slice(0, 64), baseUrl: `ssh://${sshUser}@${sshHost}:${sshPort}`, authKind: existing?.authKind ?? 'none', probePath: 'uname -sr', sshHost, sshPort, sshUser, sshAuthType, ...(sshProxyJump ? { sshProxyJump } : {}), ...(secretRefId ? { secretRefId } : {}) }
  }
  if (kind === 'token') {
    const rawBase = input.baseUrl !== undefined ? input.baseUrl.trim() : (existing?.baseUrl ?? ''), baseUrl = rawBase && rawBase !== `vault://token/${id}` ? normalizeBaseUrl(rawBase) : `vault://token/${id}`
    const envVarName = (input.envVarName !== undefined ? input.envVarName : existing?.envVarName)?.trim() || undefined, tokenFormat = input.tokenFormat ?? existing?.tokenFormat ?? 'token'
    if (envVarName && !/^[A-Z_][A-Z0-9_]{1,63}$/.test(envVarName)) throw httpErr(400, '环境变量名须为 2–64 位大写字母/数字/下划线')
    if (tokenFormat !== 'token' && tokenFormat !== 'json') throw httpErr(400, 'tokenFormat 仅支持 token / json')
    if (tokenFormat === 'json' && typeof input.secret === 'string' && input.secret.trim()) { try { JSON.parse(input.secret.trim()) } catch { throw httpErr(400, 'JSON 格式非法') } }
    return { ...base, name: (input.name?.trim() || existing?.name || serviceHint || envVarName || id).slice(0, 64), baseUrl, authKind: input.authKind ?? existing?.authKind ?? 'bearer', probePath: input.probePath?.trim() || existing?.probePath || 'vault', ...(envVarName ? { envVarName } : {}), tokenFormat }
  }
  if (kind === 'tls') return { ...base, name: (input.name?.trim() || existing?.name || serviceHint || id).slice(0, 64), baseUrl: `vault://tls/${id}`, authKind: existing?.authKind ?? 'none', probePath: 'x509' }
  const rawBase = input.baseUrl?.trim() || existing?.baseUrl || preset?.baseUrl || ''
  if (!rawBase) throw httpErr(400, '必须填写有效的 Base URL')
  const baseUrl = normalizeBaseUrl(rawBase)
  if (tlsRefId && !baseUrl.startsWith('https://')) throw httpErr(400, '绑定 tlsRefId 的连接器 Base URL 必须为 https://')
  const authKind = input.authKind ?? existing?.authKind ?? preset?.authKind ?? 'bearer', defaultHeaders = input.defaultHeaders ?? existing?.defaultHeaders ?? preset?.defaultHeaders
  return {
    ...base, name: (input.name?.trim() || existing?.name || preset?.name || id).slice(0, 64), baseUrl, authKind,
    ...(authKind === 'header' ? { authHeaderName: input.authHeaderName?.trim() || existing?.authHeaderName || preset?.authHeaderName || 'X-API-Key' } : {}),
    ...(authKind === 'key_secret_headers' ? { authKeyHeaderName: input.authKeyHeaderName?.trim() || existing?.authKeyHeaderName || 'X-API-Key', authSecretHeaderName: input.authSecretHeaderName?.trim() || existing?.authSecretHeaderName || 'X-API-Secret' } : {}),
    ...(authKind === 'query' ? { authQueryParam: input.authQueryParam?.trim() || existing?.authQueryParam || 'token' } : {}),
    ...(defaultHeaders ? { defaultHeaders } : {}), probePath: input.probePath?.trim() || existing?.probePath || preset?.probePath || '/',
    ...(secretRefId ? { secretRefId } : {}), ...(tlsRefId ? { tlsRefId } : {}),
  }
}
