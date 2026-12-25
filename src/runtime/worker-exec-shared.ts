/** Pi 与外部 CLI 执行器共用工具：流式节流推送、限流退避续跑、胶囊注入、用量记账与 Diff 复核跟踪器。 */
import { redactValue } from '../spine/redact.ts'
import type { EvidenceRef, SpineAppender } from '../spine/types.ts'
import { toDiffReviewDelivery, type DiffReviewPipelineResult } from './diff-review-pipeline.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { computeQuotaBackoffMs, scheduleCancellableDelay } from './long-run-control.ts'
import { buildCodingContextCapsule } from './worker-context.ts'
import {
  buildUsageRecordedPayload, computeBillableTaskTokens, type DiffReviewDelivery, type TaskPhase, type TaskRecord, type TaskTokenUsage,
} from './worker-types.ts'

export type StatsTokens = { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly total: number }
export const ZERO_STATS: StatsTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }

export function summarizePiToolArgs(toolName: string, args: unknown, workDir?: string): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const rec = args as Record<string, unknown>, name = toolName.toLowerCase(), wd = workDir?.replace(/\/+$/, '')
  const scrub = (s: string) => {
    const base = wd && s.includes(wd) ? s.split(`${wd}/`).join('').split(wd).join('.') : s
    return String(redactValue(base).value).replace(/\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T\/[^/]+\//g, '').replace(/\/tmp\/[^/]+\//g, '').replace(/\s+/g, ' ').trim()
  }
  if (name === 'git_readonly') {
    const sub = typeof rec.subcommand === 'string' && rec.subcommand.trim() ? rec.subcommand.trim() : 'status'
    const tail = (Array.isArray(rec.args) ? rec.args : []).slice(0, 3).map(String).join(' ')
    const clean = scrub(`git ${sub} ${tail}`)
    return clean ? clean.slice(0, 90) : undefined
  }
  const keys = name === 'bash' ? ['command', 'cmd'] : (name === 'grep' || name === 'find') ? ['pattern', 'path', 'query'] : ['path', 'file_path', 'command', 'pattern', 'query', 'url']
  let raw = ''
  for (const k of keys) { if (typeof rec[k] === 'string' && rec[k].trim()) { raw = rec[k].trim(); break } }
  if (!raw) return undefined
  const clean = scrub(raw)
  return !clean ? undefined : (clean.length <= 90 ? clean : `${clean.slice(0, 89)}…`)
}

export function computeDeltaTokens(cur: StatsTokens, base: StatsTokens, prior: TaskTokenUsage): TaskTokenUsage {
  const input = prior.input + Math.max(0, cur.input - base.input), output = prior.output + Math.max(0, cur.output - base.output)
  const cacheRead = (prior.cacheRead ?? 0) + Math.max(0, cur.cacheRead - base.cacheRead), cacheWrite = (prior.cacheWrite ?? 0) + Math.max(0, cur.cacheWrite - base.cacheWrite), total = prior.total + Math.max(0, cur.total - base.total)
  return { input, output, cacheRead, cacheWrite, total, billable: computeBillableTaskTokens({ input, output, cacheWrite, total }) }
}

const RETRY_AFTER_RE = /retry[-_\s]?after[-_\s]?(?:ms\s*[:=]\s*(\d+)|(?:in)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)?)/i

export function parseRetryAfterMs(msg: string): number | undefined {
  const m = RETRY_AFTER_RE.exec(msg)
  return !m ? undefined : m[1] ? Number(m[1]) : m[2] ? Math.round(Number(m[2]) * (m[3]?.toLowerCase() === 'ms' ? 1 : 1000)) : undefined
}

export interface TaskStreamEmitter {
  readonly pushText: (delta: string) => void
  readonly flushText: () => void
  readonly emitPhase: (phase: TaskPhase, extra?: Record<string, unknown>) => void
  readonly emitUsage: (tokens: TaskTokenUsage, costTotal?: number) => void
  readonly dispose: () => void
}

/** 创建 ~150ms 合并节流器，向总线推送 task.text / task.phase / task.usage。 */
export function createTaskStreamEmitter(bus: RuntimeEventBus, taskId: string, throttleMs = 150): TaskStreamEmitter {
  let buf = '', timer: ReturnType<typeof setTimeout> | undefined
  const flushText = () => {
    if (timer) { clearTimeout(timer); timer = undefined }
    if (buf) { const delta = buf; buf = ''; bus.emit('task.text', { id: taskId, delta }) }
  }
  return {
    pushText: d => { if (d) { buf += d; if (!timer) { timer = setTimeout(flushText, throttleMs); timer.unref?.() } } },
    flushText,
    dispose: flushText,
    emitPhase: (phase, extra) => bus.emit('task.phase', { id: taskId, phase, ...(extra ?? {}) }),
    emitUsage: (tokens, costTotal) => bus.emit('task.usage', { id: taskId, tokens, ...(costTotal !== undefined ? { costTotal } : {}) }),
  }
}

export async function awaitQuotaBackoff(inp: {
  readonly retryCount: number; readonly retryAfterMs?: number; readonly baseMs?: number; readonly maxMs?: number; readonly signal: AbortSignal
  readonly bus: RuntimeEventBus; readonly stream: TaskStreamEmitter; readonly now: () => Date; readonly upsertPatch: (patch: Partial<TaskRecord>) => TaskRecord | undefined
}): Promise<{ readonly resumed: boolean; readonly nextCount: number }> {
  const backoffMs = computeQuotaBackoffMs(inp.retryCount, inp.retryAfterMs, { baseMs: inp.baseMs, maxMs: inp.maxMs })
  const nextCount = inp.retryCount + 1
  const nextRetryAt = new Date(inp.now().getTime() + backoffMs).toISOString()
  const waiting = inp.upsertPatch({ status: 'waiting_quota', phase: 'waiting_quota', quotaRetryCount: nextCount, nextRetryAt, activePgid: undefined })
  if (waiting) inp.bus.emit('task.updated', waiting)
  inp.stream.emitPhase('waiting_quota', { quotaRetryCount: nextCount, nextRetryAt })
  if (!await scheduleCancellableDelay(backoffMs, inp.signal)) return { resumed: false, nextCount }
  const resumed = inp.upsertPatch({ status: 'running', phase: 'running', nextRetryAt: undefined })
  if (resumed) inp.bus.emit('task.updated', resumed)
  inp.stream.emitPhase('running')
  return { resumed: true, nextCount }
}

export function appendTicketEvent(
  appender: SpineAppender, taskId: string, id: string, at: string,
  type: `${string}.${string}`, payload: unknown, evidence: readonly EvidenceRef[] = [],
): void {
  appender.append({ id, at, stream: `ticket:${taskId}`, type, source: { kind: 'system', ref: 'task-runner' }, evidence, taint: 'trusted', payload })
}

export function appendUsageRecordedEvent(
  appender: SpineAppender,
  inp: { readonly task: TaskRecord; readonly tokens: TaskTokenUsage; readonly model?: string; readonly costTotal?: number; readonly durationMs?: number; readonly sessionRef?: string; readonly outcome: string },
  at: string,
): void {
  const suffix = inp.task.reworkCount ? `:r${inp.task.reworkCount}` : ''
  const payload = buildUsageRecordedPayload({
    taskId: inp.task.id, mode: inp.task.mode, ...(inp.task.harness ? { harness: inp.task.harness } : {}),
    ...(inp.model ? { model: inp.model } : {}), ...(inp.task.workspaceId ? { workspaceId: inp.task.workspaceId } : {}),
    tokens: inp.tokens, ...(inp.costTotal !== undefined ? { costTotal: inp.costTotal } : {}), ...(inp.durationMs !== undefined ? { durationMs: inp.durationMs } : {}),
  })
  appendTicketEvent(appender, inp.task.id, `usage:${inp.task.id}${suffix}:${inp.outcome}`, at, 'usage.recorded', payload, inp.sessionRef ? [{ kind: 'event', ref: inp.sessionRef }] : [])
}

export async function injectCodingCapsule(task: TaskRecord, prompt: string, memoryDir?: string, declaredPaths?: readonly string[]) {
  if (task.mode !== 'coding') return { capsuleText: '', fullPrompt: prompt }
  const res = await buildCodingContextCapsule({ workDir: task.workDir, prompt, declaredPaths, memoryDir, ...(task.workspaceId ? { workspaceKey: task.workspaceId } : {}) })
  return { capsuleText: res.text, fullPrompt: res.text ? `${res.text}\n\n${prompt}` : prompt }
}

export function createDiffReviewTracker(inp: {
  readonly appender: SpineAppender; readonly bus: RuntimeEventBus; readonly stage: string
  readonly getTask: () => TaskRecord; readonly upsert: (r: TaskRecord) => TaskRecord; readonly isClosed: () => boolean; readonly now: () => Date
}) {
  let latest: DiffReviewDelivery | undefined, syncAppended = false
  const append = (rev: DiffReviewDelivery, suffix: string) => {
    const t = inp.getTask(), rework = t.reworkCount ? `:r${t.reworkCount}` : ''
    appendTicketEvent(inp.appender, t.id, `diff_review:${t.id}${rework}:${suffix}`, rev.at, 'diff_review.recorded', { ticketId: t.id, taskMode: t.mode, ...(t.harness ? { taskHarness: t.harness } : {}), ...rev })
  }
  const finishObserve = (finalRev: DiffReviewDelivery) => {
    latest = finalRev; if (inp.isClosed()) return
    const cur = inp.getTask()
    if (cur.delivery) { const u = inp.upsert({ ...cur, delivery: { ...cur.delivery, diffReview: finalRev } }); inp.bus.emit('task.updated', u) }
    append(finalRev, 'observe')
  }
  return {
    latest: () => latest,
    setFallback: (rev: DiffReviewDelivery) => { latest = rev; if (!inp.isClosed()) { syncAppended = true; append(rev, 'sync') } },
    setPendingSync: (rev: DiffReviewDelivery) => { latest = rev },
    flushPendingSync: () => { if (latest && !syncAppended && !inp.isClosed()) { syncAppended = true; append(latest, 'sync') } },
    recordSync: (res: DiffReviewPipelineResult) => { if (!inp.isClosed()) { const rev = toDiffReviewDelivery(res, inp.stage, inp.now().toISOString()); if (!latest) latest = rev; syncAppended = true; append(rev, 'sync') } },
    onObserveComplete: (obsRes: DiffReviewPipelineResult) => finishObserve(toDiffReviewDelivery(obsRes, inp.stage, inp.now().toISOString())),
    onObserveDelivery: finishObserve,
  }
}
