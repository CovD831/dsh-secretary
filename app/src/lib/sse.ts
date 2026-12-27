/** WebSocket-First (/api/events/ws) + 同源 SSE (/api/events/stream) 回退的实时增量流客户端。 */
import { getFleetSnapshot, isSameOriginTarget, resolveEventsSseUrl, resolveEventsWsUrl } from './fleet-store'
import { openE2eEventStream } from './relay-e2e'

export interface StreamEvent {
  readonly seq: number
  readonly at: string
  readonly type: string
  readonly data: unknown
}

export type ConnState = 'connecting' | 'open' | 'reconnecting'

export const EVENT_TYPES = [
  'thread.updated', 'thread.item', 'thread.delta', 'thread.deleted', 'thread.report_ready',
  'feed.appended', 'chat.started', 'chat.delta', 'chat.tool', 'chat.steered', 'chat.retry', 'chat.done', 'chat.silent_done', 'chat.error', 'chat.aborted',
  'ruling.queued', 'ruling.decided', 'ruling.cancelled', 'grants.updated', 'watch.updated', 'workflow.updated', 'workflow.recipes.updated', 'connectors.updated',
  'workitem.updated', 'memory.updated', 'memory.dream.completed', 'memory.attention.updated',
  'swarm.updated', 'swarm.posted',
  'task.started', 'task.updated', 'task.completed', 'task.failed', 'task.cancelled', 'task.phase', 'task.tool', 'task.text', 'task.usage',
  'settings.updated', 'providers.updated', 'patrol.alert',
  'inbound.signal', 'inbound.digest', 'inbound.ping', 'im.inbox.updated',
] as const

export function connectSse(opts: {
  readonly onEvent: (ev: StreamEvent) => void
  readonly onState: (state: ConnState) => void
  readonly onReconnect?: () => void
  readonly initialSeq?: number
}): () => void {
  let lastSeq = opts.initialSeq ?? 0
  let closed = false
  let hasOpened = false
  let checkSeqRegression = false
  let ws: WebSocket | undefined
  let es: EventSource | undefined
  let closeE2e: (() => void) | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let backoffMs = 800

  const scheduleReconnect = () => {
    if (closed) return
    if (retryTimer) clearTimeout(retryTimer)
    opts.onState('reconnecting')
    retryTimer = setTimeout(openWs, backoffMs)
    backoffMs = Math.min(8000, Math.round(backoffMs * 1.6))
  }

  const handleFrame = (raw: string) => {
    try {
      const parsed = JSON.parse(raw) as Partial<StreamEvent> & { kind?: string; latestSeq?: number }
      if (parsed.kind === 'connected' && !parsed.type) {
        if (typeof parsed.latestSeq === 'number' && parsed.latestSeq < lastSeq) {
          lastSeq = parsed.latestSeq
          checkSeqRegression = false
        }
        return
      }
      if (typeof parsed.type !== 'string') return
      if (typeof parsed.seq === 'number') {
        if (parsed.seq > lastSeq || (checkSeqRegression && parsed.seq > 0 && parsed.seq < lastSeq)) lastSeq = parsed.seq
        checkSeqRegression = false
      }
      opts.onEvent(parsed as StreamEvent)
    } catch { /* ignore malformed frame */ }
  }

  const openSseFallback = () => {
    if (closed) return
    const src = new EventSource(resolveEventsSseUrl(lastSeq))
    es = src
    src.onopen = () => {
      if (closed || es !== src) return
      const isReconnect = hasOpened
      hasOpened = true
      if (isReconnect) checkSeqRegression = true
      backoffMs = 800
      opts.onState('open')
      if (isReconnect) opts.onReconnect?.()
    }
    const handle = (raw: MessageEvent) => { handleFrame(String(raw.data ?? '')) }
    for (const type of EVENT_TYPES) src.addEventListener(type, handle as EventListener)
    src.onmessage = handle
    src.onerror = () => {
      src.close()
      if (es === src) es = undefined
      scheduleReconnect()
    }
  }

  const openWs = () => {
    if (closed) return
    opts.onState(lastSeq > 0 ? 'reconnecting' : 'connecting')
    const snap = getFleetSnapshot()
    const e2eKey = snap.activeEntry?.e2eKey || snap.pendingE2eKey
    if (e2eKey && snap.activeEntry?.nodeId && snap.activeBaseUrl) {
      closeE2e = openE2eEventStream({
        baseUrl: snap.activeBaseUrl, nodeId: snap.activeEntry.nodeId, e2eKey,
        sinceSeq: lastSeq, token: snap.activeEntry.sessionToken,
        onOpen: () => {
          if (closed) return
          const isReconnect = hasOpened; hasOpened = true
          if (isReconnect) checkSeqRegression = true
          backoffMs = 800; opts.onState('open')
          if (isReconnect) opts.onReconnect?.()
        },
        onMessage: handleFrame,
        onClose: () => {
          closeE2e = undefined
          if (!closed) scheduleReconnect()
        },
      })
      return
    }
    let opened = false
    let settled = false
    let socket: WebSocket
    try {
      socket = new WebSocket(resolveEventsWsUrl(lastSeq))
    } catch {
      if (isSameOriginTarget()) openSseFallback()
      else scheduleReconnect()
      return
    }
    ws = socket

    socket.onopen = () => {
      if (closed || ws !== socket) return
      opened = true
      const isReconnect = hasOpened
      hasOpened = true
      if (isReconnect) checkSeqRegression = true
      backoffMs = 800
      opts.onState('open')
      if (isReconnect) opts.onReconnect?.()
    }

    socket.onmessage = ev => {
      if (typeof ev.data === 'string') handleFrame(ev.data)
    }

    const onDisconnect = (code?: number) => {
      if (settled || ws !== socket) return
      settled = true
      ws = undefined
      if (closed) return
      if (!opened && isSameOriginTarget() && code !== 4401) {
        openSseFallback()
        return
      }
      scheduleReconnect()
    }

    socket.onerror = () => {
      try { socket.close() } catch { /* ignore */ }
      onDisconnect()
    }
    socket.onclose = ev => { onDisconnect(ev.code) }
  }

  openWs()
  return () => {
    closed = true
    if (retryTimer) clearTimeout(retryTimer)
    closeE2e?.()
    ws?.close()
    es?.close()
  }
}
