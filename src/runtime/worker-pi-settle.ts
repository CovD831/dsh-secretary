/** Pi Worker 结单流水线：4 段 Diff 复核、补丁与变更文件采集、非 Git 通用空间跳过与验收闸门。 */
import { isAbsolute, relative } from 'node:path'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import { evaluateDiffReview } from '../judgement/gates/diff-review.ts'
import type { ModuleStage } from '../modules/types.ts'
import type { Settings } from '../policy.ts'
import type { SpineAppender } from '../spine/types.ts'
import { hasAncestorGitRepo } from '../workspaces/general-space.ts'
import type { AcceptanceGate } from './acceptance-settle.ts'
import { classifyDiffRiskTier, runSettleDiffPipeline, toDiffReviewDelivery, type DiffReviewPipelineResult, type PostHocDepositEntry } from './diff-review-pipeline.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { collectForkPointChangedFiles, collectForkPointDiffSummary } from './git-diff.ts'
import type { IsolatedDiffReviewer } from './isolated-verifier.ts'
import type { InactivityWatchdog } from './process-control.ts'
import type { ProviderManager } from './providers.ts'
import { shouldRunSettleDiffPipeline } from './settings-runtime.ts'
import { appendUsageRecordedEvent, type createDiffReviewTracker, type TaskStreamEmitter } from './worker-exec-shared.ts'
import type { DeliveryCard, TaskPhase, TaskRecord, TaskTokenUsage, VerifyCommandOutcome } from './worker-guard.ts'
import { collectGitDeliveryPatches } from './worktree-delivery.ts'

const TRANSIENT_JUNK_RE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$|(?:^|\/)\.DS_Store$/

export interface PiSettleContext {
  readonly initial: TaskRecord
  readonly stateDir: string
  readonly diffReviewStage: ModuleStage
  readonly deposits?: readonly PostHocDepositEntry[]
  readonly getSettings: () => Settings
  readonly providers: ProviderManager
  readonly verifyResults: VerifyCommandOutcome[]
  readonly signal: AbortSignal
  readonly shutdownSignal: AbortSignal
  readonly isClosed: () => boolean
  readonly now: () => Date
  readonly onBackgroundReview?: (p: Promise<void>) => void
  readonly acceptanceGate?: AcceptanceGate
  readonly appender: SpineAppender
  readonly bus: RuntimeEventBus
  readonly stream: TaskStreamEmitter
  readonly diffTracker: ReturnType<typeof createDiffReviewTracker>
  readonly curTask: () => TaskRecord
  readonly upsert: (rec: TaskRecord) => TaskRecord
  readonly patchTask: (p: Partial<TaskRecord>) => TaskRecord | undefined
  readonly finishFailed: (initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string, tokens?: TaskTokenUsage) => TaskRecord
}

export async function maybeRunPiSettleDiffReview(inp: {
  readonly ctx: PiSettleContext
  readonly session: AgentSession
  readonly watchdog: InactivityWatchdog
  readonly hasDepositReview: boolean
  readonly depositReviewInFlight: number
  readonly reviewBlockers: string[]
  readonly syncUsage: () => void
  readonly setPromptActive: (v: boolean) => void
  readonly clearLastModelError: () => void
  readonly getAbortReason: () => string | undefined
}): Promise<{ readonly aborted: boolean; readonly breakerReason?: string }> {
  const { ctx } = inp
  const isGeneral = ctx.initial.spaceKind === 'general'
  if (isGeneral || ctx.initial.mode !== 'coding') return { aborted: false }
  const isGitBacked = hasAncestorGitRepo(ctx.initial.workDir)
  if (!isGitBacked) {
    if (inp.hasDepositReview || ctx.initial.workspaceId) {
      const reviewHarness = ctx.getSettings().harnesses?.defaults?.diffReview ?? 'pi'
      ctx.diffTracker.setFallback({
        kind: 'unmeasured', cause: 'not-git-repo', detail: '工作区目录缺失 .git 仓库，无法采集 Diff 复核证据',
        tier: 'elevated', harness: reviewHarness, mode: ctx.diffReviewStage, at: ctx.now().toISOString(),
      })
    }
    return { aborted: false }
  }
  const shouldRun = shouldRunSettleDiffPipeline({
    hasDepositReview: inp.hasDepositReview, diffReviewStage: ctx.diffReviewStage,
    hasTrackedReview: Boolean(ctx.diffTracker.latest()), depositReviewInFlight: inp.depositReviewInFlight, settings: ctx.getSettings(),
  })
  if (!shouldRun) return { aborted: false }
  inp.watchdog.pause()
  const diffRes = await runSettleDiffPipeline({
    taskId: ctx.initial.id, taskPrompt: ctx.initial.prompt, workDir: ctx.initial.workDir, stateDir: ctx.stateDir,
    stage: ctx.diffReviewStage, deposits: ctx.deposits, getSettings: ctx.getSettings, providers: ctx.providers,
    verifyResults: ctx.verifyResults, signal: ctx.signal, shutdownSignal: ctx.shutdownSignal,
    onPhase: (p: TaskPhase) => { ctx.patchTask({ phase: p }); ctx.stream.emitPhase(p) },
    onBackgroundReview: ctx.onBackgroundReview, onObserveComplete: ctx.diffTracker.onObserveComplete,
    canRework: !ctx.acceptanceGate, recollectVerify: async () => ctx.verifyResults,
    rework: async p => {
      inp.clearLastModelError(); inp.watchdog.touch(); inp.setPromptActive(true)
      try { await inp.session.prompt(p) } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) } } finally { inp.setPromptActive(false); inp.watchdog.pause() }
      const errReason = inp.getAbortReason()
      return ctx.signal.aborted ? { ok: false, aborted: true } : (errReason ? { ok: false, error: errReason } : { ok: true })
    },
  })
  inp.syncUsage()
  if (!diffRes.aborted && diffRes.lastResult) ctx.diffTracker.recordSync(diffRes.lastResult)
  if (diffRes.aborted) return { aborted: true }
  if (!diffRes.ok) {
    const msg = diffRes.error ?? 'Diff 复核未通过'
    if (ctx.acceptanceGate) inp.reviewBlockers.push(msg)
    else return { aborted: false, breakerReason: msg }
  }
  return { aborted: false }
}

export async function finalizePiTaskDelivery(inp: {
  readonly ctx: PiSettleContext
  readonly t0: number
  readonly endedAt: string
  readonly sessionId: string
  readonly sessionFile?: string
  readonly modelId: string
  readonly assistantText: string
  readonly patches: Array<{ path: string; patch: string }>
  readonly sandboxMode?: string
  readonly totUsage: TaskTokenUsage
  readonly totCost: number
  readonly hasDepositReview: boolean
  readonly depositReviewInFlight: number
  readonly reviewHarness: string
  readonly reviewBlockers: readonly string[]
}): Promise<TaskRecord> {
  const { ctx } = inp, initial = ctx.initial
  const isGeneral = initial.spaceKind === 'general'
  const isGitBacked = !isGeneral && hasAncestorGitRepo(initial.workDir)
  const recordUsage = (outcome: string) => appendUsageRecordedEvent(
    ctx.appender,
    { task: ctx.curTask(), tokens: inp.totUsage, model: inp.modelId, costTotal: inp.totCost, durationMs: Date.now() - inp.t0, sessionRef: `session:${inp.sessionId}`, outcome },
    inp.endedAt,
  )
  const normRel = (p: string) => {
    const s = p.trim().replace(/\\/g, '/')
    return (isAbsolute(s) ? relative(initial.workDir, s).replace(/\\/g, '/') : s).replace(/^\.\//, '')
  }
  const finalPatches = initial.mode === 'coding' && !isGeneral && isGitBacked && inp.patches.length === 0
    ? await collectGitDeliveryPatches(initial.workDir)
    : inp.patches
  const gitChanged = initial.mode === 'coding' && !isGeneral && isGitBacked
    ? await collectForkPointChangedFiles(initial.workDir).catch(() => [] as string[])
    : []
  const changedFiles = initial.mode === 'coding'
    ? [...new Set([...gitChanged, ...finalPatches.map(p => p.path)].map(normRel).filter(p => Boolean(p) && !p.startsWith('..') && !TRANSIENT_JUNK_RE.test(p)))]
    : []
  if (initial.mode === 'coding' && !isGeneral && inp.hasDepositReview) {
    if (ctx.diffTracker.latest()) ctx.diffTracker.flushPendingSync()
    else if (!isGitBacked) {
      ctx.diffTracker.setFallback({ kind: 'unmeasured', cause: 'not-git-repo', detail: '工作区目录缺失 .git 仓库，无法采集 Diff 复核证据', tier: 'elevated', harness: inp.reviewHarness, mode: ctx.diffReviewStage, at: inp.endedAt })
    } else if (inp.depositReviewInFlight > 0) {
      ctx.diffTracker.setFallback({ kind: 'unmeasured', cause: 'observe-async', detail: 'observe 模式后台异步执行 Stage 3 复核中', tier: 'elevated', harness: inp.reviewHarness, mode: ctx.diffReviewStage, at: inp.endedAt })
    } else {
      const sum = await collectForkPointDiffSummary(initial.workDir).catch(() => undefined)
      const fbTier = classifyDiffRiskTier({ codeChangedPaths: sum?.codePaths ?? changedFiles, changedCodeLines: sum?.changedCodeLines ?? 0 })
      if (fbTier === 'fast') ctx.diffTracker.setFallback({ kind: 'allow', tier: 'fast', harness: inp.reviewHarness, mode: ctx.diffReviewStage, at: inp.endedAt })
      else ctx.diffTracker.setFallback({ kind: 'unmeasured', cause: 'no-evidence', detail: ctx.diffReviewStage === 'observe' ? 'observe 模式仅记录 Stage 0/1 确定性指标，跳过 Stage 3 LLM 复核' : `${ctx.diffReviewStage} 模式未生成 Stage 3 Diff 复核证据`, tier: fbTier, harness: inp.reviewHarness, mode: ctx.diffReviewStage, at: inp.endedAt })
    }
  }
  const latestDiffReview = isGeneral ? undefined : ctx.diffTracker.latest()
  let delivery: DeliveryCard = {
    summary: inp.assistantText.trim() || '任务已完成', changedFiles, patches: finalPatches, verifyResults: ctx.verifyResults,
    durationMs: Date.now() - inp.t0, tokens: { input: inp.totUsage.input, output: inp.totUsage.output, total: inp.totUsage.total }, costTotal: inp.totCost,
    ...(inp.sandboxMode ? { sandboxMode: inp.sandboxMode } : {}), ...(latestDiffReview ? { diffReview: latestDiffReview } : {}), sessionId: inp.sessionId,
  }
  const gate = initial.mode === 'coding' && ctx.acceptanceGate ? await ctx.acceptanceGate({ changedFiles, blockers: [...inp.reviewBlockers] }) : undefined
  if (gate) delivery = { ...delivery, acceptanceReport: gate.report }
  if (gate?.kind === 'halt') {
    recordUsage('failed'); ctx.upsert({ ...ctx.curTask(), delivery })
    return ctx.finishFailed(ctx.curTask(), gate.error ?? '验收未通过', inp.sessionId, inp.sessionFile, inp.totUsage)
  }
  if (gate?.kind === 'rework') {
    recordUsage('completed')
    return ctx.upsert({ ...ctx.curTask(), sessionId: inp.sessionId, ...(inp.sessionFile ? { sessionFile: inp.sessionFile } : {}), tokens: inp.totUsage, delivery })
  }
  const done = ctx.upsert({
    ...ctx.curTask(), status: 'completed', phase: undefined, nextRetryAt: undefined,
    sessionId: inp.sessionId, ...(inp.sessionFile ? { sessionFile: inp.sessionFile } : {}), tokens: inp.totUsage, endedAt: inp.endedAt, delivery,
  })
  recordUsage('completed')
  ctx.appender.append({
    id: `task:ended:${initial.id}${initial.reworkCount ? `:r${initial.reworkCount}` : ''}`, at: inp.endedAt, stream: `ticket:${initial.id}`,
    type: 'ticket.ended', source: { kind: 'system', ref: 'task-runner' }, evidence: [{ kind: 'event', ref: `session:${inp.sessionId}` }], taint: 'trusted',
    payload: { ticketId: initial.id, outcome: 'completed', mode: initial.mode, ...(initial.spaceKind ? { spaceKind: initial.spaceKind } : {}), changedFiles, sessionId: inp.sessionId },
  })
  ctx.bus.emit('task.completed', done, inp.endedAt)
  return done
}

export function createTrackedDiffReviewer(inp: {
  readonly runDiffReview: IsolatedDiffReviewer
  readonly hasAcceptanceRubric?: boolean
  readonly hasDepositReview: () => boolean
  readonly isSettled: () => boolean
  readonly isAborted: () => boolean
  readonly onInFlightChange: (delta: number) => void
  readonly reviewHarness: string
  readonly diffReviewStage: ModuleStage
  readonly now: () => Date
  readonly diffTracker: ReturnType<typeof createDiffReviewTracker>
  readonly onBackgroundReview?: (p: Promise<void>) => void
}): IsolatedDiffReviewer {
  return async req => {
    if (inp.hasAcceptanceRubric) return { status: 'ok', verdict: 'approve', summary: 'delegated to acceptanceGate', findings: [] }
    const p = inp.runDiffReview(req)
    if (!inp.hasDepositReview()) return p
    inp.onInFlightChange(1)
    const wrapped = p.then(o => o, err => ({ status: 'unavailable' as const, detail: err instanceof Error ? err.message : String(err) }))
      .then(outcome => {
        inp.onInFlightChange(-1)
        if (inp.isAborted()) return outcome
        const tier = classifyDiffRiskTier({ codeChangedPaths: req.codeChangedPaths, changedCodeLines: req.changedCodeLines, forceElevated: true })
        const verdict = evaluateDiffReview({ workflowRiskTier: 'elevated', codeChangedPaths: req.codeChangedPaths, changedPaths: req.changedPaths, review: outcome })
        const rev = toDiffReviewDelivery({ tier, harness: inp.reviewHarness, verdict, review: outcome } as DiffReviewPipelineResult, inp.diffReviewStage, inp.now().toISOString())
        if (inp.isSettled()) inp.diffTracker.onObserveDelivery(rev)
        else inp.diffTracker.setPendingSync(rev)
        return outcome
      })
    inp.onBackgroundReview?.(wrapped.then(() => undefined))
    return wrapped
  }
}

export type { IsolatedDiffReviewer }
