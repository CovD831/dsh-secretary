/** 单调序号本地事件总线：支持 SSE 断线按 sinceSeq 重放、自动脱敏与背压安全广播。 */
import { redactValue } from '../spine/redact.ts'

export interface RuntimeStreamEvent {
  readonly seq: number
  readonly at: string
  readonly type: string
  readonly data: unknown
}

export type RuntimeEventListener = (event: RuntimeStreamEvent) => void

export class RuntimeEventBus {
  private seq = 0
  private readonly ring: RuntimeStreamEvent[] = []
  private readonly listeners = new Set<RuntimeEventListener>()
  private readonly maxBuffer: number

  constructor(maxBuffer = 2000) {
    this.maxBuffer = Math.max(50, maxBuffer)
  }

  latestSeq(): number {
    return this.seq
  }

  emit(type: string, data: unknown, at = new Date().toISOString()): RuntimeStreamEvent {
    const safe = redactValue(data).value
    const event: RuntimeStreamEvent = { seq: ++this.seq, at, type, data: safe }
    this.ring.push(event)
    if (this.ring.length > this.maxBuffer) this.ring.shift()
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* 单个订阅方异常不得拖垮广播 */ }
    }
    return event
  }

  since(sinceSeq: number): readonly RuntimeStreamEvent[] {
    if (!Number.isFinite(sinceSeq) || sinceSeq <= 0) return [...this.ring]
    return this.ring.filter(ev => ev.seq > sinceSeq)
  }

  subscribe(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}
