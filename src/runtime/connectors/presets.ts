/** 连接器预设目录与公开/内部 DTO 契约（覆盖 GitHub、Cloudflare、Vercel 与自定义 Token 服务器）。 */

import { isIP } from 'node:net'
import { isBlockedIp } from '../web-ssrf.ts'

export type ConnectorKind = 'http' | 'ssh' | 'token' | 'tls'
export type ConnectorAuthKind = 'bearer' | 'header' | 'query' | 'basic' | 'key_secret_headers' | 'none'
export type ConnectorPresetId = 'github' | 'cloudflare' | 'vercel' | 'custom'
export type ConnectorHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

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
  readonly allowPrivateHost?: boolean
  readonly readOnly?: boolean
  readonly enabled?: boolean
  readonly secret?: string
  readonly clearSecret?: boolean
  readonly secondarySecret?: string
  readonly clearSecondarySecret?: boolean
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
  {
    id: 'github',
    name: 'GitHub API',
    description: '查仓、PR、Issue、Actions 与仓库管理（Personal Access Token）',
    baseUrl: 'https://api.github.com',
    authKind: 'bearer',
    defaultHeaders: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'dsh-secretary' },
    probePath: '/user',
    tokenHint: '填入 GitHub Fine-grained PAT 或 ghp_ Token',
    permissionsHint: 'Fine-grained PAT 只读勾选：Issues / Pull requests / Actions / Commit statuses',
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare API',
    description: 'DNS 记录、Zones、Workers、缓存与隧道管理（API Token）',
    baseUrl: 'https://api.cloudflare.com/client/v4',
    authKind: 'bearer',
    probePath: '/user/tokens/verify',
    tokenHint: '填入 Cloudflare API Token（Bearer）',
    permissionsHint: '只读排查建议：Zone / DNS / Workers Scripts Read',
  },
  {
    id: 'vercel',
    name: 'Vercel API',
    description: '项目部署状态、域名与环境变量只读排查（Access Token）',
    baseUrl: 'https://api.vercel.com',
    authKind: 'bearer',
    probePath: '/v2/user',
    tokenHint: '填入 Vercel Account / Team Token',
    permissionsHint: '建议选择对应 Team 作用域（只读/部署状态查看）',
  },
  {
    id: 'custom',
    name: '自定义服务器 / REST API',
    description: '任意带 Bearer / Header / Query Token 的云面板、自建服务器或业务 API',
    baseUrl: '',
    authKind: 'bearer',
    probePath: '/',
    tokenHint: '填入该服务的 API Token / Key',
  },
]

const KNOWN_PRESET_HOSTS: Readonly<Record<string, Exclude<ConnectorPresetId, 'custom'>>> = {
  'api.github.com': 'github', 'github.com': 'github',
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

  let slug = host.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!/^[a-z]/.test(slug)) slug = `svc-${slug || 'api'}`
  if (slug.length < 2) slug = `${slug}-svc`
  const id = slug.slice(0, 32)
  const allowPrivateHost = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || (isIP(host) !== 0 && isBlockedIp(host))
  return {
    preset: 'custom',
    id,
    name: host,
    baseUrl: `${u.origin}${u.pathname.replace(/\/+$/, '')}`,
    allowPrivateHost,
    authKind: 'bearer',
    probePath: '/',
  }
}

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
export function normalizeBaseUrl(raw: string): string {
  let u: URL
  try { u = new URL(raw.trim()) } catch { throw httpErr(400, `无效的 Base URL: ${raw}`) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw httpErr(400, 'Base URL 仅支持 http/https')
  if (u.username || u.password) throw httpErr(400, 'Base URL 严禁内嵌账号密码')
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
}
