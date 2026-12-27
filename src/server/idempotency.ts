/** 弱网/跨机写操作幂等门：按主体与路由隔离 X-DSH-Operation-Id / Idempotency-Key，合并并发在途请求并只缓存 2xx 成果。 */
import type { IncomingMessage, ServerResponse } from 'node:http'

export const OP_ID_HEADER = 'x-dsh-operation-id'
export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key'
export const REPLAY_HEADER = 'x-dsh-idempotent-replay'

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const SKIP_PATHS = new Set(['/api/events/stream', '/api/attachments', '/api/voice/transcribe'])
const VALID_OP_ID_RE = /^[\x21-\x7e]{1,128}$/

interface CachedResponse {
  readonly status: number
  readonly body: unknown
  readonly expiresAt: number
}

export interface IdempotencyExecuteInput {
  readonly req: IncomingMessage
  readonly res: ServerResponse
  readonly principal: string
  readonly method: string
  readonly pathname: string
  readonly send: (status: number, body: unknown) => void
  readonly runHandler: (send: (status: number, body: unknown) => void) => Promise<void>
}

export class OperationIdempotencyGate {
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly completed = new Map<string, CachedResponse>()
  private readonly inflight = new Map<string, Promise<CachedResponse | undefined>>()

  constructor(opts?: { readonly ttlMs?: number; readonly maxEntries?: number; readonly now?: () => number }) {
    this.ttlMs = opts?.ttlMs ?? 15 * 60_000
    this.maxEntries = opts?.maxEntries ?? 512
    this.now = opts?.now ?? (() => Date.now())
  }

  private remember(key: string, entry: CachedResponse): void {
    const t = this.now()
    for (const [k, v] of this.completed) {
      if (v.expiresAt <= t) this.completed.delete(k)
    }
    if (this.completed.has(key)) this.completed.delete(key)
    while (this.completed.size >= this.maxEntries) {
      const oldest = this.completed.keys().next().value
      if (oldest === undefined) break
      this.completed.delete(oldest)
    }
    this.completed.set(key, entry)
  }

  async execute(inp: IdempotencyExecuteInput): Promise<void> {
    if (!MUTATING_METHODS.has(inp.method) || SKIP_PATHS.has(inp.pathname)) {
      await inp.runHandler(inp.send)
      return
    }
    const raw = inp.req.headers[OP_ID_HEADER] ?? inp.req.headers[IDEMPOTENCY_KEY_HEADER]
    if (raw === undefined) {
      await inp.runHandler(inp.send)
      return
    }
    if (Array.isArray(raw)) {
      inp.send(400, { error: '幂等键格式非法（限 1–128 位可见 ASCII 字符）' })
      return
    }
    const opId = raw.trim()
    if (!opId) {
      await inp.runHandler(inp.send)
      return
    }
    if (!VALID_OP_ID_RE.test(opId)) {
      inp.send(400, { error: '幂等键格式非法（限 1–128 位可见 ASCII 字符）' })
      return
    }

    const cacheKey = `${inp.principal}\u0000${inp.method}\u0000${inp.pathname}\u0000${opId}`
    const hit = this.completed.get(cacheKey)
    if (hit) {
      if (hit.expiresAt > this.now()) {
        if (!inp.res.headersSent) inp.res.setHeader(REPLAY_HEADER, '1')
        inp.send(hit.status, hit.body)
        return
      }
      this.completed.delete(cacheKey)
    }

    const pending = this.inflight.get(cacheKey)
    if (pending) {
      let leader: CachedResponse | undefined
      try { leader = await pending } catch { leader = undefined }
      if (leader && leader.status >= 200 && leader.status < 300) {
        if (!inp.res.headersSent) inp.res.setHeader(REPLAY_HEADER, '1')
        inp.send(leader.status, leader.body)
        return
      }
    }

    const run = (async (): Promise<CachedResponse | undefined> => {
      let captured: CachedResponse | undefined
      const captureSend = (status: number, body: unknown) => {
        captured = { status, body, expiresAt: this.now() + this.ttlMs }
        inp.send(status, body)
      }
      await inp.runHandler(captureSend)
      if (captured && captured.status >= 200 && captured.status < 300) {
        this.remember(cacheKey, captured)
      }
      return captured
    })()
    this.inflight.set(cacheKey, run)
    try {
      await run
    } finally {
      if (this.inflight.get(cacheKey) === run) this.inflight.delete(cacheKey)
    }
  }
}
