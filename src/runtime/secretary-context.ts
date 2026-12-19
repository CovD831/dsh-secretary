/** 秘书静态系统提示词构造、尾部动态上下文注入（保 KV Cache 前缀稳定）与 compaction 纪元刷新扩展。 */
import { randomUUID } from 'node:crypto'
import type { AgentSession, InlineExtension } from '@earendil-works/pi-coding-agent'
import { readWorkspaceBrief } from '../workspaces/index.ts'
import type { EpochMemoryInjector, RecalledMemorySummary } from '../memory/index.ts'
import type { Settings } from '../policy.ts'
type WorkspaceEntry = Settings['workspaces'][number]
import { redactValue } from '../spine/redact.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { promptSessionStreaming, type PromptImageBlock } from './briefing-prompts.ts'
import type { RulingRecord } from './rulings.ts'
import type { DistillUsageEvent } from './task-distiller.ts'
import { buildUsageRecordedPayload, type TaskRecord } from './worker-guard.ts'
import { consumePendingTaskContextAsync } from './workitem-wiring.ts'

export const SECRETARY_TURN_CONTEXT_TYPE = 'secretary-turn-context'
export const SECRETARY_TURN_CONTEXT_HEADER = '[本轮动态上下文]'
export const PENDING_DISTILL_WAIT_MS = 300
export const MAX_PENDING_TASK_CONTEXT_CHARS = 1200

export function formatWorkspaceSnapshot(workspaces: readonly WorkspaceEntry[]): string {
  return workspaces.length
    ? `已配置工作区：${workspaces.map(w => { const b = readWorkspaceBrief(w.repository); return `${w.id}${b ? `[${b}]` : ''}(${w.editMode ?? 'worktree'}@${w.baseBranch}:${w.repository})` }).join('；')}`
    : '当前尚未配置工作区。'
}

export function buildStaticSecretaryAppendPrompt(workspaces: readonly WorkspaceEntry[], residentSection: string): string[] {
  return [formatWorkspaceSnapshot(workspaces), residentSection.trim()].filter(Boolean)
}

export function clipPendingTaskContext(text: string, maxChars = MAX_PENDING_TASK_CONTEXT_CHARS): string {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length <= maxChars) return trimmed
  const suffix = '\n…（已截断，完整内容请调 task_status(taskId) 查看）'
  if (maxChars <= suffix.length) return trimmed.slice(0, maxChars)
  return `${trimmed.slice(0, maxChars - suffix.length)}${suffix}`
}

async function waitWithTimeoutCap(promise: Promise<void>, maxWaitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([promise.catch(() => undefined), new Promise<void>(r => { timer = setTimeout(r, maxWaitMs); timer.unref?.() })])
  } finally { if (timer) clearTimeout(timer) }
}

export interface SecretaryContextExtensionDeps {
  readonly epochInjector: Pick<EpochMemoryInjector, 'residentSection' | 'prepareTurnDelta' | 'onCompactionEnded'>
  readonly store: StateStore; readonly tasks: { get(id: string): TaskRecord | undefined; list(): TaskRecord[] }
  readonly rulings: { list(filter?: { readonly status?: RulingRecord['status'] }): RulingRecord[] }
  readonly waitForPendingDistill: (ids: readonly string[], maxWaitMs?: number) => Promise<void>
  readonly consumeExtraTurnContext?: (maxWaitMs?: number) => Promise<string>
  readonly getWorkspaces: () => readonly WorkspaceEntry[]; readonly getSessionId: () => string | undefined
  readonly onCompactionDream?: (sessionId: string) => void
  readonly onTurnRecall?: (entries: readonly RecalledMemorySummary[]) => void
  readonly initialWorkspaceSnapshot?: string; readonly initialResidentSection?: string
  readonly distillWaitMs?: number; readonly maxPendingChars?: number
}

export function createSecretaryMemoryExtension(deps: SecretaryContextExtensionDeps): InlineExtension {
  let lastWsSnapshot = deps.initialWorkspaceSnapshot ?? formatWorkspaceSnapshot(deps.getWorkspaces())
  let lastResidentSnapshot = (deps.initialResidentSection ?? deps.epochInjector.residentSection()).trim()
  let pendingCompactionContext = ''
  const waitCapMs = deps.distillWaitMs ?? PENDING_DISTILL_WAIT_MS
  const maxPendingChars = deps.maxPendingChars ?? MAX_PENDING_TASK_CONTEXT_CHARS

  return {
    name: 'v3-secretary-memory',
    hidden: true,
    factory: pi => {
      pi.on('before_agent_start', async ev => {
        const rawPrompt = ev.messageType === 'user' ? ev.prompt : ''
        const isInternalNotice = rawPrompt.startsWith('[系统通知：') || rawPrompt.startsWith('[系统硬校验拦截：')
        if (isInternalNotice) return undefined

        const [delta, rawPending, extraCtx] = rawPrompt
          ? await Promise.all([
              deps.epochInjector.prepareTurnDelta(rawPrompt),
              consumePendingTaskContextAsync(
                deps.store,
                deps.tasks,
                (ids, ms) => waitWithTimeoutCap(deps.waitForPendingDistill(ids, Math.min(ms ?? waitCapMs, waitCapMs)), waitCapMs),
                waitCapMs,
              ),
              deps.consumeExtraTurnContext ? deps.consumeExtraTurnContext(waitCapMs).catch(() => '') : Promise.resolve(''),
            ])
          : [{ text: '', includedEntries: [] as readonly RecalledMemorySummary[] }, '', '']

        if (delta.includedEntries?.length) deps.onTurnRecall?.(delta.includedEntries)

        const parts: string[] = []
        if (pendingCompactionContext) {
          parts.push(pendingCompactionContext)
          pendingCompactionContext = ''
        }
        const curWsSnapshot = formatWorkspaceSnapshot(deps.getWorkspaces())
        if (curWsSnapshot !== lastWsSnapshot) {
          lastWsSnapshot = curWsSnapshot
          parts.push(`[工作区变动]\n${curWsSnapshot}`)
        }
        if (delta.text.trim()) parts.push(delta.text.trim())
        const pendingTasks = clipPendingTaskContext(rawPending, maxPendingChars)
        if (pendingTasks) parts.push(pendingTasks)
        if (extraCtx.trim()) parts.push(extraCtx.trim())
        if (parts.length === 0) return undefined

        return { message: { customType: SECRETARY_TURN_CONTEXT_TYPE, content: `${SECRETARY_TURN_CONTEXT_HEADER}\n${parts.join('\n\n')}`, display: false } }
      })

      pi.on('session_compact', async () => {
        const workspaces = deps.getWorkspaces()
        const openTickets = deps.tasks.list()
          .filter(t => t.status === 'queued' || t.status === 'running' || t.status === 'waiting_approval')
          .map(t => ({ id: t.id, title: t.title, stage: t.status, ...(t.workspaceId ? { workspace: t.workspaceId } : {}) }))
        const pendingRulings = deps.rulings.list({ status: 'pending' })
          .map(r => ({ id: r.id, question: r.question, kind: r.kind }))
        const comp = await deps.epochInjector.onCompactionEnded({
          openTickets,
          pendingRulings,
          workspaces: workspaces.map(w => ({ id: w.id, baseBranch: w.baseBranch })),
        })
        lastWsSnapshot = formatWorkspaceSnapshot(workspaces)
        const nextResident = comp.residentText.trim()
        const compParts = [comp.anchorText]
        if (nextResident && nextResident !== lastResidentSnapshot) compParts.push(nextResident)
        lastResidentSnapshot = nextResident
        pendingCompactionContext = compParts.filter(Boolean).join('\n\n')

        const sid = deps.getSessionId()
        if (sid) deps.onCompactionDream?.(sid)
      })
    },
  }
}

export function appendDistillUsageEvent(
  appender: SpineAppender,
  event: DistillUsageEvent,
  task: TaskRecord | undefined,
  at: string,
): void {
  if (event.bypassed) return
  const input = event.inputTokens ?? 0
  const output = event.outputTokens ?? 0
  const total = event.totalTokens ?? (input + output)
  if (input <= 0 && output <= 0 && total <= 0) return
  const suffix = task?.reworkCount ? `:r${task.reworkCount}` : ''
  try {
    appender.append({
      id: `usage:${event.taskId}${suffix}:distill`, at, stream: `ticket:${event.taskId}`, type: 'usage.recorded',
      source: { kind: 'system', ref: 'task-distiller' }, evidence: [], taint: 'trusted',
      payload: {
        ...buildUsageRecordedPayload({
          taskId: event.taskId, mode: task?.mode ?? 'readonly',
          ...(event.model ? { model: event.model } : {}), ...(task?.workspaceId ? { workspaceId: task.workspaceId } : {}),
          tokens: { input, output, total },
        }),
        role: 'distiller',
      },
    })
  } catch { /* ignore late usage write */ }
}

export function attachSecretaryUsageTracker(
  session: AgentSession,
  opts: {
    readonly appender: SpineAppender
    readonly getSessionId: () => string
    readonly getTurnId: () => string | undefined
    readonly getModel: () => string | undefined
    readonly now: () => Date
    readonly isClosed: () => boolean
  },
): () => void {
  let prev = { ...session.getSessionStats().tokens }
  let prevCost = session.getSessionStats().cost
  let seq = 0
  return session.subscribe(ev => {
    if (ev.type !== 'agent_end' || opts.isClosed()) return
    try {
      const st = session.getSessionStats()
      const input = Math.max(0, st.tokens.input - prev.input)
      const output = Math.max(0, st.tokens.output - prev.output)
      const cacheRead = Math.max(0, st.tokens.cacheRead - prev.cacheRead)
      const cacheWrite = Math.max(0, st.tokens.cacheWrite - prev.cacheWrite)
      const total = Math.max(0, st.tokens.total - prev.total)
      const costTotal = Math.max(0, st.cost - prevCost)
      prev = { ...st.tokens }
      prevCost = st.cost
      if (input <= 0 && output <= 0 && total <= 0) return
      const sessionId = opts.getSessionId(), model = opts.getModel()
      opts.appender.append({
        id: `usage:secretary:${sessionId}:${++seq}:${opts.now().getTime()}`, at: opts.now().toISOString(),
        stream: 'session:secretary', type: 'usage.recorded', source: { kind: 'secretary', ref: sessionId },
        evidence: [{ kind: 'event', ref: `session:${sessionId}` }], taint: 'trusted',
        payload: {
          ...buildUsageRecordedPayload({
            taskId: opts.getTurnId() ?? sessionId, mode: 'readonly', ...(model ? { model } : {}),
            tokens: { input, output, ...(cacheRead > 0 ? { cacheRead } : {}), ...(cacheWrite > 0 ? { cacheWrite } : {}), total },
            ...(costTotal > 0 ? { costTotal } : {}),
          }),
          role: 'secretary', sessionId,
        },
      })
    } catch { /* ignore usage write error on main chat path */ }
  })
}

export interface SteerChatDeps<TEntry> {
  readonly inFlight: boolean
  readonly aborted?: boolean
  readonly session?: AgentSession
  readonly now: () => Date
  readonly setLastBossText: (text: string) => void
  readonly appendFeed: (entry: {
    readonly id: string; readonly at: string; readonly role: 'boss' | 'secretary' | 'system'
    readonly kind: 'message' | 'delivery' | 'ruling' | 'memory'; readonly text: string
    readonly meta?: Record<string, unknown>
  }) => TEntry
  readonly emitBus: (type: string, data: unknown, at?: string) => unknown
}

export async function executeSecretarySteer<TEntry extends { readonly id: string }>(
  deps: SteerChatDeps<TEntry>,
  text: string,
  mode: 'steer' | 'followUp' = 'steer',
): Promise<{ readonly ok: true; readonly mode: 'steer' | 'followUp'; readonly bossEntry: TEntry }> {
  const clean = typeof text === 'string' ? text.trim() : ''
  if (!clean) throw Object.assign(new Error('消息不能为空'), { statusCode: 400 })
  if (mode !== 'steer' && mode !== 'followUp') throw Object.assign(new Error("mode 仅支持 'steer' 或 'followUp'"), { statusCode: 400 })
  if (!deps.inFlight || !deps.session || deps.aborted) {
    throw Object.assign(new Error('当前没有进行中的秘书回复，请发送普通消息'), { statusCode: 409 })
  }
  const at = deps.now().toISOString()
  await (mode === 'steer' ? deps.session.steer(clean) : deps.session.followUp(clean))
  deps.setLastBossText(clean)
  const bossEntry = deps.appendFeed({
    id: `boss-${randomUUID().slice(0, 10)}`, at, role: 'boss', kind: 'message', text: clean,
    meta: { delivery: mode, inFlight: true },
  })
  deps.emitBus('chat.steered', { bossEntryId: bossEntry.id, mode, text: clean, at }, at)
  return { ok: true, mode, bossEntry }
}

function hasQueuedMessages(session: AgentSession): boolean {
  const ext = session as AgentSession & { hasPendingMessages?: () => boolean }
  return typeof ext.hasPendingMessages === 'function' ? ext.hasPendingMessages() : (session.pendingMessageCount ?? 0) > 0
}

export async function runBossChatWithQueueDrain(
  session: AgentSession, promptText: string, bus: RuntimeEventBus, attemptId: string, isAborted: () => boolean, images?: readonly PromptImageBlock[],
): Promise<string> {
  let reply = ''
  try {
    reply = await promptSessionStreaming(session, promptText, bus, attemptId, 'boss', isAborted, images)
    for (let i = 0; i < 3 && !isAborted() && hasQueuedMessages(session); i++) {
      const q = session.clearQueue?.()
      const tailPrompt = [...(q?.steering ?? []), ...(q?.followUp ?? [])].map(s => s.trim()).filter(Boolean).join('\n\n')
      if (!tailPrompt) break
      if (reply.trim()) bus.emit('chat.delta', { attemptId, delta: '\n\n', source: 'boss' })
      const tail = await promptSessionStreaming(session, tailPrompt, bus, attemptId, 'boss', isAborted)
      if (tail.trim()) reply = reply.trim() ? `${reply}\n\n${tail}` : tail
    }
  } finally {
    if (isAborted()) session.clearQueue?.()
  }
  return reply
}

export const DEFAULT_INLINE_READONLY_TIMEOUT_MS = 6_000
const MAX_INLINE_READONLY_BYTES = 4096

export async function waitForInlineReadonly(
  tasks: { waitFor?(id: string): Promise<TaskRecord | undefined>; get(id: string): TaskRecord | undefined },
  taskId: string,
  timeoutMs = DEFAULT_INLINE_READONLY_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<TaskRecord | undefined> {
  if (typeof tasks.waitFor !== 'function' || timeoutMs <= 0 || signal?.aborted) return tasks.get(taskId)
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const raced = await Promise.race([
      tasks.waitFor(taskId).catch(() => tasks.get(taskId)),
      new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs)
        timer.unref?.()
        if (signal) { onAbort = () => resolve('timeout'); signal.addEventListener('abort', onAbort, { once: true }) }
      }),
    ])
    return raced === 'timeout' ? undefined : raced
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export function formatInlineReadonlyPayload(rec: TaskRecord): string {
  const scrub = (s: string | undefined) => (s === undefined ? undefined : String(redactValue(s).value))
  const clip = (s: string | undefined, max: number) => (!s || s.length <= max ? s : `${s.slice(0, max)}…[truncated]`)
  const rawSummary = scrub(rec.delivery?.summary?.trim() || rec.delivery?.brief?.trim() || '')
  const rawErr = scrub(rec.error)
  const tokens = rec.tokens ?? rec.delivery?.tokens
  const build = (sMax: number, eMax: number, withTokens: boolean) => JSON.stringify({
    taskId: rec.id, status: rec.status, inlineFastPath: true,
    ...(rawSummary ? { summary: clip(rawSummary, sMax) } : {}),
    ...(rawErr ? { error: clip(rawErr, eMax) } : {}),
    ...(withTokens && tokens ? { tokens } : {}),
  })
  for (const [sMax, eMax, withTokens] of [[3200, 400, true], [1800, 300, true], [900, 200, true], [300, 120, false]] as const) {
    const json = build(sMax, eMax, withTokens)
    if (Buffer.byteLength(json, 'utf8') <= MAX_INLINE_READONLY_BYTES) return json
  }
  return JSON.stringify({ taskId: rec.id, status: rec.status, inlineFastPath: true, truncated: true })
}
