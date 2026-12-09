/** 秘书静态系统提示词构造、尾部动态上下文注入（保 KV Cache 前缀稳定）与 compaction 纪元刷新扩展。 */
import type { AgentSession, InlineExtension } from '@earendil-works/pi-coding-agent'
import type { EpochMemoryInjector } from '../memory/index.ts'
import type { Settings } from '../policy.ts'
type WorkspaceEntry = Settings['workspaces'][number]
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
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
    ? `已配置工作区：${workspaces.map(w => `${w.id}(${w.editMode ?? 'worktree'}@${w.baseBranch}:${w.repository})`).join('；')}`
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
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, maxWaitMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface SecretaryContextExtensionDeps {
  readonly epochInjector: Pick<EpochMemoryInjector, 'residentSection' | 'prepareTurnDelta' | 'onCompactionEnded'>
  readonly store: StateStore
  readonly tasks: { get(id: string): TaskRecord | undefined; list(): TaskRecord[] }
  readonly rulings: { list(filter?: { readonly status?: RulingRecord['status'] }): RulingRecord[] }
  readonly waitForPendingDistill: (ids: readonly string[], maxWaitMs?: number) => Promise<void>
  readonly getWorkspaces: () => readonly WorkspaceEntry[]
  readonly getSessionId: () => string | undefined
  readonly onCompactionDream?: (sessionId: string) => void
  readonly initialWorkspaceSnapshot?: string
  readonly initialResidentSection?: string
  readonly distillWaitMs?: number
  readonly maxPendingChars?: number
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

        const [delta, rawPending] = rawPrompt
          ? await Promise.all([
              deps.epochInjector.prepareTurnDelta(rawPrompt),
              consumePendingTaskContextAsync(
                deps.store,
                deps.tasks,
                (ids, ms) => waitWithTimeoutCap(deps.waitForPendingDistill(ids, Math.min(ms ?? waitCapMs, waitCapMs)), waitCapMs),
                waitCapMs,
              ),
            ])
          : [{ text: '' }, '']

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
        if (parts.length === 0) return undefined

        return {
          message: {
            customType: SECRETARY_TURN_CONTEXT_TYPE,
            content: `${SECRETARY_TURN_CONTEXT_HEADER}\n${parts.join('\n\n')}`,
            display: false,
          },
        }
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
      id: `usage:${event.taskId}${suffix}:distill`,
      at,
      stream: `ticket:${event.taskId}`,
      type: 'usage.recorded',
      source: { kind: 'system', ref: 'task-distiller' },
      evidence: [],
      taint: 'trusted',
      payload: {
        ...buildUsageRecordedPayload({
          taskId: event.taskId,
          mode: task?.mode ?? 'readonly',
          ...(event.model ? { model: event.model } : {}),
          ...(task?.workspaceId ? { workspaceId: task.workspaceId } : {}),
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
      const sessionId = opts.getSessionId()
      const model = opts.getModel()
      opts.appender.append({
        id: `usage:secretary:${sessionId}:${++seq}:${opts.now().getTime()}`,
        at: opts.now().toISOString(),
        stream: 'session:secretary',
        type: 'usage.recorded',
        source: { kind: 'secretary', ref: sessionId },
        evidence: [{ kind: 'event', ref: `session:${sessionId}` }],
        taint: 'trusted',
        payload: {
          ...buildUsageRecordedPayload({
            taskId: opts.getTurnId() ?? sessionId,
            mode: 'readonly',
            ...(model ? { model } : {}),
            tokens: {
              input, output,
              ...(cacheRead > 0 ? { cacheRead } : {}),
              ...(cacheWrite > 0 ? { cacheWrite } : {}),
              total,
            },
            ...(costTotal > 0 ? { costTotal } : {}),
          }),
          role: 'secretary',
          sessionId,
        },
      })
    } catch { /* ignore usage write error on main chat path */ }
  })
}
