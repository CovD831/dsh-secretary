/** 验收报告展示格式化：确定性命令与独立模型核验严格分开计数，绝不合成单一分数。 */
import type { AcceptanceCounts, AcceptanceHaltReason, AcceptanceItemStatus, AcceptanceReport } from '../types'

export type Tone = 'sage' | 'brass' | 'rust' | 'slate'

export const HALT_LABELS: Record<AcceptanceHaltReason, string> = {
  passed: '全部通过',
  '2-strike': '2-strike 熔断',
  budget_exhausted: '预算耗尽',
  unmeasured: '存在未测项',
  tampered: '防篡改拦截',
}

export const STATUS_META: Record<AcceptanceItemStatus, { label: string; tone: Tone }> = {
  pass: { label: 'PASS', tone: 'sage' },
  fail: { label: 'FAIL', tone: 'rust' },
  unmeasured: { label: '未测', tone: 'brass' },
  non_discriminative: { label: '无区分力', tone: 'brass' },
}

export function haltTone(reason: AcceptanceHaltReason): Tone {
  if (reason === 'passed') return 'sage'
  return reason === 'unmeasured' ? 'brass' : 'rust'
}

export function ratio(c: AcceptanceCounts): string {
  return c.total > 0 ? `${c.passed}/${c.total}` : '—'
}

export function countTone(c: AcceptanceCounts): Tone {
  if (c.total === 0) return 'slate'
  if (c.failed > 0) return 'rust'
  return c.passed === c.total ? 'sage' : 'brass'
}

/** 任务行紧凑徽标：`验收 2/2 · 核验 3/3` 与（未通过时的）熔断原因。 */
export function compactAcceptance(r: AcceptanceReport): { text: string; tone: Tone; halt?: { label: string; tone: Tone } } {
  const tone: Tone = r.overall === 'pass' ? 'sage' : r.overall === 'fail' ? 'rust' : 'brass'
  const halt = r.haltedReason && r.haltedReason !== 'passed' ? { label: HALT_LABELS[r.haltedReason], tone: haltTone(r.haltedReason) } : undefined
  return { text: `验收 ${ratio(r.deterministic)} · 核验 ${ratio(r.rubric)}`, tone, halt }
}
