/** 长期事项（Matter）与追踪有效期校验、有界观测笔记去重与联合三态推导纯逻辑。 */
import type { RulingRecord } from './rulings.ts'
import type { TaskRecord } from './worker-guard.ts'

export type WorkItemKind = 'code' | 'matter'
export type WorkItemStatus =
  | 'working'
  | 'tracking'
  | 'needs_you'
  | 'ready_to_merge'
  | 'ready_to_close'
  | 'done'
  | 'cancelled'

export interface WorkItemNote {
  readonly at: string
  readonly source: 'boss' | 'secretary' | 'watch' | 'system'
  readonly text: string
  readonly watchId?: string
}

export interface WatchLikeForSync {
  readonly id: string
  readonly kind?: string
  readonly status: string
  readonly workItemId?: string
}

export const MAX_ACTIVE_MATTERS = 30
export const DEFAULT_MATTER_TTL_MS = 14 * 86_400_000
export const MAX_MATTER_TTL_MS = 90 * 86_400_000
export const MIN_TTL_MS = 60 * 60_000
export const MAX_WORKITEM_NOTES = 12
export const MAX_NOTE_CHARS = 260

const badRequest = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 })

export const isUnmergedWorktree = (task: TaskRecord): boolean =>
  task.editMode === 'worktree' && Boolean(task.branch) && !task.worktreeMergedAt && !task.worktreeCleanedAt

export const isSupersededFailed = (t: TaskRecord, all: readonly TaskRecord[]): boolean =>
  (t.status === 'failed' || t.status === 'cancelled') && !(t.delivery?.changedFiles?.length) && all.some(o => o.retryOf === t.id)

export const isZeroChangeCompleted = (t: TaskRecord): boolean =>
  t.status === 'completed' && t.delivery !== undefined && t.delivery.changedFiles.length === 0

export const blocksMerge = (t: TaskRecord, all: readonly TaskRecord[]): boolean =>
  isUnmergedWorktree(t) && !isSupersededFailed(t, all) && !isZeroChangeCompleted(t)

export const isWorkItemTerminal = (status: WorkItemStatus): boolean =>
  status === 'done' || status === 'cancelled'

export function resolveExpiryIso(
  nowMs: number,
  opts: { readonly expiresAt?: string; readonly ttlDays?: number },
  defaults: { readonly defaultMs: number; readonly maxMs: number; readonly label: string },
): string {
  if (opts.expiresAt?.trim()) {
    const ms = Date.parse(opts.expiresAt.trim())
    if (!Number.isFinite(ms)) throw badRequest(`${defaults.label}有效期 expiresAt 格式无效`)
    if (ms <= nowMs) throw badRequest(`${defaults.label}有效期 expiresAt 必须晚于当前时间`)
    return new Date(Math.min(ms, nowMs + defaults.maxMs)).toISOString()
  }
  if (opts.ttlDays !== undefined) {
    if (!Number.isFinite(opts.ttlDays) || opts.ttlDays <= 0) {
      throw badRequest(`${defaults.label}有效天数 ttlDays 必须为正数`)
    }
    const ttlMs = Math.min(defaults.maxMs, Math.max(MIN_TTL_MS, Math.round(opts.ttlDays * 86_400_000)))
    return new Date(nowMs + ttlMs).toISOString()
  }
  return new Date(nowMs + defaults.defaultMs).toISOString()
}

export function appendBoundedNote(
  cur: readonly WorkItemNote[] | undefined,
  note: WorkItemNote,
): { readonly notes: readonly WorkItemNote[]; readonly added: boolean } {
  const text = note.text.replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_CHARS)
  if (!text) return { notes: cur ?? [], added: false }
  const list = cur ?? []
  const dup = list.some(n => (note.watchId ? (n.watchId === note.watchId && n.at === note.at) : (n.source === note.source && n.text === text && n.at === note.at)))
  if (dup) return { notes: list, added: false }
  const next: WorkItemNote = { at: note.at, source: note.source, text, ...(note.watchId ? { watchId: note.watchId } : {}) }
  return { notes: [...list, next].slice(-MAX_WORKITEM_NOTES), added: true }
}

export function deriveMatterAwareStatus(input: {
  readonly kind?: WorkItemKind
  readonly expiresAt?: string
  readonly itemTasks: readonly TaskRecord[]
  readonly itemRulings: readonly RulingRecord[]
  readonly itemWatches: readonly WatchLikeForSync[]
  readonly allTasks: readonly TaskRecord[]
  readonly nowMs: number
  readonly isSupersededFailed: (t: TaskRecord, all: readonly TaskRecord[]) => boolean
  readonly blocksMerge: (t: TaskRecord, all: readonly TaskRecord[]) => boolean
}): WorkItemStatus {
  const { kind, expiresAt, itemTasks, itemRulings, itemWatches, allTasks, nowMs, isSupersededFailed, blocksMerge } = input
  const hasPendingRuling = itemRulings.some(r => r.status === 'pending')
  const hasWaitingTask = itemTasks.some(t => t.status === 'waiting_approval')
  const hasTriggeredWatch = itemWatches.some(w => w.status === 'triggered')
  const hasRunningTask = itemTasks.some(t => t.status === 'queued' || t.status === 'running')
  const hasFailedTask = itemTasks.some(t => t.status === 'failed' && !isSupersededFailed(t, allTasks))
  const hasUnmerged = itemTasks.some(t => blocksMerge(t, allTasks))
  const allTasksDone = itemTasks.length > 0 && itemTasks.every(t => t.status === 'completed' || t.status === 'cancelled' || isSupersededFailed(t, allTasks))

  if (kind === 'matter') {
    const expMs = expiresAt ? Date.parse(expiresAt) : NaN
    const isExpired = Number.isFinite(expMs) && nowMs >= expMs
    if (hasPendingRuling || hasWaitingTask || hasFailedTask || hasTriggeredWatch || isExpired) return 'needs_you'
    if (hasRunningTask) return 'working'
    if (hasUnmerged) return 'ready_to_merge'
    if (itemWatches.some(w => w.status === 'active' || w.status === 'snoozed')) return 'tracking'
    if (allTasksDone) return 'ready_to_close'
    return 'tracking'
  }

  if (hasPendingRuling || hasWaitingTask || hasTriggeredWatch) return 'needs_you'
  if (hasRunningTask) return 'working'
  if (hasFailedTask) return 'needs_you'
  if (hasUnmerged || allTasksDone) return 'ready_to_merge'
  return 'working'
}

export function collectActiveWatchBlockers(
  itemId: string,
  watchIds: readonly string[] | undefined,
  watches: readonly WatchLikeForSync[],
): string[] {
  const blockers: string[] = []
  for (const w of watches) {
    if (w.kind === 'reminder') continue
    const linked = Boolean(watchIds?.includes(w.id)) || w.workItemId === itemId
    if (linked && (w.status === 'active' || w.status === 'triggered')) {
      blockers.push(`关联追踪 ${w.id} 仍处于 ${w.status}`)
    }
  }
  return blockers
}
