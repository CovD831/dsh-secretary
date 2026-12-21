/** 直连工位「刚完工待验收」指纹与已阅持久化纯函数。 */
import type { ThreadRecord } from '../types.ts'

export const THREAD_SEEN_STORAGE_KEY = 'dsh.thread.seenAt'

export function hasLiveUnmergedDiff(th: ThreadRecord): boolean {
  return Boolean(
    th.diffStat
    && (th.diffStat.additions > 0 || th.diffStat.deletions > 0)
    && !th.worktreeMergedAt
    && !th.worktreeCleanedAt,
  )
}

export function threadReviewFingerprint(th: ThreadRecord): string {
  const ds = th.diffStat
  return `${th.updatedAt}|${ds?.files ?? 0}:${ds?.additions ?? 0}:${ds?.deletions ?? 0}`
}

export function isThreadPendingReview(
  th: ThreadRecord,
  seenMap?: Readonly<Record<string, string>>,
  activeThreadId?: string,
  activeView?: string,
): boolean {
  if (th.archivedAt || th.status !== 'idle' || th.lastReport?.needsBoss) return false
  if (!hasLiveUnmergedDiff(th)) return false
  if (activeThreadId === th.id && activeView === 'changes') return false
  return seenMap?.[th.id] !== threadReviewFingerprint(th)
}

export function readReviewedMap(
  storage: Pick<Storage, 'getItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
): Record<string, string> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(THREAD_SEEN_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function pruneReviewedMap(
  map: Readonly<Record<string, string>>,
  threads: readonly ThreadRecord[],
): Record<string, string> {
  if (threads.length === 0) return { ...map }
  const liveIds = new Set(threads.filter(t => !t.archivedAt).map(t => t.id))
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(map)) {
    if (liveIds.has(k)) out[k] = v
  }
  return out
}

export function writeReviewedMap(
  map: Readonly<Record<string, string>>,
  storage: Pick<Storage, 'setItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
): void {
  if (!storage) return
  try {
    storage.setItem(THREAD_SEEN_STORAGE_KEY, JSON.stringify(map))
  } catch { /* ignore storage failure */ }
}
