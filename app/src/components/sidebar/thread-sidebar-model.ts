/** 左侧工位列表纯逻辑辅助：优先级排序、状态过滤、状态圆点与徽标规格。 */
import { isThreadPendingReview } from '../../lib/thread-review-state'
import type { ThreadRecord } from '../../types'

export const SORT_MODES = ['recent', 'workspace'] as const
export type ThreadFilterMode = 'all' | 'running' | 'attention'

export const FILTER_OPTIONS: readonly { readonly id: ThreadFilterMode; readonly label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'running', label: '运行中' },
  { id: 'attention', label: '待确认' },
]

export function sortThreadsByPriority(
  threads: readonly ThreadRecord[],
  reviewedThreads?: Readonly<Record<string, string>>,
): ThreadRecord[] {
  const rank = (th: ThreadRecord) =>
    th.status === 'waiting_approval' || th.lastReport?.needsBoss || th.status === 'error' ? 0
      : th.status === 'running' ? 1
      : isThreadPendingReview(th, reviewedThreads) ? 2
      : th.status === 'resting' ? 3 : 4
  return [...threads].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt))
}

export function matchesThreadFilter(
  th: ThreadRecord,
  mode: ThreadFilterMode,
  reviewedThreads?: Readonly<Record<string, string>>,
): boolean {
  if (mode === 'all') return true
  if (mode === 'running') return th.status === 'running'
  return Boolean(
    th.status === 'waiting_approval'
    || th.lastReport?.needsBoss
    || th.status === 'error'
    || isThreadPendingReview(th, reviewedThreads),
  )
}

export function dotClass(status: ThreadRecord['status'], pendingReview = false): string {
  if (status === 'running') return 'pulse-dot is-running'
  if (status === 'waiting_approval') return 'pulse-dot is-approval'
  if (status === 'resting') return 'pulse-dot is-resting'
  if (status === 'error') return 'pulse-dot is-error'
  return pendingReview ? 'pulse-dot is-review' : 'pulse-dot is-idle'
}

export function statusPillSpec(th: ThreadRecord): { readonly cls: string; readonly label: string; readonly title?: string } | null {
  if (th.status === 'error') return { cls: 'pill pill-rust', label: '异常' }
  if (th.status === 'waiting_approval') return { cls: 'pill pill-rust', label: '待审批' }
  if (th.lastReport?.needsBoss) return { cls: 'pill pill-rust', label: '待拍板' }
  if (th.status === 'resting') return { cls: 'pill pill-slate', label: '休眠' }
  if (th.persistent?.enabled) return { cls: 'pill pill-brass mono tabular', label: `∞ ${th.persistent.round}/${th.persistent.maxRounds}` }
  if (th.swarm) return { cls: 'pill pill-brass', label: `@${th.swarm.memberName}`, title: `蜂群角色: ${th.swarm.role}` }
  if (th.race) {
    const cls = th.race.outcome === 'winner' ? 'pill pill-sage' : th.race.outcome === 'discarded' ? 'pill pill-rust' : 'pill pill-brass'
    return { cls, label: th.race.outcome === 'winner' ? '胜出' : th.race.outcome === 'discarded' ? '已淘汰' : '赛马' }
  }
  if ((th.queuedMessages?.length ?? 0) > 0) return { cls: 'pill pill-slate tabular', label: `排队 ${th.queuedMessages!.length}` }
  return null
}
