/** 快慢双轨任务调度器：SQLite TaskStore、异步 worktree/prepare、4 段 Diff 复核、steer 与限流恢复。 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { ApprovalMode } from '../policy.ts'
import { redactValue } from '../spine/redact.ts'
import { TaskStore } from '../storage/task-store.ts'
import { GENERAL_SPACE_ID, isGeneralSpaceRequested, provisionGeneralSpace } from '../workspaces/general-space.ts'
import { checkMandateIsolation, deriveBranchName, provisionWorktree, resolveWorkspaceForText, type WorkspaceDef } from '../workspaces/index.ts'
import type { WorkerHarnessId } from './cli-adapters/types.ts'
import { ensureAcceptanceFrozen, filterNonAcceptanceCommands } from './acceptance-settle.ts'
import { assertEgoCapabilitySupportedOnHarness } from './capabilities.ts'
import { abortWorktreeRebase, buildBatchDiffCommentReworkPrompt, buildRebaseConflictPrompt, createReworkCheckpoint, finalizeWorktreeRebase, normalizeBatchComments, prepareWorktreeRebase } from './git-delivery-ops.ts'
import { reapOrphanProcessGroups, runWorkspacePrepare } from './long-run-control.ts'
import { DEFAULT_TASK_TOKEN_BUDGET, type DiffLineComment, type ReworkCheckpoint, type TaskPhase, type TaskRecord, type TaskTokenUsage } from './worker-guard.ts'
import type { ActivePiSessionHandle } from './worker-pi-exec.ts'
import { buildAcceptanceReworkPrompt, type AcceptanceContract } from './work-item-acceptance.ts'
import { dispatchTaskWorker, reconcileStaleTasks, type StartTaskInput, type TaskRunnerDeps } from './worker-runner-helpers.ts'
import { ACTIVE_TASK_STATUSES, assertReworkableWorktreeRecord, buildFollowupReworkLaunch, resolveReusableWorktreeCandidate } from './worktree-rework-helper.ts'
import { acquireOrEnqueueTaskSlot, assertSubagentDelegationAllowed } from './subagent-delegation.ts'
import { WorkspaceSlotCoordinator } from './workspace-semaphore.ts'

export { filterTransientChangedFiles, gitChangedFiles } from './external-worker-exec.ts'
export { computeBillableTaskTokens, DEFAULT_TASK_TOKEN_BUDGET, type DeliveryCard, type DiffLineComment, type TaskMode, type TaskPhase, type TaskRecord, type TaskStatus, type TaskTokenUsage, type ToolRiskOracle, type VerifyCommandOutcome } from './worker-guard.ts'
export type { StartTaskInput, TaskRunnerDeps } from './worker-runner-helpers.ts'

const DEFAULT_MAX_TURNS = { readonly: 15, coding: 35 } as const
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

interface LaunchExtra {
  readonly verifyCommands?: readonly string[]; readonly maxTokens?: number; readonly maxTurns?: number
  readonly idleTimeoutMs?: number; readonly parentSessionFile?: string; readonly declaredPaths?: readonly string[]
  readonly resumePrompt?: string; readonly resumeExternalSessionId?: string; readonly isRework?: boolean; readonly isRebase?: boolean
}
interface ExecuteOpts extends LaunchExtra { readonly approvalMode: ApprovalMode; readonly verifyCommands: readonly string[]; readonly signal: AbortSignal; readonly maxTurns: number; readonly maxTokens: number }

export class TaskRunner {
  private readonly taskStore: TaskStore
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly activePromises = new Map<string, Promise<TaskRecord>>()
  private readonly activePiSessions = new Map<string, ActivePiSessionHandle>()
  private readonly reservedTasks = new Set<string>()
  private readonly pendingAcceptance = new Map<string, string>()
  private readonly pendingObserveReviews = new Set<Promise<void>>()
  private readonly slots = new WorkspaceSlotCoordinator()
  private readonly shutdownCtrl = new AbortController()
  private readonly now: () => Date
  private pendingReap?: Promise<unknown>; private closed = false

  constructor(private readonly deps: TaskRunnerDeps) { this.now = deps.now ?? (() => new Date()); this.taskStore = new TaskStore(deps.store, this.now) }

  upsert(rec: TaskRecord): TaskRecord { return this.closed ? rec : this.taskStore.upsert(rec) }
  list(): TaskRecord[] { return this.closed ? [] : this.taskStore.list() }
  get(id: string): TaskRecord | undefined { return this.closed ? undefined : this.taskStore.get(id) }
  async waitFor(id: string): Promise<TaskRecord | undefined> { return this.activePromises.get(id) ?? this.get(id) }
  isTaskBusy(taskId: string): boolean { return this.activeControllers.has(taskId) || this.reservedTasks.has(taskId) || this.slots.isQueued(taskId) }
  cancel(id: string): boolean { const unqueued = this.slots.cancelQueued(id); const c = this.activeControllers.get(id); if (c) c.abort(); return Boolean(c || unqueued) }
  private resolveWorkspace(id?: string): WorkspaceDef | undefined { const list = this.deps.getSettings().workspaces; return id ? list.find(w => w.id === id) : list[0] }

  async shutdown(timeoutMs = 3000): Promise<void> {
    this.closed = true; this.shutdownCtrl.abort(); this.slots.close(); for (const ctrl of this.activeControllers.values()) ctrl.abort()
    const pending = [...this.activePromises.values(), ...this.pendingObserveReviews, ...(this.pendingReap ? [this.pendingReap] : [])]
    if (pending.length) await Promise.race([Promise.allSettled(pending), new Promise<void>(r => setTimeout(r, timeoutMs))])
  }

  /** 启动时先收割 SQLite 中遗留孤儿 PGID，再清理孤儿运行中/限流等待任务，保持兼容同步返回。 */
  reconcileStaleOnBoot(): number {
    this.pendingReap = reapOrphanProcessGroups(this.taskStore).catch(() => undefined)
    return reconcileStaleTasks(this.taskStore, id => this.activeControllers.has(id), this.now().toISOString())
  }

  patchRecord(id: string, patch: Partial<TaskRecord>): TaskRecord | undefined {
    const cur = this.get(id); if (!cur) return undefined
    const updated = this.upsert({ ...cur, ...patch }); this.deps.bus.emit('task.updated', updated); return updated
  }

  async steer(taskId: string, message: string, delivery: 'steer' | 'followUp' = 'steer'): Promise<{ readonly ok: boolean; readonly mode: 'steer' | 'followUp'; readonly taskId: string }> {
    const rec = this.get(taskId)
    if (!rec) throw httpErr(404, `未找到任务: ${taskId}`)
    if (!message.trim()) throw httpErr(400, '引导消息不能为空')
    const session = this.activePiSessions.get(taskId)
    if (!session || !this.activeControllers.has(taskId) || (rec.status !== 'running' && rec.status !== 'waiting_approval')) throw httpErr(409, rec.harness && rec.harness !== 'pi' ? '仅运行中的 Pi 任务支持实时 steer/followUp' : '任务当前未在运行或会话尚未就绪')
    if (!session.isStreaming()) throw httpErr(409, 'Pi 会话当前处于空闲或收尾阶段，不支持实时 steer/followUp')
    if (delivery === 'followUp') await session.followUp(message); else await session.steer(message)
    return { ok: true, mode: delivery, taskId }
  }

  private appendTicketEvent(id: string, at: string, ticketId: string, type: 'ticket.created' | 'ticket.ended', payload: Record<string, unknown>, evidence: readonly { readonly kind: 'event'; readonly ref: string }[] = []): void {
    this.deps.appender.append({ id, at, stream: `ticket:${ticketId}`, type, source: { kind: 'system', ref: 'task-runner' }, evidence, taint: 'trusted', payload })
  }

  async start(input: StartTaskInput): Promise<TaskRecord> {
    const settings = this.deps.getSettings()
    assertSubagentDelegationAllowed(settings, input)
    const explicitGeneral = input.workspaceId?.trim() === GENERAL_SPACE_ID
    const wantGeneral = isGeneralSpaceRequested({ workspaceId: input.workspaceId, cwd: input.cwd, workspacesCount: settings.workspaces.length })
    if (input.workspaceId && !explicitGeneral && !this.resolveWorkspace(input.workspaceId)) {
      const avail = settings.workspaces.map(w => w.id).join(', ')
      throw httpErr(400, `找不到工作区 "${input.workspaceId}"${avail ? `（当前可用：${avail}）` : '（尚未配置任何工作区）'}`)
    }
    const ws = wantGeneral ? undefined : resolveWorkspaceForText(settings.workspaces, { explicitId: input.workspaceId, cwd: input.cwd, title: input.title, prompt: input.prompt })
    const baseWorkDir = wantGeneral ? undefined : (input.cwd ?? ws?.repository)
    if (!wantGeneral && !baseWorkDir) throw httpErr(400, '未指定工作目录且尚未在「设置」中配置工作区')
    const resolvedEditMode: TaskRecord['editMode'] = input.mode === 'readonly' ? 'readonly' : (wantGeneral ? 'in-place' : (input.editMode ?? ws?.editMode ?? 'worktree'))
    const reuse = wantGeneral ? {} : resolveReusableWorktreeCandidate({ input, ws, workspaces: settings.workspaces, resolvedEditMode, getTask: id => this.get(id), isTaskBusy: id => this.isTaskBusy(id), workItems: this.deps.workItems })
    const effectiveWs = reuse.task ? (this.resolveWorkspace(reuse.task.workspaceId) ?? ws) : ws
    if (input.mode === 'coding' && effectiveWs) { const iso = checkMandateIsolation('local-write', effectiveWs); if (iso.kind === 'deny') throw httpErr(403, iso.blockers.join('; ')) }
    if (reuse.task) {
      if (input.acceptance && reuse.normalizedWorkItemId) this.deps.workItems?.updateAcceptance(reuse.normalizedWorkItemId, input.acceptance)
      return this.withTaskReservation(reuse.task.id, async () => {
        const cur = this.get(reuse.task!.id), busy = Boolean(cur && (this.activeControllers.has(cur.id) || this.slots.isQueued(cur.id) || ACTIVE_TASK_STATUSES.has(cur.status)))
        const latest = assertReworkableWorktreeRecord(cur, reuse.task!.id, busy)
        const { updated, extra } = buildFollowupReworkLaunch(latest, input, await createReworkCheckpoint(latest, `followup-r${(latest.reworkCount ?? 0) + 1}`), reuse.normalizedWorkItemId)
        return this.dispatchRework(updated, extra)
      })
    }
    if (resolvedEditMode === 'worktree' && !ws) throw httpErr(400, 'worktree 模式需要已注册的 Git 工作区')
    const id = `tk-${randomUUID().slice(0, 10)}`, createdAt = this.now().toISOString()
    const rawWi = input.workItemId?.trim()
    const workItemId = reuse.normalizedWorkItemId ?? (rawWi && !rawWi.startsWith('tk-') && !this.get(rawWi) ? rawWi : undefined)
    const workDir = wantGeneral ? provisionGeneralSpace(this.deps.stateDir, id).workDir : (resolvedEditMode === 'worktree' ? join(this.deps.stateDir, 'worktrees', id) : baseWorkDir!)
    const branch = resolvedEditMode === 'worktree' ? deriveBranchName(ws!.branchPrefix, id) : undefined
    const phase: TaskPhase = resolvedEditMode === 'worktree' ? 'provisioning' : (input.mode === 'coding' && ws?.prepare?.trim() ? 'preparing' : 'running')
    const harness: WorkerHarnessId = input.harness ?? settings.harnesses?.defaults?.[input.mode] ?? 'pi'
    const egoChk = assertEgoCapabilitySupportedOnHarness(harness, input.capabilities); if (!egoChk.ok) throw httpErr(400, egoChk.reason)
    const initial: TaskRecord = {
      id, mode: input.mode, title: input.title, prompt: input.prompt, harness, workDir, editMode: resolvedEditMode, status: 'running', phase, createdAt,
      ...(wantGeneral ? { spaceKind: 'general' as const } : {}),
      ...(input.provider ? { provider: input.provider } : {}), ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}), ...(input.profileId ? { profileId: input.profileId } : {}),
      ...(input.capabilities?.length ? { capabilities: [...input.capabilities] } : {}),
      ...(input.strictIsolation !== undefined ? { strictIsolation: input.strictIsolation } : {}),
      ...(input.spendGateApproved ? { spendGateApproved: true } : {}),
      ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
      ...(input.workflowStepId ? { workflowStepId: input.workflowStepId } : {}),
      ...(workItemId ? { workItemId } : {}), ...(input.retryOf ? { retryOf: input.retryOf } : {}),
      ...(input.depth !== undefined ? { depth: input.depth } : {}), ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      ...(input.declaredPaths?.length ? { declaredPaths: input.declaredPaths } : {}), ...(ws ? { workspaceId: ws.id } : {}), ...(branch ? { branch } : {}),
    }
    if (input.acceptance && workItemId) this.deps.workItems?.updateAcceptance(workItemId, input.acceptance)
    this.upsert(initial); this.appendTicketEvent(`task:started:${id}`, createdAt, id, 'ticket.created', { ticketId: id, mode: input.mode, editMode: resolvedEditMode, workspace: ws?.id, ...(input.retryOf ? { retryOf: input.retryOf } : {}) })
    const launched = this.launchExecution(initial, ws, input)
    this.deps.bus.emit('task.started', launched, createdAt); return launched
  }

  private assertReworkableWorktree = (id: string) => assertReworkableWorktreeRecord(this.get(id), id, this.isTaskBusy(id))
  private async withTaskReservation<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    this.reservedTasks.add(taskId); try { return await fn() } finally { this.reservedTasks.delete(taskId) }
  }
  private dispatchRework(updated: TaskRecord, extra: LaunchExtra): TaskRecord {
    this.upsert(updated); this.deps.bus.emit('task.updated', updated)
    return this.launchExecution(updated, this.resolveWorkspace(updated.workspaceId), extra)
  }
  private launchWorktreeRework(cur: TaskRecord, resumePrompt: string, cp: ReworkCheckpoint, extraComments: readonly DiffLineComment[] = [], isRebase = false): TaskRecord {
    const { endedAt: _e, error: _err, quotaRetryCount: _q, nextRetryAt: _n, ...rest } = cur
    const updated: TaskRecord = { ...rest, ...(extraComments.length ? { comments: [...(cur.comments ?? []), ...extraComments] } : {}), checkpoints: [...(cur.checkpoints ?? []), cp], reworkCount: (cur.reworkCount ?? 0) + 1, status: 'running', phase: 'running' }
    return this.dispatchRework(updated, { resumePrompt, ...(cur.externalSessionId ? { resumeExternalSessionId: cur.externalSessionId } : {}), ...(cur.declaredPaths?.length ? { declaredPaths: cur.declaredPaths } : {}), isRework: true, ...(isRebase ? { isRebase: true } : {}) })
  }
  commentAndRework = (taskId: string, input: { readonly path: string; readonly line: number; readonly side?: 'old' | 'new'; readonly comment: string }) => this.batchCommentAndRework(taskId, [input])

  async batchCommentAndRework(taskId: string, comments: readonly { readonly path: string; readonly line: number; readonly side?: 'old' | 'new'; readonly comment: string }[]): Promise<TaskRecord> {
    const cur = this.assertReworkableWorktree(taskId), notes = normalizeBatchComments(comments, this.now().toISOString())
    return this.withTaskReservation(taskId, async () => {
      const cp = await createReworkCheckpoint(cur, `r${(cur.reworkCount ?? 0) + 1}`)
      return this.launchWorktreeRework(cur, buildBatchDiffCommentReworkPrompt(notes, cur.prompt), cp, notes)
    })
  }

  resolveComment(taskId: string, commentId: string, resolved: boolean): TaskRecord {
    const cur = this.get(taskId)
    if (!cur) throw httpErr(404, `未找到任务: ${taskId}`)
    if (!(cur.comments ?? []).some(c => c.id === commentId)) throw httpErr(404, `未找到批注: ${commentId}`)
    const at = this.now().toISOString()
    const comments = cur.comments!.map(c => c.id !== commentId ? c : (resolved ? { ...c, resolved: true, resolvedAt: at } : (({ resolvedAt: _r, ...rest }) => ({ ...rest, resolved: false }))(c)))
    return this.patchRecord(taskId, { comments })!
  }

  async retryTask(taskId: string, opts: { readonly harness?: WorkerHarnessId } = {}): Promise<TaskRecord> {
    const cur = this.get(taskId)
    if (!cur) throw httpErr(404, `未找到任务: ${taskId}`)
    if (this.isTaskBusy(taskId) || ACTIVE_TASK_STATUSES.has(cur.status)) throw httpErr(409, '任务仍在运行中，无法重试')
    return this.start({
      mode: cur.mode, title: cur.title, prompt: cur.prompt, retryOf: cur.id,
      ...(cur.spaceKind === 'general' ? { workspaceId: GENERAL_SPACE_ID, spaceKind: 'general' as const } : (cur.workspaceId ? { workspaceId: cur.workspaceId } : { cwd: cur.workDir })),
      ...(cur.capabilities?.length ? { capabilities: [...cur.capabilities] } : {}),
      ...(cur.workItemId ? { workItemId: cur.workItemId } : {}), ...(cur.declaredPaths?.length ? { declaredPaths: cur.declaredPaths } : {}),
      ...(cur.mode === 'coding' ? { editMode: cur.spaceKind === 'general' || cur.editMode === 'in-place' ? 'in-place' : 'worktree' } : {}),
      harness: opts.harness ?? cur.harness,
    })
  }

  async rebaseResolveConflicts(taskId: string): Promise<TaskRecord> {
    const cur = this.assertReworkableWorktree(taskId), ws = this.resolveWorkspace(cur.workspaceId)
    if (!ws) throw httpErr(400, '找不到关联工作区配置，无法确定基线分支')
    return this.withTaskReservation(taskId, async () => {
      const baseBranch = ws.baseBranch || 'main', cp = await createReworkCheckpoint(cur, 'rebase')
      const withCp = this.patchRecord(taskId, { checkpoints: [...(cur.checkpoints ?? []), cp] }) ?? { ...cur, checkpoints: [...(cur.checkpoints ?? []), cp] }
      const prep = await prepareWorktreeRebase(withCp, baseBranch)
      return this.launchWorktreeRework({ ...withCp, checkpoints: cur.checkpoints }, buildRebaseConflictPrompt(withCp, baseBranch, prep.conflicts), cp, [], true)
    })
  }

  /** 基于当前验收单对同 worktree 发起重验返工（必要时先从 fork point 重冻结基线）；手动重验清空上轮失败指纹。 */
  async reverifyAcceptance(taskId: string, hint?: string): Promise<TaskRecord> {
    const cur = this.assertReworkableWorktree(taskId), ws = this.resolveWorkspace(cur.workspaceId)
    if (!cur.workItemId || !this.deps.workItems?.get(cur.workItemId)?.acceptance) throw httpErr(400, '该任务所属事项尚未配置验收单')
    return this.withTaskReservation(taskId, async () => {
      await this.freezeAcceptance(cur, ws, true)
      const wi = this.deps.workItems!.get(cur.workItemId!)!, last = wi.latestAcceptanceReport
      const prompt = [hint ?? '老板更新了验收单，请对照最新验收标准复查并补齐缺口。', ...(last ? [buildAcceptanceReworkPrompt(last, cur.prompt)] : [`原始任务：${cur.prompt.slice(0, 600)}`])].join('\n\n')
      const cp = await createReworkCheckpoint(cur, `acc-verify-r${(cur.reworkCount ?? 0) + 1}`)
      return this.launchWorktreeRework({ ...cur, acceptanceFailureFingerprints: [] }, prompt, cp)
    })
  }

  private freezeAcceptance(task: TaskRecord, ws: WorkspaceDef | undefined, fromBase: boolean, signal?: AbortSignal): Promise<AcceptanceContract | undefined> {
    if (!this.deps.workItems) return Promise.resolve(undefined)
    return ensureAcceptanceFrozen({ stateDir: this.deps.stateDir, workItems: this.deps.workItems, task, ...(ws?.baseBranch ? { baseBranch: ws.baseBranch } : {}), fromBase, ...(this.deps.acceptanceOps ? { ops: this.deps.acceptanceOps } : {}), ...(signal ? { signal } : {}), now: this.now })
  }

  private async relaunchForAcceptance(res: TaskRecord, prompt: string, isRebase: boolean): Promise<TaskRecord> {
    const cur = this.get(res.id)
    if (!cur || this.closed) return res
    try {
      const cp = await createReworkCheckpoint(cur, `acc-r${(cur.reworkCount ?? 0) + 1}`)
      this.launchWorktreeRework(cur, prompt, cp, [], isRebase)
      return (await this.activePromises.get(res.id)) ?? this.get(res.id) ?? res
    } catch (err) { return this.finishFailed(cur, `验收返工启动失败：${err instanceof Error ? err.message : String(err)}`) }
  }

  private launchExecution(rec: TaskRecord, ws: WorkspaceDef | undefined, extra: LaunchExtra): TaskRecord {
    const queued = acquireOrEnqueueTaskSlot({
      slots: this.slots, rec, ws, getSettings: () => this.deps.getSettings(), fallbackPerWorkspace: this.deps.maxConcurrentCodingPerWorkspace,
      isClosed: () => this.closed, getTask: id => this.get(id),
      onQueued: (r, waitPromise) => { const q = this.upsert({ ...r, status: 'queued', phase: undefined }); this.activePromises.set(r.id, waitPromise); this.deps.bus.emit('task.updated', q); return q },
      onStart: cur => { const s = this.upsert({ ...cur, status: 'running', phase: rec.phase ?? 'running' }); this.deps.bus.emit('task.updated', s); this.runAcquiredExecution(s, ws, extra); return this.activePromises.get(cur.id) },
      onCancel: (cur, wp) => { const c = this.finishCancelled(cur); if (this.activePromises.get(cur.id) === wp) this.activePromises.delete(cur.id); return c },
    })
    return queued ?? this.runAcquiredExecution(rec, ws, extra)
  }

  private runAcquiredExecution(rec: TaskRecord, ws: WorkspaceDef | undefined, extra: LaunchExtra): TaskRecord {
    const { quotaRetryCount: _q, nextRetryAt: _n, ...clean } = rec
    const cleanRec: TaskRecord = (rec.quotaRetryCount !== undefined || rec.nextRetryAt !== undefined)
      ? this.upsert({ ...clean, quotaRetryCount: undefined, nextRetryAt: undefined }) : rec
    const settings = this.deps.getSettings(), ctrl = new AbortController()
    this.activeControllers.set(cleanRec.id, ctrl)
    const verifyCommands = cleanRec.mode === 'coding' ? filterNonAcceptanceCommands(extra.verifyCommands?.length ? extra.verifyCommands : (cleanRec.parentTaskId ? [] : (ws?.verifyCommands ?? [])), this.deps.workItems, cleanRec) : []
    const maxTokens = extra.maxTokens ?? settings.maxTaskTokens ?? DEFAULT_TASK_TOKEN_BUDGET[cleanRec.mode]
    const promise = this.execute(cleanRec, ws, { ...extra, approvalMode: ws?.approvalMode ?? settings.approvalMode, verifyCommands, signal: ctrl.signal, maxTurns: extra.maxTurns ?? DEFAULT_MAX_TURNS[cleanRec.mode], maxTokens }).then(async res => {
      const pendingPrompt = this.pendingAcceptance.get(res.id)
      if (pendingPrompt !== undefined) { this.pendingAcceptance.delete(res.id); return this.relaunchForAcceptance(res, pendingPrompt, Boolean(extra.isRebase)) }
      if (!extra.isRebase) return res
      if (res.status !== 'completed') { await abortWorktreeRebase(res.workDir); return res }
      const fin = await finalizeWorktreeRebase(res.workDir, ws?.baseBranch)
      if (!fin.ok) return this.finishFailed(res, fin.error)
      return fin.rebased && res.delivery ? (this.patchRecord(res.id, { delivery: { ...res.delivery, changedFiles: fin.changedFiles!, patches: fin.patches! } }) ?? res) : res
    }).finally(() => {
      if (this.activeControllers.get(cleanRec.id) === ctrl) this.activeControllers.delete(cleanRec.id)
      if (this.activePromises.get(cleanRec.id) === promise) { this.activePromises.delete(cleanRec.id); this.slots.releaseAll(cleanRec.id) }
      this.taskStore.prune(200)
    })
    this.activePromises.set(cleanRec.id, promise); return cleanRec
  }

  private setPhase(id: string, phase: TaskPhase): void {
    const cur = this.get(id); if (!cur || this.closed) return
    const updated = this.upsert({ ...cur, phase }); this.deps.bus.emit('task.phase', { id, phase }); this.deps.bus.emit('task.updated', updated)
  }

  private async execute(initial: TaskRecord, ws: WorkspaceDef | undefined, opts: ExecuteOpts): Promise<TaskRecord> {
    let active = initial, acceptance: AcceptanceContract | undefined
    try {
      if (active.editMode === 'worktree' && !opts.isRework) {
        const prov = await provisionWorktree({ ticketId: active.id, workspace: ws!, executionName: active.id, targetDir: active.workDir, appender: this.deps.appender, signal: opts.signal })
        if (this.closed || opts.signal.aborted) return this.finishCancelled(active)
        active = this.patchRecord(active.id, { branch: prov.branch }) ?? { ...active, branch: prov.branch }
      }
      if (active.mode === 'coding' && ws?.prepare?.trim() && !opts.isRework && !active.parentTaskId) {
        this.setPhase(active.id, 'preparing')
        const prep = await runWorkspacePrepare({ prepare: ws.prepare, workDir: active.workDir, stateDir: this.deps.stateDir, signal: opts.signal })
        const safePrepareOutput = prep.output ? redactValue(prep.output).value : undefined
        if (this.closed || opts.signal.aborted) return this.finishCancelled(active, safePrepareOutput)
        if (safePrepareOutput) active = this.patchRecord(active.id, { prepareOutput: safePrepareOutput }) ?? { ...active, prepareOutput: safePrepareOutput }
        if (!prep.ok) return this.finishFailed(active, `workspace.prepare 执行失败：${prep.error ?? 'unknown error'}`)
      }
      if (active.phase !== 'running') this.setPhase(active.id, 'running')
      acceptance = await this.freezeAcceptance(active, ws, Boolean(opts.isRework), opts.signal)
    } catch (err) {
      return (this.closed || opts.signal.aborted) ? this.finishCancelled(active) : this.finishFailed(active, err instanceof Error ? err.message : String(err))
    }

    return dispatchTaskWorker({
      deps: this.deps, active, initial, acceptance, approvalMode: opts.approvalMode, verifyCommands: opts.verifyCommands,
      signal: opts.signal, shutdownSignal: this.shutdownCtrl.signal, maxTurns: opts.maxTurns, maxTokens: opts.maxTokens,
      ...(opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
      ...(opts.declaredPaths?.length ? { declaredPaths: opts.declaredPaths } : {}),
      ...(opts.resumePrompt ? { resumePrompt: opts.resumePrompt } : {}),
      ...(opts.resumeExternalSessionId ? { resumeExternalSessionId: opts.resumeExternalSessionId } : {}),
      ...(opts.parentSessionFile ? { parentSessionFile: opts.parentSessionFile } : {}),
      getTask: id => this.get(id), upsert: r => this.upsert(r), patchRecord: (id, p) => this.patchRecord(id, p),
      finishFailed: (...a) => this.finishFailed(...a), isClosed: () => this.closed, now: this.now,
      trackBg: p => { this.pendingObserveReviews.add(p); p.finally(() => this.pendingObserveReviews.delete(p)) },
      onPendingAcceptance: (id, prompt) => { this.pendingAcceptance.set(id, prompt) },
      setActivePgid: (id, pgid) => this.taskStore.setActivePgid(id, pgid),
      registerPiSession: (id, s) => this.activePiSessions.set(id, s), unregisterPiSession: id => this.activePiSessions.delete(id),
      suspendParentSlot: opts => this.slots.suspend(active.id, opts), startSubagent: i => this.start(i),
      waitForSubagent: id => this.waitFor(id), cancelSubagent: id => this.cancel(id),
    })
  }

  private finishCancelled(initial: TaskRecord, prepareOutput?: string): TaskRecord {
    const safeOut = prepareOutput ? redactValue(prepareOutput).value : undefined, base = { ...(safeOut ? { prepareOutput: safeOut } : {}), status: 'cancelled' as const, phase: undefined, nextRetryAt: undefined, endedAt: this.now().toISOString() }
    if (this.closed) return { ...initial, ...base }
    const cancelled = this.upsert({ ...(this.get(initial.id) ?? initial), ...base }); this.deps.bus.emit('task.cancelled', cancelled); return cancelled
  }
  private finishFailed(initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string, tokens?: TaskTokenUsage): TaskRecord {
    const endedAt = this.now().toISOString(), base = { ...(sessionId ? { sessionId } : {}), ...(sessionFile ? { sessionFile } : {}), ...(tokens ? { tokens } : {}), phase: undefined, nextRetryAt: undefined, activePgid: undefined, endedAt, error }
    if (this.closed) return { ...initial, status: 'failed', ...base }
    const failed = this.upsert({ ...(this.get(initial.id) ?? initial), status: 'failed', ...base })
    this.appendTicketEvent(`task:failed:${initial.id}${initial.reworkCount ? `:r${initial.reworkCount}` : ''}`, endedAt, initial.id, 'ticket.ended', { ticketId: initial.id, outcome: 'failed', error, ...(sessionId ? { sessionId } : {}), ...(tokens ? { tokens } : {}) }, sessionId ? [{ kind: 'event', ref: `session:${sessionId}` }] : [])
    this.deps.bus.emit('task.failed', failed, endedAt); return failed
  }
}
