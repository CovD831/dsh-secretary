/** 私人密码与安全笔记存储库（物理隔离于 ConnectorGateway，固定 human_only，密文共享 ConnectorVault 脱敏池）。 */
import type { StateStore } from '../../storage/state-store.ts'
import { generateTotpCode, normalizeTotpSecret } from './totp.ts'
import { ConnectorVault, maskSecret, VaultLockedError } from './vault.ts'

export const KV_VAULT_ITEMS = 'v4-vault-items'
export type PrivateVaultKind = 'login' | 'note'
export type VaultMatchRule = 'base_domain' | 'host' | 'exact' | 'never'
export type VaultRevealField = 'secret' | 'totp' | 'notes'

export interface StoredPrivateVaultItem {
  readonly id: string
  readonly kind: PrivateVaultKind
  readonly name: string
  readonly url?: string
  readonly domain?: string
  readonly matchRule?: VaultMatchRule
  readonly username?: string
  readonly agentPolicy: 'human_only'
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PublicPrivateVaultItemView extends StoredPrivateVaultItem {
  readonly notesConfigured?: boolean
  readonly secretConfigured: boolean
  readonly secretMasked?: string
  readonly totpConfigured: boolean
}

export interface UpsertPrivateVaultItemInput {
  readonly id?: string
  readonly kind?: PrivateVaultKind
  readonly name?: string
  readonly url?: string
  readonly domain?: string
  readonly matchRule?: VaultMatchRule
  readonly username?: string
  readonly secret?: string
  readonly clearSecret?: boolean
  readonly totpSecret?: string
  readonly clearTotp?: boolean
  readonly notes?: string
  readonly clearNotes?: boolean
}

export type VaultRevealResult =
  | { readonly item: PublicPrivateVaultItemView; readonly value: string; readonly totpCode?: undefined }
  | { readonly item: PublicPrivateVaultItemView; readonly value?: undefined; readonly totpCode: string; readonly periodSec: number; readonly remainingSec: number }

const ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
const VALID_KINDS = new Set<PrivateVaultKind>(['login', 'note'])
const VALID_RULES = new Set<VaultMatchRule>(['base_domain', 'host', 'exact', 'never'])
const VALID_FIELDS = new Set<VaultRevealField>(['secret', 'totp', 'notes'])
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
export const vaultItemSecretKey = (id: string, field: VaultRevealField): string => `vault_item:${id}:${field}`

function parseUrlDomain(rawUrl: string | undefined): { readonly url?: string; readonly domain?: string } {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return {}
  if (/^(?:javascript|data|vbscript|file):/i.test(trimmed)) throw httpErr(400, '不支持的 URL 协议')
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw httpErr(400, 'URL 仅支持 http/https')
    const domain = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '') || undefined
    return { url: trimmed, ...(domain ? { domain } : {}) }
  } catch (err) {
    if (err && typeof err === 'object' && 'statusCode' in err) throw err
    return { url: trimmed }
  }
}

function deriveUniqueId(seed: string, kind: PrivateVaultKind, taken: ReadonlySet<string>): string {
  let base = seed.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-')
  if (!base || !/^[a-z]/.test(base)) base = `${kind}-${base || 'item'}`
  if (base.length < 2) base = `${base}-1`
  base = base.slice(0, 32).replace(/[-_]+$/g, '') || `${kind}-item`
  if (!taken.has(base)) return base
  for (let i = 2; i < 1000; i++) {
    const suffix = `-${i}`
    const candidate = `${base.slice(0, 32 - suffix.length).replace(/[-_]+$/g, '')}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  throw httpErr(409, '无法派生唯一条目 ID，请显式指定 id')
}

function maskItemSecret(kind: PrivateVaultKind, raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined
  return kind === 'note' ? `NOTE · ${raw.trim().length} chars` : maskSecret(raw)
}

export class PrivateVaultStore {
  private readonly now: () => Date

  constructor(
    private readonly store: StateStore,
    readonly vault: ConnectorVault,
    opts?: { readonly now?: () => Date },
  ) {
    this.now = opts?.now ?? (() => new Date())
  }

  private load(): StoredPrivateVaultItem[] {
    return this.store.getRaw<StoredPrivateVaultItem[]>(KV_VAULT_ITEMS) ?? []
  }

  private save(list: readonly StoredPrivateVaultItem[]): void {
    this.store.setRaw(KV_VAULT_ITEMS, [...list])
  }

  private safeVaultGet(id: string): string | undefined {
    try { return this.vault.get(id) } catch (err) { if (err instanceof VaultLockedError) return undefined; throw err }
  }

  private safeVaultHas(id: string): boolean {
    try { return this.vault.has(id) } catch (err) { if (err instanceof VaultLockedError) return false; throw err }
  }

  private toPublic(item: StoredPrivateVaultItem): PublicPrivateVaultItemView {
    const secret = this.safeVaultGet(vaultItemSecretKey(item.id, 'secret'))
    const secretMasked = maskItemSecret(item.kind, secret)
    const totpConfigured = this.safeVaultHas(vaultItemSecretKey(item.id, 'totp'))
    const notesConfigured = item.kind === 'login' ? this.safeVaultHas(vaultItemSecretKey(item.id, 'notes')) : undefined
    return {
      ...item,
      agentPolicy: 'human_only',
      secretConfigured: Boolean(secret),
      ...(secretMasked ? { secretMasked } : {}),
      totpConfigured,
      ...(notesConfigured !== undefined ? { notesConfigured } : {}),
    }
  }

  listPublic(): PublicPrivateVaultItemView[] {
    return this.load().map(item => this.toPublic(item))
  }

  getPublic(id: string): PublicPrivateVaultItemView | undefined {
    const found = this.load().find(item => item.id === id)
    return found ? this.toPublic(found) : undefined
  }

  upsert(input: UpsertPrivateVaultItemInput): PublicPrivateVaultItemView {
    const list = this.load()
    const taken = new Set(list.map(x => x.id))
    const rawId = input.id?.trim().toLowerCase()
    const existing = rawId ? list.find(x => x.id === rawId) : undefined
    const kind: PrivateVaultKind = input.kind ?? existing?.kind ?? 'login'
    if (!VALID_KINDS.has(kind)) throw httpErr(400, 'kind 仅支持 login / note')
    if (input.matchRule !== undefined && !VALID_RULES.has(input.matchRule)) throw httpErr(400, 'matchRule 非法')
    const urlInfo = input.url !== undefined ? parseUrlDomain(input.url) : { url: existing?.url, domain: existing?.domain }
    const domain = (input.domain !== undefined ? input.domain.trim().toLowerCase() : urlInfo.domain) || undefined
    const nameSeed = input.name?.trim() || existing?.name || domain || input.username?.trim() || ''
    const id = rawId ? (ID_RE.test(rawId) ? rawId : (() => { throw httpErr(400, '条目 ID 须为 2–32 位小写字母、数字、- 或 _ 且以字母开头') })())
      : deriveUniqueId(nameSeed || kind, kind, taken)
    const name = (nameSeed || id).slice(0, 80)
    const normTotp = !input.clearTotp && typeof input.totpSecret === 'string' && input.totpSecret.trim()
      ? normalizeTotpSecret(input.totpSecret)
      : undefined
    const nowIso = this.now().toISOString()
    const username = kind === 'login' ? ((input.username !== undefined ? input.username : existing?.username)?.trim().slice(0, 120) || undefined) : undefined
    const matchRule = kind === 'login' ? (input.matchRule ?? existing?.matchRule ?? (domain ? 'base_domain' : undefined)) : undefined
    const next: StoredPrivateVaultItem = {
      id, kind, name,
      ...(kind === 'login' && urlInfo.url ? { url: urlInfo.url } : {}),
      ...(kind === 'login' && domain ? { domain } : {}),
      ...(matchRule ? { matchRule } : {}),
      ...(username ? { username } : {}),
      agentPolicy: 'human_only',
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    }
    if (input.clearSecret) this.vault.delete(vaultItemSecretKey(id, 'secret'))
    else if (typeof input.secret === 'string' && input.secret.trim()) this.vault.set(vaultItemSecretKey(id, 'secret'), input.secret.trim())
    if (input.clearTotp) this.vault.delete(vaultItemSecretKey(id, 'totp'))
    else if (normTotp) this.vault.set(vaultItemSecretKey(id, 'totp'), normTotp)
    if (input.clearNotes) this.vault.delete(vaultItemSecretKey(id, 'notes'))
    else if (kind === 'login' && typeof input.notes === 'string' && input.notes.trim()) this.vault.set(vaultItemSecretKey(id, 'notes'), input.notes.trim())
    this.save([...list.filter(x => x.id !== id), next])
    return this.toPublic(next)
  }

  remove(id: string): boolean {
    const list = this.load()
    if (!list.some(x => x.id === id)) return false
    this.save(list.filter(x => x.id !== id))
    this.vault.delete(vaultItemSecretKey(id, 'secret'))
    this.vault.delete(vaultItemSecretKey(id, 'totp'))
    this.vault.delete(vaultItemSecretKey(id, 'notes'))
    return true
  }

  reveal(id: string, field: VaultRevealField = 'secret', nowMs = this.now().getTime()): VaultRevealResult {
    if (!VALID_FIELDS.has(field)) throw httpErr(400, 'field 仅支持 secret / totp / notes')
    const found = this.load().find(x => x.id === id)
    if (!found) throw httpErr(404, `未找到凭据条目: ${id}`)
    const raw = this.vault.get(vaultItemSecretKey(id, field))
    if (!raw) throw httpErr(404, `该条目未配置 ${field}`)
    const item = this.toPublic(found)
    if (field === 'totp') {
      const totp = generateTotpCode(raw, nowMs)
      return { item, totpCode: totp.code, periodSec: totp.periodSec, remainingSec: totp.remainingSec }
    }
    return { item, value: raw }
  }
}
