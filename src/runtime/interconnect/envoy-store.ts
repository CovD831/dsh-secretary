import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { StateStore } from '../../storage/state-store.ts'
import { maskSecret } from '../connectors/vault.ts'
import {
  A2A_DEFAULT_MAX_HOPS, A2A_DEFAULT_WAIT_MS, A2A_TOKEN_PREFIX,
  InterconnectConfigSchema, OutboundPeerRefSchema, PeerEnvoyProfileSchema,
  type A2aTaskRecord, type InboundPeerGrant, type InboundPeerGrantView,
  type InterconnectConfig, type IssuedInboundPeerGrant,
  type OutboundPeerRef, type PeerEnvoyProfile,
} from './types.ts'

const KV_CONFIG = 'v88-interconnect-config'
const KV_ENVOYS = 'v88-interconnect-envoys'
const KV_GRANTS = 'v88-interconnect-grants'
const KV_PEERS = 'v88-interconnect-peers'
const KV_TASKS = 'v88-interconnect-tasks'
const MAX_TASKS = 500

const sha256Hex = (raw: string): string => createHash('sha256').update(raw, 'utf8').digest('hex')
const sha256Buf = (raw: string): Buffer => createHash('sha256').update(raw, 'utf8').digest()
const dayKey = (d: Date): string => d.toISOString().slice(0, 10)
const toGrantView = ({ tokenHash: _h, ...view }: InboundPeerGrant): InboundPeerGrantView => view
const cleanPublicTopics = (list?: readonly string[]): string[] =>
  [...new Set((list ?? []).map(t => t.trim()).filter(t => t.startsWith('public:')))]
const cleanStrings = (list?: readonly string[]): string[] =>
  [...new Set((list ?? []).map(w => w.trim()).filter(Boolean))]

const DEFAULT_CONFIG: InterconnectConfig = { enabled: false, maxHops: A2A_DEFAULT_MAX_HOPS, defaultWaitMs: A2A_DEFAULT_WAIT_MS }
const DEFAULT_ENVOY: PeerEnvoyProfile = {
  id: 'default', name: '默认外交分身',
  description: '仅访问显式授权的 public:* 公开记忆，越界请求交由主人人工拍板。',
  personaPrompt: '', allowedMemoryTopics: [], allowedWorkflowIds: [],
  dailyCallLimit: 50, dailyTokenBudget: 100_000,
}

export type QuotaReserveResult =
  | { readonly ok: true; readonly grant: InboundPeerGrantView }
  | { readonly ok: false; readonly reason: 'grant-not-found' | 'grant-revoked' | 'daily-call-limit' | 'daily-token-budget'; readonly detail: string }

export class PeerEnvoyStore {
  constructor(private readonly store: StateStore, private readonly now: () => Date = () => new Date()) {}

  private readArr<T>(key: string): T[] {
    const raw = this.store.getRaw<T[]>(key)
    return Array.isArray(raw) ? raw : []
  }

  getConfig(): InterconnectConfig {
    const raw = this.store.getRaw<Partial<InterconnectConfig>>(KV_CONFIG)
    if (!raw) return { ...DEFAULT_CONFIG }
    const parsed = InterconnectConfigSchema.safeParse(raw)
    return parsed.success ? parsed.data : { ...DEFAULT_CONFIG }
  }
  isEnabled(): boolean { return this.getConfig().enabled }
  setConfig(patch: Partial<InterconnectConfig>): InterconnectConfig {
    const next = InterconnectConfigSchema.parse({ ...this.getConfig(), ...patch })
    this.store.setRaw(KV_CONFIG, next)
    return next
  }

  listEnvoys(): PeerEnvoyProfile[] {
    const items = this.readArr<PeerEnvoyProfile>(KV_ENVOYS)
    return items.length > 0 ? items : [{ ...DEFAULT_ENVOY }]
  }
  getEnvoy(id: string): PeerEnvoyProfile | undefined {
    const clean = id.trim(), items = this.readArr<PeerEnvoyProfile>(KV_ENVOYS)
    return items.find(e => e.id === clean) ?? (clean === DEFAULT_ENVOY.id && items.length === 0 ? { ...DEFAULT_ENVOY } : undefined)
  }
  upsertEnvoy(profile: PeerEnvoyProfile): PeerEnvoyProfile {
    const valid = PeerEnvoyProfileSchema.parse(profile), items = this.readArr<PeerEnvoyProfile>(KV_ENVOYS)
    const idx = items.findIndex(e => e.id === valid.id)
    if (idx >= 0) items[idx] = valid; else items.push(valid)
    this.store.setRaw(KV_ENVOYS, items)
    return valid
  }
  deleteEnvoy(id: string): boolean {
    const items = this.readArr<PeerEnvoyProfile>(KV_ENVOYS), next = items.filter(e => e.id !== id)
    if (next.length === items.length) return false
    this.store.setRaw(KV_ENVOYS, next); return true
  }

  listGrants(): InboundPeerGrantView[] { return this.readArr<InboundPeerGrant>(KV_GRANTS).map(toGrantView) }
  getGrant(id: string): InboundPeerGrantView | undefined {
    const found = this.readArr<InboundPeerGrant>(KV_GRANTS).find(g => g.id === id)
    return found ? toGrantView(found) : undefined
  }
  issueGrant(input: {
    readonly name: string; readonly envoyId?: string
    readonly allowedMemoryTopics?: readonly string[]; readonly allowedWorkflowIds?: readonly string[]
    readonly dailyCallLimit?: number; readonly dailyTokenBudget?: number
  }): IssuedInboundPeerGrant {
    const envoyId = (input.envoyId ?? DEFAULT_ENVOY.id).trim(), envoy = this.getEnvoy(envoyId)
    if (!envoy) throw Object.assign(new Error(`未知外交分身: ${envoyId}`), { statusCode: 404 })
    const plaintextToken = `${A2A_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`, nowDate = this.now()
    const rec: InboundPeerGrant = {
      id: `grant_${randomBytes(6).toString('hex')}`,
      name: input.name.trim().slice(0, 64) || '外部节点',
      envoyId, tokenHash: sha256Hex(plaintextToken), tokenMask: maskSecret(plaintextToken) ?? '***',
      allowedMemoryTopics: cleanPublicTopics(input.allowedMemoryTopics),
      allowedWorkflowIds: cleanStrings(input.allowedWorkflowIds),
      dailyCallLimit: input.dailyCallLimit ?? envoy.dailyCallLimit,
      dailyTokenBudget: input.dailyTokenBudget ?? envoy.dailyTokenBudget,
      revoked: false, createdAt: nowDate.toISOString(), usageDay: dayKey(nowDate), callsToday: 0, tokensToday: 0,
    }
    this.store.atomic(() => { this.store.setRaw(KV_GRANTS, [...this.readArr<InboundPeerGrant>(KV_GRANTS), rec]) })
    return { grant: toGrantView(rec), plaintextToken }
  }
  updateGrant(id: string, patch: {
    readonly name?: string; readonly allowedMemoryTopics?: readonly string[]; readonly allowedWorkflowIds?: readonly string[]
    readonly dailyCallLimit?: number; readonly dailyTokenBudget?: number; readonly revoked?: boolean
  }): InboundPeerGrantView | undefined {
    let updated: InboundPeerGrant | undefined
    this.store.atomic(() => {
      const grants = this.readArr<InboundPeerGrant>(KV_GRANTS), idx = grants.findIndex(g => g.id === id)
      if (idx < 0) return
      const cur = grants[idx]!
      updated = {
        ...cur,
        ...(patch.name !== undefined ? { name: patch.name.trim().slice(0, 64) || cur.name } : {}),
        ...(patch.allowedMemoryTopics !== undefined ? { allowedMemoryTopics: cleanPublicTopics(patch.allowedMemoryTopics) } : {}),
        ...(patch.allowedWorkflowIds !== undefined ? { allowedWorkflowIds: cleanStrings(patch.allowedWorkflowIds) } : {}),
        ...(patch.dailyCallLimit !== undefined ? { dailyCallLimit: Math.max(0, Math.floor(patch.dailyCallLimit)) } : {}),
        ...(patch.dailyTokenBudget !== undefined ? { dailyTokenBudget: Math.max(0, Math.floor(patch.dailyTokenBudget)) } : {}),
        ...(patch.revoked !== undefined ? { revoked: Boolean(patch.revoked) } : {}),
      }
      grants[idx] = updated
      this.store.setRaw(KV_GRANTS, grants)
    })
    return updated ? toGrantView(updated) : undefined
  }
  revokeGrant(id: string): boolean { return Boolean(this.updateGrant(id, { revoked: true })) }

  verifyBearerToken(rawToken: string | undefined): InboundPeerGrantView | null {
    const token = rawToken?.trim() ?? ''
    if (!token || !token.startsWith(A2A_TOKEN_PREFIX)) return null
    const actual = sha256Buf(token), grants = this.readArr<InboundPeerGrant>(KV_GRANTS)
    let matched: InboundPeerGrant | undefined
    for (const g of grants) {
      if (g.revoked) continue
      const expected = Buffer.from(g.tokenHash, 'hex')
      if (expected.length === actual.length && timingSafeEqual(actual, expected)) matched = g
    }
    if (!matched) return null
    const nowIso = this.now().toISOString()
    this.store.atomic(() => {
      const latest = this.readArr<InboundPeerGrant>(KV_GRANTS), idx = latest.findIndex(g => g.id === matched!.id)
      if (idx >= 0 && !latest[idx]!.revoked) {
        latest[idx] = { ...latest[idx]!, lastUsedAt: nowIso }
        this.store.setRaw(KV_GRANTS, latest)
      }
    })
    return toGrantView(matched)
  }

  reserveQuota(grantId: string, estimatedTokens = 0): QuotaReserveResult {
    const today = dayKey(this.now()), est = Math.max(0, Math.floor(estimatedTokens))
    return this.store.atomic(() => {
      const grants = this.readArr<InboundPeerGrant>(KV_GRANTS), idx = grants.findIndex(g => g.id === grantId)
      if (idx < 0) return { ok: false, reason: 'grant-not-found', detail: '授权不存在' }
      const cur = grants[idx]!
      if (cur.revoked) return { ok: false, reason: 'grant-revoked', detail: '授权已吊销' }
      const envoy = this.getEnvoy(cur.envoyId)
      const callLimit = envoy ? Math.min(cur.dailyCallLimit, envoy.dailyCallLimit) : cur.dailyCallLimit
      const tokenLimit = envoy ? Math.min(cur.dailyTokenBudget, envoy.dailyTokenBudget) : cur.dailyTokenBudget
      const callsToday = cur.usageDay === today ? cur.callsToday : 0
      const tokensToday = cur.usageDay === today ? cur.tokensToday : 0
      if (callsToday + 1 > callLimit) return { ok: false, reason: 'daily-call-limit', detail: `超出日调用上限 (${callLimit})` }
      if (tokensToday + est > tokenLimit) return { ok: false, reason: 'daily-token-budget', detail: `超出日 Token 预算 (${tokenLimit})` }
      const next: InboundPeerGrant = { ...cur, usageDay: today, callsToday: callsToday + 1, tokensToday: tokensToday + est, lastUsedAt: this.now().toISOString() }
      grants[idx] = next
      this.store.setRaw(KV_GRANTS, grants)
      return { ok: true, grant: toGrantView(next) }
    })
  }

  addTokensUsed(grantId: string, deltaTokens: number): void {
    const delta = Math.max(0, Math.floor(deltaTokens))
    if (delta === 0) return
    const today = dayKey(this.now())
    this.store.atomic(() => {
      const grants = this.readArr<InboundPeerGrant>(KV_GRANTS), idx = grants.findIndex(g => g.id === grantId)
      if (idx < 0) return
      const cur = grants[idx]!
      grants[idx] = { ...cur, usageDay: today, tokensToday: (cur.usageDay === today ? cur.tokensToday : 0) + delta }
      this.store.setRaw(KV_GRANTS, grants)
    })
  }

  listPeers(): OutboundPeerRef[] { return this.readArr<OutboundPeerRef>(KV_PEERS) }
  getPeer(id: string): OutboundPeerRef | undefined { return this.listPeers().find(p => p.id === id) }
  upsertPeer(ref: OutboundPeerRef): OutboundPeerRef {
    const valid = OutboundPeerRefSchema.parse(ref), items = this.listPeers()
    const idx = items.findIndex(p => p.id === valid.id)
    if (idx >= 0) items[idx] = valid; else items.push(valid)
    this.store.setRaw(KV_PEERS, items); return valid
  }
  deletePeer(id: string): boolean {
    const items = this.listPeers(), next = items.filter(p => p.id !== id)
    if (next.length === items.length) return false
    this.store.setRaw(KV_PEERS, next); return true
  }

  private writeTasks(tasks: readonly A2aTaskRecord[]): void {
    this.store.setRaw(KV_TASKS, tasks.length > MAX_TASKS ? tasks.slice(tasks.length - MAX_TASKS) : tasks)
  }
  createTask(input: {
    readonly grantId: string; readonly envoyId: string; readonly requestText: string
    readonly contextId?: string; readonly hop: number; readonly trace: readonly string[]
  }): A2aTaskRecord {
    const nowIso = this.now().toISOString()
    const task: A2aTaskRecord = {
      id: `a2a_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      grantId: input.grantId, envoyId: input.envoyId, status: 'working', requestText: input.requestText,
      ...(input.contextId ? { contextId: input.contextId } : {}),
      tokensUsed: 0, hop: input.hop, trace: [...input.trace], createdAt: nowIso, updatedAt: nowIso,
    }
    this.store.atomic(() => { this.writeTasks([...this.readArr<A2aTaskRecord>(KV_TASKS), task]) })
    return task
  }
  getTask(id: string): A2aTaskRecord | undefined { return this.readArr<A2aTaskRecord>(KV_TASKS).find(t => t.id === id) }
  getTaskForGrant(id: string, grantId: string): A2aTaskRecord | undefined {
    const task = this.getTask(id)
    return task && task.grantId === grantId ? task : undefined
  }
  findTaskByRulingId(rulingId: string): A2aTaskRecord | undefined {
    return this.readArr<A2aTaskRecord>(KV_TASKS).find(t => t.rulingId === rulingId)
  }
  listTasks(limit = 100): A2aTaskRecord[] {
    const tasks = this.readArr<A2aTaskRecord>(KV_TASKS)
    return tasks.slice(Math.max(0, tasks.length - Math.max(1, limit))).reverse()
  }
  updateTask(id: string, patch: Partial<Omit<A2aTaskRecord, 'id' | 'grantId' | 'envoyId' | 'createdAt'>>): A2aTaskRecord | undefined {
    let next: A2aTaskRecord | undefined
    this.store.atomic(() => {
      const tasks = this.readArr<A2aTaskRecord>(KV_TASKS), idx = tasks.findIndex(t => t.id === id)
      if (idx < 0) return
      next = { ...tasks[idx]!, ...patch, updatedAt: this.now().toISOString() }
      tasks[idx] = next
      this.writeTasks(tasks)
    })
    return next
  }
  reconcileOnBoot(): number {
    let changed = 0
    this.store.atomic(() => {
      const tasks = this.readArr<A2aTaskRecord>(KV_TASKS), nowIso = this.now().toISOString()
      const next = tasks.map(t => (t.status !== 'working' ? t : (changed += 1, { ...t, status: 'failed' as const, error: t.error ?? '服务重启，执行已中断', updatedAt: nowIso })))
      if (changed > 0) this.writeTasks(next)
    })
    return changed
  }
}
