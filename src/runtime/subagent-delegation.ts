/** 子代理并发限额、递归深度硬门、嵌套派发工具与短命崩溃防死循环护栏。 */
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { Settings } from '../policy.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import type { WorkspaceDef } from '../workspaces/index.ts'
import { canonicalPath, type InactivityWatchdog } from './process-control.ts'
import { computeBillableTaskTokens, DEFAULT_TASK_TOKEN_BUDGET, type TaskRecord } from './worker-types.ts'
import type { StartTaskInput } from './worker-runner-helpers.ts'
import type { SlotRequirement, WorkspaceSlotCoordinator } from './workspace-semaphore.ts'

export const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 2
export const DEFAULT_MAX_SUBAGENT_DEPTH = 1
export const MAX_CHILD_FANOUT_PER_PARENT = 8
export const MIN_REMAINING_BUDGET_TOKENS = 2_000
export const KV_HOST_BOOT_STATE = 'v4-host-boot-state'
export const KV_OWED_BRIEFINGS = 'v3-owed-briefings'
export const KV_OWED_THREAD_BRIEFINGS = 'v7.8-owed-thread-briefings'
const CRASH_LOOP_WINDOW_MS = 60_000

export interface SubagentBudgetState {
  fanoutCount: number
  billable: number
}

export interface BootStateRecord {
  readonly bootedAtMs: number
  readonly cleanShutdown: boolean
  readonly consecutiveShortCrashes: number
}

export interface CrashLoopGuardOutcome {
  readonly guarded: boolean
  readonly consecutiveShortCrashes: number
  readonly clearedBriefings: number
  readonly clearedThreadBriefings: number
  readonly notice?: string
}

export function resolveGlobalCodingLimit(settings: Settings, fallbackPerWorkspace?: number): number {
  return settings.maxConcurrentSubagents ?? Math.max(2, fallbackPerWorkspace ?? 0, ...settings.workspaces.map(w => w.maxConcurrentCoding ?? 0))
}

export function resolvePerRepoCodingLimit(
  rec: Pick<TaskRecord, 'editMode'>,
  ws: WorkspaceDef | undefined,
  settings: Settings,
  fallbackPerWorkspace?: number,
): number {
  return rec.editMode === 'in-place' ? 1 : (settings.maxConcurrentSubagents ?? ws?.maxConcurrentCoding ?? fallbackPerWorkspace ?? 2)
}

export function resolveReadonlySlotLimit(settings: Settings): number {
  return Math.min(32, Math.max(4, (settings.maxConcurrentSubagents ?? DEFAULT_MAX_CONCURRENT_SUBAGENTS) * 2))
}

export function buildTaskSlotRequirements(
  rec: Pick<TaskRecord, 'mode' | 'editMode' | 'workDir' | 'workspaceId'>,
  ws: WorkspaceDef | undefined,
  getSettings: () => Settings,
  fallbackPerWorkspace?: number,
): readonly SlotRequirement[] {
  if (rec.mode === 'readonly') {
    return [{ key: '__global_readonly__', getLimit: () => resolveReadonlySlotLimit(getSettings()) }]
  }
  const repoKey = `repo:${canonicalPath(rec.editMode === 'worktree' && ws ? ws.repository : rec.workDir)}`
  const wsId = ws?.id ?? rec.workspaceId
  const getWs = () => {
    const list = getSettings().workspaces
    return wsId ? list.find(w => w.id === wsId) : ws
  }
  return [
    { key: '__global_coding__', getLimit: () => resolveGlobalCodingLimit(getSettings(), fallbackPerWorkspace) },
    { key: repoKey, getLimit: () => resolvePerRepoCodingLimit(rec, getWs(), getSettings(), fallbackPerWorkspace), exclusive: rec.editMode === 'in-place' },
  ]
}

export function acquireOrEnqueueTaskSlot(inp: {
  readonly slots: WorkspaceSlotCoordinator
  readonly rec: TaskRecord
  readonly ws: WorkspaceDef | undefined
  readonly getSettings: () => Settings
  readonly fallbackPerWorkspace?: number
  readonly isClosed: () => boolean
  readonly getTask: (id: string) => TaskRecord | undefined
  readonly onQueued: (rec: TaskRecord, waitPromise: Promise<TaskRecord>) => TaskRecord
  readonly onStart: (rec: TaskRecord) => Promise<TaskRecord> | undefined
  readonly onCancel: (rec: TaskRecord, waitPromise: Promise<TaskRecord>) => TaskRecord
}): TaskRecord | undefined {
  const { slots, rec } = inp
  const reqs = buildTaskSlotRequirements(rec, inp.ws, inp.getSettings, inp.fallbackPerWorkspace)
  let resolveWait!: (r: TaskRecord) => void
  const waitPromise = new Promise<TaskRecord>(r => { resolveWait = r })
  const acquired = slots.tryAcquireOrEnqueue(rec.id, reqs, {
    priority: rec.parentTaskId ? 1 : 2,
    depth: rec.depth ?? 1,
    start: () => {
      if (inp.isClosed()) { resolveWait(inp.onCancel(inp.getTask(rec.id) ?? rec, waitPromise)); return }
      const p = inp.onStart(inp.getTask(rec.id) ?? rec)
      void p?.then(resolveWait, () => resolveWait(inp.getTask(rec.id) ?? rec))
    },
    cancel: () => { resolveWait(inp.onCancel(inp.getTask(rec.id) ?? rec, waitPromise)) },
  })
  if (acquired) return undefined
  return inp.onQueued(rec, waitPromise)
}

export function assertSubagentDelegationAllowed(
  settings: Settings,
  input: { readonly delegated?: boolean; readonly depth?: number },
): void {
  if (!input.delegated) return
  const maxDepth = settings.maxSubagentDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH
  if ((input.depth ?? 1) <= maxDepth) return
  const msg = maxDepth === 0
    ? '当前已禁用子代理派发（最大递归深度为 0），严禁重复重试，请直接向老板说明或在「设置 → 模型」中调大递归深度'
    : `已达子代理最大递归深度上限（${maxDepth}），禁止继续嵌套派发`
  throw Object.assign(new Error(msg), { statusCode: 409 })
}

export function formatSubagentDispatchPolicyLine(settings: Settings): string {
  return `子代理调度上限：最大并发=${settings.maxConcurrentSubagents ?? DEFAULT_MAX_CONCURRENT_SUBAGENTS}，最大递归深度=${settings.maxSubagentDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH}`
}

function errResult(error: string, extra: Record<string, unknown> = {}) {
  const payload: Record<string, unknown> = { ok: false, error, ...extra }
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }], details: payload }
}

function formatChildResult(done: TaskRecord | undefined, childId: string) {
  if (!done) return errResult('子代理任务未返回结果', { taskId: childId })
  const billable = done.tokens?.billable ?? (done.tokens ? computeBillableTaskTokens(done.tokens) : 0)
  const payload: Record<string, unknown> = done.status === 'completed'
    ? {
        ok: true,
        taskId: done.id,
        status: done.status,
        mode: done.mode,
        summary: done.delivery?.summary ?? '',
        changedFiles: done.delivery?.changedFiles ?? [],
        billableTokens: billable,
      }
    : {
        ok: false,
        taskId: done.id,
        status: done.status,
        mode: done.mode,
        error: done.error ?? `子代理以 ${done.status} 结束`,
        changedFiles: done.delivery?.changedFiles ?? [],
        billableTokens: billable,
      }
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }], details: payload }
}

export interface BuildWorkerSubagentToolOptions {
  readonly parent: TaskRecord
  readonly maxTokens: number
  readonly budgetState: SubagentBudgetState
  readonly parentSignal: AbortSignal
  readonly getSettings: () => Settings
  readonly syncParentUsage: () => void
  readonly getParentBillable: () => number
  readonly getWatchdog: () => InactivityWatchdog | undefined
  readonly suspendParentSlot: (opts?: { readonly retainExclusive?: boolean }) => (signal?: AbortSignal) => Promise<void>
  readonly startChild: (input: StartTaskInput) => Promise<TaskRecord>
  readonly waitForChild: (id: string) => Promise<TaskRecord | undefined>
  readonly cancelChild: (id: string) => boolean
}

export function buildWorkerSubagentTool(opts: BuildWorkerSubagentToolOptions): ToolDefinition {
  return defineTool({
    name: 'spawn_subagent',
    label: 'Spawn Subagent',
    description: '串行派生一个更深层级的子代理协同完成局部任务（等待子代理结束后自动恢复执行）。仅允许同权限或降权；编码子代理仅限 worktree 父任务同仓使用。',
    executionMode: 'sequential',
    parameters: Type.Object({
      title: Type.String(),
      prompt: Type.String(),
      mode: Type.Optional(Type.Union([Type.Literal('readonly'), Type.Literal('coding')])),
      workspace: Type.Optional(Type.String()),
    }),
    execute: async (_id, params, toolSignal) => {
      const childDepth = (opts.parent.depth ?? 1) + 1
      const maxDepth = opts.getSettings().maxSubagentDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH
      if (childDepth > maxDepth) {
        return errResult(maxDepth === 0
          ? '当前已禁用子代理派发（最大递归深度为 0），严禁重复重试'
          : `已达子代理最大递归深度上限（${maxDepth}），禁止继续嵌套派发`)
      }
      const reqMode = params.mode ?? 'readonly'
      const reqWs = params.workspace?.trim() || undefined
      if (opts.parent.mode === 'readonly' && reqMode === 'coding') {
        return errResult('权限拒绝：readonly 父工蜂禁止派生 coding 子代理，请改用 mode="readonly"')
      }
      if (reqMode === 'coding' && (opts.parent.mode !== 'coding' || opts.parent.editMode !== 'worktree' || (reqWs && reqWs !== opts.parent.workspaceId))) {
        return errResult('仅允许 worktree 编码父工蜂在同工作区内派生 coding 子代理，请改用 mode="readonly"')
      }
      if (opts.budgetState.fanoutCount >= MAX_CHILD_FANOUT_PER_PARENT) {
        return errResult(`已达单父任务子代理扇出上限（${MAX_CHILD_FANOUT_PER_PARENT}），禁止继续派生`)
      }
      opts.syncParentUsage()
      const remaining = opts.maxTokens - (opts.getParentBillable() + opts.budgetState.billable)
      if (remaining < MIN_REMAINING_BUDGET_TOKENS) {
        return errResult(`剩余 Token 预算不足（${remaining} < ${MIN_REMAINING_BUDGET_TOKENS}），已拒绝继续派生子代理`)
      }
      const childMaxTokens = Math.min(DEFAULT_TASK_TOKEN_BUDGET[reqMode], remaining)
      const isSameWs = !reqWs || reqWs === opts.parent.workspaceId
      const childInput: StartTaskInput = {
        mode: reqMode,
        title: params.title,
        prompt: params.prompt,
        depth: childDepth,
        parentTaskId: opts.parent.id,
        delegated: true,
        harness: 'pi',
        maxTokens: childMaxTokens,
        ...(opts.parent.capabilities?.length ? { capabilities: opts.parent.capabilities } : {}),
        ...(opts.parent.strictIsolation !== undefined ? { strictIsolation: opts.parent.strictIsolation } : {}),
        ...(reqMode === 'coding'
          ? { cwd: opts.parent.workDir, editMode: 'in-place' as const, ...(opts.parent.workspaceId ? { workspaceId: opts.parent.workspaceId } : {}), spendGateApproved: false, verifyCommands: [] }
          : (isSameWs ? { cwd: opts.parent.workDir, ...(opts.parent.workspaceId ? { workspaceId: opts.parent.workspaceId } : {}) } : { workspaceId: reqWs })),
      }
      let child: TaskRecord
      try {
        child = await opts.startChild(childInput)
      } catch (err) {
        return errResult(err instanceof Error ? err.message : String(err))
      }
      opts.budgetState.fanoutCount += 1
      const effectiveSignal = toolSignal && toolSignal !== opts.parentSignal ? AbortSignal.any([opts.parentSignal, toolSignal]) : opts.parentSignal
      const onParentAbort = () => { opts.cancelChild(child.id) }
      effectiveSignal.addEventListener('abort', onParentAbort, { once: true })
      if (effectiveSignal.aborted) onParentAbort()
      opts.getWatchdog()?.pause()
      const resume = opts.suspendParentSlot({ retainExclusive: true })
      try {
        const done = await opts.waitForChild(child.id)
        if (done?.tokens) {
          opts.budgetState.billable += done.tokens.billable ?? computeBillableTaskTokens(done.tokens)
        }
        return formatChildResult(done, child.id)
      } finally {
        effectiveSignal.removeEventListener('abort', onParentAbort)
        await resume(effectiveSignal)
        if (!effectiveSignal.aborted) opts.getWatchdog()?.touch()
      }
    },
  }) as unknown as ToolDefinition
}

export function checkBootCrashLoopGuard(inp: {
  readonly store: StateStore
  readonly appender: SpineAppender
  readonly nowMs: number
}): CrashLoopGuardOutcome {
  const prev = inp.store.getRaw<BootStateRecord>(KV_HOST_BOOT_STATE)
  const isShortCrash = Boolean(prev && !prev.cleanShutdown && (inp.nowMs - prev.bootedAtMs) < CRASH_LOOP_WINDOW_MS)
  const consecutiveShortCrashes = isShortCrash ? (prev?.consecutiveShortCrashes ?? 0) + 1 : 0
  const owed = inp.store.getRaw<string[]>(KV_OWED_BRIEFINGS) ?? []
  const owedThreads = inp.store.getRaw<unknown[]>(KV_OWED_THREAD_BRIEFINGS) ?? []
  if (consecutiveShortCrashes >= 2 && (owed.length > 0 || owedThreads.length > 0)) {
    inp.store.setRaw(KV_OWED_BRIEFINGS, [])
    inp.store.setRaw(KV_OWED_THREAD_BRIEFINGS, [])
    inp.store.setRaw(KV_HOST_BOOT_STATE, { bootedAtMs: inp.nowMs, cleanShutdown: false, consecutiveShortCrashes: 0 })
    inp.appender.append({
      id: `host:crash-loop-guarded:${inp.nowMs}`,
      at: new Date(inp.nowMs).toISOString(),
      stream: 'system:host',
      type: 'host.crash_loop_guarded',
      source: { kind: 'system', ref: 'secretary-host' },
      evidence: [],
      taint: 'trusted',
      payload: { consecutiveShortCrashes, clearedBriefings: owed.length, clearedThreadBriefings: owedThreads.length },
    })
    return {
      guarded: true,
      consecutiveShortCrashes,
      clearedBriefings: owed.length,
      clearedThreadBriefings: owedThreads.length,
      notice: `检测到连续 ${consecutiveShortCrashes} 次短时异常重启，已自动清空 ${owed.length} 条待补报任务与 ${owedThreads.length} 条待补报线程通知以防启动死循环。`,
    }
  }
  inp.store.setRaw(KV_HOST_BOOT_STATE, { bootedAtMs: inp.nowMs, cleanShutdown: false, consecutiveShortCrashes })
  return { guarded: false, consecutiveShortCrashes, clearedBriefings: 0, clearedThreadBriefings: 0 }
}

export function markCleanHostShutdown(store: StateStore, nowMs: number): void {
  const prev = store.getRaw<BootStateRecord>(KV_HOST_BOOT_STATE)
  store.setRaw(KV_HOST_BOOT_STATE, { bootedAtMs: prev?.bootedAtMs ?? nowMs, cleanShutdown: true, consecutiveShortCrashes: 0 })
}
