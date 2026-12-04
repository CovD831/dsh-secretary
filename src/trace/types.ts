/** 底层无损轨迹统一契约：隔离具体 Harness（Pi / DSH / 外部 CLI），供记忆、RSI 与回放评估共同消费。 */

export interface TraceTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
  readonly costTotal?: number
}

export interface TraceEvent {
  readonly seq: number
  readonly time: number
  readonly type: string
  readonly entryId?: string
  readonly parentId?: string | null
  readonly data?: Record<string, unknown>
  readonly surfaceOp?: unknown
  readonly sourceEventSeqs?: readonly number[]
}

export interface TraceReadHandle {
  read(
    offset: number,
    limit: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly events: readonly TraceEvent[]; readonly eof?: boolean }>
  [Symbol.asyncDispose](): Promise<void>
}

export interface TracePersistenceLike {
  flush(): Promise<void>
  open(
    sessionId: string,
    mode: 'read',
    options?: { readonly signal?: AbortSignal },
  ): Promise<TraceReadHandle>
}

export interface RecordedTraceEvent {
  readonly kind: 'provider_req' | 'provider_res' | 'tool_call' | 'tool_end' | 'tool_blocked' | 'settle'
  readonly at: string
  readonly sessionId?: string
  readonly payload: Readonly<Record<string, unknown>>
}

export interface TraceSessionMetadata {
  readonly sessionId: string
  readonly filePath?: string
  readonly cwd?: string
  readonly parentSession?: string
  readonly createdAt?: string
}
