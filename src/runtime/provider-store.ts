/** BYOK 模型接口与路由池的元数据/Vault 加密存储，以及旧明文配置的原子平滑迁移。 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelCost } from '@earendil-works/pi-ai'
import { ConnectorVault, maskSecret, VaultLockedError } from './connectors/vault.ts'

export type ProviderApiProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai'
export type RoutingStrategy = 'order' | 'rotate' | 'fast' | 'least-used'
export type AffinityMode = 'auto' | 'session' | 'turn' | 'off'
export type AssetModality = 'text' | 'code' | 'image' | 'video' | 'audio' | 'embedding'
export type ProviderAuthMode = 'api_key' | 'subscription'

export interface StoredProviderModel {
  readonly id: string; readonly name: string; readonly reasoning?: boolean
  readonly input?: readonly ('text' | 'image')[]; readonly contextWindow?: number; readonly maxTokens?: number; readonly cost?: ModelCost
}

export interface StoredProviderKey {
  readonly id: string; readonly name?: string; readonly enabled?: boolean
}

export interface UpsertProviderKeyInput extends StoredProviderKey {
  readonly apiKey?: string; readonly clearKey?: boolean
}

export interface PublicProviderKeyView {
  readonly id: string; readonly name?: string; readonly enabled: boolean
  readonly keyConfigured: boolean; readonly keyMasked?: string
}

export interface StoredProviderConfig {
  readonly id: string; readonly name: string; readonly api: ProviderApiProtocol; readonly baseUrl: string
  readonly apiKey?: string; readonly keys?: readonly UpsertProviderKeyInput[]; readonly models: readonly StoredProviderModel[]
  readonly modalities?: readonly AssetModality[]; readonly authMode?: ProviderAuthMode
}

export interface PublicProviderView {
  readonly id: string; readonly name: string; readonly api: ProviderApiProtocol; readonly baseUrl: string
  readonly keyConfigured: boolean; readonly keyMasked?: string
  readonly keys?: readonly PublicProviderKeyView[]; readonly keyCount: number
  readonly models: readonly StoredProviderModel[]
  readonly modalities?: readonly AssetModality[]; readonly authMode?: ProviderAuthMode
}

export interface RoutingPoolMember {
  readonly providerId: string; readonly model?: string; readonly weight?: number; readonly enabled?: boolean
}

export interface RoutingPoolConfig {
  readonly id: string; readonly name: string; readonly api: ProviderApiProtocol
  readonly strategy: RoutingStrategy; readonly affinity: AffinityMode
  readonly members: readonly RoutingPoolMember[]
  readonly modelMap?: Readonly<Record<string, string>>
  readonly models?: readonly StoredProviderModel[]
}

interface DiskProviderRecord {
  readonly id: string; readonly name: string; readonly api: ProviderApiProtocol
  readonly baseUrl: string; readonly keys?: readonly StoredProviderKey[]; readonly models: readonly StoredProviderModel[]
  readonly modalities?: readonly AssetModality[]; readonly authMode?: ProviderAuthMode
}

export interface ResolvedProviderSecret {
  readonly keyId: string; readonly name?: string; readonly apiKey: string
}

const VALID_APIS = new Set<ProviderApiProtocol>(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'])
const VALID_STRATEGIES = new Set<RoutingStrategy>(['order', 'rotate', 'fast', 'least-used'])
const VALID_AFFINITIES = new Set<AffinityMode>(['auto', 'session', 'turn', 'off'])
const VALID_MODALITIES = new Set<AssetModality>(['text', 'code', 'image', 'video', 'audio', 'embedding'])
const VALID_AUTH_MODES = new Set<ProviderAuthMode>(['api_key', 'subscription'])
const ID_RE = /^[a-z][a-z0-9-]{0,40}$/
const KEY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

export const normUrl = (url: string): string => url.trim().replace(/\/+$/, '')
export const primaryVaultKey = (providerId: string): string => `provider:${providerId}`
export const extraVaultKey = (providerId: string, keyId: string): string => `provider:${providerId}:k:${keyId}`

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, filePath)
}

function toDiskRecord(cfg: StoredProviderConfig | DiskProviderRecord): DiskProviderRecord {
  const cleanKeys = cfg.keys?.map(k => ({
    id: k.id,
    ...(k.name?.trim() ? { name: k.name.trim() } : {}),
    ...(k.enabled !== undefined ? { enabled: Boolean(k.enabled) } : {}),
  }))
  return {
    id: cfg.id, name: cfg.name, api: cfg.api, baseUrl: normUrl(cfg.baseUrl),
    ...(cleanKeys && cleanKeys.length > 0 ? { keys: cleanKeys } : {}),
    ...(cfg.modalities?.length ? { modalities: [...cfg.modalities] } : {}),
    ...(cfg.authMode ? { authMode: cfg.authMode } : {}),
    models: cfg.models,
  }
}

export class ProviderSecretStore {
  readonly providersPath: string
  readonly poolsPath: string

  constructor(modelsDir: string, readonly vault: ConnectorVault) {
    this.providersPath = join(modelsDir, 'byok-providers.json')
    this.poolsPath = join(modelsDir, 'routing-pools.json')
  }

  /** 读取并原子迁移旧版明文 byok-providers.json 到加密 Vault（写回校验通过后才剥离磁盘明文）。 */
  loadProviders(): StoredProviderConfig[] {
    if (!existsSync(this.providersPath)) return []
    let rawList: unknown
    try { rawList = JSON.parse(readFileSync(this.providersPath, 'utf8')) } catch { return [] }
    if (!Array.isArray(rawList)) return []

    let dirty = false, anyStripFailed = false
    const out: StoredProviderConfig[] = []
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue
      const rec = item as StoredProviderConfig
      if (typeof rec.id !== 'string' || typeof rec.baseUrl !== 'string') continue
      let stripFailed = false
      if (typeof rec.apiKey === 'string' && rec.apiKey.trim()) {
        const vk = primaryVaultKey(rec.id), secret = rec.apiKey.trim()
        this.vault.set(vk, secret)
        if (this.vault.get(vk) !== secret) stripFailed = true
        else dirty = true
      } else if (rec.apiKey !== undefined) {
        dirty = true
      }
      if (Array.isArray(rec.keys)) {
        for (const k of rec.keys) {
          if (k && typeof k.id === 'string' && typeof k.apiKey === 'string' && k.apiKey.trim()) {
            const vk = extraVaultKey(rec.id, k.id), secret = k.apiKey.trim()
            this.vault.set(vk, secret)
            if (this.vault.get(vk) !== secret) stripFailed = true
            else dirty = true
          }
        }
      }
      if (stripFailed) anyStripFailed = true
      out.push(stripFailed ? rec : toDiskRecord(rec))
    }
    if (dirty && !anyStripFailed && out.every(r => r.apiKey === undefined)) {
      writeJsonAtomic(this.providersPath, out.map(toDiskRecord))
    }
    return out
  }

  saveProviders(list: Iterable<StoredProviderConfig>): void {
    writeJsonAtomic(this.providersPath, [...list].map(toDiskRecord))
  }

  upsertSecrets(input: StoredProviderConfig, prev?: StoredProviderConfig): StoredProviderConfig {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw httpErr(400, '请求体格式非法')
    if (typeof input.id !== 'string' || !ID_RE.test(input.id)) throw httpErr(400, `非法接口 ID "${String(input.id ?? '')}"（仅允许小写字母开头，后接小写字母、数字或连字符）`)
    if (typeof input.baseUrl !== 'string' || !/^https?:\/\/\S+$/i.test(input.baseUrl.trim())) throw httpErr(400, `非法 Base URL "${String(input.baseUrl ?? '')}"（需以 http:// 或 https:// 开头）`)
    if (typeof input.api !== 'string' || !VALID_APIS.has(input.api)) throw httpErr(400, `不支持的接口协议：${String(input.api ?? '')}`)
    if (input.name !== undefined && typeof input.name !== 'string') throw httpErr(400, '接口名称 name 必须为字符串')
    if (input.apiKey !== undefined && typeof input.apiKey !== 'string') throw httpErr(400, 'apiKey 必须为字符串')
    if (!Array.isArray(input.models)) throw httpErr(400, 'models 必须为数组')
    const models: StoredProviderModel[] = input.models.map(m => {
      if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.id !== 'string' || !m.id.trim()) throw httpErr(400, 'models 每项必须包含非空字符串 id')
      const mid = m.id.trim()
      return { ...m, id: mid, name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : mid }
    })

    const keyOps: Array<() => void> = []
    let nextKeys: StoredProviderKey[] | undefined = prev?.keys?.map(k => ({ id: k.id, ...(k.name ? { name: k.name } : {}), ...(k.enabled !== undefined ? { enabled: k.enabled } : {}) }))
    if (input.keys !== undefined) {
      if (!Array.isArray(input.keys)) throw httpErr(400, 'keys 必须为数组')
      const prevIds = new Set((prev?.keys ?? []).map(k => k.id))
      const seen = new Set<string>()
      const built: StoredProviderKey[] = []
      for (const item of input.keys) {
        if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string') throw httpErr(400, '备用密钥必须包含字符串 id')
        const kid = item.id.trim()
        if (!KEY_ID_RE.test(kid)) throw httpErr(400, `非法备用密钥 ID "${item.id}"`)
        if (seen.has(kid)) throw httpErr(400, `备用密钥 ID 重复: ${kid}`)
        if (item.apiKey !== undefined && typeof item.apiKey !== 'string') throw httpErr(400, `备用密钥 "${kid}" 的 apiKey 必须为字符串`)
        seen.add(kid)
        const vk = extraVaultKey(input.id, kid)
        if (item.clearKey) keyOps.push(() => { this.vault.delete(vk) })
        else if (typeof item.apiKey === 'string' && item.apiKey.trim()) {
          const sec = item.apiKey.trim()
          keyOps.push(() => { this.vault.set(vk, sec) })
        }
        built.push({ id: kid, ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}), enabled: item.enabled !== false })
      }
      for (const oldId of prevIds) if (!seen.has(oldId)) keyOps.push(() => { this.vault.delete(extraVaultKey(input.id, oldId)) })
      nextKeys = built
    }

    if (input.apiKey !== undefined) {
      const clean = input.apiKey.trim()
      if (clean) this.vault.set(primaryVaultKey(input.id), clean)
      else this.vault.delete(primaryVaultKey(input.id))
    }
    for (const op of keyOps) op()

    const modalities = Array.isArray(input.modalities)
      ? [...new Set(input.modalities.filter((m): m is AssetModality => typeof m === 'string' && VALID_MODALITIES.has(m as AssetModality)))]
      : prev?.modalities
    const authMode = input.authMode && VALID_AUTH_MODES.has(input.authMode) ? input.authMode : prev?.authMode
    return {
      id: input.id, name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : input.id,
      api: input.api, baseUrl: normUrl(input.baseUrl),
      ...(nextKeys && nextKeys.length > 0 ? { keys: nextKeys } : {}),
      ...(modalities?.length ? { modalities } : {}),
      ...(authMode ? { authMode } : {}),
      models,
    }
  }

  deleteSecrets(providerId: string, cfg?: StoredProviderConfig): void {
    this.vault.delete(primaryVaultKey(providerId))
    for (const k of cfg?.keys ?? []) this.vault.delete(extraVaultKey(providerId, k.id))
  }

  getPrimaryKey(providerId: string): string | undefined {
    return this.vault.get(primaryVaultKey(providerId))?.trim() || undefined
  }

  resolveEnabledKeys(cfg: StoredProviderConfig): ResolvedProviderSecret[] {
    const out: ResolvedProviderSecret[] = []
    const primary = this.getPrimaryKey(cfg.id)
    if (primary) out.push({ keyId: 'default', name: '主密钥', apiKey: primary })
    for (const k of cfg.keys ?? []) {
      if (k.enabled === false) continue
      const sec = this.vault.get(extraVaultKey(cfg.id, k.id))?.trim()
      if (sec) out.push({ keyId: k.id, ...(k.name ? { name: k.name } : {}), apiKey: sec })
    }
    if (out.length === 0) out.push({ keyId: 'default', name: '无密钥', apiKey: '' })
    return out
  }

  private safeVaultGet(id: string): string | undefined {
    try { return this.vault.get(id)?.trim() || undefined } catch (err) { if (err instanceof VaultLockedError) return undefined; throw err }
  }

  hasAnyConfiguredKey(cfg: StoredProviderConfig): boolean {
    if (this.getPrimaryKey(cfg.id)) return true
    return (cfg.keys ?? []).some(k => k.enabled !== false && Boolean(this.vault.get(extraVaultKey(cfg.id, k.id))?.trim()))
  }

  toPublicView(cfg: StoredProviderConfig): PublicProviderView {
    const primary = this.safeVaultGet(primaryVaultKey(cfg.id))
    const masked = maskSecret(primary)
    const keyViews: PublicProviderKeyView[] = (cfg.keys ?? []).map(k => {
      const sec = this.safeVaultGet(extraVaultKey(cfg.id, k.id))
      return {
        id: k.id, ...(k.name ? { name: k.name } : {}), enabled: k.enabled !== false,
        keyConfigured: Boolean(sec), ...(sec ? { keyMasked: maskSecret(sec) } : {}),
      }
    })
    const configuredCount = (primary ? 1 : 0) + keyViews.filter(k => k.keyConfigured && k.enabled).length
    return {
      id: cfg.id, name: cfg.name, api: cfg.api, baseUrl: cfg.baseUrl,
      keyConfigured: Boolean(primary) || keyViews.some(k => k.keyConfigured),
      ...(masked ? { keyMasked: masked } : {}),
      ...(keyViews.length > 0 ? { keys: keyViews } : {}),
      keyCount: configuredCount,
      ...(cfg.modalities?.length ? { modalities: cfg.modalities } : {}),
      ...(cfg.authMode ? { authMode: cfg.authMode } : {}),
      models: cfg.models,
    }
  }

  loadPools(): RoutingPoolConfig[] {
    if (!existsSync(this.poolsPath)) return []
    try {
      const raw = JSON.parse(readFileSync(this.poolsPath, 'utf8'))
      return Array.isArray(raw) ? raw.filter(p => p && typeof p.id === 'string') : []
    } catch { return [] }
  }

  savePools(pools: Iterable<RoutingPoolConfig>): void {
    writeJsonAtomic(this.poolsPath, [...pools])
  }

  validatePool(input: RoutingPoolConfig, providers: ReadonlyMap<string, StoredProviderConfig>): RoutingPoolConfig {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw httpErr(400, '请求体格式非法')
    if (typeof input.id !== 'string') throw httpErr(400, '缺少路由池 id')
    const id = input.id.trim().toLowerCase()
    if (!ID_RE.test(id)) throw httpErr(400, `非法路由池 ID "${input.id}"（仅允许小写字母开头，后接小写字母、数字或连字符）`)
    if (providers.has(id)) throw httpErr(400, `路由池 ID "${id}" 与现有模型接口冲突`)
    if (typeof input.api !== 'string' || !VALID_APIS.has(input.api)) throw httpErr(400, `不支持的路由池协议：${String(input.api ?? '')}`)
    const strategy = VALID_STRATEGIES.has(input.strategy) ? input.strategy : 'order'
    const affinity = VALID_AFFINITIES.has(input.affinity) ? input.affinity : 'auto'
    if (!Array.isArray(input.members) || input.members.length === 0) throw httpErr(400, '路由池至少需要 1 个成员接口')

    const seenMembers = new Set<string>()
    const members: RoutingPoolMember[] = input.members.map(m => {
      if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.providerId !== 'string') {
        throw httpErr(400, '路由池成员格式非法，必须包含 providerId')
      }
      const pid = m.providerId.trim()
      const p = pid ? providers.get(pid) : undefined
      if (!p) throw httpErr(400, `路由池成员接口不存在: ${m.providerId}`)
      if (seenMembers.has(p.id)) throw httpErr(400, `路由池成员接口重复: ${p.id}`)
      seenMembers.add(p.id)
      if (p.api !== input.api) throw httpErr(400, `禁止跨协议混池：${p.id} 为 ${p.api}，与池协议 ${input.api} 不一致`)
      return {
        providerId: p.id,
        ...(typeof m.model === 'string' && m.model.trim() ? { model: m.model.trim() } : {}),
        ...(typeof m.weight === 'number' && Number.isFinite(m.weight) && m.weight > 0 ? { weight: Math.round(m.weight) } : {}),
        enabled: m.enabled !== false,
      }
    })
    const modelMap = input.modelMap && Object.keys(input.modelMap).length > 0
      ? Object.fromEntries(Object.entries(input.modelMap).filter(([k, v]) => k.trim() && typeof v === 'string' && v.trim()).map(([k, v]) => [k.trim(), v.trim()]))
      : undefined
    return {
      id, name: input.name?.trim() || id, api: input.api, strategy, affinity, members,
      ...(modelMap && Object.keys(modelMap).length > 0 ? { modelMap } : {}),
      ...(input.models?.length ? { models: input.models } : {}),
    }
  }
}
