/** M0 只读派生人类介入税遥测（审批弹窗次数、驳回/误拦、人工接管阻塞耗时与免打扰自闭环率）。 */
import type { SpineEnvelope } from '../spine/types.ts'

export interface HumanInterventionReport {
  readonly queuedCount: number
  readonly decidedCount: number
  readonly pendingCount: number
  readonly toolApprovalCount: number
  readonly secretaryAskCount: number
  readonly blockedPrereqCount?: number
  readonly proposalCount?: number
  readonly approveCount: number
  readonly rejectCount: number
  readonly falseBlockCount: number
  readonly steerCount: number
  readonly totalHumanWaitMs: number
  readonly medianHumanWaitMs: number | null
  readonly p95HumanWaitMs: number | null
  readonly maxHumanWaitMs: number | null
  readonly settledTicketCount: number
  readonly autonomousTicketCount: number
  readonly autonomousSettleRate: number | null
}

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const strOpt = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const STEER_TYPES = new Set(['thread.steered', 'ticket.steered', 'task.steered', 'chat.steered'])
const SETTLE_TYPES = new Set(['ticket.ended', 'task.completed', 'task.failed', 'ticket.settled', 'ticket.completed', 'ticket.failed'])

function resolveTicketId(payload: Record<string, unknown>, stream: string): string | undefined {
  return strOpt(payload['taskId']) ?? strOpt(payload['ticketId']) ?? (stream.startsWith('ticket:') ? stream.slice(7).trim() || undefined : undefined)
}

function percentileNearest(sorted: readonly number[], q: number): number {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))
  return sorted[idx]!
}

export function computeHumanInterventionTax(events: readonly SpineEnvelope[]): HumanInterventionReport {
  const ordered = [...events].sort((a, b) => a.seq - b.seq)
  const queuedById = new Map<string, { readonly atMs: number }>()
  const decidedIds = new Set<string>()
  const intervenedTickets = new Set<string>()
  const settledTickets = new Set<string>()
  const waits: number[] = []

  let queuedCount = 0
  let decidedCount = 0
  let toolApprovalCount = 0
  let secretaryAskCount = 0
  let blockedPrereqCount = 0
  let proposalCount = 0
  let approveCount = 0
  let rejectCount = 0
  let falseBlockCount = 0
  let steerCount = 0
  const proposalIds = new Set<string>()

  for (const ev of ordered) {
    const p = isRec(ev.payload) ? ev.payload : {}
    const ticketId = resolveTicketId(p, ev.stream)

    if (ev.type === 'ruling.queued') {
      const rulingId = strOpt(p['rulingId']) ?? ev.id
      const kind = strOpt(p['kind'])
      if (kind === 'proposal') {
        proposalCount += 1
        proposalIds.add(rulingId)
        continue
      }
      queuedCount += 1
      if (kind === 'secretary_ask') secretaryAskCount += 1
      else if (kind === 'blocked_prereq') blockedPrereqCount += 1
      else toolApprovalCount += 1
      if (ticketId) intervenedTickets.add(ticketId)
      const atMs = Date.parse(ev.at)
      queuedById.set(rulingId, { atMs })
      continue
    }

    if (ev.type === 'ruling.decided') {
      const rulingId = strOpt(p['rulingId']) ?? ev.id
      const kind = strOpt(p['kind'])
      if (kind === 'proposal' || proposalIds.has(rulingId)) continue
      decidedCount += 1
      decidedIds.add(rulingId)
      if (ticketId) intervenedTickets.add(ticketId)
      if (p['decision'] === 'approve') approveCount += 1
      else if (p['decision'] === 'reject') rejectCount += 1
      if (p['falseBlock'] === true) falseBlockCount += 1

      const queued = queuedById.get(rulingId)
      const decidedAtMs = Date.parse(ev.at)
      if (queued && Number.isFinite(queued.atMs) && Number.isFinite(decidedAtMs) && decidedAtMs >= queued.atMs) {
        waits.push(decidedAtMs - queued.atMs)
      }
      continue
    }

    if (STEER_TYPES.has(ev.type)) {
      steerCount += 1
      if (ticketId) intervenedTickets.add(ticketId)
      continue
    }

    if (SETTLE_TYPES.has(ev.type)) {
      if (ev.type === 'ticket.ended' && p['outcome'] === 'cancelled') continue
      if (ticketId) settledTickets.add(ticketId)
    }
  }

  let pendingCount = 0
  for (const id of queuedById.keys()) {
    if (!decidedIds.has(id)) pendingCount += 1
  }

  waits.sort((a, b) => a - b)
  const totalHumanWaitMs = waits.reduce((sum, w) => sum + w, 0)
  const n = waits.length
  const medianHumanWaitMs = n === 0
    ? null
    : (n % 2 === 1 ? waits[(n - 1) / 2]! : Math.round((waits[n / 2 - 1]! + waits[n / 2]!) / 2))
  const p95HumanWaitMs = n === 0 ? null : percentileNearest(waits, 0.95)
  const maxHumanWaitMs = n === 0 ? null : waits[n - 1]!

  const settledTicketCount = settledTickets.size
  let autonomousTicketCount = 0
  for (const tid of settledTickets) {
    if (!intervenedTickets.has(tid)) autonomousTicketCount += 1
  }
  const autonomousSettleRate = settledTicketCount === 0
    ? null
    : Math.round((autonomousTicketCount / settledTicketCount) * 1000) / 1000

  return {
    queuedCount,
    decidedCount,
    pendingCount,
    toolApprovalCount,
    secretaryAskCount,
    ...(blockedPrereqCount > 0 ? { blockedPrereqCount } : {}),
    ...(proposalCount > 0 ? { proposalCount } : {}),
    approveCount,
    rejectCount,
    falseBlockCount,
    steerCount,
    totalHumanWaitMs,
    medianHumanWaitMs,
    p95HumanWaitMs,
    maxHumanWaitMs,
    settledTicketCount,
    autonomousTicketCount,
    autonomousSettleRate,
  }
}
