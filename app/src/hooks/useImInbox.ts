/** 群聊收件箱轻量共享状态库：实时拉取未读信号与摘要，同步驱动顶栏角标与待处理收件箱。 */
import { useEffect, useState } from 'react'
import { imMonitorApi, type ImInboxOverview } from '../lib/api-inbound-signals'

const EMPTY_INBOX: ImInboxOverview = { unreadCount: 0, signals: [], latestDigest: null, deliveryMode: 'inbox' }
let snapshot: ImInboxOverview = EMPTY_INBOX
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const l of listeners) l()
}

export function resetImInboxState(): void {
  snapshot = EMPTY_INBOX
  emitChange()
}

export async function refreshImInbox(): Promise<ImInboxOverview | null> {
  try {
    const res = await imMonitorApi.getInbox()
    if (!res || !Array.isArray(res.signals)) return null
    snapshot = {
      unreadCount: Number(res.unreadCount ?? res.signals.length),
      signals: res.signals,
      latestDigest: res.latestDigest ?? null,
      deliveryMode: res.deliveryMode ?? 'inbox',
    }
    emitChange()
    return snapshot
  } catch {
    return null
  }
}

export async function ackImInbox(body: { readonly signalId?: string; readonly digestId?: string; readonly all?: boolean }): Promise<void> {
  await imMonitorApi.ackInbox(body)
  if (body.all) {
    snapshot = { ...snapshot, unreadCount: 0, signals: [], latestDigest: null }
  } else {
    const nextSignals = body.signalId ? snapshot.signals.filter(s => s.signal_id !== body.signalId) : snapshot.signals
    const nextDigest = body.digestId && snapshot.latestDigest?.digest_id === body.digestId ? null : snapshot.latestDigest
    snapshot = { ...snapshot, signals: nextSignals, unreadCount: nextSignals.length, latestDigest: nextDigest }
  }
  emitChange()
  void refreshImInbox()
}

function canAutoFetch(): boolean {
  if (typeof fetch !== 'function') return false
  if ('mock' in fetch) return true
  return typeof window !== 'undefined' && (window.location.protocol === 'http:' || window.location.protocol === 'https:')
}

export function useImInbox(autoFetch = false): ImInboxOverview {
  const [state, setState] = useState<ImInboxOverview>(snapshot)

  useEffect(() => {
    const sync = () => setState(snapshot)
    listeners.add(sync)
    sync()
    if (autoFetch && canAutoFetch()) void refreshImInbox()
    return () => { listeners.delete(sync) }
  }, [autoFetch])

  return state
}