/** 断线自动重连 + sinceSeq 增量重放的轻量 SSE 订阅客户端。 */

export interface StreamEvent {
  readonly seq: number
  readonly at: string
  readonly type: string
  readonly data: unknown
}

export type ConnState = 'connecting' | 'open' | 'reconnecting'

const EVENT_TYPES = [
  'thread.updated', 'thread.item', 'thread.delta', 'thread.deleted', 'thread.report_ready',
  'feed.appended', 'chat.started', 'chat.delta', 'chat.tool', 'chat.steered', 'chat.retry', 'chat.done', 'chat.error', 'chat.aborted',
  'ruling.queued', 'ruling.decided', 'ruling.cancelled', 'grants.updated', 'watch.updated', 'workflow.updated', 'connectors.updated',
  'workitem.updated',
  'swarm.updated', 'swarm.posted',
  'task.started', 'task.updated', 'task.completed', 'task.failed', 'task.cancelled', 'task.phase', 'task.usage',
  'settings.updated',
] as const

export function connectSse(opts: {
  readonly onEvent: (ev: StreamEvent) => void
  readonly onState: (state: ConnState) => void
  readonly initialSeq?: number
}): () => void {
  let lastSeq = opts.initialSeq ?? 0
  let closed = false
  let es: EventSource | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let backoffMs = 800

  const open = () => {
    if (closed) return
    opts.onState(lastSeq > 0 ? 'reconnecting' : 'connecting')
    const url = lastSeq > 0 ? `/api/events/stream?sinceSeq=${lastSeq}` : '/api/events/stream'
    const src = new EventSource(url)
    es = src

    src.onopen = () => {
      backoffMs = 800
      opts.onState('open')
    }

    const handle = (raw: MessageEvent) => {
      try {
        const parsed = JSON.parse(raw.data) as StreamEvent
        if (typeof parsed.seq === 'number' && parsed.seq > lastSeq) lastSeq = parsed.seq
        opts.onEvent(parsed)
      } catch { /* ignore malformed frame */ }
    }

    for (const type of EVENT_TYPES) src.addEventListener(type, handle as EventListener)
    src.onmessage = handle

    src.onerror = () => {
      src.close()
      if (closed) return
      opts.onState('reconnecting')
      retryTimer = setTimeout(open, backoffMs)
      backoffMs = Math.min(8000, Math.round(backoffMs * 1.6))
    }
  }

  open()
  return () => {
    closed = true
    if (retryTimer) clearTimeout(retryTimer)
    es?.close()
  }
}
