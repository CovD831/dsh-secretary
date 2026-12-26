/** 前端快照-实时流单调对账账本：防止慢返回的 HTTP 快照覆盖重连后已推入的实时消息、Delta 增量、乐观条目与删除墓碑。 */
import type { FeedEntry, ThreadRecord, ThreadTimelineItem } from '../types.ts'

const MAX_ENTRIES = 1024

function touchBound(map: Map<string, number>, key: string, atMs: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, atMs)
  if (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

function mergeTimelineItem(prevItem: ThreadTimelineItem, snapItem: ThreadTimelineItem): ThreadTimelineItem {
  if (
    (prevItem.kind === 'assistant_message' || prevItem.kind === 'reasoning')
    && snapItem.kind === prevItem.kind
  ) {
    return prevItem.text.length >= snapItem.text.length ? prevItem : snapItem
  }
  if (prevItem.kind === 'tool_call' && snapItem.kind === 'tool_call') {
    if (prevItem.status !== 'running' && snapItem.status === 'running') return prevItem
    if (snapItem.status !== 'running') return snapItem
    return prevItem
  }
  return prevItem
}

export class WorkbenchStateLedger {
  private readonly feedLiveWrites = new Map<string, number>()
  private readonly feedTombstones = new Map<string, number>()
  private readonly timelineLiveWrites = new Map<string, number>()
  private readonly threadMetaWrites = new Map<string, number>()
  private readonly threadTombstones = new Map<string, number>()

  private tlKey(threadId: string, itemId: string): string {
    return `${threadId}::${itemId}`
  }

  markFeedLiveWrite(entryId: string, atMs = Date.now()): void {
    if (entryId) touchBound(this.feedLiveWrites, entryId, atMs)
  }

  markFeedTombstone(entryId: string, atMs = Date.now()): void {
    if (entryId) touchBound(this.feedTombstones, entryId, atMs)
  }

  markTimelineLiveWrite(threadId: string, itemId: string, atMs = Date.now()): void {
    if (threadId && itemId) touchBound(this.timelineLiveWrites, this.tlKey(threadId, itemId), atMs)
  }

  markThreadMetaWrite(threadId: string, atMs = Date.now()): void {
    if (threadId) touchBound(this.threadMetaWrites, threadId, atMs)
  }

  markThreadDeleted(threadId: string, atMs = Date.now()): void {
    if (threadId) touchBound(this.threadTombstones, threadId, atMs)
  }

  reset(): void {
    this.feedLiveWrites.clear()
    this.feedTombstones.clear()
    this.timelineLiveWrites.clear()
    this.threadMetaWrites.clear()
    this.threadTombstones.clear()
  }

  reconcileTimeline(
    threadId: string,
    prev: readonly ThreadTimelineItem[],
    snapshot: readonly ThreadTimelineItem[],
    fetchStartedAtMs: number,
  ): ThreadTimelineItem[] {
    if (prev.length === 0) return [...snapshot]
    const prevById = new Map(prev.map(it => [it.id, it]))
    const snapIds = new Set<string>()
    const out: ThreadTimelineItem[] = []
    for (const snap of snapshot) {
      snapIds.add(snap.id)
      const cur = prevById.get(snap.id)
      const liveAt = this.timelineLiveWrites.get(this.tlKey(threadId, snap.id)) ?? 0
      out.push(cur && liveAt >= fetchStartedAtMs ? mergeTimelineItem(cur, snap) : snap)
    }
    for (const cur of prev) {
      if (snapIds.has(cur.id)) continue
      const liveAt = this.timelineLiveWrites.get(this.tlKey(threadId, cur.id)) ?? 0
      if (liveAt >= fetchStartedAtMs) out.push(cur)
    }
    return out
  }

  reconcileFeed(
    prev: readonly FeedEntry[],
    snapshot: readonly FeedEntry[],
    fetchStartedAtMs: number,
  ): FeedEntry[] {
    const out = snapshot.filter(e => (this.feedTombstones.get(e.id) ?? 0) < fetchStartedAtMs)
    const snapIds = new Set(out.map(e => e.id))
    const snapCids = new Set<string>()
    for (const e of out) {
      const cid = typeof e.meta?.clientMsgId === 'string' ? e.meta.clientMsgId : ''
      if (cid) snapCids.add(cid)
    }
    for (const cur of prev) {
      if (snapIds.has(cur.id)) continue
      const cid = typeof cur.meta?.clientMsgId === 'string' ? cur.meta.clientMsgId : ''
      if (cid && snapCids.has(cid)) continue
      const isLiveOpt = cur.meta?.optimistic === true && (this.feedTombstones.get(cur.id) ?? 0) === 0
      const liveAt = this.feedLiveWrites.get(cur.id) ?? 0
      if (isLiveOpt || liveAt >= fetchStartedAtMs) out.push(cur)
    }
    return out
  }

  reconcileThreads(
    prev: readonly ThreadRecord[],
    snapshot: readonly ThreadRecord[],
    fetchStartedAtMs: number,
  ): ThreadRecord[] {
    const prevById = new Map(prev.map(t => [t.id, t]))
    const snapIds = new Set<string>()
    const out: ThreadRecord[] = []
    for (const snap of snapshot) {
      snapIds.add(snap.id)
      if ((this.threadTombstones.get(snap.id) ?? 0) >= fetchStartedAtMs) continue
      const cur = prevById.get(snap.id)
      const metaAt = this.threadMetaWrites.get(snap.id) ?? 0
      if (cur && metaAt >= fetchStartedAtMs) {
        if (cur.archivedAt) continue
        out.push(!cur.diffStat && snap.diffStat ? { ...cur, diffStat: snap.diffStat } : cur)
      } else {
        out.push(!snap.diffStat && cur?.diffStat ? { ...snap, diffStat: cur.diffStat } : snap)
      }
    }
    for (let i = prev.length - 1; i >= 0; i--) {
      const cur = prev[i]!
      if (snapIds.has(cur.id) || cur.archivedAt) continue
      const metaAt = this.threadMetaWrites.get(cur.id) ?? 0
      const delAt = this.threadTombstones.get(cur.id) ?? 0
      if (metaAt >= fetchStartedAtMs && delAt < fetchStartedAtMs) out.unshift(cur)
    }
    return out
  }

  reconcileSingleThread(
    prev: readonly ThreadRecord[],
    fresh: ThreadRecord,
    fetchStartedAtMs: number,
  ): ThreadRecord[] {
    if ((this.threadTombstones.get(fresh.id) ?? 0) >= fetchStartedAtMs) return [...prev]
    const metaAt = this.threadMetaWrites.get(fresh.id) ?? 0
    const idx = prev.findIndex(t => t.id === fresh.id)
    if (idx < 0) return fresh.archivedAt ? [...prev] : [fresh, ...prev]
    const cur = prev[idx]!
    if (metaAt >= fetchStartedAtMs) {
      const nextItem = !cur.diffStat && fresh.diffStat ? { ...cur, diffStat: fresh.diffStat } : cur
      return nextItem.archivedAt ? prev.filter(t => t.id !== fresh.id) : prev.map((t, i) => (i === idx ? nextItem : t))
    }
    const nextItem = !fresh.diffStat && cur.diffStat ? { ...fresh, diffStat: cur.diffStat } : fresh
    return nextItem.archivedAt ? prev.filter(t => t.id !== fresh.id) : prev.map((t, i) => (i === idx ? nextItem : t))
  }
}
