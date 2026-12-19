/** 总秘主时间线状态纯归约器（含乐观发送去重、回滚与安全忙态过滤）。 */
import type { FeedEntry } from '../types.ts'

export function mergeFeedEntry(prev: readonly FeedEntry[], entry: FeedEntry): FeedEntry[] {
  if (prev.some(e => e.id === entry.id)) return [...prev]
  const cid = typeof entry.meta?.clientMsgId === 'string' ? entry.meta.clientMsgId : undefined
  if (cid) {
    const idx = prev.findIndex(e => e.id === cid || e.meta?.clientMsgId === cid)
    if (idx >= 0) {
      const next = [...prev]
      next[idx] = entry
      return next
    }
  }
  return [...prev, entry]
}

export function insertOptimisticBossEntry(prev: readonly FeedEntry[], entry: FeedEntry): FeedEntry[] {
  if (prev.some(e => e.id === entry.id || e.meta?.clientMsgId === entry.id)) return [...prev]
  return [...prev, entry]
}

export function removeOptimisticBossEntry(prev: readonly FeedEntry[], clientMsgId: string): FeedEntry[] {
  return prev.filter(e => !(e.id === clientMsgId && e.meta?.optimistic === true))
}

export function shouldClearSecBusyOnFeed(entry: FeedEntry): boolean {
  return entry.role === 'secretary' && entry.kind === 'message'
}

export function shouldIgnoreBriefingTerminalDuringBossSend(
  bossSendInFlight: boolean,
  eventData: Record<string, unknown>,
  activeAttemptId: string | null,
): boolean {
  return bossSendInFlight && eventData.source === 'briefing' && (!activeAttemptId || activeAttemptId.startsWith('brf-'))
}

export function shouldClearSecBusyOnChatTerminal(
  activeAttemptId: string | null,
  eventData: Record<string, unknown>,
): boolean {
  const evAttempt = typeof eventData.attemptId === 'string' ? eventData.attemptId : undefined
  if (activeAttemptId && evAttempt && evAttempt !== activeAttemptId) return false
  if (activeAttemptId && !activeAttemptId.startsWith('brf-') && eventData.source === 'briefing') return false
  return true
}
