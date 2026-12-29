/** 跨重启缺件阻塞持久化与自动唤醒续跑闭环：进程内放行 OR 重启后无 waiter 自动重发 system 续跑消息。 */
import { randomUUID } from 'node:crypto'
import { AssetPolicyStore } from './asset-policy.ts'
import { BudgetGate } from './budget-gate.ts'
import type { DirectThreadManager, ThreadBlockedPrereq } from './direct-threads/index.ts'
import type { SecretaryHost } from './secretary-host.ts'

export const PREREQ_RESUME_MESSAGE = '[系统] 缺件已就绪，请继续'

export function markThreadBlockedPrereq(
  threads: DirectThreadManager | undefined,
  threadId: string | undefined,
  prereq: ThreadBlockedPrereq,
): void {
  if (!threads || !threadId) return
  const cur = threads.get(threadId)
  if (!cur) return
  threads.emitUpdated({ ...cur, status: 'blocked_prereq', blockedPrereq: prereq })
}

export function initTrustSubsystem(deps: {
  readonly host: SecretaryHost
  readonly getThreads: () => DirectThreadManager | undefined
  readonly now?: () => Date
  readonly onError?: (err: unknown) => void
}): { readonly assetPolicies: AssetPolicyStore; readonly budgetGate: BudgetGate; readonly dispose: () => void } {
  const { host, getThreads, now = () => new Date(), onError } = deps
  const assetPolicies = new AssetPolicyStore(host.store, host.appender, host.bus, now)
  const budgetGate = new BudgetGate({
    store: host.store, appender: host.appender, bus: host.bus, rulings: host.rulings, now,
    onThreadBlocked: (tid, prereq) => markThreadBlockedPrereq(getThreads(), tid, prereq),
    onWarningFeed: (msg, meta) => host.appendFeed({
      id: `budget-warn-${randomUUID().slice(0, 8)}`, at: now().toISOString(),
      role: 'system', kind: 'message', text: `【预算提醒】${msg}`, meta,
    }),
  })
  host.providers.configureGovernance({ assetPolicy: assetPolicies, budgetGate, rulings: host.rulings })
  const unsub = host.rulings.onResolved((rec, { hadWaiter }) => {
    if (rec.kind !== 'blocked_prereq') return
    if (rec.decision === 'approve' && rec.prereqKind === 'budget_exhausted') {
      budgetGate.grantAutoTopUp({ ...(rec.assetId ? { assetId: rec.assetId } : {}), ...(rec.taskId ? { threadId: rec.taskId } : {}) })
    }
    const threads = getThreads()
    const th = rec.taskId && threads ? threads.get(rec.taskId) : undefined
    if (!th || !threads) return
    if (hadWaiter) {
      threads.emitUpdated({ ...th, status: rec.decision === 'approve' ? 'running' : 'idle', blockedPrereq: undefined })
      return
    }
    threads.emitUpdated({ ...th, status: 'idle', blockedPrereq: undefined, lastError: undefined })
    if (rec.decision === 'approve') {
      void threads.sendMessage(th.id, { text: PREREQ_RESUME_MESSAGE, origin: 'system' }).catch(err => onError?.(err))
    }
  })
  return { assetPolicies, budgetGate, dispose: unsub }
}
