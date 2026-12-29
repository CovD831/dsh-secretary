/** 多形态零明文保险箱连接器前端 DTO 契约（http / ssh / token / tls，与后端只读投影 1:1 对齐）。 */
export type ConnectorKind = 'http' | 'ssh' | 'token' | 'tls'
export type ConnectorPresetId = 'github' | 'gitee' | 'zentao' | 'cloudflare' | 'vercel' | 'relay' | 'custom'
export type ConnectorAuthKind = 'bearer' | 'header' | 'query' | 'basic' | 'key_secret_headers' | 'none'

export interface ConnectorPreset {
  readonly id: ConnectorPresetId
  readonly name: string
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly probePath: string
  readonly defaultHeaders?: Readonly<Record<string, string>>
  readonly docsHint?: string
  readonly tokenHint?: string
  readonly permissionsHint?: string
  readonly authKeyHeaderName?: string
  readonly authSecretHeaderName?: string
}

export interface VaultRefOwner {
  readonly kind: 'connector' | 'mcp'
  readonly id: string
  readonly name: string
}

export interface ConnectorShapeFieldsMeta {
  readonly kind?: ConnectorKind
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
}

export interface PublicConnectorView extends ConnectorShapeFieldsMeta {
  readonly id: string
  readonly name: string
  readonly preset: ConnectorPresetId
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly authQueryParam?: string
  readonly authKeyHeaderName?: string
  readonly authSecretHeaderName?: string
  readonly probePath: string
  readonly allowPrivateHost: boolean
  readonly readOnly: boolean
  readonly enabled: boolean
  readonly secretConfigured: boolean
  readonly secretMasked?: string
  readonly secondaryConfigured?: boolean
  readonly secondaryMasked?: string
  readonly caConfigured?: boolean
  readonly caMasked?: string
  readonly referencedBy?: readonly VaultRefOwner[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface UpsertConnectorPayload extends ConnectorShapeFieldsMeta {
  readonly name?: string
  readonly preset?: ConnectorPresetId
  readonly baseUrl?: string
  readonly authKind?: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly authQueryParam?: string
  readonly authKeyHeaderName?: string
  readonly authSecretHeaderName?: string
  readonly probePath?: string
  readonly allowPrivateHost?: boolean
  readonly readOnly?: boolean
  readonly enabled?: boolean
  readonly secret?: string
  readonly clearSecret?: boolean
  readonly secondarySecret?: string
  readonly clearSecondarySecret?: boolean
  readonly caSecret?: string
  readonly clearCaSecret?: boolean
  readonly clearSecretRef?: boolean
  readonly clearTlsRef?: boolean
}

export interface ConnectorPromptMeta extends ConnectorShapeFieldsMeta {
  readonly id: string
  readonly name: string
  readonly preset?: ConnectorPresetId
  readonly baseUrl?: string
  readonly authKind?: ConnectorAuthKind
  readonly probePath?: string
  readonly readOnly?: boolean
  readonly allowPrivateHost?: boolean
  readonly reason?: string
  readonly tokenHint?: string
  readonly permissionsHint?: string
}

export interface ConnectorTestResult {
  readonly ok: boolean
  readonly status?: number
  readonly latencyMs: number
  readonly preview?: string
  readonly error?: string
}
