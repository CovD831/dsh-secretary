/** 连接器预设目录与公开/内部 DTO 契约（覆盖 GitHub、Cloudflare、Vercel 与自定义 Token 服务器）。 */

export type ConnectorAuthKind = 'bearer' | 'header' | 'query' | 'none'
export type ConnectorPresetId = 'github' | 'cloudflare' | 'vercel' | 'custom'
export type ConnectorHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface ConnectorPreset {
  readonly id: ConnectorPresetId
  readonly name: string
  readonly description: string
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly authQueryParam?: string
  readonly defaultHeaders?: Readonly<Record<string, string>>
  readonly probePath: string
  readonly tokenHint: string
}

export interface StoredConnectorConfig {
  readonly id: string
  readonly name: string
  readonly preset: ConnectorPresetId
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly authQueryParam?: string
  readonly defaultHeaders?: Readonly<Record<string, string>>
  readonly probePath?: string
  readonly allowPrivateHost: boolean
  readonly readOnly: boolean
  readonly enabled: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PublicConnectorView extends StoredConnectorConfig {
  readonly secretConfigured: boolean
  readonly secretMasked?: string
}

export interface UpsertConnectorInput {
  readonly id: string
  readonly name?: string
  readonly preset?: ConnectorPresetId
  readonly baseUrl?: string
  readonly authKind?: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly authQueryParam?: string
  readonly defaultHeaders?: Readonly<Record<string, string>>
  readonly probePath?: string
  readonly allowPrivateHost?: boolean
  readonly readOnly?: boolean
  readonly enabled?: boolean
  readonly secret?: string
  readonly clearSecret?: boolean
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
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare API',
    description: 'DNS 记录、Zones、Workers、缓存与隧道管理（API Token）',
    baseUrl: 'https://api.cloudflare.com/client/v4',
    authKind: 'bearer',
    probePath: '/user/tokens/verify',
    tokenHint: '填入 Cloudflare API Token（Bearer）',
  },
  {
    id: 'vercel',
    name: 'Vercel API',
    description: '项目部署状态、域名与环境变量只读排查（Access Token）',
    baseUrl: 'https://api.vercel.com',
    authKind: 'bearer',
    probePath: '/v2/user',
    tokenHint: '填入 Vercel Account / Team Token',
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
