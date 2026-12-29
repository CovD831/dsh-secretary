/** 连接器管理 HTTP 路由：预设清单、零明文列表、保存/删除配置、一键测试与托管凭据只读总览。 */
import { buildAssetsSummary } from '../runtime/assets-summary.ts'
import type {
  ConnectorAuthKind, ConnectorGateway, ConnectorKind, ConnectorPresetId, UpsertConnectorInput,
} from '../runtime/connectors/index.ts'
import { CONNECTOR_PRESETS } from '../runtime/connectors/index.ts'
import { buildVaultOverview } from '../runtime/connectors/mtls-fetch.ts'
import type { PrivateVaultStore } from '../runtime/connectors/vault-items.ts'
import type { EgoAccountRegistry } from '../runtime/ego-browser/accounts.ts'
import type { PeerEnvoyStore } from '../runtime/interconnect/envoy-store.ts'
import type { McpRegistry } from '../runtime/mcp-registry.ts'
import type { MediaBlobStore } from '../runtime/media/index.ts'
import type { MuseBridge } from '../runtime/muse/muse-bridge.ts'
import type { ProviderManager } from '../runtime/providers.ts'
import type { WebSearchConfigStore } from '../runtime/web-search-store.ts'
import type { WorkspaceDef } from '../workspaces/index.ts'
import type { ExtraRouteHandler } from './http-server.ts'

export interface ConnectorRoutesExtras {
  readonly providers?: ProviderManager
  readonly mcp?: McpRegistry
  readonly vaultItems?: PrivateVaultStore
  readonly webSearch?: WebSearchConfigStore
  readonly egoAccounts?: EgoAccountRegistry
  readonly envoyStore?: PeerEnvoyStore
  readonly mediaStore?: MediaBlobStore
  readonly museBridge?: MuseBridge
  readonly getWorkspaces?: () => readonly WorkspaceDef[]
  readonly stateDir?: string
  readonly now?: () => Date
}

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const VALID_PRESETS = new Set<ConnectorPresetId>(['github', 'gitee', 'zentao', 'cloudflare', 'vercel', 'relay', 'custom'])
const VALID_AUTH = new Set<ConnectorAuthKind>(['bearer', 'header', 'query', 'basic', 'key_secret_headers', 'none'])
const VALID_KINDS = new Set<ConnectorKind>(['http', 'ssh', 'token', 'tls'])
const VALID_SSH_AUTH = new Set(['private_key', 'password'])
const VALID_TOK_FMT = new Set(['token', 'json'])

function safeDecode(raw: string): string {
  try { return decodeURIComponent(raw) } catch { throw httpErr(400, 'URL 参数编码非法') }
}

function parseHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (k.trim() && typeof v === 'string') out[k.trim()] = v
  return Object.keys(out).length ? out : undefined
}

function parseUpsertBody(id: string, b: Record<string, unknown>): UpsertConnectorInput {
  const kind = optStr(b.kind) as ConnectorKind | undefined
  if (kind && !VALID_KINDS.has(kind)) throw httpErr(400, 'kind 仅支持 http / ssh / token / tls')
  const preset = optStr(b.preset) as ConnectorPresetId | undefined
  if (preset && !VALID_PRESETS.has(preset)) throw httpErr(400, 'preset 仅支持 github / gitee / zentao / cloudflare / vercel / relay / custom')
  const authKind = optStr(b.authKind) as ConnectorAuthKind | undefined
  if (authKind && !VALID_AUTH.has(authKind)) throw httpErr(400, 'authKind 仅支持 bearer / header / query / basic / key_secret_headers / none')
  const sshAuthType = optStr(b.sshAuthType) as 'private_key' | 'password' | undefined
  if (sshAuthType && !VALID_SSH_AUTH.has(sshAuthType)) throw httpErr(400, 'sshAuthType 仅支持 private_key / password')
  const tokenFormat = optStr(b.tokenFormat) as 'token' | 'json' | undefined
  if (tokenFormat && !VALID_TOK_FMT.has(tokenFormat)) throw httpErr(400, 'tokenFormat 仅支持 token / json')
  let sshPort: number | undefined
  if (b.sshPort !== undefined && b.sshPort !== null && b.sshPort !== '') {
    sshPort = Number(b.sshPort)
    if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) throw httpErr(400, 'sshPort 须为 1–65535 整数')
  }
  const defaultHeaders = parseHeaders(b.defaultHeaders)
  return {
    id,
    ...(optStr(b.name) ? { name: optStr(b.name) } : {}),
    ...(kind ? { kind } : {}),
    ...(preset ? { preset } : {}),
    ...(typeof b.baseUrl === 'string' ? { baseUrl: b.baseUrl.trim() } : {}),
    ...(authKind ? { authKind } : {}),
    ...(optStr(b.authHeaderName) ? { authHeaderName: optStr(b.authHeaderName) } : {}),
    ...(optStr(b.authKeyHeaderName) ? { authKeyHeaderName: optStr(b.authKeyHeaderName) } : {}),
    ...(optStr(b.authSecretHeaderName) ? { authSecretHeaderName: optStr(b.authSecretHeaderName) } : {}),
    ...(optStr(b.authQueryParam) ? { authQueryParam: optStr(b.authQueryParam) } : {}),
    ...(defaultHeaders ? { defaultHeaders } : {}),
    ...(optStr(b.probePath) ? { probePath: optStr(b.probePath) } : {}),
    ...(optStr(b.sshHost) ? { sshHost: optStr(b.sshHost) } : {}),
    ...(sshPort !== undefined ? { sshPort } : {}),
    ...(optStr(b.sshUser) ? { sshUser: optStr(b.sshUser) } : {}),
    ...(sshAuthType ? { sshAuthType } : {}),
    ...(typeof b.sshProxyJump === 'string' ? { sshProxyJump: b.sshProxyJump.trim() } : {}),
    ...(typeof b.envVarName === 'string' ? { envVarName: b.envVarName.trim() } : {}),
    ...(tokenFormat ? { tokenFormat } : {}),
    ...(typeof b.serviceHint === 'string' ? { serviceHint: b.serviceHint.trim() } : {}),
    ...(typeof b.secretRefId === 'string' ? { secretRefId: b.secretRefId.trim() } : {}),
    ...(b.clearSecretRef === true ? { clearSecretRef: true } : {}),
    ...(typeof b.tlsRefId === 'string' ? { tlsRefId: b.tlsRefId.trim() } : {}),
    ...(b.clearTlsRef === true ? { clearTlsRef: true } : {}),
    ...(typeof b.allowPrivateHost === 'boolean' ? { allowPrivateHost: b.allowPrivateHost } : {}),
    ...(typeof b.readOnly === 'boolean' ? { readOnly: b.readOnly } : {}),
    ...(typeof b.enabled === 'boolean' ? { enabled: b.enabled } : {}),
    ...(typeof b.secret === 'string' && b.secret.trim() ? { secret: b.secret.trim() } : {}),
    ...(b.clearSecret === true ? { clearSecret: true } : {}),
    ...(typeof b.secondarySecret === 'string' && b.secondarySecret.trim() ? { secondarySecret: b.secondarySecret.trim() } : {}),
    ...(b.clearSecondarySecret === true ? { clearSecondarySecret: true } : {}),
    ...(typeof b.caSecret === 'string' && b.caSecret.trim() ? { caSecret: b.caSecret.trim() } : {}),
    ...(b.clearCaSecret === true ? { clearCaSecret: true } : {}),
  }
}

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createConnectorRoutes(connectors: ConnectorGateway, extras?: ConnectorRoutesExtras): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase(), path = url.pathname
    try {
      if (method === 'GET' && path === '/api/assets/summary') {
        sendJson(200, buildAssetsSummary({
          stateDir: extras?.stateDir ?? connectors.vault.stateDir,
          providers: extras?.providers, connectors, webSearch: extras?.webSearch,
          egoAccounts: extras?.egoAccounts, mcp: extras?.mcp, envoyStore: extras?.envoyStore,
          vaultItems: extras?.vaultItems, mediaStore: extras?.mediaStore, museBridge: extras?.museBridge,
          workspaces: extras?.getWorkspaces?.() ?? [], now: extras?.now,
        }))
        return true
      }
      if (method === 'GET' && path === '/api/vault/status') {
        sendJson(200, { vault: connectors.vault.getLockState() })
        return true
      }
      if (method === 'POST' && path === '/api/vault/migrate-keychain') {
        const b = await readJson<Record<string, unknown>>()
        const keepDiskBackup = b?.keepDiskBackup !== false
        sendJson(200, connectors.vault.migrateToKeychain({ keepDiskBackup }))
        return true
      }
      if (method === 'GET' && path === '/api/vault/overview') {
        const entries = buildVaultOverview({
          vault: connectors.vault,
          connectors: connectors.listPublic(),
          vaultItems: extras?.vaultItems?.listPublic(),
          providers: extras?.providers?.listProviders(),
          mcpServers: extras?.mcp?.listServers().servers,
        })
        sendJson(200, { entries })
        return true
      }
      if (method === 'GET' && path === '/api/connectors/presets') { sendJson(200, { presets: CONNECTOR_PRESETS }); return true }
      if (method === 'GET' && path === '/api/connectors') { sendJson(200, { items: connectors.listPublic() }); return true }
      if (method === 'POST' && path === '/api/connectors') {
        const b = await readJson<Record<string, unknown>>(), id = optStr(b.id)
        if (!id) throw httpErr(400, '缺少连接器 id')
        const connector = connectors.upsert(parseUpsertBody(id, b))
        sendJson(201, { connector, items: connectors.listPublic() })
        return true
      }
      const testMatch = /^\/api\/connectors\/([^/]+)\/test$/.exec(path)
      if (method === 'POST' && testMatch) {
        sendJson(200, await connectors.testConnection(safeDecode(testMatch[1]!)))
        return true
      }
      const itemMatch = /^\/api\/connectors\/([^/]+)$/.exec(path)
      if (itemMatch) {
        const id = safeDecode(itemMatch[1]!)
        if (method === 'PUT') {
          const connector = connectors.upsert(parseUpsertBody(id, await readJson<Record<string, unknown>>()))
          sendJson(200, { connector, items: connectors.listPublic() })
          return true
        }
        if (method === 'DELETE') {
          if (!connectors.remove(id)) throw httpErr(404, `未找到连接器: ${id}`)
          sendJson(200, { ok: true, items: connectors.listPublic() })
          return true
        }
      }
      return false
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }
  }
}
