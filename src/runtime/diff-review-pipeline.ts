/** 统一 4 段 Diff 复核管线：Stage 0 零 Token 采集 → Stage 1 确定性分级/规则/1-Hop 上下文 → Stage 2 模式分流 → Stage 3 跨 Harness 省 Token 复核。 */
import { join } from 'node:path'
import { assembleCapsule, sliceWorkspaceContext } from '../context/slicer.ts'
import { compileDeclarativeEntry, evaluateCompiledEntry } from '../judgement/declarative.ts'
import { evaluateDiffReview, filterGroundedDiffFindings, type DiffReviewOutcome } from '../judgement/gates/diff-review.ts'
import type { DepositManifest, Verdict } from '../judgement/types.ts'
import type { ModuleStage } from '../modules/types.ts'
import type { Settings } from '../policy.ts'
import { runExternalWorker } from './cli-adapters/registry.ts'
import type { ExternalHarnessId, WorkerHarnessId } from './cli-adapters/types.ts'
import { collectForkPointDiffSummary, type ForkPointDiffSummary } from './git-diff.ts'
import { parseDiffReviewOutcome, runIsolatedDiffReview, type IsolatedDiffReviewInput } from './isolated-verifier.ts'
import { appendCustomReviewRules, applyReviewSettingsToStage2 } from './settings-runtime.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { ProviderManager } from './providers.ts'
import type { DiffReviewDelivery, VerifyCommandOutcome } from './worker-guard.ts'

export type DiffPipelineRiskTier = 'fast' | 'elevated' | 'high_risk'
export interface Stage0DiffResult {
  readonly summary: ForkPointDiffSummary
  readonly realCodeFiles: readonly string[]
  readonly realCodeLines: number
  readonly diffBytes: number
  readonly diffTruncated: boolean
}
export interface ClassifyDiffRiskInput {
  readonly codeChangedPaths: readonly string[]
  readonly changedCodeLines: number
  readonly diffTruncated?: boolean
  readonly diffBytes?: number
  readonly forceElevated?: boolean
}
export interface PostHocDepositEntry { readonly id: string; readonly stage: ModuleStage; readonly manifest: DepositManifest }
export interface PostHocCommandRecord { readonly command: string; readonly exitCode: number | null; readonly timedOut?: boolean; readonly aborted?: boolean }
export interface PostHocDepositInput { readonly deposits: readonly PostHocDepositEntry[]; readonly changedFiles?: readonly string[] | null; readonly commands?: readonly PostHocCommandRecord[] | null }
export interface PostHocDepositResult { readonly verdict: Verdict; readonly findings: readonly { readonly id: string; readonly stage: ModuleStage; readonly verdict: Verdict }[]; readonly blocking: boolean }
export interface Stage2DispatchDecision { readonly shouldRun: boolean; readonly execution: 'skip' | 'async_observe' | 'sync_enforce'; readonly blocking: boolean; readonly reason: string }
export interface Stage3ReviewBudget { readonly maxTurns: number; readonly maxTokens: number; readonly timeoutMs: number; readonly zeroTools: boolean }
export interface ExternalDiffReviewExecInput { readonly harness: ExternalHarnessId; readonly workDir: string; readonly prompt: string; readonly systemPrompt: string; readonly budget: Stage3ReviewBudget; readonly signal?: AbortSignal }
export interface ExternalDiffReviewExecOutput { readonly exitCode: number; readonly output: string; readonly error?: string; readonly timedOut?: boolean }
export type ExternalDiffReviewExecutor = (input: ExternalDiffReviewExecInput) => Promise<ExternalDiffReviewExecOutput>
export type PiDiffReviewExecutor = (input: IsolatedDiffReviewInput) => Promise<DiffReviewOutcome>

export type DiffReviewVerdict = Verdict | { readonly kind: 'unmeasured'; readonly cause: 'observe-async'; readonly detail: string }
export interface DiffReviewPipelineInput {
  readonly taskId?: string; readonly taskPrompt: string; readonly workDir: string; readonly stateDir: string; readonly stage: ModuleStage
  readonly getSettings: () => Settings; readonly providers?: ProviderManager; readonly appender?: SpineAppender; readonly baseBranch?: string; readonly cacheKey?: string
  readonly verifyCommands?: readonly PostHocCommandRecord[] | null; readonly verifySummary?: string
  readonly deposits?: readonly PostHocDepositEntry[]; readonly rejectedRounds?: number; readonly signal?: AbortSignal
  readonly onPhase?: (phase: 'diff_review') => void; readonly onObserveComplete?: (result: DiffReviewPipelineResult) => void | Promise<void>
  readonly runPiReview?: PiDiffReviewExecutor; readonly runExternalReview?: ExternalDiffReviewExecutor; readonly stage0?: Stage0DiffResult
}
export interface DiffReviewPipelineResult {
  readonly tier: DiffPipelineRiskTier; readonly stage0: Stage0DiffResult; readonly dispatch: Stage2DispatchDecision
  readonly depositResult?: PostHocDepositResult; readonly callerContext: string; readonly harness: WorkerHarnessId
  readonly review?: DiffReviewOutcome; readonly verdict: DiffReviewVerdict; readonly blocking: boolean; readonly backgroundReview?: Promise<void>
}

const MAX_SUMMARY_DIFF_BYTES = 16_000, MAX_CALLER_CONTEXT_BYTES = 4_096
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:spec|test)\.[a-z0-9]+$/i
const DOC_FILE_RE = /(?:^|\/)docs\/|\.(?:md|mdx|txt|rst)$/i
const LOCK_FILE_RE = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/i
const JUNK_FILE_RE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$|(?:^|\/)\.DS_Store$/
const HIGH_RISK_PATH_RE = /(?:^|\/)(?:sandbox|worker-guard|policy|auth|permission|permissions|rbac|acl|security|payment|billing|checkout|stripe|migration|migrations|migrate|guard|guards|rulings|deposit-runtime|http-server)(?:[./_-]|$)/i
const DIFF_TRUNCATED_MARKER = '…(Diff 已截断)'

const normRel = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^\.\//, '')
export const isRealCodeFile = (filePath: string): boolean => {
  const p = normRel(filePath)
  return Boolean(p) && !TEST_FILE_RE.test(p) && !DOC_FILE_RE.test(p) && !LOCK_FILE_RE.test(p) && !JUNK_FILE_RE.test(p)
}
export const filterRealCodeFiles = (paths: readonly string[]): string[] => [...new Set(paths.map(normRel).filter(isRealCodeFile))]

/** 仅统计真实代码增删行（排除 +++/---/@@ diff 头、测试、文档与锁文件）。 */
export function countRealCodeLines(patch: string, changedFiles?: readonly string[]): number {
  if (!patch) return 0
  if (changedFiles && changedFiles.length > 0 && filterRealCodeFiles(changedFiles).length === 0) return 0
  let currentFile: string | undefined, count = 0
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) { currentFile = /^diff --git a\/.+ b\/(.+)$/.exec(line)?.[1]; currentFile = currentFile ? normRel(currentFile) : undefined; continue }
    if (line.startsWith('+++ ')) { const t = line.slice(4).trim(); if (t !== '/dev/null') currentFile = normRel(t.replace(/^b\//, '')); continue }
    if (line.startsWith('--- ')) { const s = line.slice(4).trim(); if (s !== '/dev/null' && !currentFile) currentFile = normRel(s.replace(/^a\//, '')); continue }
    if (line.startsWith('@@') || line.startsWith('\\')) continue
    if (currentFile !== undefined && !isRealCodeFile(currentFile)) continue
    if (line.startsWith('+') || line.startsWith('-')) count += 1
  }
  return count
}

export async function collectStage0Diff(
  workDir: string,
  opts: { readonly baseBranch?: string; readonly cacheKey?: string; readonly maxDiffBytes?: number } = {},
): Promise<Stage0DiffResult> {
  const maxDiffBytes = opts.maxDiffBytes ?? MAX_SUMMARY_DIFF_BYTES
  const summary = await collectForkPointDiffSummary(workDir, {
    ...(opts.baseBranch ? { baseBranch: opts.baseBranch } : {}),
    ...(opts.cacheKey ? { cacheKey: opts.cacheKey } : {}),
    maxDiffBytes,
  })
  const realCodeFiles = filterRealCodeFiles(summary.changedFiles)
  const realCodeLines = countRealCodeLines(summary.diffText, summary.changedFiles)
  const diffBytes = Buffer.byteLength(summary.diffText, 'utf8')
  const diffTruncated = summary.diffText.includes(DIFF_TRUNCATED_MARKER) || diffBytes > maxDiffBytes
  return { summary, realCodeFiles, realCodeLines, diffBytes, diffTruncated }
}

/** Stage 1 统一三档风险分级（供 Pi 与外部 CLI 复用）。 */
export function classifyDiffRiskTier(input: ClassifyDiffRiskInput): DiffPipelineRiskTier {
  const realCodePaths = filterRealCodeFiles(input.codeChangedPaths)
  if (realCodePaths.length === 0) return 'fast'
  if (realCodePaths.some(p => HIGH_RISK_PATH_RE.test(p)) || input.diffTruncated === true || (input.diffBytes !== undefined && input.diffBytes > MAX_SUMMARY_DIFF_BYTES)) {
    return 'high_risk'
  }
  if (input.forceElevated) return 'elevated'
  return realCodePaths.length === 1 && input.changedCodeLines < 50 ? 'fast' : 'elevated'
}

/** 事后确定性 Deposit 执行器（path_rules / command_check），严格保持三态诚实。 */
export async function runPostHocDeterministicDeposits(input: PostHocDepositInput): Promise<PostHocDepositResult> {
  const findings: Array<{ id: string; stage: ModuleStage; verdict: Verdict }> = []
  for (const dep of input.deposits) {
    if (dep.stage === 'disabled' || dep.stage === 'shadow') continue
    const rule = dep.manifest.rule
    if (!rule || (rule.kind !== 'path_rules' && rule.kind !== 'command_check')) continue
    let verdict: Verdict
    try {
      const compiled = compileDeclarativeEntry(dep.manifest)
      const field = rule.inputField ?? (rule.kind === 'path_rules' ? 'changedPaths' : 'commands')
      const val = rule.kind === 'path_rules' ? input.changedFiles : input.commands
      verdict = await evaluateCompiledEntry(compiled, val === undefined || val === null ? {} : { [field]: val })
    } catch (err) {
      verdict = { kind: 'unmeasured', cause: 'parse-failed', detail: err instanceof Error ? err.message : String(err) }
    }
    findings.push({ id: dep.id, stage: dep.stage, verdict })
  }
  const active = findings.filter(f => f.stage === 'active' || f.stage === 'enforce')
  const blockers = active.flatMap(f => (f.verdict.kind === 'deny' ? f.verdict.blockers : []))
  if (blockers.length > 0) return { verdict: { kind: 'deny', blockers: blockers as [string, ...string[]] }, findings, blocking: true }
  const firstUnmeasured = active.find(f => f.verdict.kind === 'unmeasured')
  if (firstUnmeasured && firstUnmeasured.verdict.kind === 'unmeasured') return { verdict: firstUnmeasured.verdict, findings, blocking: false }
  return { verdict: { kind: 'allow', produced: { checkedDeposits: active.length } }, findings, blocking: false }
}

/** 为 elevated/high_risk 变更附带 ≤4KB 的 1-hop 调用方上下文；无匹配或异常时优雅降级为空串。 */
export async function collectCallerContextSlice(workDir: string, entryFiles: readonly string[], maxBytes = MAX_CALLER_CONTEXT_BYTES): Promise<string> {
  if (!workDir || entryFiles.length === 0 || maxBytes <= 0) return ''
  try {
    const slice = await sliceWorkspaceContext({ workspaceRoot: workDir, entryFiles: [...entryFiles] })
    return assembleCapsule({ ...slice, targetContents: [] }, maxBytes).text.trim()
  } catch { return '' }
}

export function resolveDiffReviewStageStrategy(stage: ModuleStage, tier: DiffPipelineRiskTier): Stage2DispatchDecision {
  if (stage === 'disabled' || stage === 'shadow') return { shouldRun: false, execution: 'skip', blocking: false, reason: 'stage-inactive' }
  if (tier === 'fast') return { shouldRun: false, execution: 'skip', blocking: false, reason: 'fast-tier' }
  if (stage === 'observe') return { shouldRun: false, execution: 'skip', blocking: false, reason: 'observe-deterministic-only' }
  return { shouldRun: true, execution: 'sync_enforce', blocking: true, reason: 'blocking-enforce' }
}

export function getStage3ReviewBudget(tier: Exclude<DiffPipelineRiskTier, 'fast'>): Stage3ReviewBudget {
  return tier === 'high_risk'
    ? { maxTurns: 3, maxTokens: 40_000, timeoutMs: 60_000, zeroTools: false }
    : { maxTurns: 1, maxTokens: 20_000, timeoutMs: 30_000, zeroTools: true }
}

function buildStage3Prompt(input: DiffReviewPipelineInput, stage0: Stage0DiffResult, callerContext: string, budget: Stage3ReviewBudget): string {
  const modeHint = budget.zeroTools ? '单轮 0 工具快速复核：禁止调用任何工具，仅基于以下信息直接输出严格 JSON。' : '高风险升级复核：最多 3 轮只读查证关键入口调用链，最终只输出严格 JSON。'
  return [
    modeHint,
    `## 原始任务诉求\n${input.taskPrompt}`,
    `## 改动清单\n真实代码文件 (${stage0.realCodeFiles.length} 个，约 ${stage0.realCodeLines} 行): ${stage0.realCodeFiles.join(', ') || '(无)'}\n全部改动 (${stage0.summary.changedFiles.length} 个): ${stage0.summary.changedFiles.join(', ') || '(无)'}`,
    ...(input.verifySummary?.trim() ? [`## 确定性验证摘要\n${input.verifySummary.trim().slice(0, 2000)}`] : []),
    ...(callerContext ? [`## 1-Hop 调用方上下文 (≤4KB)\n${callerContext}`] : []),
    `## git diff\n\`\`\`diff\n${stage0.summary.diffText || '(空)'}\n\`\`\``,
    '输出严格 JSON：{"verdict":"approve"|"request_changes","summary":"...","findings":[{"severity":"critical|high|medium|low","file":"...","line":1,"issue":"...","evidence":"..."}]}',
  ].join('\n\n')
}

async function runDefaultExternalReview(input: ExternalDiffReviewExecInput, settings: Settings, stateDir: string, providers?: ProviderManager): Promise<ExternalDiffReviewExecOutput> {
  const override = settings.harnesses?.overrides?.[input.harness]
  const gwToken = override?.providerId && providers?.gateway.isRunning() ? providers.gateway.issueToken({ taskId: 'diff-review' }) : undefined
  try {
    const env = override?.providerId ? providers?.resolveExternalCliEnv(override.providerId, input.harness, { ...(gwToken ? { token: gwToken } : {}), taskId: 'diff-review' }) : undefined
    const res = await runExternalWorker({
      harness: input.harness, taskId: `diff-review-${Date.now()}`, mode: 'readonly', workDir: input.workDir, prompt: `${input.systemPrompt}\n\n${input.prompt}`,
      tempDir: join(stateDir, 'diff-review-tmp'), timeoutMs: input.budget.timeoutMs, ...(env ? { env } : {}), ...(override ? { config: override } : {}), ...(input.signal ? { signal: input.signal } : {}),
    })
    return { exitCode: res.exitCode, output: res.summary, ...(res.error ? { error: res.error } : {}), ...(res.error?.includes('超时') ? { timedOut: true } : {}) }
  } finally { if (gwToken) providers?.gateway.revokeToken(gwToken) }
}

async function executeStage3Review(
  input: DiffReviewPipelineInput, tier: Exclude<DiffPipelineRiskTier, 'fast'>, stage0: Stage0DiffResult, callerContext: string, harness: WorkerHarnessId,
): Promise<DiffReviewOutcome> {
  const budget = getStage3ReviewBudget(tier)
  if (harness === 'pi') {
    if (!input.providers) return { status: 'unavailable', detail: '未提供 Pi 模型管理器，无法执行独立复核' }
    return (input.runPiReview ?? runIsolatedDiffReview)({
      taskPrompt: input.taskPrompt, workDir: input.workDir, stateDir: input.stateDir, providers: input.providers, getSettings: input.getSettings,
      codeChangedPaths: stage0.realCodeFiles, changedPaths: stage0.summary.changedFiles, changedCodeLines: stage0.realCodeLines,
      ...(input.verifySummary ? { verifySummary: input.verifySummary } : {}), ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      ...(callerContext ? { callerContext } : {}), ...(input.signal ? { signal: input.signal } : {}), ...(input.appender ? { appender: input.appender } : {}), ...(input.taskId ? { taskId: input.taskId } : {}),
      maxTurns: budget.maxTurns, maxTokens: budget.maxTokens, timeoutMs: budget.timeoutMs, zeroTools: budget.zeroTools,
    })
  }
  const settings = input.getSettings(), systemPrompt = appendCustomReviewRules('你是冷酷独立的对抗代码审阅者，只读核查改动并严格输出 JSON 裁决。', settings)
  const prompt = buildStage3Prompt(input, stage0, callerContext, budget)
  const extExec = input.runExternalReview ?? (req => runDefaultExternalReview(req, settings, input.stateDir, input.providers))
  try {
    const res = await extExec({ harness, workDir: input.workDir, prompt, systemPrompt, budget, ...(input.signal ? { signal: input.signal } : {}) })
    if (res.timedOut) return { status: 'timeout', detail: `${harness} 独立 diff 复核超时` }
    if (res.exitCode !== 0 || res.error) return { status: 'unavailable', detail: res.error || `${harness} 复核退出码 ${res.exitCode}` }
    return parseDiffReviewOutcome(res.output, harness)
  } catch (err) { return { status: 'unavailable', detail: err instanceof Error ? err.message : String(err) } }
}

/** 将每个 blocker 的 evidence 带入返工提示，供 Worker 精准定位修复（仅保留已接地真实文件锚点）。 */
export function formatReviewReworkPrompt(result: Pick<DiffReviewPipelineResult, 'verdict' | 'review'> & { readonly stage0?: Stage0DiffResult }): string {
  if (result.verdict.kind !== 'deny') return ''
  const lines = ['独立 Diff 复核未通过，请逐项修复以下阻断问题并重新验证：']
  if (result.review?.status === 'ok' && result.stage0) {
    const allowedPaths = [...new Set([...result.stage0.realCodeFiles, ...result.stage0.summary.changedFiles])]
    const { groundedBlockers } = filterGroundedDiffFindings(result.review.findings, allowedPaths, 'critical,high')
    if (groundedBlockers.length > 0) {
      for (const f of groundedBlockers) lines.push(`- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''}：${f.issue}｜evidence: ${f.evidence}`)
      return lines.join('\n')
    }
  }
  for (const b of result.verdict.blockers) lines.push(`- ${b}`)
  return lines.join('\n')
}

/** 执行统一 4 段 Diff 复核管线。 */
export async function runDiffReviewPipeline(input: DiffReviewPipelineInput): Promise<DiffReviewPipelineResult> {
  const harness: WorkerHarnessId = input.getSettings().harnesses?.defaults?.diffReview ?? 'pi'
  const stage0 = input.stage0 ?? await collectStage0Diff(input.workDir, { ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}), ...(input.cacheKey ? { cacheKey: input.cacheKey } : {}) })
  const diffMissing = stage0.summary.forkPoint === null
  const tier = classifyDiffRiskTier({ codeChangedPaths: stage0.realCodeFiles, changedCodeLines: stage0.realCodeLines, diffTruncated: stage0.diffTruncated, diffBytes: stage0.diffBytes })
  const depositResult = input.deposits?.length
    ? await runPostHocDeterministicDeposits({ deposits: input.deposits, changedFiles: diffMissing ? null : stage0.summary.changedFiles, commands: input.verifyCommands })
    : undefined
  if (depositResult?.blocking && depositResult.verdict.kind === 'deny') {
    return { tier, stage0, dispatch: { shouldRun: false, execution: 'skip', blocking: true, reason: 'deterministic-deposit-deny' }, depositResult, callerContext: '', harness, verdict: depositResult.verdict, blocking: true }
  }
  if (diffMissing) {
    const verdict: Verdict = depositResult?.verdict.kind === 'unmeasured' ? depositResult.verdict : { kind: 'unmeasured', cause: 'no-evidence', detail: '无法采集 git fork-point diff，禁止洗白为 allow' }
    return { tier, stage0, dispatch: { shouldRun: false, execution: 'skip', blocking: false, reason: 'diff-unavailable' }, ...(depositResult ? { depositResult } : {}), callerContext: '', harness, verdict, blocking: false }
  }
  const dispatch = applyReviewSettingsToStage2(resolveDiffReviewStageStrategy(input.stage, tier), input.getSettings(), tier, stage0.realCodeFiles.length > 0, input.stage)
  if (!dispatch.shouldRun) {
    const verdict: DiffReviewVerdict = depositResult?.verdict.kind === 'unmeasured' ? depositResult.verdict
      : tier === 'fast' ? evaluateDiffReview({ workflowRiskTier: 'fast', codeChangedPaths: stage0.realCodeFiles, changedPaths: stage0.summary.changedFiles })
        : { kind: 'unmeasured', cause: 'no-evidence', detail: dispatch.reason === 'review-disabled-by-settings' ? '用户设置已关闭 Diff 复核（仅保留确定性 Deposit 结论）' : 'observe 模式仅记录 Stage 0/1 确定性指标，跳过 Stage 3 LLM 复核' }
    return { tier, stage0, dispatch, ...(depositResult ? { depositResult } : {}), callerContext: '', harness, verdict, blocking: false }
  }
  const callerContext = await collectCallerContextSlice(input.workDir, stage0.realCodeFiles)
  const reviewTier: Exclude<DiffPipelineRiskTier, 'fast'> = tier === 'fast' ? 'elevated' : tier
  const finish = (review: DiffReviewOutcome): DiffReviewPipelineResult => {
    const rawVerdict = evaluateDiffReview({ workflowRiskTier: 'elevated', codeChangedPaths: stage0.realCodeFiles, changedPaths: stage0.summary.changedFiles, review, ...(input.rejectedRounds !== undefined ? { rejectedRounds: input.rejectedRounds } : {}) })
    const verdict = rawVerdict.kind !== 'deny' && depositResult?.verdict.kind === 'unmeasured' ? depositResult.verdict : rawVerdict
    return { tier, stage0, dispatch, ...(depositResult ? { depositResult } : {}), callerContext, harness, review, verdict, blocking: dispatch.blocking && verdict.kind === 'deny' }
  }
  if (dispatch.execution === 'async_observe') {
    const runBg = async () => {
      let review: DiffReviewOutcome
      try { review = await executeStage3Review(input, reviewTier, stage0, callerContext, harness) }
      catch (err) { review = { status: 'unavailable', detail: err instanceof Error ? err.message : String(err) } }
      await input.onObserveComplete?.(finish(review))
    }
    const backgroundReview = runBg()
    const verdict: DiffReviewVerdict = { kind: 'unmeasured', cause: 'observe-async', detail: 'observe 模式后台异步执行 Stage 3 复核中' }
    return { tier, stage0, dispatch, ...(depositResult ? { depositResult } : {}), callerContext, harness, verdict, blocking: false, backgroundReview }
  }
  input.onPhase?.('diff_review')
  return finish(await executeStage3Review(input, reviewTier, stage0, callerContext, harness))
}

export function toDiffReviewDelivery(res: DiffReviewPipelineResult, mode: string, at: string): DiffReviewDelivery {
  const { verdict, tier, harness } = res
  if (verdict.kind === 'unmeasured') return { kind: 'unmeasured', cause: verdict.cause, detail: verdict.detail, tier, harness, mode, at }
  if (verdict.kind === 'deny') return { kind: 'deny', detail: verdict.blockers.join('; '), tier, harness, mode, at }
  const detail = res.review?.status === 'ok' ? res.review.summary : undefined
  return { kind: 'allow', ...(detail ? { detail } : {}), tier, harness, mode, at }
}

export async function runSettleDiffPipeline(inp: {
  readonly taskId: string; readonly taskPrompt: string; readonly workDir: string; readonly stateDir: string
  readonly stage: ModuleStage; readonly deposits?: readonly PostHocDepositEntry[]
  readonly getSettings: () => Settings; readonly providers?: ProviderManager; readonly verifyResults: readonly VerifyCommandOutcome[]
  readonly signal: AbortSignal; readonly shutdownSignal: AbortSignal; readonly onPhase: (phase: 'diff_review') => void
  readonly onBackgroundReview?: (p: Promise<void>) => void; readonly onObserveComplete?: (res: DiffReviewPipelineResult) => void | Promise<void>
  readonly runPiReview?: PiDiffReviewExecutor; readonly runExternalReview?: ExternalDiffReviewExecutor
  readonly canRework: boolean; readonly rework: (prompt: string) => Promise<{ readonly ok: boolean; readonly aborted?: boolean; readonly error?: string }>
  readonly recollectVerify: () => Promise<readonly VerifyCommandOutcome[]>
}): Promise<{ readonly ok: boolean; readonly aborted?: boolean; readonly error?: string; readonly lastResult?: DiffReviewPipelineResult }> {
  let rejectedRounds = 0, verifyResults = inp.verifyResults
  while (true) {
    const verifySummary = verifyResults.map(r => `$ ${r.command} => exit ${r.exitCode}`).join('\n')
    const pipeSignal = inp.stage === 'observe' ? AbortSignal.any([inp.signal, inp.shutdownSignal]) : inp.signal
    const res = await runDiffReviewPipeline({
      taskId: inp.taskId, taskPrompt: inp.taskPrompt, workDir: inp.workDir, stateDir: inp.stateDir, stage: inp.stage,
      deposits: inp.deposits, getSettings: inp.getSettings, providers: inp.providers,
      verifyCommands: verifyResults.map(v => ({ command: v.command, exitCode: v.exitCode })), verifySummary, rejectedRounds, signal: pipeSignal, onPhase: inp.onPhase,
      ...(inp.onObserveComplete ? { onObserveComplete: inp.onObserveComplete } : {}),
      ...(inp.runPiReview ? { runPiReview: inp.runPiReview } : {}), ...(inp.runExternalReview ? { runExternalReview: inp.runExternalReview } : {}),
    })
    if (res.backgroundReview) inp.onBackgroundReview?.(res.backgroundReview)
    if (!res.blocking || res.verdict.kind !== 'deny') return { ok: true, lastResult: res }
    if (!inp.canRework || rejectedRounds >= 2) return { ok: false, error: res.verdict.blockers.join('\n'), lastResult: res }
    rejectedRounds += 1
    const rw = await inp.rework(formatReviewReworkPrompt(res))
    if (rw.aborted) return { ok: false, aborted: true, lastResult: res }
    if (!rw.ok) return { ok: false, error: rw.error ?? res.verdict.blockers.join('\n'), lastResult: res }
    verifyResults = await inp.recollectVerify()
  }
}
