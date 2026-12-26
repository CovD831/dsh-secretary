/** 持久运营账号工位注册表与单账号互斥租约（隔离 TaskSpace `dsh:acct:<id>`，防并发抢号风控）。 */
import { isIP } from 'node:net'
import type { StateStore } from '../../storage/state-store.ts'
import { isBlockedIp } from '../web-ssrf.ts'

export type EgoAccountPlatform = 'xiaohongshu' | 'douyin' | 'goofish' | 'muse' | 'custom'
export type EgoAccountHealth = 'ready' | 'needs_login' | 'cooldown'

export interface EgoAccountLease {
  readonly holderId: string
  readonly holderTitle: string
  readonly acquiredAt: string
}

export interface EgoAccountRecord {
  readonly id: string
  readonly name: string
  readonly platform: EgoAccountPlatform
  readonly homeUrl: string
  readonly spaceName: string
  readonly health: EgoAccountHealth
  readonly notes?: string
  readonly lastUrl?: string
  readonly lastTitle?: string
  readonly lastScreenshotFile?: string
  readonly lastUsedAt?: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PublicEgoAccountView extends EgoAccountRecord {
  readonly lease?: EgoAccountLease
}

export interface EgoAccountPreset {
  readonly id: string
  readonly name: string
  readonly platform: EgoAccountPlatform
  readonly homeUrl: string
}

export const EGO_ACCOUNT_PRESETS: readonly EgoAccountPreset[] = [
  { id: 'xhs-main', name: '小红书创作号', platform: 'xiaohongshu', homeUrl: 'https://creator.xiaohongshu.com/publish/publish' },
  { id: 'douyin-main', name: '抖音创作者中心', platform: 'douyin', homeUrl: 'https://creator.douyin.com/' },
  { id: 'goofish-main', name: '闲鱼工作台', platform: 'goofish', homeUrl: 'https://www.goofish.com/' },
  { id: 'muse-cloud', name: 'Muse 云算力工位', platform: 'muse', homeUrl: 'https://www.muse.ai/' },
]

export const MAX_EGO_ACCOUNTS = 24
const KV_ACCOUNTS = 'v811-ego-accounts'
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/
const PLATFORMS = new Set<EgoAccountPlatform>(['xiaohongshu', 'douyin', 'goofish', 'muse', 'custom'])
const HEALTHS = new Set<EgoAccountHealth>(['ready', 'needs_login', 'cooldown'])
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

export function buildEgoAccountSpaceName(accountId: string): string {
  const clean = accountId.trim().toLowerCase()
  if (!ACCOUNT_ID_RE.test(clean) || clean.startsWith('tk-') || clean.startsWith('th-')) {
    throw httpErr(400, `账号工位 ID 非法（需 2-32 位小写字母/数字/_/-，禁 tk-/th- 前缀）: ${accountId}`)
  }
  return `dsh:acct:${clean}`
}

function assertPublicHomeUrl(raw: string): string {
  let u: URL
  try { u = new URL(raw.trim()) } catch { throw httpErr(400, `入口网址格式非法: ${raw}`) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw httpErr(400, '入口网址仅支持 http 或 https')
  if (u.username || u.password) throw httpErr(400, '入口网址禁止内嵌账号密码')
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    throw httpErr(400, `账号工位入口禁止指向本机地址: ${h}`)
  }
  if (isIP(h) !== 0 && isBlockedIp(h)) throw httpErr(400, `账号工位入口禁止指向私网 IP: ${h}`)
  return u.toString()
}

export class EgoAccountRegistry {
  private readonly store: StateStore
  private readonly leases = new Map<string, EgoAccountLease>()
  private readonly now: () => Date

  constructor(store: StateStore, now?: () => Date) { this.store = store; this.now = now ?? (() => new Date()) }

  private load(): EgoAccountRecord[] {
    const raw = this.store.getRaw<EgoAccountRecord[]>(KV_ACCOUNTS)
    return Array.isArray(raw) ? raw : []
  }

  private withLease(r: EgoAccountRecord): PublicEgoAccountView {
    const lease = this.leases.get(r.id)
    return lease ? { ...r, lease } : r
  }

  list(): PublicEgoAccountView[] { return this.load().map(r => this.withLease(r)) }

  get(id: string): PublicEgoAccountView | undefined {
    const found = this.load().find(r => r.id === id.trim().toLowerCase())
    return found ? this.withLease(found) : undefined
  }

  upsert(rawId: string, input: {
    readonly name?: string; readonly platform?: EgoAccountPlatform; readonly homeUrl?: string
    readonly health?: EgoAccountHealth; readonly notes?: string
  }): PublicEgoAccountView {
    const id = rawId.trim().toLowerCase(), spaceName = buildEgoAccountSpaceName(id)
    const nowIso = this.now().toISOString()
    const saved = this.store.atomic(() => {
      const list = this.load(), idx = list.findIndex(r => r.id === id), prev = idx >= 0 ? list[idx] : undefined
      if (!prev && list.length >= MAX_EGO_ACCOUNTS) throw httpErr(400, `持久账号工位已达上限（${MAX_EGO_ACCOUNTS} 个），请先清理旧工位`)
      const name = (input.name !== undefined ? input.name : prev?.name ?? '').trim()
      if (!name || name.length > 48) throw httpErr(400, '账号显示名称需为 1–48 个字符')
      const rawUrl = input.homeUrl !== undefined ? input.homeUrl : (prev?.homeUrl ?? '')
      if (!rawUrl.trim()) throw httpErr(400, '必须填写入口网址 homeUrl')
      const homeUrl = assertPublicHomeUrl(rawUrl)
      const platform = input.platform && PLATFORMS.has(input.platform) ? input.platform : (prev?.platform ?? 'custom')
      const health = input.health && HEALTHS.has(input.health) ? input.health : (prev?.health ?? 'needs_login')
      const notes = input.notes !== undefined ? input.notes.trim().slice(0, 200) : prev?.notes
      const rec: EgoAccountRecord = {
        ...(prev ?? { createdAt: nowIso }), id, name, platform, homeUrl, spaceName, health,
        ...(notes ? { notes } : {}), updatedAt: nowIso,
      }
      const next = [...list]; if (idx >= 0) next[idx] = rec; else next.push(rec)
      this.store.setRaw(KV_ACCOUNTS, next)
      return rec
    })
    return this.withLease(saved)
  }

  patchRuntimeState(rawId: string, patch: {
    readonly health?: EgoAccountHealth; readonly lastUrl?: string; readonly lastTitle?: string
    readonly lastScreenshotFile?: string; readonly lastUsedAt?: string
  }): void {
    const id = rawId.trim().toLowerCase()
    this.store.atomic(() => {
      const list = this.load(), idx = list.findIndex(r => r.id === id)
      if (idx < 0) return
      const cur = list[idx]!
      const next: EgoAccountRecord = {
        ...cur,
        ...(patch.health && HEALTHS.has(patch.health) ? { health: patch.health } : {}),
        ...(patch.lastUrl !== undefined ? { lastUrl: patch.lastUrl } : {}),
        ...(patch.lastTitle !== undefined ? { lastTitle: patch.lastTitle } : {}),
        ...(patch.lastScreenshotFile !== undefined ? { lastScreenshotFile: patch.lastScreenshotFile } : {}),
        ...(patch.lastUsedAt !== undefined ? { lastUsedAt: patch.lastUsedAt } : {}),
        updatedAt: this.now().toISOString(),
      }
      const copy = [...list]; copy[idx] = next; this.store.setRaw(KV_ACCOUNTS, copy)
    })
  }

  delete(rawId: string): boolean {
    const id = rawId.trim().toLowerCase()
    const lease = this.leases.get(id)
    if (lease) throw httpErr(409, `账号工位 ${id} 正由「${lease.holderTitle}」占用，无法删除`)
    return this.store.atomic(() => {
      const list = this.load(), next = list.filter(r => r.id !== id)
      if (next.length === list.length) return false
      this.store.setRaw(KV_ACCOUNTS, next)
      return true
    })
  }

  acquireLease(rawAccountId: string, holderId: string, holderTitle: string): PublicEgoAccountView {
    const id = rawAccountId.trim().toLowerCase(), acct = this.load().find(r => r.id === id)
    if (!acct) throw httpErr(404, `未找到持久账号工位: ${rawAccountId}`)
    const existing = this.leases.get(id)
    if (existing && existing.holderId !== holderId) {
      throw httpErr(409, `账号工位「${acct.name}」(${id}) 正由任务 ${existing.holderTitle} (${existing.holderId}) 执勤中，请等待其释放后再操作以防并发风控`)
    }
    const lease: EgoAccountLease = existing ?? { holderId, holderTitle, acquiredAt: this.now().toISOString() }
    this.leases.set(id, lease)
    return { ...acct, lease }
  }

  releaseLease(rawAccountId: string, holderId: string): void {
    const id = rawAccountId.trim().toLowerCase(), cur = this.leases.get(id)
    if (cur && cur.holderId === holderId) this.leases.delete(id)
  }

  releaseHolder(holderId: string): string[] {
    const released: string[] = []
    for (const [id, lease] of this.leases) {
      if (lease.holderId === holderId) { this.leases.delete(id); released.push(id) }
    }
    return released
  }
}
