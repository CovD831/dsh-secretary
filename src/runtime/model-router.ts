/** 同协议模型路由有状态调度器：sentAt 并发防雪崩、4 档选路、Cache-Aware 亲和与 60 条只读轨迹。 */
import type { AffinityMode, ProviderApiProtocol, RoutingStrategy } from './provider-store.ts'
import { modelFamilyOf, type FailureVerdict, type RequestContextInfo } from './model-routing-rules.ts'

export {
  classifyUpstreamFailure, cooldownFromHeaders, inspectRequestContext, mapModel, modelFamilyOf, parseDurationMs,
  CREDIT_COOLDOWN_MS, HEADER_COOLDOWN_CAP_MS, QUOTA_COOLDOWN_MS, RATE_BACKOFF_BASE_MS, RATE_BACKOFF_MAX_MS,
  TRANSIENT_COOLDOWN_MS, TRANSIENT_MAX_MS,
  type FailureVerdict, type HttpHeaderBag, type RequestContextInfo,
} from './model-routing-rules.ts'

export const CACHE_WORTH_TOKENS = 1024
export const CACHE_TTL_MS = 5 * 60_000
export const STICK_TTL_MS = 24 * 60 * 60_000
const TRACE_LIMIT = 60, STICK_LIMIT = 4096, USAGE_HALF_LIFE_MS = 3600_000, SPEED_TTL_MS = 3600_000

export interface RouteCandidate {
  readonly id: string; readonly providerId: string; readonly keyId: string; readonly api: ProviderApiProtocol
  readonly baseUrl: string; readonly apiKey: string; readonly model: string; readonly weight: number; readonly label: string
}

export interface CandidateRuntimeState {
  strikes: number; cooldownUntil: number; cooldownKind?: 'rate' | 'transient' | 'credit' | 'auth'; disabled: boolean
  lastError?: string; lastStatus?: number; lastOkAt?: number; lastUsedAt?: number; lastFailAt?: number
  latencyMs?: number; lastSpeedAt?: number; decayedTokens: number; lastUsageAt: number
}

export interface AffinityTrace {
  readonly mode: AffinityMode; readonly withinTurn: boolean; readonly kept: boolean
  readonly why: 'session' | 'turn' | 'cache' | 'off' | 'first' | 'gone' | 'resting' | 'new-turn' | 'no-cache' | 'cold'
  readonly lastCandidateId?: string; readonly cacheRead?: number
}

export interface RouteTryTrace {
  readonly candidateId: string; readonly label: string; readonly model: string; readonly status?: number
  readonly durationMs: number; readonly ok: boolean; readonly error?: string; readonly verdict?: string
}

export interface RouteTraceEntry {
  readonly id: number; readonly at: string; readonly targetId: string; readonly requestedModel: string
  readonly strategy: RoutingStrategy; readonly affinity: AffinityTrace; readonly lockedFamily?: string
  readonly tries: readonly RouteTryTrace[]; readonly winnerId?: string; readonly status: number
  readonly durationMs: number; readonly tokens?: number
}

export class ModelRouter {
  private readonly states = new Map<string, CandidateRuntimeState>()
  private readonly wrr = new Map<string, Map<string, number>>()
  private readonly fastCounts = new Map<string, number>()
  private readonly fastCursors = new Map<string, number>()
  private readonly sticks = new Map<string, { candidateId: string; model: string; at: number; cacheRead: number }>()
  private readonly traces: RouteTraceEntry[] = []
  private traceSeq = 0

  constructor(private readonly now: () => number = () => Date.now()) {}

  private getOrCreate(id: string): CandidateRuntimeState {
    let s = this.states.get(id)
    if (!s) { s = { strikes: 0, cooldownUntil: 0, disabled: false, decayedTokens: 0, lastUsageAt: 0 }; this.states.set(id, s) }
    return s
  }

  decayedLoad(id: string, now = this.now()): number {
    const s = this.states.get(id)
    if (!s || s.decayedTokens <= 0) return 0
    return s.decayedTokens * Math.pow(2, -Math.max(0, now - s.lastUsageAt) / USAGE_HALF_LIFE_MS)
  }

  private orderRotate(targetId: string, ready: Array<{ c: RouteCandidate; idx: number }>): void {
    let wMap = this.wrr.get(targetId)
    if (!wMap) { wMap = new Map(); this.wrr.set(targetId, wMap) }
    let total = 0, bestPos = 0, bestWeight = -Infinity
    for (let i = 0; i < ready.length; i++) {
      const r = ready[i]!, w = Math.max(1, Math.round(r.c.weight || 1))
      const cur = (wMap.get(r.c.id) ?? 0) + w
      wMap.set(r.c.id, cur)
      total += w
      if (cur > bestWeight || (cur === bestWeight && r.idx < ready[bestPos]!.idx)) { bestWeight = cur; bestPos = i }
    }
    wMap.set(ready[bestPos]!.c.id, bestWeight - total)
    if (bestPos > 0) ready.push(...ready.splice(0, bestPos))
  }

  private orderFast(targetId: string, ready: Array<{ c: RouteCandidate; idx: number }>, now: number, kept: boolean): Array<{ c: RouteCandidate; idx: number }> {
    const measured: Array<{ c: RouteCandidate; idx: number; lat: number }> = [], unmeasured: Array<{ c: RouteCandidate; idx: number }> = []
    for (const r of ready) {
      const s = this.states.get(r.c.id)
      if (s?.latencyMs !== undefined && s.lastSpeedAt !== undefined && now - s.lastSpeedAt <= SPEED_TTL_MS) measured.push({ ...r, lat: s.latencyMs })
      else unmeasured.push(r)
    }
    if (measured.length > 1) {
      const cutoff = Math.min(...measured.map(m => m.lat)) * 1.1
      const top = measured.filter(m => m.lat <= cutoff).sort((a, b) => a.idx - b.idx)
      const rest = measured.filter(m => m.lat > cutoff).sort((a, b) => a.lat - b.lat || a.idx - b.idx)
      measured.splice(0, measured.length, ...top, ...rest)
    }
    if (!kept && ready.length > 1 && unmeasured.length > 0) {
      const count = (this.fastCounts.get(targetId) ?? 0) + 1
      this.fastCounts.set(targetId, count)
      if (count % 5 === 0) {
        const cur = this.fastCursors.get(targetId) ?? 0
        const pickIdx = cur % unmeasured.length
        this.fastCursors.set(targetId, cur + 1)
        const picked = unmeasured[pickIdx]!
        return [picked, ...measured, ...unmeasured.filter((_, i) => i !== pickIdx)]
      }
    }
    return [...measured, ...unmeasured]
  }

  planRoute(input: {
    readonly targetId: string; readonly strategy: RoutingStrategy; readonly affinityMode: AffinityMode
    readonly candidates: readonly RouteCandidate[]; readonly ctx: RequestContextInfo
  }): { readonly ordered: RouteCandidate[]; readonly affinity: AffinityTrace; readonly lockedFamily?: string } {
    const now = this.now()
    const nonDisabled = input.candidates.filter(c => !this.states.get(c.id)?.disabled)
    if (nonDisabled.length === 0) {
      return { ordered: [], affinity: { mode: input.affinityMode, withinTurn: input.ctx.withinTurn, kept: false, why: 'gone' } }
    }
    let ready: Array<{ c: RouteCandidate; idx: number }> = []
    const cooling: Array<{ c: RouteCandidate; until: number }> = []
    nonDisabled.forEach((c, idx) => {
      const s = this.states.get(c.id)
      if (s && s.cooldownUntil > now) cooling.push({ c, until: s.cooldownUntil })
      else ready.push({ c, idx })
    })
    cooling.sort((a, b) => a.until - b.until)

    const rawStick = this.sticks.get(`${input.targetId}|${input.ctx.sessionKey}`)
    const stick = rawStick && now - rawStick.at <= STICK_TTL_MS ? rawStick : undefined
    const readyHit = stick ? ready.some(r => r.c.id === stick.candidateId) : false
    const inCooling = stick ? cooling.some(r => r.c.id === stick.candidateId) : false

    let why: AffinityTrace['why']
    if (input.affinityMode === 'off') why = 'off'
    else if (!stick) why = 'first'
    else if (inCooling) why = 'resting'
    else if (!readyHit) why = 'gone'
    else if (input.affinityMode === 'session') why = 'session'
    else if (input.ctx.withinTurn) why = 'turn'
    else if (input.affinityMode === 'turn') why = 'new-turn'
    else if (stick.cacheRead < CACHE_WORTH_TOKENS) why = 'no-cache'
    else if (now - stick.at > CACHE_TTL_MS) why = 'cold'
    else why = 'cache'

    const kept = why === 'session' || why === 'turn' || why === 'cache'
    if (input.strategy === 'rotate' && !kept && ready.length > 1) this.orderRotate(input.targetId, ready)
    else if (input.strategy === 'fast' && ready.length > 1) ready = this.orderFast(input.targetId, ready, now, kept)
    else if (input.strategy === 'least-used' && ready.length > 1) {
      ready.sort((a, b) => this.decayedLoad(a.c.id, now) - this.decayedLoad(b.c.id, now) || a.idx - b.idx)
    }
    if (kept) {
      const kIdx = ready.findIndex(r => r.c.id === stick!.candidateId)
      if (kIdx > 0) ready.unshift(...ready.splice(kIdx, 1))
    }

    let ordered = [...ready.map(r => r.c), ...cooling.map(r => r.c)], lockedFamily: string | undefined
    if (input.ctx.withinTurn && ordered.length > 1) {
      const fam = modelFamilyOf(stick?.model || ordered[0]!.model)
      const sameFam = ordered.filter(c => modelFamilyOf(c.model) === fam)
      if (sameFam.length > 0) { ordered = sameFam; lockedFamily = fam }
    }
    return {
      ordered,
      affinity: { mode: input.affinityMode, withinTurn: input.ctx.withinTurn, kept, why, ...(stick ? { lastCandidateId: stick.candidateId, cacheRead: stick.cacheRead } : {}) },
      ...(lockedFamily ? { lockedFamily } : {}),
    }
  }

  recordFail(candidateId: string, verdict: FailureVerdict, status: number | undefined, error: string, sentAt: number): void {
    const now = this.now(), s = this.getOrCreate(candidateId)
    s.lastStatus = status; s.lastError = error.slice(0, 300); s.lastUsedAt = now
    if (verdict.action !== 'switch') return
    const stampede = s.lastFailAt !== undefined && sentAt <= s.lastFailAt
    s.lastFailAt = now
    if (verdict.kind === 'auth') { s.disabled = true; s.cooldownKind = 'auth'; return }
    const nextUntil = now + verdict.cooldownMs
    if (!stampede) s.strikes += 1
    if (verdict.kind === 'credit' || nextUntil >= s.cooldownUntil) s.cooldownKind = verdict.kind
    s.cooldownUntil = Math.max(s.cooldownUntil, nextUntil)
  }

  recordSuccess(candidateId: string, latencyMs: number, tokensUsed: number, sentAt: number): void {
    const now = this.now(), s = this.getOrCreate(candidateId)
    s.decayedTokens = this.decayedLoad(candidateId, now) + Math.max(1, tokensUsed)
    s.lastUsageAt = now; s.lastUsedAt = now; s.lastSpeedAt = now
    s.latencyMs = s.latencyMs === undefined ? latencyMs : Math.round(s.latencyMs * 0.7 + latencyMs * 0.3)
    if (s.lastFailAt !== undefined && s.lastFailAt >= sentAt) { s.lastOkAt = now; return }
    s.strikes = 0; s.cooldownUntil = 0; s.cooldownKind = undefined; s.lastError = undefined; s.lastStatus = 200; s.lastOkAt = now
  }

  recordAffinity(targetId: string, sessionKey: string, candidateId: string, model: string, cacheRead = 0): void {
    this.sticks.set(`${targetId}|${sessionKey}`, { candidateId, model, at: this.now(), cacheRead })
    if (this.sticks.size > STICK_LIMIT) {
      const oldest = this.sticks.keys().next().value
      if (oldest) this.sticks.delete(oldest)
    }
  }

  pushTrace(entry: Omit<RouteTraceEntry, 'id'>): RouteTraceEntry {
    const full: RouteTraceEntry = { id: ++this.traceSeq, ...entry }
    this.traces.push(full)
    if (this.traces.length > TRACE_LIMIT) this.traces.shift()
    return full
  }

  getTraces(): RouteTraceEntry[] { return [...this.traces] }

  getStatesSnapshot(now = this.now()): Record<string, CandidateRuntimeState & { readonly coolingMs: number }> {
    const out: Record<string, CandidateRuntimeState & { readonly coolingMs: number }> = {}
    for (const [id, s] of this.states.entries()) {
      out[id] = { ...s, decayedTokens: Math.round(this.decayedLoad(id, now)), coolingMs: Math.max(0, s.cooldownUntil - now) }
    }
    return out
  }

  reset(candidateId?: string): void {
    if (candidateId) { this.states.delete(candidateId); for (const m of this.wrr.values()) m.delete(candidateId) }
    else { this.states.clear(); this.wrr.clear(); this.fastCounts.clear(); this.fastCursors.clear() }
  }
}
