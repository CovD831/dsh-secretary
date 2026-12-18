/** 在线模块 5 指标透明账本：从 M0 事件脊统计触发次数、生效/拦截数、人工驳回、稳定性（unmeasured）与耗时成本。 */
import type { DatabaseSync } from 'node:sqlite'
import { readM0Events } from '../rsi/online-collector.ts'
import type { SpineEnvelope } from '../spine/types.ts'

export interface ModuleLedgerRow {
  readonly moduleId: string
  readonly triggers: number
  readonly effectCount: number
  readonly denyCount: number
  readonly wouldBlockCount: number
  readonly bossRejectCount: number
  readonly unmeasuredCount: number
  readonly totalDurationMs: number
  readonly avgDurationMs: number
  readonly recommendation: 'keep' | 'watch' | 'prune_candidate'
  readonly reasons: readonly string[]
}

export interface ModuleLedgerReport {
  readonly generatedAt: string
  readonly totalEventsScanned: number
  readonly items: readonly ModuleLedgerRow[]
}

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))

/** 基于 M0 事件真源聚合每个模块的在线收益/成本账单与人工清理建议（绝不黑盒自动熔断）。 */
export async function computeModuleLedger(options: {
  readonly db?: DatabaseSync
  readonly memoryDir?: string
  readonly events?: readonly SpineEnvelope[]
  readonly now?: () => Date
}): Promise<ModuleLedgerReport> {
  const events = await readM0Events(options)
  const buckets = new Map<string, {
    triggers: number
    effectCount: number
    denyCount: number
    wouldBlockCount: number
    bossRejectCount: number
    unmeasuredCount: number
    totalDurationMs: number
  }>()

  const ensure = (id: string) => {
    let b = buckets.get(id)
    if (!b) {
      b = { triggers: 0, effectCount: 0, denyCount: 0, wouldBlockCount: 0, bossRejectCount: 0, unmeasuredCount: 0, totalDurationMs: 0 }
      buckets.set(id, b)
    }
    return b
  }

  // 记录哪些 ticket 曾被哪些模块干预，以便关联后续人工驳回信号
  const ticketModules = new Map<string, Set<string>>()

  for (const ev of events) {
    const p = isRec(ev.payload) ? ev.payload : {}
    if (ev.type === 'module.invoked' && typeof p['moduleId'] === 'string') {
      const id = p['moduleId']
      const b = ensure(id)
      b.triggers += 1
      const outcome = typeof p['outcome'] === 'string' ? p['outcome'] : ''
      const stage = typeof p['stage'] === 'string' ? p['stage'] : ''
      const reason = typeof p['reason'] === 'string' ? p['reason'] : ''
      const dur = typeof p['durationMs'] === 'number' && Number.isFinite(p['durationMs']) ? p['durationMs'] : 0
      b.totalDurationMs += dur
      const intentionalObserveSkip = stage === 'observe' && /observe\s*模式/.test(reason)
      if (outcome === 'unmeasured' && !intentionalObserveSkip) b.unmeasuredCount += 1
      if (outcome === 'deny' || outcome === 'modify') {
        if (stage === 'shadow' || stage === 'observe') {
          if (p['wouldBlock'] === true || outcome === 'deny') b.wouldBlockCount += 1
        } else {
          b.effectCount += 1
          if (outcome === 'deny') b.denyCount += 1
        }
      }
      if (typeof p['taskId'] === 'string' && p['taskId']) {
        const set = ticketModules.get(p['taskId']) ?? new Set<string>()
        set.add(id)
        ticketModules.set(p['taskId'], set)
      }
    } else if (ev.type === 'module.override_rejected' && typeof p['moduleId'] === 'string') {
      ensure(p['moduleId']).bossRejectCount += 1
    } else if (ev.type === 'ruling.decided' && p['falseBlock'] === true && typeof p['ticketId'] === 'string') {
      const mods = ticketModules.get(p['ticketId'])
      if (mods) {
        for (const id of mods) ensure(id).bossRejectCount += 1
      }
    }
  }

  const items: ModuleLedgerRow[] = [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([moduleId, b]) => {
      const avgDurationMs = b.triggers > 0 ? Math.round((b.totalDurationMs / b.triggers) * 10) / 10 : 0
      const unmeasuredRate = b.triggers > 0 ? b.unmeasuredCount / b.triggers : 0
      const reasons: string[] = []
      let recommendation: ModuleLedgerRow['recommendation'] = 'keep'

      if (b.unmeasuredCount > 0 && unmeasuredRate >= 0.25) {
        recommendation = 'prune_candidate'
        reasons.push(`异常/不可测率偏高 (${b.unmeasuredCount}/${b.triggers})`)
      }
      if (b.bossRejectCount >= 2) {
        recommendation = 'prune_candidate'
        reasons.push(`被老板人工驳回 ${b.bossRejectCount} 次`)
      }
      if (recommendation === 'keep' && b.triggers >= 10 && b.effectCount === 0 && b.wouldBlockCount === 0) {
        recommendation = 'watch'
        reasons.push(`触发 ${b.triggers} 次但零实质生效，疑似空转`)
      }
      if (recommendation === 'keep' && avgDurationMs > 2000) {
        recommendation = 'watch'
        reasons.push(`单次平均耗时较高 (${avgDurationMs}ms)`)
      }
      if (reasons.length === 0) reasons.push('运行稳定，无异常或误拦信号')

      return {
        moduleId,
        triggers: b.triggers,
        effectCount: b.effectCount,
        denyCount: b.denyCount,
        wouldBlockCount: b.wouldBlockCount,
        bossRejectCount: b.bossRejectCount,
        unmeasuredCount: b.unmeasuredCount,
        totalDurationMs: b.totalDurationMs,
        avgDurationMs,
        recommendation,
        reasons,
      }
    })

  return {
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
    totalEventsScanned: events.length,
    items,
  }
}
