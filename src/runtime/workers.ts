/** 快慢双轨任务调度器：SQLite TaskStore、异步 worktree/prepare、4 段 Diff 复核、steer 与限流恢复。 */
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { InlineExtension, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { loadDepositPackage } from '../judgement/deposit.ts'
import type { ModuleStage } from '../modules/types.ts'
import type { ApprovalMode, CapabilityId, Settings } from '../policy.ts'
import { redactValue } from '../spine/redact.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import { TaskStore } from '../storage/task-store.ts'
import { checkMandateIsolation, deriveBranchName, provisionWorktree, type WorkspaceDef } from '../workspaces/index.ts'
import type { HarnessEffort, WorkerHarnessId } from './cli-adapters/types.ts'
import { classifyDiffRiskTier, collectCallerContextSlice, getStage3ReviewBudget, runDiffReviewPipeline, type PostHocDepositEntry } from './diff-review-pipeline.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { executeExternalTask } from './external-worker-exec.ts'
import { abortWorktreeRebase, buildBatchDiffCommentReworkPrompt, buildRebaseConflictPrompt, createReworkCheckpoint, finalizeWorktreeRebase, normalizeBatchComments, prepareWorktreeRebase } from './git-delivery-ops.ts'
import { runIsolatedDiffReview, type IsolatedDiffReviewer } from './isolated-verifier.ts'
import { reapOrphanProcessGroups, runWorkspacePrepare } from './long-run-control.ts'
import type { ProviderManager } from './providers.ts'
import type { RulingManager } from './rulings.ts'
import { DEFAULT_TASK_TOKEN_BUDGET, type DeliveryCard, type DiffLineComment, type ReworkCheckpoint, type TaskMode, type TaskPhase, type TaskRecord, type TaskTokenUsage, type ToolRiskOracle } from './worker-guard.ts'
import { executePiTask, type ActivePiSessionHandle } from './worker-pi-exec.ts'

export { filterTransientChangedFiles, gitChangedFiles } from './external-worker-exec.ts'
export { computeBillableTaskTokens, DEFAULT_TASK_TOKEN_BUDGET, type DeliveryCard, type DiffLineComment, type TaskMode, type TaskPhase, type TaskRecord, type TaskStatus, type TaskTokenUsage, type ToolRiskOracle, type VerifyCommandOutcome } from './worker-guard.ts'

const KV_MODULE_STAGES = 'v3-module-stages'
const DEFAULT_MAX_TURNS = { readonly: 10, coding: 35 } as const
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

export interface StartTaskInput {
  readonly mode: TaskMode; readonly title: string; readonly prompt: string; readonly workspaceId?: string
  readonly workItemId?: string; readonly harness?: WorkerHarnessId; readonly provider?: string
  readonly model?: string; readonly effort?: HarnessEffort; readonly profileId?: string
  readonly capabilities?: readonly CapabilityId[]; readonly strictIsolation?: boolean
  readonly spendGateApproved?: boolean; readonly workflowRunId?: string; readonly workflowStepId?: string
  readonly cwd?: string
  readonly editMode?: 'worktree' | 'in-place'; readonly verifyCommands?: readonly string[]
  readonly declaredPaths?: readonly string[]; readonly maxTokens?: number; readonly maxTurns?: number
  readonly idleTimeoutMs?: number; readonly parentSessionFile?: string; readonly retryOf?: string
}

export interface TaskRunnerDeps {
  readonly stateDir: string; readonly sessionsDir: string; readonly memoryDir?: string; readonly store: StateStore
  readonly appender: SpineAppender; readonly bus: RuntimeEventBus
  readonly providers: ProviderManager; readonly rulings: RulingManager; readonly getSettings: () => Settings
  readonly getExtraExtensions?: (ctx: { readonly mode: TaskMode; readonly taskId: string; readonly workDir: string; readonly declaredPaths?: readonly string[]; readonly taskPrompt?: string; readonly runDiffReview?: IsolatedDiffReviewer }) => readonly InlineExtension[]
  readonly getExtraExtensionPaths?: () => readonly string[]; readonly getExtraSkillPaths?: () => readonly string[]
  readonly getExtraWorkerTools?: (ctx?: { readonly taskId: string; readonly workspaceId?: string; readonly prompt: string; readonly getSessionId: () => string | undefined }) => readonly ToolDefinition[]
  readonly getRiskOracle?: () => ToolRiskOracle | undefined; readonly idleTimeoutMs?: number; readonly now?: () => Date
  readonly getDiffReviewStage?: () => ModuleStage; readonly getPostHocDeposits?: () => readonly PostHocDepositEntry[]
  readonly quotaBackoffBaseMs?: number; readonly quotaBackoffMaxMs?: number
}

interface LaunchExtra {
  readonly verifyCommands?: readonly string[]; readonly maxTokens?: number; readonly maxTurns?: number
  readonly idleTimeoutMs?: number; readonly parentSessionFile?: string; readonly declaredPaths?: readonly string[]
  readonly resumePrompt?: string; readonly resumeExternalSessionId?: string; readonly isRework?: boolean; readonly isRebase?: boolean
}
interface ExecuteOpts extends LaunchExtra { readonly approvalMode: ApprovalMode; readonly verifyCommands: readonly string[]; readonly signal: AbortSignal; readonly maxTurns: number; readonly maxTokens: number }

async function loadPostHocDepositsFromState(stateDir: string, store: StateStore): Promise<readonly PostHocDepositEntry[]> {
  const modDir = join(stateDir, 'modules')
  if (!existsSync(modDir)) return []
  const overrides = store.getRaw<Record<string, ModuleStage>>(KV_MODULE_STAGES) ?? {}, out: PostHocDepositEntry[] = []
  for (const ent of readdirSync(modDir, { withFileTypes: true })) {
    const dir = join(modDir, ent.name)
    if (!ent.isDirectory() || !existsSync(join(dir, 'DEPOSIT.md'))) continue
    try {
      const pkg = await loadDepositPackage(dir)
      if (!pkg.admission.admitted) continue
      const m = pkg.admission.manifest, kind = m.rule?.kind
      if (kind === 'path_rules' || kind === 'command_check') out.push({ id: m.id, stage: overrides[m.id] ?? (m.stage === 'retired' ? 'disabled' : (m.stage ?? 'shadow')), manifest: m })
    } catch { /* ignore invalid deposit */ }
  }
  return out
}

export class TaskRunner {
  private readonly taskStore: TaskStore
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly activePromises = new Map<string, Promise<TaskRecord>>()
  private readonly activePiSessions = new Map<string, ActivePiSessionHandle>()
  private readonly reservedTasks = new Set<string>()
  private readonly pendingObserveReviews = new Set<Promise<void>>()
  private readonly shutdownCtrl = new AbortController()
  private readonly now: () => Date
  private pendingReap?: Promise<unknown>; private closed = false

  constructor(private readonly deps: TaskRunnerDeps) { this.now = deps.now ?? (() => new Date()); this.taskStore = new TaskStore(deps.store, this.now) }

  upsert(rec: TaskRecord): TaskRecord { return this.closed ? rec : this.taskStore.upsert(rec) }
  list(): TaskRecord[] { return this.closed ? [] : this.taskStore.list() }
  get(id: string): TaskRecord | undefined { return this.closed ? undefined : this.taskStore.get(id) }
  async waitFor(id: string): Promise<TaskRecord | undefined> { return this.activePromises.get(id) ?? this.get(id) }
  isTaskBusy(taskId: string): boolean { return this.activeControllers.has(taskId) || this.reservedTasks.has(taskId) }
  cancel(id: string): boolean { const c = this.activeControllers.get(id); if (!c) return false; c.abort(); return true }
  private resolveWorkspace(id?: string): WorkspaceDef | undefined { const list = this.deps.getSettings().workspaces; return id ? list.find(w => w.id === id) : list[0] }

  async shutdown(timeoutMs = 3000): Promise<void> {
    this.closed = true; this.shutdownCtrl.abort(); for (const ctrl of this.activeControllers.values()) ctrl.abort()
    const pending = [...this.activePromises.values(), ...this.pendingObserveReviews, ...(this.pendingReap ? [this.pendingReap] : [])]
    if (pending.length) await Promise.race([Promise.allSettled(pending), new Promise<void>(r => setTimeout(r, timeoutMs))])
  }

  /** 启动时先收割 SQLite 中遗留孤儿 PGID，再清理孤儿运行中/限流等待任务，保持兼容同步返回。 */
  reconcileStaleOnBoot(): number {
    this.pendingReap = reapOrphanProcessGroups(this.taskStore).catch(() => undefined)
    const endedAt = this.now().toISOString()
    let changed = 0
    for (const t of this.taskStore.list()) {
      if ((t.status !== 'running' && t.status !== 'queued' && t.status !== 'waiting_approval' && t.status !== 'waiting_quota') || this.activeControllers.has(t.id)) continue
      changed += 1
      this.taskStore.upsert({ ...t, status: 'cancelled', phase: undefined, nextRetryAt: undefined, endedAt, error: t.error ?? '服务重启，原后台任务已中断' })
    }
    this.taskStore.prune(200)
    return changed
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
    if (input.workspaceId && !this.resolveWorkspace(input.workspaceId)) {
      const avail = settings.workspaces.map(w => w.id).join(', ')
      throw httpErr(400, `找不到工作区 "${input.workspaceId}"${avail ? `（当前可用：${avail}）` : '（尚未配置任何工作区）'}`)
    }
    const ws = this.resolveWorkspace(input.workspaceId), baseWorkDir = input.cwd ?? ws?.repository
    if (!baseWorkDir) throw httpErr(400, '未指定工作目录且尚未在「设置」中配置工作区')
    if (input.mode === 'coding' && ws) { const iso = checkMandateIsolation('local-write', ws); if (iso.kind === 'deny') throw httpErr(403, iso.blockers.join('; ')) }
    const id = `tk-${randomUUID().slice(0, 10)}`, createdAt = this.now().toISOString()
    const resolvedEditMode: TaskRecord['editMode'] = input.mode === 'readonly' ? 'readonly' : (input.editMode ?? ws?.editMode ?? 'worktree')
    if (resolvedEditMode === 'worktree' && !ws) throw httpErr(400, 'worktree 模式需要已注册的 Git 工作区')
    const workDir = resolvedEditMode === 'worktree' ? join(this.deps.stateDir, 'worktrees', id) : baseWorkDir
    const branch = resolvedEditMode === 'worktree' ? deriveBranchName(ws!.branchPrefix, id) : undefined
    const phase: TaskPhase = resolvedEditMode === 'worktree' ? 'provisioning' : (input.mode === 'coding' && ws?.prepare?.trim() ? 'preparing' : 'running')
    const harness: WorkerHarnessId = input.harness ?? settings.harnesses?.defaults?.[input.mode] ?? 'pi'
    const initial: TaskRecord = {
      id, mode: input.mode, title: input.title, prompt: input.prompt, harness, workDir, editMode: resolvedEditMode, status: 'running', phase, createdAt,
      ...(input.provider ? { provider: input.provider } : {}), ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}), ...(input.profileId ? { profileId: input.profileId } : {}),
      ...(input.capabilities?.length ? { capabilities: [...input.capabilities] } : {}),
      ...(input.strictIsolation !== undefined ? { strictIsolation: input.strictIsolation } : {}),
      ...(input.spendGateApproved ? { spendGateApproved: true } : {}),
      ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
      ...(input.workflowStepId ? { workflowStepId: input.workflowStepId } : {}),
      ...(input.workItemId ? { workItemId: input.workItemId } : {}), ...(input.retryOf ? { retryOf: input.retryOf } : {}),
      ...(input.declaredPaths?.length ? { declaredPaths: input.declaredPaths } : {}), ...(ws ? { workspaceId: ws.id } : {}), ...(branch ? { branch } : {}),
    }
    this.upsert(initial); this.appendTicketEvent(`task:started:${id}`, createdAt, id, 'ticket.created', { ticketId: id, mode: input.mode, editMode: resolvedEditMode, workspace: ws?.id, ...(input.retryOf ? { retryOf: input.retryOf } : {}) })
    this.deps.bus.emit('task.started', initial, createdAt); return this.launchExecution(initial, ws, input)
  }

  private assertReworkableWorktree(taskId: string): TaskRecord {
    const cur = this.get(taskId)
    if (!cur) throw httpErr(404, `未找到任务: ${taskId}`)
    if (cur.editMode !== 'worktree' || !cur.branch || cur.worktreeMergedAt || cur.worktreeCleanedAt) throw httpErr(400, '仅未合并且未清理的 worktree 任务支持该操作')
    if (!existsSync(cur.workDir)) throw httpErr(400, '任务 worktree 目录不存在')
    if (this.isTaskBusy(taskId)) throw httpErr(409, '任务仍在运行或处理中，请等待完成后再操作')
    return cur
  }

  private async withTaskReservation<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    this.reservedTasks.add(taskId); try { return await fn() } finally { this.reservedTasks.delete(taskId) }
  }

  private launchWorktreeRework(cur: TaskRecord, resumePrompt: string, cp: ReworkCheckpoint, extraComments: readonly DiffLineComment[] = [], isRebase = false): TaskRecord {
    const { endedAt: _e, error: _err, quotaRetryCount: _q, nextRetryAt: _n, ...rest } = cur
    const updated: TaskRecord = { ...rest, ...(extraComments.length ? { comments: [...(cur.comments ?? []), ...extraComments] } : {}), checkpoints: [...(cur.checkpoints ?? []), cp], reworkCount: (cur.reworkCount ?? 0) + 1, status: 'running', phase: 'running' }
    this.upsert(updated); this.deps.bus.emit('task.updated', updated)
    return this.launchExecution(updated, this.resolveWorkspace(cur.workspaceId), { resumePrompt, ...(cur.externalSessionId ? { resumeExternalSessionId: cur.externalSessionId } : {}), ...(cur.declaredPaths?.length ? { declaredPaths: cur.declaredPaths } : {}), isRework: true, ...(isRebase ? { isRebase: true } : {}) })
  }

  commentAndRework(taskId: string, input: { readonly path: string; readonly line: number; readonly side?: 'old' | 'new'; readonly comment: string }): Promise<TaskRecord> {
    return this.batchCommentAndRework(taskId, [input])
  }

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
    if (this.isTaskBusy(taskId) || cur.status === 'running' || cur.status === 'queued' || cur.status === 'waiting_approval' || cur.status === 'waiting_quota') throw httpErr(409, '任务仍在运行中，无法重试')
    return this.start({ mode: cur.mode, title: cur.title, prompt: cur.prompt, retryOf: cur.id, ...(cur.workspaceId ? { workspaceId: cur.workspaceId } : { cwd: cur.workDir }), ...(cur.workItemId ? { workItemId: cur.workItemId } : {}), ...(cur.declaredPaths?.length ? { declaredPaths: cur.declaredPaths } : {}), ...(cur.mode === 'coding' ? { editMode: cur.editMode === 'in-place' ? 'in-place' : 'worktree' } : {}), harness: opts.harness ?? cur.harness })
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

  private launchExecution(rec: TaskRecord, ws: WorkspaceDef | undefined, extra: LaunchExtra): TaskRecord {
    const { quotaRetryCount: _q, nextRetryAt: _n, ...clean } = rec
    const cleanRec: TaskRecord = (rec.quotaRetryCount !== undefined || rec.nextRetryAt !== undefined)
      ? this.upsert({ ...clean, quotaRetryCount: undefined, nextRetryAt: undefined })
      : rec
    const settings = this.deps.getSettings(), ctrl = new AbortController()
    this.activeControllers.set(cleanRec.id, ctrl)
    const verifyCommands = cleanRec.mode === 'coding' ? (extra.verifyCommands?.length ? extra.verifyCommands : (ws?.verifyCommands ?? [])) : []
    const maxTokens = extra.maxTokens ?? settings.maxTaskTokens ?? DEFAULT_TASK_TOKEN_BUDGET[cleanRec.mode]
    const promise = this.execute(cleanRec, ws, { ...extra, approvalMode: ws?.approvalMode ?? settings.approvalMode, verifyCommands, signal: ctrl.signal, maxTurns: extra.maxTurns ?? DEFAULT_MAX_TURNS[cleanRec.mode], maxTokens }).then(async res => {
      if (!extra.isRebase) return res
      if (res.status !== 'completed') { await abortWorktreeRebase(res.workDir); return res }
      const fin = await finalizeWorktreeRebase(res.workDir, ws?.baseBranch)
      if (!fin.ok) return this.finishFailed(res, fin.error)
      return fin.rebased && res.delivery ? (this.patchRecord(res.id, { delivery: { ...res.delivery, changedFiles: fin.changedFiles!, patches: fin.patches! } }) ?? res) : res
    }).finally(() => { this.activeControllers.delete(cleanRec.id); this.activePromises.delete(cleanRec.id); this.taskStore.prune(200) })
    this.activePromises.set(cleanRec.id, promise); return cleanRec
  }

  private setPhase(id: string, phase: TaskPhase): void {
    const cur = this.get(id); if (!cur || this.closed) return
    const updated = this.upsert({ ...cur, phase }); this.deps.bus.emit('task.phase', { id, phase }); this.deps.bus.emit('task.updated', updated)
  }

  private async execute(initial: TaskRecord, ws: WorkspaceDef | undefined, opts: ExecuteOpts): Promise<TaskRecord> {
    let active = initial
    try {
      if (active.editMode === 'worktree' && !opts.isRework) {
        const prov = await provisionWorktree({ ticketId: active.id, workspace: ws!, executionName: active.id, targetDir: active.workDir, appender: this.deps.appender, signal: opts.signal })
        if (this.closed || opts.signal.aborted) return this.finishCancelled(active)
        active = this.patchRecord(active.id, { branch: prov.branch }) ?? { ...active, branch: prov.branch }
      }
      if (active.mode === 'coding' && ws?.prepare?.trim() && !opts.isRework) {
        this.setPhase(active.id, 'preparing')
        const prep = await runWorkspacePrepare({ prepare: ws.prepare, workDir: active.workDir, stateDir: this.deps.stateDir, signal: opts.signal })
        const safePrepareOutput = prep.output ? redactValue(prep.output).value : undefined
        if (this.closed || opts.signal.aborted) return this.finishCancelled(active, safePrepareOutput)
        if (safePrepareOutput) active = this.patchRecord(active.id, { prepareOutput: safePrepareOutput }) ?? { ...active, prepareOutput: safePrepareOutput }
        if (!prep.ok) return this.finishFailed(active, `workspace.prepare 执行失败：${prep.error ?? 'unknown error'}`)
      }
      if (active.phase !== 'running') this.setPhase(active.id, 'running')
    } catch (err) {
      return (this.closed || opts.signal.aborted) ? this.finishCancelled(active) : this.finishFailed(active, err instanceof Error ? err.message : String(err))
    }

    const stages = this.deps.store.getRaw<Record<string, ModuleStage>>(KV_MODULE_STAGES)
    const diffReviewStage: ModuleStage = this.deps.getDiffReviewStage?.() ?? stages?.['verify.diff-review'] ?? 'observe'
    const deposits = active.mode === 'coding' ? (this.deps.getPostHocDeposits ? this.deps.getPostHocDeposits() : await loadPostHocDepositsFromState(this.deps.stateDir, this.deps.store)) : []
    const trackBg = (p: Promise<void>) => { this.pendingObserveReviews.add(p); p.finally(() => this.pendingObserveReviews.delete(p)) }
    const reviewSignal = AbortSignal.any([opts.signal, this.shutdownCtrl.signal])
    const runDiffReview: IsolatedDiffReviewer = async req => {
      const reviewHarness = this.deps.getSettings().harnesses?.defaults?.diffReview ?? 'pi'
      if (diffReviewStage === 'active' || diffReviewStage === 'enforce') this.deps.bus.emit('task.phase', { id: active.id, phase: 'diff_review' })
      if (reviewHarness !== 'pi') {
        const res = await runDiffReviewPipeline({
          taskId: active.id, taskPrompt: req.taskPrompt, workDir: req.workDir, stateDir: this.deps.stateDir, stage: 'active',
          getSettings: this.deps.getSettings, providers: this.deps.providers, verifySummary: req.verifySummary, signal: reviewSignal,
          ...(req.baseBranch ? { baseBranch: req.baseBranch } : {}),
        })
        if (res.review) return res.review
        if (res.verdict.kind === 'allow') return { status: 'ok', verdict: 'approve', summary: 'fast tier skipped', findings: [] }
        if (res.verdict.kind === 'deny') return { status: 'ok', verdict: 'request_changes', summary: res.verdict.blockers.join('; '), findings: [] }
        return { status: 'unavailable', detail: res.verdict.detail ?? '复核不可用' }
      }
      const tier = classifyDiffRiskTier({ codeChangedPaths: req.codeChangedPaths, changedCodeLines: req.changedCodeLines, forceElevated: true })
      const budget = getStage3ReviewBudget(tier === 'fast' ? 'elevated' : tier)
      const callerContext = req.callerContext ?? await collectCallerContextSlice(req.workDir, req.codeChangedPaths)
      return runIsolatedDiffReview({ ...req, ...(callerContext ? { callerContext } : {}), maxTurns: budget.maxTurns, maxTokens: budget.maxTokens, timeoutMs: budget.timeoutMs, zeroTools: budget.zeroTools, stateDir: this.deps.stateDir, providers: this.deps.providers, getSettings: this.deps.getSettings, signal: reviewSignal })
    }
    const declaredPaths = opts.declaredPaths?.length ? opts.declaredPaths : initial.declaredPaths
    const common = {
      stateDir: this.deps.stateDir, sessionsDir: this.deps.sessionsDir, memoryDir: this.deps.memoryDir ?? join(this.deps.stateDir, 'memory'),
      bus: this.deps.bus, appender: this.deps.appender, providers: this.deps.providers, getSettings: this.deps.getSettings,
      getTask: (id: string) => this.get(id), upsert: (r: TaskRecord) => this.upsert(r), finishFailed: (...a: Parameters<TaskRunner['finishFailed']>) => this.finishFailed(...a),
      isClosed: () => this.closed, now: this.now, signal: opts.signal, shutdownSignal: this.shutdownCtrl.signal,
      verifyCommands: opts.verifyCommands, maxTokens: opts.maxTokens, maxTurns: opts.maxTurns, diffReviewStage, deposits, onBackgroundReview: trackBg,
      ...(declaredPaths?.length ? { declaredPaths } : {}),
      ...((opts.idleTimeoutMs ?? this.deps.idleTimeoutMs) !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs ?? this.deps.idleTimeoutMs } : {}),
      ...(this.deps.quotaBackoffBaseMs !== undefined ? { quotaBackoffBaseMs: this.deps.quotaBackoffBaseMs } : {}),
      ...(this.deps.quotaBackoffMaxMs !== undefined ? { quotaBackoffMaxMs: this.deps.quotaBackoffMaxMs } : {}),
    }
    if (active.harness && active.harness !== 'pi') {
      return executeExternalTask({ ...common, task: active, prompt: opts.resumePrompt ?? active.prompt, setActivePgid: (id, pgid) => this.taskStore.setActivePgid(id, pgid), ...(opts.resumeExternalSessionId ? { resumeSessionId: opts.resumeExternalSessionId } : {}) })
    }
    return executePiTask({
      ...common, task: active, prompt: active.prompt, approvalMode: opts.approvalMode, rulings: this.deps.rulings, runDiffReview,
      ...(opts.resumePrompt ? { resumePrompt: opts.resumePrompt } : {}), ...(opts.parentSessionFile ? { parentSessionFile: opts.parentSessionFile } : {}),
      ...(this.deps.getExtraExtensions ? { getExtraExtensions: this.deps.getExtraExtensions } : {}),
      ...(this.deps.getExtraExtensionPaths ? { getExtraExtensionPaths: this.deps.getExtraExtensionPaths } : {}),
      ...(this.deps.getExtraSkillPaths ? { getExtraSkillPaths: this.deps.getExtraSkillPaths } : {}), ...(this.deps.getExtraWorkerTools ? { getExtraWorkerTools: this.deps.getExtraWorkerTools } : {}),
      ...(this.deps.getRiskOracle ? { getRiskOracle: this.deps.getRiskOracle } : {}),
      registerPiSession: (id, s) => this.activePiSessions.set(id, s), unregisterPiSession: id => this.activePiSessions.delete(id),
    })
  }

  private finishCancelled(initial: TaskRecord, prepareOutput?: string): TaskRecord {
    const safeOut = prepareOutput ? redactValue(prepareOutput).value : undefined
    const base = { ...(safeOut ? { prepareOutput: safeOut } : {}), status: 'cancelled' as const, phase: undefined, nextRetryAt: undefined, endedAt: this.now().toISOString() }
    if (this.closed) return { ...initial, ...base }
    const cancelled = this.upsert({ ...(this.get(initial.id) ?? initial), ...base })
    this.deps.bus.emit('task.cancelled', cancelled); return cancelled
  }

  private finishFailed(initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string, tokens?: TaskTokenUsage): TaskRecord {
    const endedAt = this.now().toISOString()
    const base = { ...(sessionId ? { sessionId } : {}), ...(sessionFile ? { sessionFile } : {}), ...(tokens ? { tokens } : {}), phase: undefined, nextRetryAt: undefined, activePgid: undefined, endedAt, error }
    if (this.closed) return { ...initial, status: 'failed', ...base }
    const failed = this.upsert({ ...(this.get(initial.id) ?? initial), status: 'failed', ...base })
    this.appendTicketEvent(`task:failed:${initial.id}${initial.reworkCount ? `:r${initial.reworkCount}` : ''}`, endedAt, initial.id, 'ticket.ended', { ticketId: initial.id, outcome: 'failed', error, ...(sessionId ? { sessionId } : {}), ...(tokens ? { tokens } : {}) }, sessionId ? [{ kind: 'event', ref: `session:${sessionId}` }] : [])
    this.deps.bus.emit('task.failed', failed, endedAt); return failed
  }
}
