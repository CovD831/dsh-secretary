/** 单回合诚实遥测计时器、总秘会话增量统计与直连线程 usage 落账工具。 */
import type { EvidenceRef, SpineAppender } from '../spine/types.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { buildUsageRecordedPayload, computeBillableTaskTokens, type TaskTokenUsage } from './worker-guard.ts'
import type { ThreadRecord } from './direct-threads/types.ts'

export interface TurnTelemetrySnapshot {
  readonly model?: string
  readonly durationMs: number
  readonly ttftMs?: number
  readonly tokPerSec?: number
  readonly tokens?: TaskTokenUsage
  readonly costTotal?: number
}

export interface SessionStatsLike {
  readonly tokens: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
    readonly total: number
  }
  readonly cost: number
}

export interface TurnTelemetryClock {
  reset(newStartedAtMs?: number): void
  onChunk(text: string, nowMs?: number): void
  finalize(opts: {
    readonly endedAtMs?: number
    readonly model?: string
    readonly tokens?: TaskTokenUsage
    readonly costTotal?: number
  }): TurnTelemetrySnapshot
}

export function createTurnTelemetryClock(startedAtMs = Date.now()): TurnTelemetryClock {
  let started = startedAtMs
  let firstTokenAtMs: number | undefined
  let lastTokenAtMs: number | undefined
  let chunkCount = 0

  return {
    reset(newStartedAtMs = Date.now()) {
      started = newStartedAtMs
      firstTokenAtMs = undefined
      lastTokenAtMs = undefined
      chunkCount = 0
    },
    onChunk(text: string, nowMs = Date.now()) {
      if (!text) return
      if (firstTokenAtMs === undefined) firstTokenAtMs = Math.max(started, nowMs)
      lastTokenAtMs = Math.max(firstTokenAtMs, nowMs)
      chunkCount += 1
    },
    finalize(opts) {
      const durationMs = Math.max(0, Math.round((opts.endedAtMs ?? Date.now()) - started))
      const ttftMs = firstTokenAtMs !== undefined ? Math.max(0, Math.round(firstTokenAtMs - started)) : undefined
      const decodeMs = firstTokenAtMs !== undefined && lastTokenAtMs !== undefined ? lastTokenAtMs - firstTokenAtMs : 0
      const outTok = opts.tokens?.output ?? 0
      let tokPerSec: number | undefined
      if (chunkCount >= 2 && decodeMs >= 200 && outTok >= 10) {
        const raw = outTok / (decodeMs / 1000)
        tokPerSec = raw >= 20 ? Math.round(raw) : Math.round(raw * 10) / 10
      }
      const hasTokens = Boolean(opts.tokens && opts.tokens.total > 0)
      const hasCost = (opts.costTotal ?? 0) > 0
      return {
        ...(opts.model ? { model: opts.model } : {}),
        durationMs,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(tokPerSec !== undefined ? { tokPerSec } : {}),
        ...(hasTokens ? { tokens: opts.tokens } : {}),
        ...(hasCost ? { costTotal: opts.costTotal } : {}),
      }
    },
  }
}

export function addTokenUsage(base: TaskTokenUsage | undefined, delta: TaskTokenUsage): TaskTokenUsage {
  return {
    input: (base?.input ?? 0) + delta.input,
    output: (base?.output ?? 0) + delta.output,
    cacheRead: (base?.cacheRead ?? 0) + (delta.cacheRead ?? 0),
    cacheWrite: (base?.cacheWrite ?? 0) + (delta.cacheWrite ?? 0),
    total: (base?.total ?? 0) + delta.total,
  }
}

export function diffSecretarySessionStats(before: SessionStatsLike, after: SessionStatsLike): {
  readonly turnTokens?: TaskTokenUsage
  readonly costDelta: number
  readonly sessionTokens: TaskTokenUsage
} {
  const input = Math.max(0, after.tokens.input - before.tokens.input)
  const output = Math.max(0, after.tokens.output - before.tokens.output)
  const cacheRead = Math.max(0, after.tokens.cacheRead - before.tokens.cacheRead)
  const cacheWrite = Math.max(0, after.tokens.cacheWrite - before.tokens.cacheWrite)
  const total = Math.max(0, after.tokens.total - before.tokens.total)
  const costDelta = Math.max(0, after.cost - before.cost)
  const turnTokens: TaskTokenUsage | undefined = total > 0
    ? {
        input, output,
        ...(cacheRead > 0 ? { cacheRead } : {}),
        ...(cacheWrite > 0 ? { cacheWrite } : {}),
        billable: computeBillableTaskTokens({ input, output, cacheWrite, total }),
        total,
      }
    : undefined
  const sessionTokens: TaskTokenUsage = {
    input: after.tokens.input, output: after.tokens.output,
    ...(after.tokens.cacheRead > 0 ? { cacheRead: after.tokens.cacheRead } : {}),
    ...(after.tokens.cacheWrite > 0 ? { cacheWrite: after.tokens.cacheWrite } : {}),
    billable: computeBillableTaskTokens(after.tokens),
    total: after.tokens.total,
  }
  return { ...(turnTokens ? { turnTokens } : {}), costDelta, sessionTokens }
}

export function startSecretaryTurnTelemetry(
  session: { getSessionStats(): SessionStatsLike; readonly model?: { readonly id?: string } },
  bus: RuntimeEventBus,
  attemptId: string,
  now: () => Date,
) {
  let beforeStats = session.getSessionStats()
  let streamedAny = false
  const clock = createTurnTelemetryClock(now().getTime())
  const unsub = bus.subscribe(ev => {
    const d = ev.data as { attemptId?: string; delta?: string } | undefined
    if (ev.type === 'chat.delta' && d?.attemptId === attemptId) {
      if (d.delta === '\n\n') return
      streamedAny = true
      clock.onChunk(d.delta ?? '', now().getTime())
    }
  })
  return {
    hasStreamed: () => streamedAny,
    reset: () => {
      beforeStats = session.getSessionStats()
      clock.reset(now().getTime())
    },
    dispose: () => unsub(),
    finish: (aborted: boolean): { readonly telemetry?: TurnTelemetrySnapshot; readonly sessionTokens?: TaskTokenUsage } => {
      if (aborted) return {}
      const { turnTokens, costDelta, sessionTokens } = diffSecretarySessionStats(beforeStats, session.getSessionStats())
      const telemetry = clock.finalize({ endedAtMs: now().getTime(), model: session.model?.id, tokens: turnTokens, costTotal: costDelta })
      return { telemetry, ...(sessionTokens.total > 0 ? { sessionTokens } : {}) }
    },
  }
}

export function appendDirectThreadUsage(appender: SpineAppender, opts: {
  readonly thread: ThreadRecord
  readonly turnId: string
  readonly endedAt: string
  readonly sessionEv: readonly EvidenceRef[]
  readonly tokens: TaskTokenUsage
  readonly costTotal: number
  readonly durationMs: number
}): void {
  const usagePayload = buildUsageRecordedPayload({
    taskId: opts.thread.id, mode: 'coding', harness: opts.thread.harness,
    ...(opts.thread.model ? { model: opts.thread.model } : {}),
    ...(opts.thread.workspaceId ? { workspaceId: opts.thread.workspaceId } : {}),
    tokens: opts.tokens, ...(opts.costTotal > 0 ? { costTotal: opts.costTotal } : {}),
    durationMs: opts.durationMs,
  })
  appender.append({
    id: `usage:thread:${opts.thread.id}:${opts.turnId}`, at: opts.endedAt, stream: `thread:${opts.thread.id}`,
    type: 'usage.recorded', source: { kind: 'system', ref: 'direct-threads' }, evidence: [...opts.sessionEv], taint: 'trusted',
    payload: { ...usagePayload, role: 'direct_thread', threadId: opts.thread.id, turnId: opts.turnId },
  })
}
