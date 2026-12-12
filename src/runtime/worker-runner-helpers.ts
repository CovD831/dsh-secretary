/** TaskRunner 契约类型、事后 Deposit 加载与统一异构 Diff 复核器构造。 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { BashOperations, InlineExtension, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { loadDepositPackage } from '../judgement/deposit.ts'
import type { ModuleStage } from '../modules/types.ts'
import type { CapabilityId, Settings } from '../policy.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import type { HarnessEffort, WorkerHarnessId } from './cli-adapters/types.ts'
import { classifyDiffRiskTier, collectCallerContextSlice, getStage3ReviewBudget, runDiffReviewPipeline, type PostHocDepositEntry } from './diff-review-pipeline.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { runIsolatedDiffReview, type IsolatedDiffReviewer } from './isolated-verifier.ts'
import type { ProviderManager } from './providers.ts'
import type { RulingManager } from './rulings.ts'
import type { TaskMode, ToolRiskOracle } from './worker-types.ts'
import type { WorkItemManager } from './work-items.ts'
import type { AcceptanceContract } from './work-item-acceptance.ts'

export const KV_MODULE_STAGES = 'v3-module-stages'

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
  readonly acceptance?: AcceptanceContract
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
  readonly bus: RuntimeEventBus; readonly getSettings: () => Settings; readonly providers: ProviderManager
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
        getSettings: inp.getSettings, providers: inp.providers, verifySummary: req.verifySummary, signal: inp.reviewSignal,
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
    return runIsolatedDiffReview({
      ...req, ...(callerContext ? { callerContext } : {}),
      maxTurns: budget.maxTurns, maxTokens: budget.maxTokens, timeoutMs: budget.timeoutMs, zeroTools: budget.zeroTools,
      stateDir: inp.stateDir, providers: inp.providers, getSettings: inp.getSettings, signal: inp.reviewSignal,
    })
  }
}
