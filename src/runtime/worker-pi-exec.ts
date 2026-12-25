/** Pi Worker 执行内核：立即建会话文件、Budgeted Read、35K/70K 观测遮罩、胶囊注入、限流退避续跑、4 段 Diff 复核与实时节流 SSE。 */
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { createAgentSession, createBashToolDefinition, DefaultResourceLoader, SessionManager, SettingsManager, type InlineExtension, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { evaluateDiffReview } from '../judgement/gates/diff-review.ts'
import type { ModuleStage } from '../modules/types.ts'
import type { ApprovalMode, Settings } from '../policy.ts'
import type { SpineAppender } from '../spine/types.ts'
import { redactValue } from '../spine/redact.ts'
import { createTraceRecorderExtension } from '../trace/recorder.ts'
import { buildCapabilityPrompt, resolveCapabilitySandboxOpts } from './capabilities.ts'
import { classifyDiffRiskTier, runSettleDiffPipeline, toDiffReviewDelivery, type DiffReviewPipelineResult, type PostHocDepositEntry } from './diff-review-pipeline.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { collectForkPointChangedFiles, collectForkPointDiffSummary } from './git-diff.ts'
import { createGitReadonlyToolDefinition } from './git-readonly-tool.ts'
import type { AcceptanceGate } from './acceptance-settle.ts'
import type { IsolatedDiffReviewer } from './isolated-verifier.ts'
import { isQuotaRateLimitError } from './long-run-control.ts'
import { resolveSessionMcpWiring, shutdownSessionExtensions } from './mcp-registry.ts'
import { createInactivityWatchdog, DEFAULT_IDLE_TIMEOUT_MS, type InactivityWatchdog } from './process-control.ts'
import { isRoleFallbackError } from './provider-role-resolver.ts'
import type { ProviderManager } from './providers.ts'
import type { RulingManager } from './rulings.ts'
import { createBudgetedReadToolDefinition, createSandboxedBashOperations } from './sandbox.ts'
import { buildPiSessionSettings, formatPersonalizationPrompt, shouldRunSettleDiffPipeline } from './settings-runtime.ts'
import { buildWorkerSubagentTool, DEFAULT_MAX_SUBAGENT_DEPTH } from './subagent-delegation.ts'
import type { StartTaskInput } from './worker-runner-helpers.ts'
import { createBudgetedSearchToolDefinitions, createContextMaskExtension, filterSkillPathsForMode, resolveAdaptiveThinkingLevel } from './worker-context.ts'
import { appendTicketEvent, appendUsageRecordedEvent, awaitQuotaBackoff, createDiffReviewTracker, createTaskStreamEmitter, injectCodingCapsule, parseRetryAfterMs } from './worker-exec-shared.ts'
import { buildCodingEnvPrompt, computeBillableTaskTokens, createWorkerGuardExtension, TRANSIENT_STREAM_ERR_RE, type DeliveryCard, type TaskMode, type TaskRecord, type TaskTokenUsage, type ToolRiskOracle, type VerifyCommandOutcome } from './worker-guard.ts'
import { READONLY_SPEED_PROMPT } from './worker-runner-helpers.ts'
import { collectGitDeliveryPatches } from './worktree-delivery.ts'

export { appendUsageRecordedEvent, awaitQuotaBackoff, createDiffReviewTracker, createTaskStreamEmitter, injectCodingCapsule, parseRetryAfterMs, type TaskStreamEmitter } from './worker-exec-shared.ts'

const MAX_CONSECUTIVE_TOOL_ERRORS = 5, MAX_QUOTA_RETRIES = 3
const TRANSIENT_JUNK_RE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$|(?:^|\/)\.DS_Store$/

export interface ActivePiSessionHandle { readonly steer: (m: string) => Promise<void>; readonly followUp: (m: string) => Promise<void>; readonly isStreaming: () => boolean }

export interface ExecutePiTaskContext {
  readonly task: TaskRecord; readonly prompt: string; readonly resumePrompt?: string; readonly parentSessionFile?: string; readonly declaredPaths?: readonly string[]
  readonly approvalMode: ApprovalMode; readonly verifyCommands: readonly string[]; readonly signal: AbortSignal; readonly shutdownSignal: AbortSignal
  readonly maxTurns: number; readonly maxTokens: number; readonly idleTimeoutMs?: number; readonly quotaBackoffBaseMs?: number; readonly quotaBackoffMaxMs?: number
  readonly stateDir: string; readonly sessionsDir: string; readonly memoryDir: string; readonly bus: RuntimeEventBus; readonly appender: SpineAppender
  readonly providers: ProviderManager; readonly rulings: RulingManager; readonly getSettings: () => Settings; readonly getTask: (id: string) => TaskRecord | undefined
  readonly upsert: (rec: TaskRecord) => TaskRecord; readonly finishFailed: (initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string, tokens?: TaskTokenUsage) => TaskRecord
  readonly isClosed: () => boolean; readonly now: () => Date; readonly diffReviewStage: ModuleStage; readonly deposits?: readonly PostHocDepositEntry[]
  readonly onBackgroundReview?: (p: Promise<void>) => void; readonly runDiffReview: IsolatedDiffReviewer
  readonly acceptanceGate?: AcceptanceGate; readonly hasAcceptanceRubric?: boolean; readonly protectedPaths?: readonly string[]
  readonly getExtraExtensions?: (ctx: { readonly mode: TaskMode; readonly taskId: string; readonly workDir: string; readonly declaredPaths?: readonly string[]; readonly taskPrompt?: string; readonly runDiffReview?: IsolatedDiffReviewer; readonly hasAcceptanceRubric?: boolean }) => readonly InlineExtension[]
  readonly getExtraExtensionPaths?: () => readonly string[]; readonly getExtraSkillPaths?: (ctx?: { readonly workDir: string; readonly mode: TaskMode }) => readonly string[]; readonly getRiskOracle?: () => ToolRiskOracle | undefined
  readonly getExtraWorkerTools?: (ctx?: { readonly taskId: string; readonly workspaceId?: string; readonly prompt: string; readonly getSessionId: () => string | undefined }) => readonly ToolDefinition[]
  readonly registerPiSession: (taskId: string, session: ActivePiSessionHandle) => void; readonly unregisterPiSession: (taskId: string) => void
  readonly suspendParentSlot?: (opts?: { readonly retainExclusive?: boolean }) => (signal?: AbortSignal) => Promise<void>
  readonly startSubagent?: (input: StartTaskInput) => Promise<TaskRecord>; readonly waitForSubagent?: (id: string) => Promise<TaskRecord | undefined>; readonly cancelSubagent?: (id: string) => boolean
}
type StatsTokens = { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly total: number }
const ZERO_STATS: StatsTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }

export function summarizePiToolArgs(toolName: string, args: unknown, workDir?: string): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const rec = args as Record<string, unknown>, name = toolName.toLowerCase(), wd = workDir?.replace(/\/+$/, '')
  const scrub = (s: string) => {
    const base = wd && s.includes(wd) ? s.split(`${wd}/`).join('').split(wd).join('.') : s
    return String(redactValue(base).value).replace(/\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T\/[^/]+\//g, '').replace(/\/tmp\/[^/]+\//g, '').replace(/\s+/g, ' ').trim()
  }
  if (name === 'git_readonly') {
    const sub = typeof rec.subcommand === 'string' && rec.subcommand.trim() ? rec.subcommand.trim() : 'status'
    const tail = (Array.isArray(rec.args) ? rec.args : []).slice(0, 3).map(String).join(' ')
    const clean = scrub(`git ${sub} ${tail}`)
    return clean ? clean.slice(0, 90) : undefined
  }
  const keys = name === 'bash' ? ['command', 'cmd'] : (name === 'grep' || name === 'find') ? ['pattern', 'path', 'query'] : ['path', 'file_path', 'command', 'pattern', 'query', 'url']
  let raw = ''
  for (const k of keys) { if (typeof rec[k] === 'string' && rec[k].trim()) { raw = rec[k].trim(); break } }
  if (!raw) return undefined
  const clean = scrub(raw)
  return !clean ? undefined : (clean.length <= 90 ? clean : `${clean.slice(0, 89)}…`)
}
function computeDeltaTokens(cur: StatsTokens, base: StatsTokens, prior: TaskTokenUsage): TaskTokenUsage {
  const input = prior.input + Math.max(0, cur.input - base.input), output = prior.output + Math.max(0, cur.output - base.output)
  const cacheRead = (prior.cacheRead ?? 0) + Math.max(0, cur.cacheRead - base.cacheRead), cacheWrite = (prior.cacheWrite ?? 0) + Math.max(0, cur.cacheWrite - base.cacheWrite), total = prior.total + Math.max(0, cur.total - base.total)
  return { input, output, cacheRead, cacheWrite, total, billable: computeBillableTaskTokens({ input, output, cacheWrite, total }) }
}

export async function executePiTask(ctx: ExecutePiTaskContext): Promise<TaskRecord> {
  const initial = ctx.task, t0 = Date.now(), settings = ctx.getSettings(), role = initial.mode === 'readonly' ? 'fastWorker' : 'codingWorker'
  const explicitModel = initial.model ? ctx.providers.resolveExplicitModel(initial.provider, initial.model) : undefined
  const resolved = explicitModel ? { model: explicitModel } : ctx.providers.resolveRoleModel(role, settings)
  if (!resolved) return ctx.finishFailed(initial, initial.model ? `未找到指定模型 ${initial.provider ? `${initial.provider}/` : ''}${initial.model}，请先在设置中同步网关/模型` : '未配置可用模型接口，请先通过 /api/providers 添加模型')
  let activeModel = resolved.model, usedRoleFallback = false
  const modelId = () => `${activeModel.provider}/${activeModel.id}`
  const capSandbox = resolveCapabilitySandboxOpts(initial.capabilities)
  const capPrompt = buildCapabilityPrompt(initial.capabilities, initial.workDir)
  const taskTempDir = initial.mode === 'coding' ? join(ctx.stateDir, 'task-tmp', initial.id) : undefined
  const agentDir = join(ctx.stateDir, 'agent')
  mkdirSync(agentDir, { recursive: true }); mkdirSync(ctx.sessionsDir, { recursive: true })
  const stream = createTaskStreamEmitter(ctx.bus, initial.id)
  const isReworkResume = Boolean(ctx.resumePrompt && initial.sessionFile && existsSync(initial.sessionFile))
  const { fullPrompt } = isReworkResume ? { fullPrompt: ctx.prompt } : await injectCodingCapsule(initial, ctx.prompt, ctx.memoryDir, ctx.declaredPaths)
  const patches: Array<{ path: string; patch: string }> = [], verifyResults: VerifyCommandOutcome[] = []
  let quotaRetryCount = 0, assistantText = '', totCost = 0, priorCost = 0
  let totUsage: TaskTokenUsage = { input: 0, output: 0, total: 0 }, priorUsage: TaskTokenUsage = { ...ZERO_STATS }
  const curTask = () => ctx.getTask(initial.id) ?? initial
  const diffTracker = createDiffReviewTracker({ appender: ctx.appender, bus: ctx.bus, stage: ctx.diffReviewStage, getTask: curTask, upsert: ctx.upsert, isClosed: ctx.isClosed, now: ctx.now })
  const patchTask = (p: Partial<TaskRecord>) => ctx.isClosed() ? undefined : ctx.upsert({ ...curTask(), ...p })
  const cancelOut = (sid: string, sf?: string) => {
    const rec = { ...curTask(), status: 'cancelled' as const, phase: undefined, nextRetryAt: undefined, ...(sid ? { sessionId: sid } : {}), ...(sf ? { sessionFile: sf } : {}), tokens: totUsage, endedAt: ctx.now().toISOString() }
    if (ctx.isClosed()) return rec
    const saved = ctx.upsert(rec); ctx.bus.emit('task.cancelled', saved); return saved
  }
  const maskExt = createContextMaskExtension(), subagentBudget = { fanoutCount: 0, billable: 0 }
  let activeCleanup: (() => void) | undefined, activeShutdown: Promise<void> | undefined

  try {
    while (true) {
      const sandbox = (initial.mode === 'coding' || initial.capabilities?.some(c => c === 'gflow' || c === 'colab' || c === 'github' || c === 'cloudflare'))
        ? createSandboxedBashOperations(initial.workDir, {
            ...(taskTempDir ? { tempDir: taskTempDir } : {}),
            ...(capSandbox.extraWriteDirs.length ? { extraWriteDirs: capSandbox.extraWriteDirs } : {}),
            extraDenyReadDirs: [join(ctx.stateDir, 'connectors'), join(ctx.stateDir, 'models')],
            ...(capSandbox.preserveXdgConfig ? { preserveXdgConfig: true } : {}),
          })
        : undefined
      let activeWatchdog: InactivityWatchdog | undefined
      const extraSkillPaths = filterSkillPathsForMode(ctx.getExtraSkillPaths?.({ workDir: initial.workDir, mode: initial.mode }) ?? [], initial.mode)
      const guardReadDirs = [...(taskTempDir ? [taskTempDir] : []), ...extraSkillPaths.map(p => (p.endsWith('.md') ? dirname(p) : p))]
      const guardExt = createWorkerGuardExtension({
        task: initial, approvalMode: ctx.approvalMode, verifyCommands: ctx.verifyCommands, ...(sandbox ? { sandboxOps: sandbox.operations } : {}),
        signal: ctx.signal, bus: ctx.bus, rulings: ctx.rulings, patches, verifyResults, ...(ctx.acceptanceGate ? { acceptanceMode: true } : {}), ...(ctx.protectedPaths?.length ? { protectedPaths: ctx.protectedPaths } : {}),
        ...(guardReadDirs.length ? { extraReadDirs: guardReadDirs } : {}),
        setStatus: status => { ctx.upsert({ ...curTask(), status }); if (status === 'waiting_approval') activeWatchdog?.pause(); else if (status === 'running') activeWatchdog?.touch() },
        ...(ctx.getRiskOracle ? { getRiskOracle: ctx.getRiskOracle } : {}),
      })
      const reviewBlockers: string[] = []
      let hasDepositReview = false, settled = false, failedOrCancelled = false, depositReviewInFlight = 0
      const reviewHarness = settings.harnesses?.defaults?.diffReview ?? 'pi'
      const trackedRunDiffReview: IsolatedDiffReviewer = async req => {
        if (ctx.hasAcceptanceRubric) return { status: 'ok', verdict: 'approve', summary: 'delegated to acceptanceGate', findings: [] }
        const p = ctx.runDiffReview(req)
        if (!hasDepositReview) return p
        depositReviewInFlight += 1
        const wrapped = p.then(o => o, err => ({ status: 'unavailable' as const, detail: err instanceof Error ? err.message : String(err) }))
          .then(outcome => {
            depositReviewInFlight -= 1
            if (failedOrCancelled || ctx.isClosed() || ctx.signal.aborted) return outcome
            const tier = classifyDiffRiskTier({ codeChangedPaths: req.codeChangedPaths, changedCodeLines: req.changedCodeLines, forceElevated: true })
            const verdict = evaluateDiffReview({ workflowRiskTier: 'elevated', codeChangedPaths: req.codeChangedPaths, changedPaths: req.changedPaths, review: outcome })
            const rev = toDiffReviewDelivery({ tier, harness: reviewHarness, verdict, review: outcome } as DiffReviewPipelineResult, ctx.diffReviewStage, ctx.now().toISOString())
            if (settled) diffTracker.onObserveDelivery(rev)
            else diffTracker.setPendingSync(rev)
            return outcome
          })
        ctx.onBackgroundReview?.(wrapped.then(() => undefined))
        return wrapped
      }
      const extraExts = ctx.getExtraExtensions?.({
        mode: initial.mode, taskId: initial.id, workDir: initial.workDir, ...(ctx.declaredPaths ? { declaredPaths: ctx.declaredPaths } : {}),
        ...(initial.mode === 'coding' ? { taskPrompt: initial.prompt, runDiffReview: trackedRunDiffReview, hasAcceptanceRubric: Boolean(ctx.hasAcceptanceRubric) } : {}),
      }) ?? []
      hasDepositReview = extraExts.some(e => e.name === 'deposit:verify.diff-review')
      const hasSettle = extraExts.length > 0 || (initial.mode === 'coding' && ctx.verifyCommands.length > 0)
      const mkSettleHook = (name: string, fn: () => void): InlineExtension => ({ name, hidden: true, factory: pi => { pi.on('agent_before_settle', () => { fn(); return undefined }) } })
      const piSettings = SettingsManager.inMemory(buildPiSessionSettings(settings, 'worker')), persPrompt = formatPersonalizationPrompt(settings, 'worker')
      const extraExtPaths = [...(ctx.getExtraExtensionPaths?.() ?? [])], mcp = resolveSessionMcpWiring(ctx.stateDir, initial.mode)
      const loader = new DefaultResourceLoader({
        cwd: initial.workDir, agentDir, settingsManager: piSettings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        ...(extraExtPaths.length ? { additionalExtensionPaths: extraExtPaths } : {}), ...(extraSkillPaths.length ? { additionalSkillPaths: extraSkillPaths } : {}),
        appendSystemPrompt: [initial.mode === 'readonly' ? READONLY_SPEED_PROMPT : buildCodingEnvPrompt(initial.workDir), ...(capPrompt ? [capPrompt] : []), ...(persPrompt ? [persPrompt] : [])],
        extensionFactories: [...(hasSettle ? [mkSettleHook('v3-settle-pause', () => activeWatchdog?.pause())] : []), createTraceRecorderExtension({ appender: ctx.appender, streamId: `ticket:${initial.id}` }), maskExt, ...extraExts, guardExt, ...mcp.extensions, ...(hasSettle ? [mkSettleHook('v3-settle-resume', () => { if (!ctx.signal.aborted) activeWatchdog?.touch() })] : [])],
      })
      await loader.reload()
      const savedFile = curTask().sessionFile
      const canResume = Boolean((ctx.resumePrompt || quotaRetryCount > 0) && savedFile && existsSync(savedFile))
      const sm = canResume ? SessionManager.open(savedFile!, ctx.sessionsDir) : SessionManager.create(initial.workDir, ctx.sessionsDir)
      if (!canResume) sm.newSession({ ...(ctx.parentSessionFile ? { parentSession: ctx.parentSessionFile } : {}) })
      const sessionId = sm.getSessionId(), sessionFile = sm.getSessionFile()
      patchTask({ ...(sessionId ? { sessionId } : {}), ...(sessionFile ? { sessionFile } : {}) })
      let syncUsage = () => {}
      const subagentTools = ctx.startSubagent && ctx.waitForSubagent && ctx.cancelSubagent && ctx.suspendParentSlot && (initial.depth ?? 1) < (ctx.getSettings().maxSubagentDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH)
        ? [buildWorkerSubagentTool({ parent: initial, maxTokens: ctx.maxTokens, budgetState: subagentBudget, parentSignal: ctx.signal, getSettings: ctx.getSettings, syncParentUsage: () => syncUsage(), getParentBillable: () => totUsage.billable ?? computeBillableTaskTokens(totUsage), getWatchdog: () => activeWatchdog, suspendParentSlot: ctx.suspendParentSlot, startChild: ctx.startSubagent, waitForChild: ctx.waitForSubagent, cancelChild: ctx.cancelSubagent })]
        : []
      const extraTools = ctx.getExtraWorkerTools?.({ taskId: initial.id, ...(initial.workspaceId ? { workspaceId: initial.workspaceId } : {}), prompt: ctx.prompt, getSessionId: () => sessionId }) ?? []
      const readonlyGitTool = initial.mode === 'readonly' ? [createGitReadonlyToolDefinition(initial.workDir) as unknown as ToolDefinition] : []
      const customTools = [createBudgetedReadToolDefinition(initial.workDir, initial.mode) as unknown as ToolDefinition, ...createBudgetedSearchToolDefinitions(initial.workDir, initial.mode), ...readonlyGitTool, ...(sandbox ? [createBashToolDefinition(initial.workDir, { operations: sandbox.operations }) as unknown as ToolDefinition] : []), ...subagentTools, ...extraTools]
      const thinkingLevel = resolveAdaptiveThinkingLevel({ mode: initial.mode, prompt: initial.prompt, ...(initial.effort ? { effort: initial.effort } : {}), ...('roleConfig' in resolved && resolved.roleConfig?.thinkingLevel ? { roleThinkingLevel: resolved.roleConfig.thinkingLevel } : {}), ...(ctx.declaredPaths ? { declaredPaths: ctx.declaredPaths } : {}) })
      const { session } = await createAgentSession({
        cwd: initial.workDir, agentDir, modelRuntime: ctx.providers.runtime, model: activeModel, thinkingLevel,
        tools: [...(initial.mode === 'readonly' ? ['read', 'grep', 'find', 'ls', 'git_readonly', ...(sandbox ? ['bash'] : [])] : ['read', 'edit', 'write', 'grep', 'find', 'ls', 'bash']), ...subagentTools.map(t => t.name), ...extraTools.map(t => t.name), ...mcp.extraToolNames],
        customTools, resourceLoader: loader, sessionManager: sm, settingsManager: piSettings,
      })
      if (mcp.enabledCount > 0) await session.bindExtensions({})
      const baseStats = session.getSessionStats(), baseTokens = baseStats?.tokens ?? ZERO_STATS, baseCost = baseStats?.cost ?? 0
      let promptActive = false
      syncUsage = () => { const st = session.getSessionStats(); totUsage = computeDeltaTokens(st?.tokens ?? ZERO_STATS, baseTokens, priorUsage); totCost = priorCost + Math.max(0, (st?.cost ?? 0) - baseCost) }
      ctx.registerPiSession(initial.id, { steer: async m => { await session.steer(m) }, followUp: async m => { await session.followUp(m) }, isStreaming: () => Boolean(session.isStreaming && promptActive) })
      const onAbort = () => { void session.abort() }; ctx.signal.addEventListener('abort', onAbort, { once: true })
      let turns = 0, consecutiveErrors = 0, breakerReason: string | undefined, lastModelError: string | undefined, disposed = false, toolCalled = false
      const idleMs = ctx.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS[initial.mode]
      const watchdog = activeWatchdog = createInactivityWatchdog({ idleMs, onTimeout: () => { if (!breakerReason && !ctx.signal.aborted) { breakerReason = `任务静默无进展超过 ${idleMs}ms（inactivity timeout），已自动中止`; void session.abort() } } })
      session.subscribe(ev => {
        if (ev.type === 'message_update' || ev.type === 'tool_execution_start' || ev.type === 'tool_execution_update' || ev.type === 'tool_execution_end' || ev.type === 'turn_end') watchdog.touch()
        if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') { assistantText += ev.assistantMessageEvent.delta; stream.pushText(ev.assistantMessageEvent.delta) }
        else if (ev.type === 'message_end' && ev.message.role === 'assistant') lastModelError = ev.message.stopReason === 'error' ? (ev.message.errorMessage?.trim() || '模型请求异常中断') : undefined
        else if (ev.type === 'auto_retry_end' && !ev.success && ev.finalError) lastModelError = ev.finalError.trim()
        else if (ev.type === 'tool_execution_start') {
          toolCalled = true
          const summary = summarizePiToolArgs(ev.toolName, ev.args, initial.workDir)
          ctx.bus.emit('task.tool', { id: initial.id, phase: 'start', toolName: ev.toolName, toolCallId: ev.toolCallId, ...(summary ? { summary } : {}) })
        }
        else if (ev.type === 'tool_execution_end') {
          ctx.bus.emit('task.tool', { id: initial.id, phase: 'end', toolName: ev.toolName, toolCallId: ev.toolCallId, isError: ev.isError, durationMs: ev.durationMs })
          consecutiveErrors = ev.isError ? consecutiveErrors + 1 : 0
          if (!breakerReason && consecutiveErrors >= MAX_CONSECUTIVE_TOOL_ERRORS) { breakerReason = `连续 ${consecutiveErrors} 次工具调用报错或被拦截，已自动熔断防止死循环`; void session.abort() }
        } else if (ev.type === 'turn_end' && !breakerReason) {
          turns += 1; syncUsage(); stream.emitUsage(totUsage, totCost)
          if ((totUsage.billable! + subagentBudget.billable) > ctx.maxTokens) breakerReason = `任务非缓存 Token 消耗 (${totUsage.billable! + subagentBudget.billable}，含子代理 ${subagentBudget.billable}、缓存总计 ${totUsage.total}) 超过预算上限 (${ctx.maxTokens})，已自动熔断止损`
          else if (turns >= ctx.maxTurns) breakerReason = `任务执行已达轮次上限 (${ctx.maxTurns} 轮)，已自动熔断止损`
          if (breakerReason) void session.abort()
        }
      })
      let mcpShutdownPromise: Promise<void> | undefined; activeShutdown = undefined
      const cleanupSession = activeCleanup = () => { if (!disposed) { disposed = true; watchdog.stop(); ctx.signal.removeEventListener('abort', onAbort); ctx.unregisterPiSession(initial.id); if (mcp.enabledCount > 0) activeShutdown = mcpShutdownPromise = shutdownSessionExtensions(session).finally(() => session.dispose()); else session.dispose() } }
      let thrownErr: unknown
      promptActive = true
      try {
        await session.prompt(quotaRetryCount > 0 && canResume ? '[系统恢复] 限流退避窗口已过，请基于当前工作区现状继续完成任务。' : (ctx.resumePrompt ?? fullPrompt))
        if (lastModelError && !breakerReason && !ctx.signal.aborted && TRANSIENT_STREAM_ERR_RE.test(lastModelError) && turns < ctx.maxTurns - 2) {
          lastModelError = undefined; watchdog.touch(); await session.prompt('[系统恢复] 上一轮上游模型连接意外中断，请基于当前工作区现状继续完成剩余修改、补单测并跑通验证后结单。')
        }
      } catch (err) { thrownErr = err } finally { promptActive = false }
      syncUsage()
      const errText = lastModelError ?? (thrownErr ? (thrownErr instanceof Error ? thrownErr.message : String(thrownErr)) : undefined)
      if (!initial.model && !usedRoleFallback && !breakerReason && !ctx.signal.aborted && !ctx.isClosed() && errText && turns <= 1 && !toolCalled && !assistantText && patches.length === 0 && isRoleFallbackError(errText)) {
        const fb = ctx.providers.resolveRoleFallbackModel(role, ctx.getSettings(), modelId())
        if (fb) { usedRoleFallback = true; activeModel = fb; cleanupSession(); if (mcpShutdownPromise) await mcpShutdownPromise; priorUsage = totUsage; priorCost = totCost; continue }
      }
      if (!breakerReason && !ctx.signal.aborted && !ctx.isClosed() && errText && isQuotaRateLimitError(errText) && quotaRetryCount < MAX_QUOTA_RETRIES) {
        cleanupSession(); if (mcpShutdownPromise) await mcpShutdownPromise; stream.flushText()
        const wait = await awaitQuotaBackoff({ retryCount: quotaRetryCount, retryAfterMs: parseRetryAfterMs(errText), baseMs: ctx.quotaBackoffBaseMs, maxMs: ctx.quotaBackoffMaxMs, signal: ctx.signal, bus: ctx.bus, stream, now: ctx.now, upsertPatch: p => patchTask({ ...p, sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: totUsage }) })
        quotaRetryCount = wait.nextCount
        if (!wait.resumed || ctx.signal.aborted || ctx.isClosed()) return cancelOut(sessionId, sessionFile)
        priorUsage = totUsage; priorCost = totCost
        continue
      }
      if (!ctx.isClosed() && !breakerReason && !errText && !ctx.signal.aborted && initial.mode === 'coding' && shouldRunSettleDiffPipeline({ hasDepositReview, diffReviewStage: ctx.diffReviewStage, hasTrackedReview: Boolean(diffTracker.latest()), depositReviewInFlight, settings: ctx.getSettings() })) {
        watchdog.pause()
        const diffRes = await runSettleDiffPipeline({
          taskId: initial.id, taskPrompt: initial.prompt, workDir: initial.workDir, stateDir: ctx.stateDir, stage: ctx.diffReviewStage,
          deposits: ctx.deposits, getSettings: ctx.getSettings, providers: ctx.providers, verifyResults, signal: ctx.signal,
          shutdownSignal: ctx.shutdownSignal, onPhase: p => { patchTask({ phase: p }); stream.emitPhase(p) },
          onBackgroundReview: ctx.onBackgroundReview, onObserveComplete: diffTracker.onObserveComplete,
          canRework: !ctx.acceptanceGate, recollectVerify: async () => verifyResults,
          rework: async p => {
            lastModelError = undefined; watchdog.touch(); promptActive = true
            try { await session.prompt(p) } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) } } finally { promptActive = false; watchdog.pause() }
            return ctx.signal.aborted ? { ok: false, aborted: true } : (breakerReason || lastModelError ? { ok: false, error: breakerReason ?? lastModelError } : { ok: true })
          },
        })
        syncUsage()
        if (!diffRes.aborted && diffRes.lastResult) diffTracker.recordSync(diffRes.lastResult)
        if (diffRes.aborted) { cleanupSession(); if (mcpShutdownPromise) await mcpShutdownPromise; stream.flushText(); return cancelOut(sessionId, sessionFile) }
        if (!diffRes.ok) { if (ctx.acceptanceGate) reviewBlockers.push(diffRes.error ?? 'Diff 复核未通过'); else breakerReason = diffRes.error ?? 'Diff 复核未通过' }
      }
      cleanupSession(); if (mcpShutdownPromise) await mcpShutdownPromise; stream.flushText(); stream.emitUsage(totUsage, totCost)
      const endedAt = ctx.now().toISOString()
      if (ctx.isClosed()) return cancelOut(sessionId, sessionFile)
      const recordUsage = (outcome: string) => appendUsageRecordedEvent(ctx.appender, { task: curTask(), tokens: totUsage, model: modelId(), costTotal: totCost, durationMs: Date.now() - t0, sessionRef: `session:${sessionId}`, outcome }, endedAt)
      if (breakerReason) { failedOrCancelled = true; recordUsage('failed'); return ctx.finishFailed(curTask(), breakerReason, sessionId, sessionFile, totUsage) }
      if (errText && !ctx.signal.aborted) { failedOrCancelled = true; recordUsage('failed'); return ctx.finishFailed(curTask(), `上游模型请求中断：${errText}`, sessionId, sessionFile, totUsage) }
      if (ctx.signal.aborted) { failedOrCancelled = true; recordUsage('cancelled'); return cancelOut(sessionId, sessionFile) }
      settled = true
      const normRel = (p: string) => { const s = p.trim().replace(/\\/g, '/'); return (isAbsolute(s) ? relative(initial.workDir, s).replace(/\\/g, '/') : s).replace(/^\.\//, '') }
      const finalPatches = initial.mode === 'coding' && patches.length === 0 ? await collectGitDeliveryPatches(initial.workDir) : patches
      const gitChanged = initial.mode === 'coding' ? await collectForkPointChangedFiles(initial.workDir).catch(() => [] as string[]) : []
      const changedFiles = initial.mode === 'coding' ? [...new Set([...gitChanged, ...finalPatches.map(p => p.path)].map(normRel).filter(p => Boolean(p) && !p.startsWith('..') && !TRANSIENT_JUNK_RE.test(p)))] : []
      if (initial.mode === 'coding' && hasDepositReview) {
        if (diffTracker.latest()) diffTracker.flushPendingSync()
        else if (depositReviewInFlight > 0) diffTracker.setFallback({ kind: 'unmeasured', cause: 'observe-async', detail: 'observe 模式后台异步执行 Stage 3 复核中', tier: 'elevated', harness: reviewHarness, mode: ctx.diffReviewStage, at: endedAt })
        else {
          const sum = await collectForkPointDiffSummary(initial.workDir).catch(() => undefined)
          const fbTier = classifyDiffRiskTier({ codeChangedPaths: sum?.codePaths ?? changedFiles, changedCodeLines: sum?.changedCodeLines ?? 0 })
          if (fbTier === 'fast') diffTracker.setFallback({ kind: 'allow', tier: 'fast', harness: reviewHarness, mode: ctx.diffReviewStage, at: endedAt })
          else diffTracker.setFallback({ kind: 'unmeasured', cause: 'no-evidence', detail: ctx.diffReviewStage === 'observe' ? 'observe 模式仅记录 Stage 0/1 确定性指标，跳过 Stage 3 LLM 复核' : `${ctx.diffReviewStage} 模式未生成 Stage 3 Diff 复核证据`, tier: fbTier, harness: reviewHarness, mode: ctx.diffReviewStage, at: endedAt })
        }
      }
      const latestDiffReview = diffTracker.latest()
      let delivery: DeliveryCard = { summary: assistantText.trim() || '任务已完成', changedFiles, patches: finalPatches, verifyResults, durationMs: Date.now() - t0, tokens: { input: totUsage.input, output: totUsage.output, total: totUsage.total }, costTotal: totCost, ...(sandbox ? { sandboxMode: sandbox.mode } : {}), ...(latestDiffReview ? { diffReview: latestDiffReview } : {}), sessionId }
      const gate = initial.mode === 'coding' && ctx.acceptanceGate ? await ctx.acceptanceGate({ changedFiles, blockers: reviewBlockers }) : undefined
      if (gate) delivery = { ...delivery, acceptanceReport: gate.report }
      if (gate?.kind === 'halt') { failedOrCancelled = true; recordUsage('failed'); ctx.upsert({ ...curTask(), delivery }); return ctx.finishFailed(curTask(), gate.error ?? '验收未通过', sessionId, sessionFile, totUsage) }
      if (gate?.kind === 'rework') { recordUsage('completed'); return ctx.upsert({ ...curTask(), sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: totUsage, delivery }) }
      const done = ctx.upsert({ ...curTask(), status: 'completed', phase: undefined, nextRetryAt: undefined, sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: totUsage, endedAt, delivery })
      recordUsage('completed')
      ctx.appender.append({ id: `task:ended:${initial.id}${initial.reworkCount ? `:r${initial.reworkCount}` : ''}`, at: endedAt, stream: `ticket:${initial.id}`, type: 'ticket.ended', source: { kind: 'system', ref: 'task-runner' }, evidence: [{ kind: 'event', ref: `session:${sessionId}` }], taint: 'trusted', payload: { ticketId: initial.id, outcome: 'completed', mode: initial.mode, changedFiles, sessionId } })
      ctx.bus.emit('task.completed', done, endedAt); return done
    }
  } catch (err) {
    activeCleanup?.(); stream.flushText(); const cur = curTask()
    return (ctx.isClosed() || ctx.signal.aborted) ? cancelOut(cur.sessionId ?? '', cur.sessionFile) : ctx.finishFailed(cur, err instanceof Error ? err.message : String(err), cur.sessionId, cur.sessionFile, totUsage)
  } finally {
    activeCleanup?.(); if (activeShutdown) await activeShutdown; ctx.unregisterPiSession(initial.id); stream.dispose()
    if (taskTempDir) { try { rmSync(taskTempDir, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
}
