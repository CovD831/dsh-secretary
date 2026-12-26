/** 声明式多步工作流执行器：串行接力 / 并行会诊 / 人工拍板 Gate / 同源自动折叠 / M0 落账与 SSE 实时推送。 */
import { randomUUID } from 'node:crypto'
import type { Settings } from '../../policy.ts'
import type { SpineAppender } from '../../spine/types.ts'
import type { StateStore } from '../../storage/state-store.ts'
import { probeHarnesses } from '../cli-adapters/registry.ts'
import type { CliHarnessConfig, HarnessProbeInfo, WorkerHarnessId } from '../cli-adapters/types.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import { resolveAgentProfile } from '../profiles.ts'
import type { ProviderManager } from '../providers.ts'
import type { RulingManager } from '../rulings.ts'
import type { TaskRunner } from '../workers.ts'
import { buildCheckFailureDetail, executeWorkflowCheckStep, resolveWorkflowCheckWorkDir, tryPrepareWorkflowRework } from './check-rework.ts'
import { WorkflowStore } from './store.ts'
import {
  createInitialStepRuns, formatTaskDiffForWorkflow, interpolateWorkflowTemplate,
  type StartWorkflowRunInput, type WorkflowAgentBranch, type WorkflowBranchRun,
  type WorkflowRecipe, type WorkflowRunRecord, type WorkflowStepRun,
} from './types.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

export interface WorkflowRunnerDeps {
  readonly stateDir: string
  readonly store: StateStore
  readonly appender: SpineAppender
  readonly bus: RuntimeEventBus
  readonly tasks: TaskRunner
  readonly rulings: RulingManager
  readonly providers: ProviderManager
  readonly getSettings: () => Settings
  readonly getVaultSecrets?: () => readonly string[]
  readonly now?: () => Date
  readonly probeHarnessesFn?: (overrides?: Partial<Record<WorkerHarnessId, CliHarnessConfig>>) => Promise<readonly HarnessProbeInfo[]>
}

export class WorkflowRunner {
  readonly wfStore: WorkflowStore
  private readonly now: () => Date
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly activeTaskIds = new Map<string, Set<string>>()
  private readonly activePromises = new Map<string, Promise<WorkflowRunRecord>>()
  private closed = false

  constructor(private readonly deps: WorkflowRunnerDeps) {
    this.now = deps.now ?? (() => new Date())
    this.wfStore = new WorkflowStore(deps.stateDir, deps.store, this.now)
    this.wfStore.reconcileOnBoot()
  }

  listRecipes() { return this.wfStore.listRecipes() }
  getRecipe(id: string) { return this.wfStore.getRecipe(id) }
  saveRecipe(input: Parameters<WorkflowStore['saveRecipe']>[0], opts?: Parameters<WorkflowStore['saveRecipe']>[1]) { const r = this.wfStore.saveRecipe(input, opts); this.deps.bus.emit('workflow.recipes.updated', { recipes: this.wfStore.listRecipes() }); return r }
  setRecipeEnabled(id: string, enabled: boolean) { const r = this.wfStore.setRecipeEnabled(id, enabled); this.deps.bus.emit('workflow.recipes.updated', { recipes: this.wfStore.listRecipes() }); return r }
  deleteRecipe(id: string) { const r = this.wfStore.deleteRecipe(id); this.deps.bus.emit('workflow.recipes.updated', { recipes: this.wfStore.listRecipes() }); return r }
  listRuns(limit = 50) { return this.wfStore.listRuns(limit) }
  getRun(id: string) { return this.wfStore.getRun(id) }
  async waitFor(runId: string): Promise<WorkflowRunRecord | undefined> { return this.activePromises.get(runId) ?? this.getRun(runId) }

  cancel(runId: string): boolean {
    const ctrl = this.activeControllers.get(runId)
    if (!ctrl) return false
    ctrl.abort()
    const tids = this.activeTaskIds.get(runId)
    if (tids) for (const tid of tids) this.deps.tasks.cancel(tid)
    return true
  }

  async shutdown(): Promise<void> {
    this.closed = true
    for (const id of [...this.activeControllers.keys()]) this.cancel(id)
    const pending = [...this.activePromises.values()]
    if (pending.length) await Promise.race([Promise.allSettled(pending), new Promise<void>(r => setTimeout(r, 2500))])
  }

  private emit(run: WorkflowRunRecord): WorkflowRunRecord {
    const saved = this.wfStore.upsertRun({ ...run, updatedAt: this.now().toISOString() })
    this.deps.bus.emit('workflow.updated', saved)
    return saved
  }

  private appendSpine(runId: string, suffix: string, type: `${string}.${string}`, payload: Record<string, unknown>): void {
    try { this.deps.appender.append({ id: `wf:${runId}:${suffix}`, at: this.now().toISOString(), stream: `workflow:${runId}`, type, source: { kind: 'system', ref: 'workflow-runner' }, evidence: [], taint: 'trusted', payload }) } catch { /* ignore */ }
  }

  async start(input: StartWorkflowRunInput): Promise<WorkflowRunRecord> {
    const recipe = this.wfStore.getRecipe(input.recipeId)
    if (!recipe) throw httpErr(404, `未找到工作流配方：/${input.recipeId}`)
    if (recipe.enabled === false) throw httpErr(403, `工作流 /${recipe.id} 为待启用草稿，请老板在「工作流配方」启用后再运行`)
    const trimmedInput = input.input.trim()
    if (!trimmedInput) throw httpErr(400, '工作流输入内容不能为空')
    const settings = this.deps.getSettings()
    if (input.workspaceId && !settings.workspaces.some(w => w.id === input.workspaceId)) throw httpErr(400, `找不到工作区：${input.workspaceId}`)
    const id = `wf-${randomUUID().slice(0, 10)}`, nowIso = this.now().toISOString()
    const initial: WorkflowRunRecord = {
      id, recipeId: recipe.id, recipeName: recipe.name, input: trimmedInput,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), ...(input.cwd ? { cwd: input.cwd } : {}),
      status: 'running', currentStepIndex: 0, steps: createInitialStepRuns(recipe), createdAt: nowIso, updatedAt: nowIso,
    }
    this.emit(initial)
    this.appendSpine(id, 'started', 'workflow.started', { runId: id, recipeId: recipe.id, workspaceId: input.workspaceId })
    const ctrl = new AbortController()
    this.activeControllers.set(id, ctrl); this.activeTaskIds.set(id, new Set())
    const promise = this.executeRun(initial, recipe, ctrl.signal).finally(() => {
      this.activeControllers.delete(id); this.activeTaskIds.delete(id); this.activePromises.delete(id)
    })
    this.activePromises.set(id, promise)
    return initial
  }

  private async resolveAvailableHarnesses(settings: Settings): Promise<ReadonlySet<WorkerHarnessId>> {
    const probeFn = this.deps.probeHarnessesFn ?? probeHarnesses
    const probed = await probeFn(settings.harnesses?.overrides as Partial<Record<WorkerHarnessId, CliHarnessConfig>> | undefined).catch(() => [])
    const avail = new Set<WorkerHarnessId>(['pi'])
    for (const p of probed) if (p.available) avail.add(p.id)
    return avail
  }

  private async runAgentBranch(
    run: WorkflowRunRecord,
    branch: WorkflowAgentBranch,
    prompt: string,
    availableHarnesses: ReadonlySet<WorkerHarnessId>,
    spendGateApproved: boolean,
    overrideCwd?: string,
    prevTaskId?: string,
  ): Promise<{ readonly resolved: ReturnType<typeof resolveAgentProfile>; readonly taskId: string; readonly ok: boolean; readonly output: string; readonly workDir: string; readonly filesText: string; readonly diffText: string; readonly error?: string }> {
    const settings = this.deps.getSettings()
    const resolved = resolveAgentProfile(branch.profile, settings, { mode: branch.mode, availableHarnesses, providers: this.deps.providers, extraCapabilities: branch.capabilities })
    const prevTask = prevTaskId ? this.deps.tasks.get(prevTaskId) : undefined
    const reuseWt = Boolean(prevTask && prevTask.editMode === 'worktree' && !prevTask.worktreeMergedAt && !prevTask.worktreeCleanedAt)
    const effectiveWsId = run.workspaceId ?? (reuseWt ? prevTask?.workspaceId : undefined)
    const effectiveCwd = overrideCwd ?? (reuseWt ? prevTask?.workDir : run.cwd)
    const passModel = resolved.harness !== 'pi' || Boolean(resolved.pinnedModel)
    const task = await this.deps.tasks.start({
      mode: branch.mode, title: `[/${run.recipeId}] ${branch.label ?? branch.id}`, prompt,
      ...(effectiveWsId ? { workspaceId: effectiveWsId } : {}),
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(reuseWt ? { workItemId: prevTask!.id } : {}),
      ...(branch.editMode ? { editMode: branch.editMode } : {}),
      harness: resolved.harness, ...(passModel && resolved.provider ? { provider: resolved.provider } : {}), ...(passModel && resolved.model ? { model: resolved.model } : {}),
      ...(resolved.effort ? { effort: resolved.effort } : {}), profileId: resolved.resolvedProfileId,
      ...(resolved.capabilities.length ? { capabilities: resolved.capabilities } : {}), strictIsolation: resolved.strictIsolation,
      ...(spendGateApproved ? { spendGateApproved: true } : {}), workflowRunId: run.id, workflowStepId: branch.id,
    })
    this.activeTaskIds.get(run.id)?.add(task.id)
    const done = await this.deps.tasks.waitFor(task.id)
    this.activeTaskIds.get(run.id)?.delete(task.id)
    const ok = done?.status === 'completed'
    const output = done?.delivery?.brief || done?.delivery?.summary || ''
    const { filesText, diffText } = formatTaskDiffForWorkflow(done?.delivery)
    return { resolved, taskId: task.id, ok, output, workDir: done?.workDir ?? task.workDir, filesText, diffText, ...(done?.error ? { error: done.error } : {}) }
  }

  private async executeRun(initial: WorkflowRunRecord, recipe: WorkflowRecipe, signal: AbortSignal): Promise<WorkflowRunRecord> {
    let run = initial
    const stepOutputs = new Map<string, string>(), branchOutputs = new Map<string, string>(), gateNotes = new Map<string, string>()
    const stepTargets = new Map<string, string>(), stepWorkDirs = new Map<string, string>(), stepFiles = new Map<string, string>(), stepDiffs = new Map<string, string>()
    const stepTaskIds = new Map<string, string>(), reworkCounts = new Map<string, number>(), pendingReworkFeedback = new Map<string, string>()
    let spendGateApproved = false

    const patchStep = (idx: number, patch: Partial<WorkflowStepRun>): void => {
      run = this.emit({ ...run, currentStepIndex: idx, steps: run.steps.map((s, i) => (i === idx ? { ...s, ...patch } : s)) })
    }
    const commitRework = (jump: NonNullable<ReturnType<typeof tryPrepareWorkflowRework>>, fromStepId: string, toStepId: string, extra?: Record<string, unknown>): number => {
      pendingReworkFeedback.set(toStepId, jump.feedback)
      run = this.emit({ ...run, status: 'running', currentStepIndex: jump.targetIdx, steps: jump.steps })
      this.appendSpine(run.id, `rework-${fromStepId}-${jump.reworkCount}`, 'workflow.rework', { runId: run.id, fromStepId, toStepId, reworkCount: jump.reworkCount, ...(extra ?? {}) })
      return jump.targetIdx - 1
    }

    const failRun = (idx: number, stepId: string, cancelled: boolean, error: string, stepPatch: Partial<WorkflowStepRun>, spineSuffix: string, extra?: Record<string, unknown>): WorkflowRunRecord => {
      const endedAt = this.now().toISOString()
      const status = cancelled ? 'cancelled' : 'failed'
      patchStep(idx, { ...stepPatch, status, error, endedAt })
      run = this.emit({ ...run, status, error, endedAt })
      this.appendSpine(run.id, spineSuffix, cancelled ? 'workflow.cancelled' : 'workflow.failed', { runId: run.id, stepId, error, ...(extra ?? {}) })
      return run
    }

    try {
      const availableHarnesses = await this.resolveAvailableHarnesses(this.deps.getSettings())
      for (let i = 0; i < recipe.steps.length; i += 1) {
        if (signal.aborted || this.closed) {
          run = this.emit({ ...run, status: 'cancelled', endedAt: this.now().toISOString() })
          this.appendSpine(run.id, 'cancelled', 'workflow.cancelled', { runId: run.id, stepIndex: i })
          return run
        }
        const step = recipe.steps[i]!, startedAt = this.now().toISOString()

        if (step.kind === 'gate') {
          const preview = step.showStepOutput ? (stepOutputs.get(step.showStepOutput) ?? '').slice(0, 1200) : ''
          patchStep(i, { status: 'waiting_gate', startedAt })
          run = this.emit({ ...run, status: 'waiting_gate', currentStepIndex: i })
          const canRework = Boolean(step.reworkToStep) && recipe.steps.some((s, idx) => idx < i && s.id === step.reworkToStep && s.kind === 'agent') && (reworkCounts.get(step.id) ?? 0) < Math.min(2, Math.max(1, step.maxReworks ?? 1))
          const rulingPromise = this.deps.rulings.requestApproval({
            question: `[/${recipe.id} · ${step.label ?? step.id}] ${step.question}`, taskId: run.id, ...(run.workspaceId ? { workspaceId: run.workspaceId } : {}),
            toolName: 'workflow.gate', reason: preview || step.question, inputSummary: preview ? preview.slice(0, 240) : undefined, ...(canRework ? { canRework: true } : {}), signal,
          })
          const latestPending = this.deps.rulings.list({ status: 'pending' }).find(r => r.taskId === run.id && r.toolName === 'workflow.gate')
          if (latestPending) patchStep(i, { rulingId: latestPending.id })
          const res = await rulingPromise, endedAt = this.now().toISOString()
          if (signal.aborted || res.decision !== 'approve') {
            if (res.note?.trim()) gateNotes.set(step.id, res.note.trim())
            if (!signal.aborted && !res.cancelled && step.reworkToStep) {
              const detail = res.note?.trim() ? `老板打回修改意见：${res.note.trim()}` : `老板在拍板门「${step.label ?? step.id}」打回要求重做`
              const jump = tryPrepareWorkflowRework({ run, recipe, fromIndex: i, targetStepId: step.reworkToStep, maxReworks: step.maxReworks, reworkCounts, stepOutputs, sourceLabel: step.label ?? step.id, detail, ...(this.deps.getVaultSecrets ? { getVaultSecrets: this.deps.getVaultSecrets } : {}) })
              if (jump) { i = commitRework(jump, step.id, step.reworkToStep); continue }
            }
            return failRun(i, step.id, true, res.note ? `审批拒绝：${res.note}` : '老板在拍板门中止了工作流', { gateNote: res.note }, `gate-reject-${i}`, { note: res.note })
          }
          if (step.authorizesSpend) spendGateApproved = true
          if (res.note?.trim()) gateNotes.set(step.id, res.note.trim())
          patchStep(i, { status: 'completed', gateNote: res.note, endedAt })
          run = this.emit({ ...run, status: 'running' })
          continue
        }

        if (step.kind === 'check') {
          const workDir = resolveWorkflowCheckWorkDir(step, run, stepWorkDirs, this.deps.getSettings())
          patchStep(i, { status: 'running', startedAt, command: step.command })
          const chk = await executeWorkflowCheckStep({ run, step, workDir, stateDir: this.deps.stateDir, rulings: this.deps.rulings, spendGateApproved, signal, ...(this.deps.getVaultSecrets ? { getVaultSecrets: this.deps.getVaultSecrets } : {}), onRulingCreated: rulingId => patchStep(i, { status: 'waiting_gate', rulingId }) })
          const endedAt = this.now().toISOString()
          stepOutputs.set(step.id, chk.output)
          if (chk.ok) { patchStep(i, { status: 'completed', exitCode: 0, output: chk.output, endedAt }); continue }
          if (!chk.cancelled && !chk.unmeasured && step.reworkToStep) {
            const jump = tryPrepareWorkflowRework({ run, recipe, fromIndex: i, targetStepId: step.reworkToStep, maxReworks: step.maxReworks, reworkCounts, stepOutputs, sourceLabel: step.label ?? step.id, detail: buildCheckFailureDetail(step, chk, this.deps.getVaultSecrets), ...(this.deps.getVaultSecrets ? { getVaultSecrets: this.deps.getVaultSecrets } : {}) })
            if (jump) { i = commitRework(jump, step.id, step.reworkToStep, { exitCode: chk.exitCode }); continue }
          }
          const isCancel = Boolean(chk.cancelled || signal.aborted)
          return failRun(i, step.id, isCancel, chk.error || `校验步骤 ${step.id} 未通过`, { exitCode: chk.exitCode, output: chk.output }, `${isCancel ? 'cancel' : 'fail'}-${i}`, { exitCode: chk.exitCode })
        }

        if (step.kind === 'agent') {
          const reworkFeedback = pendingReworkFeedback.get(step.id)
          if (reworkFeedback) pendingReworkFeedback.delete(step.id)
          const previewProfile = resolveAgentProfile(step.profile, this.deps.getSettings(), { mode: step.mode, availableHarnesses, providers: this.deps.providers, extraCapabilities: step.capabilities })
          const refTarget = step.skipIfSameTargetAs ? stepTargets.get(step.skipIfSameTargetAs) : undefined
          if (!reworkFeedback && step.skipIfSameTargetAs && refTarget && refTarget === previewProfile.targetKey) {
            const upstreamOut = stepOutputs.get(step.skipIfSameTargetAs) ?? ''
            stepOutputs.set(step.id, upstreamOut); stepTargets.set(step.id, previewProfile.targetKey)
            const upDir = stepWorkDirs.get(step.skipIfSameTargetAs); if (upDir) stepWorkDirs.set(step.id, upDir)
            const upFiles = stepFiles.get(step.skipIfSameTargetAs); if (upFiles) stepFiles.set(step.id, upFiles)
            const upDiff = stepDiffs.get(step.skipIfSameTargetAs); if (upDiff) stepDiffs.set(step.id, upDiff)
            patchStep(i, { status: 'skipped', skippedReason: 'same_target', collapsedFromStepId: step.skipIfSameTargetAs, resolvedProfileId: previewProfile.resolvedProfileId, resolvedFromFallback: previewProfile.resolvedFromFallback, harness: previewProfile.harness, provider: previewProfile.provider, model: previewProfile.model, targetKey: previewProfile.targetKey, output: upstreamOut, startedAt, endedAt: startedAt })
            continue
          }
          patchStep(i, { status: 'running', startedAt, resolvedProfileId: previewProfile.resolvedProfileId, resolvedFromFallback: previewProfile.resolvedFromFallback, harness: previewProfile.harness, provider: previewProfile.provider, model: previewProfile.model, targetKey: previewProfile.targetKey })
          const basePrompt = interpolateWorkflowTemplate(step.prompt, { input: run.input, stepOutputs, branchOutputs, gateNotes, stepFiles, stepDiffs, reworkFeedback })
          const prompt = reworkFeedback && !step.prompt.includes('{{rework.feedback}}') ? `${basePrompt}\n\n${reworkFeedback}` : basePrompt
          const overrideCwd = step.cwdFromStep ? stepWorkDirs.get(step.cwdFromStep) : undefined
          const out = await this.runAgentBranch(run, step, prompt, availableHarnesses, spendGateApproved, overrideCwd, stepTaskIds.get(step.id))
          const endedAt = this.now().toISOString()
          stepTaskIds.set(step.id, out.taskId); stepTargets.set(step.id, out.resolved.targetKey)
          stepWorkDirs.set(step.id, out.workDir); stepFiles.set(step.id, out.filesText); stepDiffs.set(step.id, out.diffText)
          if (!out.ok) return failRun(i, step.id, signal.aborted, out.error || `步骤 ${step.id} 执行失败`, { taskId: out.taskId }, `fail-${i}`)
          stepOutputs.set(step.id, out.output)
          patchStep(i, { status: 'completed', taskId: out.taskId, output: out.output, endedAt })
          continue
        }

        patchStep(i, { status: 'running', startedAt })
        const results = await Promise.all(step.branches.map(async (b): Promise<WorkflowBranchRun> => {
          const bPrompt = interpolateWorkflowTemplate(b.prompt, { input: run.input, stepOutputs, branchOutputs, gateNotes, stepFiles, stepDiffs })
          const bCwd = b.cwdFromStep ? stepWorkDirs.get(b.cwdFromStep) : undefined
          try {
            const out = await this.runAgentBranch(run, b, bPrompt, availableHarnesses, spendGateApproved, bCwd)
            if (out.ok) branchOutputs.set(`${step.id}.${b.id}`, out.output)
            return { id: b.id, label: b.label ?? b.id, profile: b.profile, resolvedProfileId: out.resolved.resolvedProfileId, harness: out.resolved.harness, provider: out.resolved.provider, model: out.resolved.model, targetKey: out.resolved.targetKey, taskId: out.taskId, status: out.ok ? 'completed' : 'failed', output: out.output, ...(out.error ? { error: out.error } : {}) }
          } catch (err) {
            return { id: b.id, label: b.label ?? b.id, profile: b.profile, status: 'failed', error: err instanceof Error ? err.message : String(err) }
          }
        }))
        const endedAt = this.now().toISOString()
        if (results.every(r => r.status !== 'completed')) return failRun(i, step.id, false, results.map(r => `${r.label}: ${r.error ?? 'failed'}`).join('; '), { branches: results }, `fail-${i}`)
        const combined = results.map(r => `### ${r.label} (${r.harness ?? r.profile}${r.model ? ` · ${r.model}` : ''})\n${r.status === 'completed' ? (r.output || '（无输出）') : `失败：${r.error}`}`).join('\n\n')
        stepOutputs.set(step.id, combined)
        patchStep(i, { status: 'completed', branches: results, output: combined, endedAt })
      }
      const lastWithOut = [...run.steps].reverse().find(s => s.output)?.output ?? '', endedAt = this.now().toISOString()
      run = this.emit({ ...run, status: 'completed', finalOutput: lastWithOut, endedAt })
      this.appendSpine(run.id, 'completed', 'workflow.completed', { runId: run.id, recipeId: recipe.id })
      return run
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err), endedAt = this.now().toISOString()
      run = this.emit({ ...run, status: signal.aborted ? 'cancelled' : 'failed', error: msg, endedAt })
      this.appendSpine(run.id, 'error', 'workflow.failed', { runId: run.id, error: msg })
      return run
    }
  }
}
