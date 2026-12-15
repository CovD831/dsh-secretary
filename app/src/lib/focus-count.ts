/** 「需我关注」聚合计数与流水线拍板门提取（纯函数）。 */
import type { RulingItem, ThreadRecord, WatchItem, WorkflowRunRecord, WorkflowStepRun } from '../types.ts'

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

export function computeFocusBadge(src: {
  readonly rulings: readonly RulingItem[]
  readonly watches: readonly WatchItem[]
  readonly threads: readonly ThreadRecord[]
  readonly runs: readonly WorkflowRunRecord[]
  readonly attentionTasks?: number
}): number {
  const triggered = src.watches.filter(w => w.status === 'triggered').length
  const rulingTaskIds = new Set(src.rulings.map(r => r.taskId).filter((id): id is string => Boolean(id)))
  const attentionThreads = src.threads.filter(t => {
    if (t.status === 'error' || Boolean(t.lastReport?.needsBoss)) return true
    return t.status === 'waiting_approval' && !rulingTaskIds.has(t.id)
  }).length
  const pendingIds = new Set(src.rulings.map(r => r.id))
  const orphanGates = waitingGates(src.runs).filter(g => !g.rulingId || !pendingIds.has(g.rulingId)).length
  return src.rulings.length + triggered + attentionThreads + orphanGates
}
