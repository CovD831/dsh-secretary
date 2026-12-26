/** 「需我关注」聚合计数与流水线拍板门提取（纯函数）。 */
import type { EvalProposalItem, MemoryAttentionView, RulingItem, TaskRecord, ThreadRecord, WatchItem, WorkflowRunRecord, WorkflowStepRun } from '../types.ts'

export interface GateInfo {
  readonly run: WorkflowRunRecord
  readonly step: WorkflowStepRun
  readonly rulingId?: string
}

export function waitingGates(runs: readonly WorkflowRunRecord[]): GateInfo[] {
  const out: GateInfo[] = []
  for (const run of runs) {
    if (run.status !== 'waiting_gate') continue
    const step = run.steps.find(s => s.status === 'waiting_gate') ?? run.steps[run.currentStepIndex]
    if (step) out.push({ run, step, rulingId: step.rulingId })
  }
  return out
}

export function countUnruledAttentionTasks(tasks: readonly TaskRecord[], rulings: readonly RulingItem[]): number {
  const ruledIds = new Set(
    rulings.filter(r => r.status === 'pending').map(r => r.taskId).filter((id): id is string => Boolean(id)),
  )
  return tasks.filter(t => {
    if (t.status === 'failed' || t.status === 'error' || t.status === 'waiting_quota') return true
    return t.status === 'waiting_approval' && !ruledIds.has(t.id)
  }).length
}

export function computeFocusBadge(src: {
  readonly rulings: readonly RulingItem[]
  readonly watches: readonly WatchItem[]
  readonly threads: readonly ThreadRecord[]
  readonly runs: readonly WorkflowRunRecord[]
  readonly attentionTasks?: number
  readonly memoryAttention?: readonly MemoryAttentionView[]
}): number {
  const triggered = src.watches.filter(w => w.status === 'triggered').length
  const rulingTaskIds = new Set(src.rulings.map(r => r.taskId).filter((id): id is string => Boolean(id)))
  const attentionThreads = src.threads.filter(t => {
    if (t.status === 'error' || Boolean(t.lastReport?.needsBoss)) return true
    return t.status === 'waiting_approval' && !rulingTaskIds.has(t.id)
  }).length
  const pendingIds = new Set(src.rulings.map(r => r.id))
  const orphanGates = waitingGates(src.runs).filter(g => !g.rulingId || !pendingIds.has(g.rulingId)).length
  const m6Count = (src.memoryAttention ?? []).filter(
    a => (a.status === 'pending' || a.status === 'asked') && (a.kind === 'conflict' || a.kind === 'ruling'),
  ).length
  return src.rulings.length + triggered + attentionThreads + orphanGates + m6Count
}

export function computeInboxTotalBadge(src: {
  readonly rulings: readonly RulingItem[]
  readonly watches: readonly WatchItem[]
  readonly threads: readonly ThreadRecord[]
  readonly runs: readonly WorkflowRunRecord[]
  readonly attentionTasks?: number
  readonly memoryAttention?: readonly MemoryAttentionView[]
  readonly evalProposals?: readonly EvalProposalItem[]
  readonly secBusy?: boolean
  readonly imUnreadCount?: number
}): number {
  const proposalCount = selectVisibleProposal(src.evalProposals ?? [], Boolean(src.secBusy)) ? 1 : 0
  return computeFocusBadge(src) + (src.attentionTasks ?? 0) + proposalCount + (src.imUnreadCount ?? 0)
}

export const SNOOZE_MS = 7 * 86_400_000

export const proposalSnoozeKey = (item: EvalProposalItem): string =>
  item.key ?? item.moduleId ?? item.summary

export function isProposalSnoozed(
  key: string,
  nowMs = Date.now(),
  storage: Pick<Storage, 'getItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
): boolean {
  if (!storage || !key) return false
  try {
    const raw = storage.getItem(`dsh.snooze.${key}`)
    if (!raw) return false
    const until = Number(raw)
    return Number.isFinite(until) && until > nowMs
  } catch {
    return false
  }
}

export function snoozeProposal(
  key: string,
  nowMs = Date.now(),
  storage: Pick<Storage, 'setItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
): void {
  if (!storage || !key) return
  try {
    storage.setItem(`dsh.snooze.${key}`, String(nowMs + SNOOZE_MS))
  } catch { /* ignore storage failure */ }
}

export function selectVisibleProposal(
  items: readonly EvalProposalItem[],
  secBusy: boolean,
  nowMs = Date.now(),
  storage?: Pick<Storage, 'getItem'>,
): EvalProposalItem | undefined {
  if (secBusy) return undefined
  return items.find(
    p => p.kind === 'deposit_candidate'
      && (p.evidenceCount ?? 0) >= 3
      && !isProposalSnoozed(proposalSnoozeKey(p), nowMs, storage),
  )
}
