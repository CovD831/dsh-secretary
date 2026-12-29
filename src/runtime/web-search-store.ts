/** 网络检索配置存储：将 apiKey 原子迁入 ConnectorVault，仅落盘非密钥元数据 (0600)。 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConnectorVault, maskSecret } from './connectors/vault.ts'

export type WebSearchProvider = 'auto' | 'bing-rss' | 'tavily' | 'brave' | 'bocha' | 'searxng'
export interface StoredWebSearchConfig { readonly enabled: boolean; readonly provider: WebSearchProvider; readonly baseUrl?: string; readonly apiKey?: string }
export interface PublicWebSearchConfig { readonly enabled: boolean; readonly provider: WebSearchProvider; readonly baseUrl?: string; readonly keyConfigured: boolean; readonly keyMasked?: string }

export const WEB_SEARCH_VAULT_KEY = 'websearch:apiKey'
const VALID_PROVIDERS = new Set<WebSearchProvider>(['auto', 'bing-rss', 'tavily', 'brave', 'bocha', 'searxng'])
const DEFAULT_CONFIG: StoredWebSearchConfig = { enabled: true, provider: 'auto' }

export function normalizeWebSearchBaseUrl(raw: string): string {
  let u: URL
  try { u = new URL(raw) } catch { throw new Error(`Invalid baseUrl: ${raw}`) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`baseUrl must use http or https: ${raw}`)
  if (u.username || u.password) throw new Error('baseUrl must not embed credentials')
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
}

function writeJsonAtomic(dir: string, filePath: string, payload: Omit<StoredWebSearchConfig, 'apiKey'>): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, filePath)
  chmodSync(filePath, 0o600)
}

export class WebSearchConfigStore {
  private readonly dir: string
  private readonly filePath: string
  private readonly vault: ConnectorVault

  constructor(stateDir: string, vault?: ConnectorVault) {
    this.dir = join(stateDir, 'models')
    this.filePath = join(this.dir, 'web-search.json')
    this.vault = vault ?? new ConnectorVault(stateDir)
  }

  private safeVaultGet(): string | undefined {
    try { return this.vault.get(WEB_SEARCH_VAULT_KEY)?.trim() || undefined } catch { return undefined }
  }

  private readAndMigrate(): StoredWebSearchConfig {
    if (!existsSync(this.filePath)) {
      const apiKey = this.safeVaultGet()
      return { ...DEFAULT_CONFIG, ...(apiKey ? { apiKey } : {}) }
    }
    let parsed: Partial<StoredWebSearchConfig> & Record<string, unknown>
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<StoredWebSearchConfig> & Record<string, unknown>
    } catch {
      const apiKey = this.safeVaultGet()
      return { ...DEFAULT_CONFIG, ...(apiKey ? { apiKey } : {}) }
    }
    const provider = parsed.provider && VALID_PROVIDERS.has(parsed.provider) ? parsed.provider : 'auto'
    const baseUrl = typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim() ? parsed.baseUrl.trim() : undefined
    const diskMeta: Omit<StoredWebSearchConfig, 'apiKey'> = { enabled: parsed.enabled !== false, provider, ...(baseUrl ? { baseUrl } : {}) }

    if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) {
      const legacySecret = parsed.apiKey.trim()
      try {
        this.vault.set(WEB_SEARCH_VAULT_KEY, legacySecret)
        if (this.vault.get(WEB_SEARCH_VAULT_KEY) === legacySecret) {
          writeJsonAtomic(this.dir, this.filePath, diskMeta)
        }
      } catch {
        return { ...diskMeta, apiKey: legacySecret }
      }
      return { ...diskMeta, apiKey: legacySecret }
    }
    if ('apiKey' in parsed) {
      try { writeJsonAtomic(this.dir, this.filePath, diskMeta) } catch { /* ignore */ }
    }
    const apiKey = this.safeVaultGet()
    return { ...diskMeta, ...(apiKey ? { apiKey } : {}) }
  }

  getConfig(): StoredWebSearchConfig { return this.readAndMigrate() }

  getPublicView(): PublicWebSearchConfig {
    const cfg = this.getConfig(), keyMasked = maskSecret(cfg.apiKey)
    return {
      enabled: cfg.enabled, provider: cfg.provider,
      ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
      keyConfigured: Boolean(cfg.apiKey), ...(keyMasked ? { keyMasked } : {}),
    }
  }

  update(patch: Partial<StoredWebSearchConfig> & { clearApiKey?: boolean }): PublicWebSearchConfig {
    const cur = this.getConfig()
    if (patch.provider !== undefined && !VALID_PROVIDERS.has(patch.provider)) {
      throw new Error(`Unsupported web search provider: ${String(patch.provider)}`)
    }
    let baseUrl = cur.baseUrl
    if (patch.baseUrl !== undefined) baseUrl = patch.baseUrl.trim() ? normalizeWebSearchBaseUrl(patch.baseUrl.trim()) : undefined
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled
    const nextProvider = patch.provider ?? cur.provider
    if (nextProvider === 'searxng' && !baseUrl) {
      throw Object.assign(new Error('SearXNG 模式必须填写有效的 http(s) Base URL'), { statusCode: 400 })
    }
    if (patch.clearApiKey) {
      this.vault.delete(WEB_SEARCH_VAULT_KEY)
    } else if (patch.apiKey !== undefined && patch.apiKey.trim() !== '') {
      const secret = patch.apiKey.trim()
      this.vault.set(WEB_SEARCH_VAULT_KEY, secret)
      if (this.vault.get(WEB_SEARCH_VAULT_KEY) !== secret) throw new Error('WebSearch API Key 写入金库校验失败')
    }
    writeJsonAtomic(this.dir, this.filePath, { enabled: nextEnabled, provider: nextProvider, ...(baseUrl ? { baseUrl } : {}) })
    return this.getPublicView()
  }
}
