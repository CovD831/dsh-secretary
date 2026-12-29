/** 请求前预算硬停闸（本地 00:00 切日 + 单工位防死循环 + 资产日上限 + unmeasured 诚实次数熔断）。 */
import { randomBytes } from 'node:crypto'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingManager } from './rulings.ts'

export type BudgetCategory = 'text' | 'media' | 'web_api'
export type BudgetCostStatus = 'measured' | 'unmeasured'
export const UNMEASURED_NOTICE = '费用未计量，按次数保护'

export interface BudgetConfig {
  readonly softRatio: number
  readonly threadHardUsd: number
  readonly dailyTextUsd: number
  readonly dailyMediaUsd: number
  readonly mediaTaskMaxCalls: number
  readonly mediaDailyMaxCalls: number
  readonly webApiDailyMaxCalls: number
  readonly textUnmeasuredTaskMaxCalls: number
  readonly textUnmeasuredDailyMaxCalls: number
}

interface CounterBucket {
  measuredUsd: number; calls: number; unmeasuredCalls: number; mediaCalls: number; tokens: number
}

interface OverrideBucket { extraUsd: number; extraCalls: number }

interface StoredBudgetLedger {
  dayKey: string
  dailyAssets: Record<string, CounterBucket>
  threads: Record<string, CounterBucket>
  dailyOverrides: Record<string, OverrideBucket>
  threadOverrides: Record<string, OverrideBucket>
  warnedKeys: string[]
}

export interface BudgetCheckResult {
  readonly allowed: boolean
  readonly statusCode?: 402
  readonly costStatus: BudgetCostStatus
  readonly warning?: string
  readonly reason?: string
  readonly notice?: string
  readonly rulingId?: string
}

export interface BudgetSnapshot {
  readonly dayKey: string
  readonly config: BudgetConfig
  readonly dailyAssets: Readonly<Record<string, CounterBucket>>
  readonly threads: Readonly<Record<string, CounterBucket>>
  readonly dailyOverrides: Readonly<Record<string, OverrideBucket>>
  readonly threadOverrides: Readonly<Record<string, OverrideBucket>>
}

export interface BudgetGateDeps {
  readonly store: StateStore
  readonly appender?: SpineAppender
  readonly bus?: RuntimeEventBus
  readonly rulings?: RulingManager
  readonly now?: () => Date
  readonly onThreadBlocked?: (threadId: string, prereq: { readonly kind: 'budget_exhausted'; readonly assetId?: string; readonly message: string; readonly rulingId?: string }) => void
  readonly onWarningFeed?: (message: string, meta: Record<string, unknown>) => void
}

const KV_BUDGET_CONFIG = 'v9-budget-config'
const KV_BUDGET_USAGE = 'v9-budget-usage'

export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  softRatio: 0.8,
  threadHardUsd: 2.0,
  dailyTextUsd: 10.0,
  dailyMediaUsd: 5.0,
  mediaTaskMaxCalls: 10,
  mediaDailyMaxCalls: 50,
  webApiDailyMaxCalls: 200,
  textUnmeasuredTaskMaxCalls: 200,
  textUnmeasuredDailyMaxCalls: 1000,
}

export function formatLocalDateKey(d: Date): string {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

const emptyBucket = (): CounterBucket => ({ measuredUsd: 0, calls: 0, unmeasuredCalls: 0, mediaCalls: 0, tokens: 0 })

export class BudgetGate {
  private readonly now: () => Date

  constructor(private readonly deps: BudgetGateDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  getConfig(): BudgetConfig {
    const saved = this.deps.store.getRaw<Partial<BudgetConfig>>(KV_BUDGET_CONFIG) ?? {}
    return { ...DEFAULT_BUDGET_CONFIG, ...saved }
  }

  updateConfig(patch: Partial<BudgetConfig>): BudgetSnapshot {
    const cur = this.getConfig()
    const next: BudgetConfig = { ...cur }
    for (const key of Object.keys(DEFAULT_BUDGET_CONFIG) as Array<keyof BudgetConfig>) {
      const val = patch[key]
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) (next as unknown as Record<string, number>)[key] = key === 'softRatio' ? Math.min(0.99, Math.max(0.1, val)) : val
    }
    this.deps.store.setRaw(KV_BUDGET_CONFIG, next)
    return this.getSnapshot()
  }

  private loadLedger(): StoredBudgetLedger {
    const today = formatLocalDateKey(this.now())
    const raw = this.deps.store.getRaw<StoredBudgetLedger>(KV_BUDGET_USAGE)
    if (!raw) return { dayKey: today, dailyAssets: {}, threads: {}, dailyOverrides: {}, threadOverrides: {}, warnedKeys: [] }
    if (raw.dayKey !== today) {
      const rolled: StoredBudgetLedger = { dayKey: today, dailyAssets: {}, threads: raw.threads ?? {}, dailyOverrides: {}, threadOverrides: raw.threadOverrides ?? {}, warnedKeys: [] }
      this.deps.store.setRaw(KV_BUDGET_USAGE, rolled)
      return rolled
    }
    return raw
  }

  private saveLedger(ledger: StoredBudgetLedger): void {
    this.deps.store.setRaw(KV_BUDGET_USAGE, ledger)
  }

  private emitSoftWarning(ledger: StoredBudgetLedger, key: string, message: string, meta: Record<string, unknown>): string {
    if (ledger.warnedKeys.includes(key)) return message
    ledger.warnedKeys.push(key)
    this.saveLedger(ledger)
    const at = this.now().toISOString()
    this.deps.appender?.append({
      id: `budget:warn:${Date.now()}:${randomBytes(3).toString('hex')}`, at,
      stream: meta.threadId ? `thread:${String(meta.threadId)}` : `asset:${String(meta.assetId ?? 'global')}`,
      type: 'budget.soft_warning', source: { kind: 'system', ref: 'budget-gate' }, evidence: [], taint: 'trusted', payload: { message, ...meta },
    })
    this.deps.bus?.emit('budget.warning', { message, ...meta }, at)
    this.deps.onWarningFeed?.(message, meta)
    return message
  }

  private tripHardStop(input: { assetId: string; threadId?: string; reason: string; costStatus: BudgetCostStatus; notice?: string }): BudgetCheckResult {
    const at = this.now().toISOString()
    const summary = input.notice ? `${input.reason}（${input.notice}）` : input.reason
    const ruling = this.deps.rulings?.enqueueBlockedPrereq({
      prereqKind: 'budget_exhausted', assetId: input.assetId, taskId: input.threadId,
      question: `预算硬停：${summary}`, reason: input.reason, inputSummary: summary,
    })
    if (input.threadId) {
      this.deps.onThreadBlocked?.(input.threadId, { kind: 'budget_exhausted', assetId: input.assetId, message: summary, ...(ruling ? { rulingId: ruling.id } : {}) })
    }
    this.deps.appender?.append({
      id: `budget:stop:${Date.now()}:${randomBytes(3).toString('hex')}`, at,
      stream: input.threadId ? `thread:${input.threadId}` : `asset:${input.assetId}`,
      type: 'budget.hard_stop', source: { kind: 'system', ref: 'budget-gate' }, evidence: [], taint: 'trusted',
      payload: { assetId: input.assetId, ...(input.threadId ? { threadId: input.threadId } : {}), reason: input.reason, costStatus: input.costStatus, ...(input.notice ? { notice: input.notice } : {}), ...(ruling ? { rulingId: ruling.id } : {}) },
    })
    this.deps.bus?.emit('budget.blocked', { assetId: input.assetId, threadId: input.threadId, reason: summary, rulingId: ruling?.id }, at)
    return { allowed: false, statusCode: 402, costStatus: input.costStatus, reason: summary, ...(input.notice ? { notice: input.notice } : {}), ...(ruling ? { rulingId: ruling.id } : {}) }
  }

  checkBeforeRequest(input: { readonly assetId: string; readonly category: BudgetCategory; readonly threadId?: string; readonly priced: boolean }): BudgetCheckResult {
    const cfg = this.getConfig(), ledger = this.loadLedger()
    const costStatus: BudgetCostStatus = input.priced ? 'measured' : 'unmeasured'
    const notice = input.priced ? undefined : UNMEASURED_NOTICE
    const dayB = ledger.dailyAssets[input.assetId] ?? emptyBucket(), dayOv = ledger.dailyOverrides[input.assetId]
    const thB = input.threadId ? (ledger.threads[input.threadId] ?? emptyBucket()) : undefined, thOv = input.threadId ? ledger.threadOverrides[input.threadId] : undefined
    let warning: string | undefined

    if (input.priced) {
      if (thB && input.threadId) {
        const thCap = cfg.threadHardUsd + (thOv?.extraUsd ?? 0)
        if (thB.measuredUsd >= thCap) return this.tripHardStop({ assetId: input.assetId, threadId: input.threadId, reason: `单工位费用已达硬上限 $${thCap.toFixed(2)}`, costStatus })
      }
      if (input.category === 'text' || input.category === 'media') {
        const baseCap = input.category === 'media' ? cfg.dailyMediaUsd : cfg.dailyTextUsd
        const dayCap = baseCap + (dayOv?.extraUsd ?? 0)
        if (dayB.measuredUsd >= dayCap) return this.tripHardStop({ assetId: input.assetId, threadId: input.threadId, reason: `资产 ${input.assetId} 今日费用已达硬上限 $${dayCap.toFixed(2)}`, costStatus })
      }
      warning = this.evaluateSoftWarnings(ledger, cfg, input.assetId, input.category, input.threadId, true)
      return { allowed: true, costStatus, ...(warning ? { warning } : {}) }
    }

    const extraDayCalls = dayOv?.extraCalls ?? 0, extraThCalls = thOv?.extraCalls ?? 0
    if (input.category === 'media') {
      const thUsed = thB?.mediaCalls ?? 0, thCap = cfg.mediaTaskMaxCalls + extraThCalls
      if (input.threadId && thUsed >= thCap) return this.tripHardStop({ assetId: input.assetId, threadId: input.threadId, reason: `单任务媒体调用已达 ${thUsed}/${thCap} 次熔断上限`, costStatus, notice })
      const dayCap = cfg.mediaDailyMaxCalls + extraDayCalls
      if (dayB.calls >= dayCap) return this.tripHardStop({ assetId: input.assetId, threadId: input.threadId, reason: `资产 ${input.assetId} 今日媒体调用已达 ${dayB.calls}/${dayCap} 次上限`, costStatus, notice })
    } else if (input.category === 'web_api') {
      const dayCap = cfg.webApiDailyMaxCalls + extraDayCalls
      if (dayB.calls >= dayCap) return this.tripHardStop({ assetId: input.assetId, threadId: input.threadId, reason: `连接器 ${input.assetId} 今日调用已达 ${dayB.calls}/${dayCap} 次上限`, costStatus, notice })
    } else {
      const thUsed = thB?.unmeasuredCalls ?? 0, thCap = cfg.textUnmeasuredTaskMaxCalls + extraThCalls
      if (input.threadId && thUsed >= thCap) return this.tripHardStop({ assetId: input.assetId, threadId: input.threadId, reason: `单工位未计量调用已达 ${thUsed}/${thCap} 次上限`, costStatus, notice })
      const dayCap = cfg.textUnmeasuredDailyMaxCalls + extraDayCalls
      if (dayB.unmeasuredCalls >= dayCap) return this.tripHardStop({ assetId: input.assetId, threadId: input.threadId, reason: `资产 ${input.assetId} 今日未计量调用已达 ${dayB.unmeasuredCalls}/${dayCap} 次上限`, costStatus, notice })
    }
    warning = this.evaluateSoftWarnings(ledger, cfg, input.assetId, input.category, input.threadId, false)
    return { allowed: true, costStatus, ...(notice ? { notice } : {}), ...(warning ? { warning } : {}) }
  }

  recordAfterRequest(input: { readonly assetId: string; readonly category: BudgetCategory; readonly threadId?: string; readonly costUsd?: number; readonly costStatus: BudgetCostStatus; readonly tokens?: number }): void {
    const ledger = this.loadLedger()
    const dayB = ledger.dailyAssets[input.assetId] ?? (ledger.dailyAssets[input.assetId] = emptyBucket())
    const tokens = typeof input.tokens === 'number' && Number.isFinite(input.tokens) && input.tokens > 0 ? input.tokens : 0
    const usd = input.costStatus === 'measured' && typeof input.costUsd === 'number' && Number.isFinite(input.costUsd) && input.costUsd > 0 ? input.costUsd : 0
    dayB.calls += 1; dayB.tokens += tokens
    if (input.costStatus === 'measured') dayB.measuredUsd += usd
    else dayB.unmeasuredCalls += 1
    if (input.category === 'media') dayB.mediaCalls += 1
    if (input.threadId) {
      const thB = ledger.threads[input.threadId] ?? (ledger.threads[input.threadId] = emptyBucket())
      thB.calls += 1; thB.tokens += tokens
      if (input.costStatus === 'measured') thB.measuredUsd += usd
      else thB.unmeasuredCalls += 1
      if (input.category === 'media') thB.mediaCalls += 1
    }
    this.saveLedger(ledger)
    this.evaluateSoftWarnings(ledger, this.getConfig(), input.assetId, input.category, input.threadId, input.costStatus === 'measured')
  }

  private evaluateSoftWarnings(ledger: StoredBudgetLedger, cfg: BudgetConfig, assetId: string, category: BudgetCategory, threadId: string | undefined, priced: boolean): string | undefined {
    const dayB = ledger.dailyAssets[assetId], thB = threadId ? ledger.threads[threadId] : undefined
    let firstWarning: string | undefined
    if (priced) {
      if (thB && threadId) {
        const thCap = cfg.threadHardUsd + (ledger.threadOverrides[threadId]?.extraUsd ?? 0)
        if (thB.measuredUsd >= thCap * cfg.softRatio && thB.measuredUsd < thCap) {
          firstWarning ??= this.emitSoftWarning(ledger, `th-usd:${threadId}:${thCap}`, `单工位预算已用 $${thB.measuredUsd.toFixed(2)} / $${thCap.toFixed(2)} (80% 软告警)`, { assetId, threadId, costStatus: 'measured' })
        }
      }
      if (dayB && (category === 'text' || category === 'media')) {
        const dayCap = (category === 'media' ? cfg.dailyMediaUsd : cfg.dailyTextUsd) + (ledger.dailyOverrides[assetId]?.extraUsd ?? 0)
        if (dayB.measuredUsd >= dayCap * cfg.softRatio && dayB.measuredUsd < dayCap) {
          firstWarning ??= this.emitSoftWarning(ledger, `day-usd:${assetId}:${dayCap}`, `资产 ${assetId} 今日费用已用 $${dayB.measuredUsd.toFixed(2)} / $${dayCap.toFixed(2)} (80% 软告警)`, { assetId, threadId, costStatus: 'measured' })
        }
      }
      return firstWarning
    }
    if (dayB) {
      const extraDayCalls = ledger.dailyOverrides[assetId]?.extraCalls ?? 0
      const used = category === 'text' ? dayB.unmeasuredCalls : dayB.calls
      const baseCap = category === 'media' ? cfg.mediaDailyMaxCalls : category === 'web_api' ? cfg.webApiDailyMaxCalls : cfg.textUnmeasuredDailyMaxCalls
      const dayCap = baseCap + extraDayCalls
      if (used >= dayCap * cfg.softRatio && used < dayCap) {
        firstWarning ??= this.emitSoftWarning(ledger, `day-${category}:${assetId}:${dayCap}`, `资产 ${assetId} 今日次数已达 ${used}/${dayCap} (${UNMEASURED_NOTICE})`, { assetId, threadId, costStatus: 'unmeasured', notice: UNMEASURED_NOTICE })
      }
    }
    return firstWarning
  }

  grantOverride(input: { readonly assetId?: string; readonly threadId?: string; readonly extraUsd?: number; readonly extraCalls?: number }): BudgetSnapshot {
    const ledger = this.loadLedger()
    const addUsd = typeof input.extraUsd === 'number' && Number.isFinite(input.extraUsd) && input.extraUsd > 0 ? input.extraUsd : 0
    const addCalls = typeof input.extraCalls === 'number' && Number.isFinite(input.extraCalls) && input.extraCalls > 0 ? Math.floor(input.extraCalls) : 0
    if (input.assetId && (addUsd > 0 || addCalls > 0)) {
      const ov = ledger.dailyOverrides[input.assetId] ?? (ledger.dailyOverrides[input.assetId] = { extraUsd: 0, extraCalls: 0 })
      ov.extraUsd += addUsd; ov.extraCalls += addCalls
    }
    if (input.threadId && (addUsd > 0 || addCalls > 0)) {
      const ov = ledger.threadOverrides[input.threadId] ?? (ledger.threadOverrides[input.threadId] = { extraUsd: 0, extraCalls: 0 })
      ov.extraUsd += addUsd; ov.extraCalls += addCalls
    }
    this.saveLedger(ledger)
    return this.getSnapshot()
  }

  grantAutoTopUp(input: { readonly assetId?: string; readonly threadId?: string }): void {
    this.grantOverride({ ...(input.assetId ? { assetId: input.assetId } : {}), ...(input.threadId ? { threadId: input.threadId } : {}), extraUsd: 5.0, extraCalls: 25 })
  }

  getSnapshot(): BudgetSnapshot {
    const ledger = this.loadLedger()
    return {
      dayKey: ledger.dayKey, config: this.getConfig(),
      dailyAssets: { ...ledger.dailyAssets }, threads: { ...ledger.threads },
      dailyOverrides: { ...ledger.dailyOverrides }, threadOverrides: { ...ledger.threadOverrides },
    }
  }
}
