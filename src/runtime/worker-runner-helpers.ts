/** TaskRunner 契约类型、事后 Deposit 加载与统一异构 Diff 复核器构造。 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { BashOperations, InlineExtension, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { loadDepositPackage } from '../judgement/deposit.ts'
import type { ModuleStage } from '../modules/types.ts'
import type { ApprovalMode, CapabilityId, Settings } from '../policy.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import { GENERAL_SPACE_ID, isGeneralSpaceRequested } from '../workspaces/general-space.ts'
import { checkMandateIsolation, resolveWorkspaceForText, type WorkspaceDef } from '../workspaces/index.ts'
import { createAcceptanceGate } from './acceptance-settle.ts'
import { runBrowserCheck } from './browser-check.ts'
import type { HarnessEffort, WorkerHarnessId } from './cli-adapters/types.ts'
import { classifyDiffRiskTier, collectCallerContextSlice, getStage3ReviewBudget, runDiffReviewPipeline, type PostHocDepositEntry } from './diff-review-pipeline.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { AssetPolicyStore } from './asset-policy.ts'
import { executeExternalTask } from './external-worker-exec.ts'
import { runIsolatedDiffReview, type IsolatedDiffReviewer } from './isolated-verifier.ts'
import type { ProviderManager } from './providers.ts'
import type { RulingManager } from './rulings.ts'
import { executePiTask, type ActivePiSessionHandle } from './worker-pi-exec.ts'
import {
  READONLY_SPEED_PROMPT as BASE_READONLY_SPEED_PROMPT, type TaskMode, type TaskRecord, type TaskTokenUsage, type ToolRiskOracle,
} from './worker-types.ts'
import type { WorkItemManager } from './work-items.ts'
import type { AcceptanceContract } from './work-item-acceptance.ts'
import { resolveReusableWorktreeCandidate } from './worktree-rework-helper.ts'

export const READONLY_SPEED_PROMPT = [
  BASE_READONLY_SPEED_PROMPT,
  '4. 查询 Git 提交历史、分支、未提交改动或 commit 详情时，优先调用 git_readonly（支持 status / log / diff / show / branch / rev-parse），严禁读取 .git/objects 二进制文件。',
].join('\n')

export const KV_MODULE_STAGES = 'v3-module-stages'
const helperHttpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

export function resolveTaskSpaceTarget(opts: {
  readonly input: StartTaskInput
  readonly settings: Settings
  readonly resolveWorkspace: (id?: string) => WorkspaceDef | undefined
  readonly getTask: (id: string) => TaskRecord | undefined
  readonly isTaskBusy: (id: string) => boolean
  readonly workItems?: WorkItemManager
}) {
  const { input, settings } = opts
  const explicitGeneral = input.workspaceId?.trim() === GENERAL_SPACE_ID
  const wantGeneral = isGeneralSpaceRequested({ workspaceId: input.workspaceId, cwd: input.cwd, workspacesCount: settings.workspaces.length })
  if (input.workspaceId && !explicitGeneral && !opts.resolveWorkspace(input.workspaceId)) {
    const avail = settings.workspaces.map(w => w.id).join(', ')
    throw helperHttpErr(400, `找不到工作区 "${input.workspaceId}"${avail ? `（当前可用：${avail}）` : '（尚未配置任何工作区）'}`)
  }
  const ws = wantGeneral ? undefined : resolveWorkspaceForText(settings.workspaces, { explicitId: input.workspaceId, cwd: input.cwd, title: input.title, prompt: input.prompt })
  const isNamedSpace = ws?.kind === 'space'
  const isGeneralSpace = wantGeneral || isNamedSpace
  const baseWorkDir = wantGeneral ? undefined : (input.cwd ?? ws?.repository)
  if (!wantGeneral && !baseWorkDir) throw helperHttpErr(400, '未指定工作目录且尚未在「设置」中配置工作区')
  const resolvedEditMode: TaskRecord['editMode'] = input.mode === 'readonly' ? 'readonly' : (isGeneralSpace ? 'in-place' : (input.editMode ?? ws?.editMode ?? 'worktree'))
  const reuse = isGeneralSpace ? {} : resolveReusableWorktreeCandidate({ input, ws, workspaces: settings.workspaces, resolvedEditMode, getTask: opts.getTask, isTaskBusy: opts.isTaskBusy, workItems: opts.workItems })
  const effectiveWs = reuse.task ? (opts.resolveWorkspace(reuse.task.workspaceId) ?? ws) : ws
  if (input.mode === 'coding' && effectiveWs) {
    const iso = checkMandateIsolation('local-write', effectiveWs)
    if (iso.kind === 'deny') throw helperHttpErr(403, iso.blockers.join('; '))
  }
  return { wantGeneral, isNamedSpace, isGeneralSpace, ws, baseWorkDir, resolvedEditMode, reuse }
}

export function reconcileStaleTasks(
  taskStore: { list(): TaskRecord[]; upsert(r: TaskRecord): TaskRecord; prune(max: number): number },
  isActive: (id: string) => boolean,
  endedAt: string,
): number {
  let changed = 0
  for (const t of taskStore.list()) {
    if ((t.status !== 'running' && t.status !== 'queued' && t.status !== 'waiting_approval' && t.status !== 'waiting_quota') || isActive(t.id)) continue
    changed += 1
    taskStore.upsert({ ...t, status: 'cancelled', phase: undefined, nextRetryAt: undefined, endedAt, error: t.error ?? '服务重启，原后台任务已中断' })
  }
  taskStore.prune(200)
  return changed
}

export interface StartTaskInput {
  readonly mode: TaskMode; readonly title: string; readonly prompt: string; readonly workspaceId?: string
  readonly spaceKind?: 'workspace' | 'general'
  readonly workItemId?: string; readonly harness?: WorkerHarnessId; readonly provider?: string
  readonly model?: string; readonly effort?: HarnessEffort; readonly profileId?: string
  readonly capabilities?: readonly CapabilityId[]; readonly strictIsolation?: boolean; readonly headless?: boolean
  readonly spendGateApproved?: boolean; readonly workflowRunId?: string; readonly workflowStepId?: string
  readonly cwd?: string
  readonly editMode?: 'worktree' | 'in-place'; readonly verifyCommands?: readonly string[]
  readonly declaredPaths?: readonly string[]; readonly maxTokens?: number; readonly maxTurns?: number
  readonly idleTimeoutMs?: number; readonly parentSessionFile?: string; readonly retryOf?: string
  readonly depth?: number; readonly parentTaskId?: string; readonly delegated?: boolean
  readonly acceptance?: AcceptanceContract
}

export interface TaskRunnerDeps {
  readonly stateDir: string; readonly sessionsDir: string; readonly memoryDir?: string; readonly store: StateStore
  readonly appender: SpineAppender; readonly bus: RuntimeEventBus
  readonly providers: ProviderManager; readonly rulings: RulingManager; readonly getSettings: () => Settings
  readonly getExtraExtensions?: (ctx: { readonly mode: TaskMode; readonly taskId: string; readonly workDir: string; readonly declaredPaths?: readonly string[]; readonly taskPrompt?: string; readonly runDiffReview?: IsolatedDiffReviewer; readonly hasAcceptanceRubric?: boolean }) => readonly InlineExtension[]
  readonly getExtraExtensionPaths?: () => readonly string[]; readonly getExtraSkillPaths?: (ctx?: { readonly workDir: string; readonly mode: TaskMode }) => readonly string[]
  readonly getExtraWorkerTools?: (ctx?: { readonly taskId: string; readonly workspaceId?: string; readonly prompt: string; readonly getSessionId: () => string | undefined; readonly onApprovalWait?: (waiting: boolean) => void }) => readonly ToolDefinition[]
  readonly getRiskOracle?: () => ToolRiskOracle | undefined; readonly getAssetPolicy?: () => AssetPolicyStore | undefined; readonly idleTimeoutMs?: number; readonly now?: () => Date
  readonly getDiffReviewStage?: () => ModuleStage; readonly getPostHocDeposits?: () => readonly PostHocDepositEntry[]
  readonly quotaBackoffBaseMs?: number; readonly quotaBackoffMaxMs?: number
  readonly maxConcurrentCodingPerWorkspace?: number
  readonly slots?: import('./workspace-semaphore.ts').WorkspaceSlotCoordinator
  readonly workItems?: WorkItemManager; readonly acceptanceOps?: BashOperations
}

export async function loadPostHocDepositsFromState(stateDir: string, store: StateStore): Promise<readonly PostHocDepositEntry[]> {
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
      if (kind === 'path_rules' || kind === 'command_check') {
        out.push({ id: m.id, stage: overrides[m.id] ?? (m.stage === 'retired' ? 'disabled' : (m.stage ?? 'shadow')), manifest: m })
      }
    } catch { /* ignore invalid deposit */ }
  }
  return out
}

export function createTaskDiffReviewer(inp: {
  readonly taskId: string; readonly stateDir: string; readonly diffReviewStage: ModuleStage
  readonly bus: RuntimeEventBus; readonly appender?: SpineAppender; readonly getSettings: () => Settings; readonly providers: ProviderManager
  readonly reviewSignal: AbortSignal
}): IsolatedDiffReviewer {
  return async req => {
    const reviewHarness = inp.getSettings().harnesses?.defaults?.diffReview ?? 'pi'
    if (inp.diffReviewStage === 'active' || inp.diffReviewStage === 'enforce') {
      inp.bus.emit('task.phase', { id: inp.taskId, phase: 'diff_review' })
    }
    if (reviewHarness !== 'pi' && !req.acceptanceItems?.length) {
      const res = await runDiffReviewPipeline({
        taskId: inp.taskId, taskPrompt: req.taskPrompt, workDir: req.workDir, stateDir: inp.stateDir, stage: 'active',
        getSettings: inp.getSettings, providers: inp.providers, ...(inp.appender ? { appender: inp.appender } : {}), verifySummary: req.verifySummary, signal: inp.reviewSignal,
        ...(req.baseBranch ? { baseBranch: req.baseBranch } : {}),
      })
      if (res.review) return res.review
      if (res.verdict.kind === 'allow') return { status: 'ok', verdict: 'approve', summary: 'fast tier skipped', findings: [] }
      if (res.verdict.kind === 'deny') return { status: 'ok', verdict: 'request_changes', summary: res.verdict.blockers.join('; '), findings: [] }
      return { status: 'unavailable', detail: res.verdict.detail ?? '复核不可用' }
    }
    const tier = classifyDiffRiskTier({ codeChangedPaths: req.codeChangedPaths, changedCodeLines: req.changedCodeLines })
    if (tier === 'fast' && !req.acceptanceItems?.length) return { status: 'ok', verdict: 'approve', summary: 'fast tier skipped', findings: [] }
    const budget = getStage3ReviewBudget(tier === 'fast' ? 'elevated' : tier)
    const callerContext = req.callerContext ?? await collectCallerContextSlice(req.workDir, req.codeChangedPaths)
    return runIsolatedDiffReview({
      ...req, ...(callerContext ? { callerContext } : {}),
      maxTurns: budget.maxTurns, maxTokens: budget.maxTokens, timeoutMs: budget.timeoutMs, zeroTools: budget.zeroTools,
      stateDir: inp.stateDir, providers: inp.providers, getSettings: inp.getSettings, signal: inp.reviewSignal,
      taskId: inp.taskId, ...(inp.appender ? { appender: inp.appender } : {}),
    })
  }
}

export async function dispatchTaskWorker(inp: {
  readonly deps: TaskRunnerDeps; readonly active: TaskRecord; readonly initial: TaskRecord
  readonly acceptance?: AcceptanceContract; readonly approvalMode: ApprovalMode; readonly verifyCommands: readonly string[]
  readonly signal: AbortSignal; readonly shutdownSignal: AbortSignal; readonly maxTurns: number; readonly maxTokens: number
  readonly idleTimeoutMs?: number; readonly declaredPaths?: readonly string[]; readonly resumePrompt?: string
  readonly resumeExternalSessionId?: string; readonly parentSessionFile?: string
  readonly getTask: (id: string) => TaskRecord | undefined; readonly upsert: (r: TaskRecord) => TaskRecord
  readonly patchRecord: (id: string, p: Partial<TaskRecord>) => TaskRecord | undefined
  readonly finishFailed: (initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string, tokens?: TaskTokenUsage) => TaskRecord
  readonly isClosed: () => boolean; readonly now: () => Date; readonly trackBg: (p: Promise<void>) => void
  readonly onPendingAcceptance: (taskId: string, prompt: string) => void
  readonly setActivePgid: (taskId: string, pgid: number | null) => void
  readonly registerPiSession: (id: string, s: ActivePiSessionHandle) => void; readonly unregisterPiSession: (id: string) => void
  readonly suspendParentSlot?: (opts?: { readonly retainExclusive?: boolean }) => (signal?: AbortSignal) => Promise<void>
  readonly startSubagent?: (input: StartTaskInput) => Promise<TaskRecord>
  readonly waitForSubagent?: (id: string) => Promise<TaskRecord | undefined>
  readonly cancelSubagent?: (id: string) => boolean
}): Promise<TaskRecord> {
  const { deps, active } = inp
  const stages = deps.store.getRaw<Record<string, ModuleStage>>(KV_MODULE_STAGES)
  const diffReviewStage: ModuleStage = deps.getDiffReviewStage?.() ?? stages?.['verify.diff-review'] ?? 'observe'
  const deposits = active.mode === 'coding' ? (deps.getPostHocDeposits ? deps.getPostHocDeposits() : await loadPostHocDepositsFromState(deps.stateDir, deps.store)) : []
  const reviewSignal = AbortSignal.any([inp.signal, inp.shutdownSignal])
  const runDiffReview = createTaskDiffReviewer({
    taskId: active.id, stateDir: deps.stateDir, diffReviewStage,
    bus: deps.bus, appender: deps.appender, getSettings: deps.getSettings, providers: deps.providers, reviewSignal,
  })
  const declaredPaths = inp.declaredPaths?.length ? inp.declaredPaths : inp.initial.declaredPaths
  const hasAcceptanceRubric = Boolean(inp.acceptance?.items.some(i => !i.command && !i.browserCheck))
  const acceptanceGate = inp.acceptance && deps.workItems ? createAcceptanceGate({
    stateDir: deps.stateDir, workItems: deps.workItems, workItemId: active.workItemId!, contract: inp.acceptance,
    task: active, getTask: inp.getTask, patchTask: inp.patchRecord, runDiffReview, runBrowserCheck,
    ...(deps.acceptanceOps ? { ops: deps.acceptanceOps } : {}), signal: inp.signal, now: inp.now,
    onRework: p => inp.onPendingAcceptance(active.id, p),
  }) : undefined
  const common = {
    stateDir: deps.stateDir, sessionsDir: deps.sessionsDir, memoryDir: deps.memoryDir ?? join(deps.stateDir, 'memory'),
    bus: deps.bus, appender: deps.appender, providers: deps.providers, getSettings: deps.getSettings,
    getTask: inp.getTask, upsert: inp.upsert, finishFailed: inp.finishFailed,
    isClosed: inp.isClosed, now: inp.now, signal: inp.signal, shutdownSignal: inp.shutdownSignal,
    ...(acceptanceGate ? { acceptanceGate, hasAcceptanceRubric, protectedPaths: inp.acceptance!.protectedPaths } : {}),
    verifyCommands: inp.verifyCommands, maxTokens: inp.maxTokens, maxTurns: inp.maxTurns, diffReviewStage, deposits, onBackgroundReview: inp.trackBg,
    ...(declaredPaths?.length ? { declaredPaths } : {}),
    ...((inp.idleTimeoutMs ?? deps.idleTimeoutMs) !== undefined ? { idleTimeoutMs: inp.idleTimeoutMs ?? deps.idleTimeoutMs } : {}),
    ...(deps.quotaBackoffBaseMs !== undefined ? { quotaBackoffBaseMs: deps.quotaBackoffBaseMs } : {}),
    ...(deps.quotaBackoffMaxMs !== undefined ? { quotaBackoffMaxMs: deps.quotaBackoffMaxMs } : {}),
  }
  if (active.harness && active.harness !== 'pi') {
    return executeExternalTask({
      ...common, task: active, prompt: inp.resumePrompt ?? active.prompt, setActivePgid: inp.setActivePgid,
      ...(inp.resumeExternalSessionId ? { resumeSessionId: inp.resumeExternalSessionId } : {}),
    })
  }
  return executePiTask({
    ...common, task: active, prompt: active.prompt, approvalMode: inp.approvalMode, rulings: deps.rulings, runDiffReview,
    ...(inp.resumePrompt ? { resumePrompt: inp.resumePrompt } : {}), ...(inp.parentSessionFile ? { parentSessionFile: inp.parentSessionFile } : {}),
    ...(deps.getExtraExtensions ? { getExtraExtensions: deps.getExtraExtensions } : {}),
    ...(deps.getExtraExtensionPaths ? { getExtraExtensionPaths: deps.getExtraExtensionPaths } : {}),
    ...(deps.getExtraSkillPaths ? { getExtraSkillPaths: deps.getExtraSkillPaths } : {}),
    ...(deps.getExtraWorkerTools ? { getExtraWorkerTools: deps.getExtraWorkerTools } : {}),
    ...(deps.getRiskOracle ? { getRiskOracle: deps.getRiskOracle } : {}),
    ...(deps.getAssetPolicy ? { getAssetPolicy: deps.getAssetPolicy } : {}),
    registerPiSession: inp.registerPiSession, unregisterPiSession: inp.unregisterPiSession,
    ...(inp.suspendParentSlot ? { suspendParentSlot: inp.suspendParentSlot } : {}),
    ...(inp.startSubagent ? { startSubagent: inp.startSubagent } : {}),
    ...(inp.waitForSubagent ? { waitForSubagent: inp.waitForSubagent } : {}),
    ...(inp.cancelSubagent ? { cancelSubagent: inp.cancelSubagent } : {}),
  })
}
