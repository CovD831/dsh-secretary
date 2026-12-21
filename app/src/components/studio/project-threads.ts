import { isThreadPendingReview } from '../../lib/thread-review-state.ts'
import type { RulingItem, TaskRecord, ThreadRecord } from '../../types.ts'
import type { ActorStatus, StudioSnapshot, StudioWorkerItem } from './plans.ts'

export interface StudioProjectionInput {
  readonly threads: readonly ThreadRecord[]
  readonly reviewedThreads?: Readonly<Record<string, string>>
  readonly tasks?: readonly TaskRecord[]
  readonly rulings: readonly RulingItem[]
  readonly secBusy: boolean
  readonly dreamer?: boolean
  readonly nowMs?: number
  readonly lingerMs?: number
}

export interface StudioFeedItem {
  readonly worker: StudioWorkerItem
  readonly source: 'thread' | 'task'
  readonly threadStatus?: ThreadRecord['status']
  readonly diffStat?: ThreadRecord['diffStat']
  readonly pendingReview?: boolean
}

export interface StudioProjectionResult {
  readonly snapshot: StudioSnapshot
  readonly overflowCount: number
  readonly activeCount: number
  readonly attentionCount: number
  readonly nextExpiryMs?: number
  readonly feed: readonly StudioFeedItem[]
}

interface RankedEntry {
  readonly priority: number
  readonly updatedAt: string
  readonly index: number
  readonly item: StudioFeedItem
}

const DEFAULT_LINGER_MS = 25_000
const UNMERGED_WORKTREE_WINDOW_MS = 24 * 3600_000
const ACTIVE_TASK_STATUSES = new Set(['running', 'queued', 'waiting_approval', 'waiting_quota'])

function classifyThread(thread: ThreadRecord, index: number, reviewedThreads?: Readonly<Record<string, string>>): RankedEntry {
  const harness = thread.harness
  const base = { id: thread.id, title: thread.title || thread.id, harness, actionType: 'open-thread' as const }
  const updatedAt = thread.updatedAt ?? ''
  const pendingReview = Boolean(reviewedThreads && isThreadPendingReview(thread, reviewedThreads))
  const wrap = (priority: number, worker: StudioWorkerItem): RankedEntry => ({
    priority, updatedAt, index, item: { worker, source: 'thread', threadStatus: thread.status, diffStat: thread.diffStat, pendingReview },
  })

  if (thread.status === 'waiting_approval' || Boolean(thread.lastReport?.needsBoss) || thread.status === 'error') {
    const isErr = thread.status === 'error'
    const subtitle = isErr
      ? (thread.lastError?.slice(0, 48) || '执行异常，点击查看')
      : (thread.lastReport?.brief?.slice(0, 48) || '等待老板拍板')
    return wrap(0, { ...base, status: 'needsDecision', tag: isErr ? '异常' : '拍板', subtitle })
  }
  if (thread.status === 'running') {
    return wrap(1, { ...base, status: 'working', tag: harness, subtitle: thread.lastReport?.brief?.slice(0, 48) || '运行中…' })
  }
  if (thread.status === 'idle' && thread.diffStat && (thread.diffStat.additions > 0 || thread.diffStat.deletions > 0)) {
    return wrap(2, { ...base, status: 'done', tag: harness, subtitle: `待审变更 (+${thread.diffStat.additions}/-${thread.diffStat.deletions})` })
  }
  return wrap(3, { ...base, status: 'idle', tag: harness, subtitle: thread.status === 'resting' ? '休眠待唤醒' : '空闲待命中' })
}

function classifyActiveTask(task: TaskRecord, index: number): RankedEntry {
  const isWait = task.status === 'waiting_approval'
  const subtitle = isWait ? '等待确认' : task.status === 'waiting_quota' ? '接口限流，等待重试…'
    : task.status === 'queued' ? '排队等待中…' : task.mode === 'readonly' ? '后台排查中…' : '后台处理中…'
  return {
    priority: isWait ? 0 : 1,
    updatedAt: task.createdAt ?? '',
    index,
    item: {
      source: 'task',
      worker: {
        id: task.id, title: task.title || task.id, harness: task.harness ?? 'pi', actionType: 'open-task',
        status: isWait ? 'needsDecision' : 'working', tag: task.mode === 'readonly' ? '查看' : '开发', subtitle,
      },
    },
  }
}

function isUnmergedWorktreeTask(task: TaskRecord): boolean {
  return task.status === 'completed'
    && task.editMode === 'worktree'
    && !task.worktreeMergedAt
    && !task.worktreeCleanedAt
    && (task.delivery?.changedFiles?.length ?? 0) > 0
}

function collectSettledTasks(
  tasks: readonly TaskRecord[],
  nowMs: number,
  lingerMs: number,
  startIdx: number,
): { entries: RankedEntry[]; nextExpiryMs?: number } {
  const entries: RankedEntry[] = []
  let nextExpiryMs: number | undefined
  const trackExpiry = (exp: number) => {
    if (nextExpiryMs === undefined || exp < nextExpiryMs) nextExpiryMs = exp
  }
  const makeEntry = (
    task: TaskRecord,
    idx: number,
    priority: number,
    status: ActorStatus,
    tag: string,
    subtitle: string,
  ): RankedEntry => ({
    priority,
    updatedAt: task.endedAt ?? task.createdAt ?? '',
    index: idx,
    item: {
      source: 'task',
      worker: { id: task.id, title: task.title || task.id, harness: task.harness ?? 'pi', actionType: 'open-task', status, tag, subtitle },
    },
  })

  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]!
    if (ACTIVE_TASK_STATUSES.has(t.status)) continue
    const endedMs = t.endedAt ? Date.parse(t.endedAt) : Number.NaN
    if (isUnmergedWorktreeTask(t)) {
      if (!t.endedAt || !Number.isFinite(endedMs) || nowMs - endedMs <= UNMERGED_WORKTREE_WINDOW_MS) {
        entries.push(makeEntry(t, startIdx + i, 2, 'done', '待审', '有待审变更，点击查看'))
        if (Number.isFinite(endedMs)) trackExpiry(endedMs + UNMERGED_WORKTREE_WINDOW_MS)
      }
      continue
    }
    if (!t.endedAt || !Number.isFinite(endedMs) || nowMs - endedMs > lingerMs) continue
    if (t.status === 'completed') {
      entries.push(makeEntry(t, startIdx + i, 2, 'done', t.mode === 'readonly' ? '已交卷' : '已完成', '刚完成，点击查看详情'))
      trackExpiry(endedMs + lingerMs)
    } else if (t.status === 'failed' || t.status === 'error') {
      entries.push(makeEntry(t, startIdx + i, 0, 'needsDecision', '异常', t.error?.slice(0, 48) || '执行异常，点击查看'))
      trackExpiry(endedMs + lingerMs)
    }
  }
  return { entries, nextExpiryMs }
}

export function projectThreadsToStudio(input: StudioProjectionInput): StudioProjectionResult {
  const pendingRulings = input.rulings.filter(r => !r.status || r.status === 'pending')
  const secretary: ActorStatus = pendingRulings.length > 0 ? 'needsDecision' : input.secBusy ? 'working' : 'idle'

  const visible = input.threads.filter(t => !t.archivedAt)
  const tasks = input.tasks ?? []
  const activeTasks = tasks.filter(t => ACTIVE_TASK_STATUSES.has(t.status))
  const settled = input.nowMs !== undefined
    ? collectSettledTasks(tasks, input.nowMs, input.lingerMs ?? DEFAULT_LINGER_MS, visible.length + activeTasks.length)
    : { entries: [], nextExpiryMs: undefined }

  const ranked: RankedEntry[] = [
    ...visible.map((t, i) => classifyThread(t, i, input.reviewedThreads)),
    ...activeTasks.map((t, i) => classifyActiveTask(t, visible.length + i)),
    ...settled.entries,
  ]
  ranked.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt)
    return a.index - b.index
  })

  return {
    snapshot: { secretary, dreamer: Boolean(input.dreamer), workers: ranked.slice(0, 3).map(e => e.item.worker) },
    overflowCount: Math.max(0, ranked.length - 3),
    activeCount: visible.filter(t => t.status === 'running' || t.status === 'waiting_approval').length + activeTasks.length,
    attentionCount: ranked.filter(e => e.priority === 0).length,
    nextExpiryMs: settled.nextExpiryMs,
    feed: ranked.map(e => e.item),
  }
}
