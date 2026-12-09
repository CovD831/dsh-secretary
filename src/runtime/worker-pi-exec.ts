/** Pi Worker 执行内核：立即建会话文件、Budgeted Read、35K/70K 观测遮罩、胶囊注入、限流退避续跑、4 段 Diff 复核与实时节流 SSE。 */
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  createAgentSession, createBashToolDefinition, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession, type InlineExtension, type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type { ModuleStage } from '../modules/types.ts'
import type { ApprovalMode, Settings } from '../policy.ts'
import type { SpineAppender } from '../spine/types.ts'
import { createTraceRecorderExtension } from '../trace/recorder.ts'
import {
  formatReviewReworkPrompt, runDiffReviewPipeline, type DiffReviewPipelineResult,
  type ExternalDiffReviewExecutor, type PiDiffReviewExecutor, type PostHocDepositEntry,
} from './diff-review-pipeline.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { collectForkPointChangedFiles } from './git-diff.ts'
import type { IsolatedDiffReviewer } from './isolated-verifier.ts'
import { computeQuotaBackoffMs, isQuotaRateLimitError, scheduleCancellableDelay } from './long-run-control.ts'
import { createInactivityWatchdog, DEFAULT_IDLE_TIMEOUT_MS, type InactivityWatchdog } from './process-control.ts'
import type { ProviderManager } from './providers.ts'
import type { RulingManager } from './rulings.ts'
import { createBudgetedReadToolDefinition, createSandboxedBashOperations } from './sandbox.ts'
import { buildCodingContextCapsule, filterSkillPathsForMode, maskOldToolOutputs } from './worker-context.ts'
import {
  buildCodingEnvPrompt, buildUsageRecordedPayload, computeBillableTaskTokens, createWorkerGuardExtension,
  READONLY_SPEED_PROMPT, TRANSIENT_STREAM_ERR_RE, type DeliveryCard, type TaskMode, type TaskPhase,
  type TaskRecord, type TaskTokenUsage, type ToolRiskOracle, type VerifyCommandOutcome,
} from './worker-guard.ts'
import { collectGitDeliveryPatches } from './worktree-delivery.ts'

const MAX_CONSECUTIVE_TOOL_ERRORS = 5, MAX_QUOTA_RETRIES = 3
const RETRY_AFTER_RE = /retry[-_\s]?after[-_\s]?(?:ms\s*[:=]\s*(\d+)|(?:in)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)?)/i

export function parseRetryAfterMs(msg: string): number | undefined {
  const m = RETRY_AFTER_RE.exec(msg)
  return !m ? undefined : m[1] ? Number(m[1]) : m[2] ? Math.round(Number(m[2]) * (m[3]?.toLowerCase() === 'ms' ? 1 : 1000)) : undefined
}

export interface TaskStreamEmitter {
  readonly pushText: (delta: string) => void; readonly flushText: () => void
  readonly emitPhase: (phase: TaskPhase, extra?: Record<string, unknown>) => void
  readonly emitUsage: (tokens: TaskTokenUsage, costTotal?: number) => void; readonly dispose: () => void
}

/** 创建 ~150ms 合并节流器，向总线推送 task.text / task.phase / task.usage。 */
export function createTaskStreamEmitter(bus: RuntimeEventBus, taskId: string, throttleMs = 150): TaskStreamEmitter {
  let buf = '', timer: ReturnType<typeof setTimeout> | undefined
  const flushText = () => { if (timer) { clearTimeout(timer); timer = undefined } if (buf) { const delta = buf; buf = ''; bus.emit('task.text', { id: taskId, delta }) } }
  return {
    pushText: d => { if (d) { buf += d; if (!timer) { timer = setTimeout(flushText, throttleMs); timer.unref?.() } } },
    flushText, dispose: flushText,
    emitPhase: (phase, extra) => bus.emit('task.phase', { id: taskId, phase, ...(extra ?? {}) }),
    emitUsage: (tokens, costTotal) => bus.emit('task.usage', { id: taskId, tokens, ...(costTotal !== undefined ? { costTotal } : {}) }),
  }
}

export async function awaitQuotaBackoff(inp: {
  readonly retryCount: number; readonly retryAfterMs?: number; readonly baseMs?: number; readonly maxMs?: number
  readonly signal: AbortSignal; readonly bus: RuntimeEventBus; readonly stream: TaskStreamEmitter; readonly now: () => Date
  readonly upsertPatch: (patch: Partial<TaskRecord>) => TaskRecord | undefined
}): Promise<{ readonly resumed: boolean; readonly nextCount: number }> {
  const backoffMs = computeQuotaBackoffMs(inp.retryCount, inp.retryAfterMs, { baseMs: inp.baseMs, maxMs: inp.maxMs })
  const nextCount = inp.retryCount + 1, nextRetryAt = new Date(inp.now().getTime() + backoffMs).toISOString()
  const waiting = inp.upsertPatch({ status: 'waiting_quota', phase: 'waiting_quota', quotaRetryCount: nextCount, nextRetryAt, activePgid: undefined })
  if (waiting) inp.bus.emit('task.updated', waiting); inp.stream.emitPhase('waiting_quota', { quotaRetryCount: nextCount, nextRetryAt })
  if (!await scheduleCancellableDelay(backoffMs, inp.signal)) return { resumed: false, nextCount }
  const resumed = inp.upsertPatch({ status: 'running', phase: 'running', nextRetryAt: undefined })
  if (resumed) inp.bus.emit('task.updated', resumed); inp.stream.emitPhase('running')
  return { resumed: true, nextCount }
}

export function appendUsageRecordedEvent(
  appender: SpineAppender,
  inp: { readonly task: TaskRecord; readonly tokens: TaskTokenUsage; readonly model?: string; readonly costTotal?: number; readonly durationMs?: number; readonly sessionRef?: string; readonly outcome: string },
  at: string,
): void {
  const suffix = inp.task.reworkCount ? `:r${inp.task.reworkCount}` : ''
  appender.append({
    id: `usage:${inp.task.id}${suffix}:${inp.outcome}`, at, stream: `ticket:${inp.task.id}`, type: 'usage.recorded',
    source: { kind: 'system', ref: 'task-runner' }, evidence: inp.sessionRef ? [{ kind: 'event', ref: inp.sessionRef }] : [], taint: 'trusted',
    payload: buildUsageRecordedPayload({
      taskId: inp.task.id, mode: inp.task.mode, ...(inp.task.harness ? { harness: inp.task.harness } : {}),
      ...(inp.model ? { model: inp.model } : {}), ...(inp.task.workspaceId ? { workspaceId: inp.task.workspaceId } : {}),
      tokens: inp.tokens, ...(inp.costTotal !== undefined ? { costTotal: inp.costTotal } : {}), ...(inp.durationMs !== undefined ? { durationMs: inp.durationMs } : {}),
    }),
  })
}

export async function injectCodingCapsule(task: TaskRecord, prompt: string, memoryDir?: string, declaredPaths?: readonly string[]) {
  if (task.mode !== 'coding') return { capsuleText: '', fullPrompt: prompt }
  const res = await buildCodingContextCapsule({ workDir: task.workDir, prompt, declaredPaths, memoryDir, ...(task.workspaceId ? { workspaceKey: task.workspaceId } : {}) })
  return { capsuleText: res.text, fullPrompt: res.text ? `${res.text}\n\n${prompt}` : prompt }
}

export async function runSettleDiffPipeline(inp: {
  readonly task: TaskRecord; readonly stateDir: string; readonly stage: ModuleStage; readonly deposits?: readonly PostHocDepositEntry[]
  readonly getSettings: () => Settings; readonly providers?: ProviderManager; readonly verifyResults: readonly VerifyCommandOutcome[]
  readonly signal: AbortSignal; readonly shutdownSignal: AbortSignal; readonly onPhase: (phase: 'diff_review') => void
  readonly onBackgroundReview?: (p: Promise<void>) => void; readonly runPiReview?: PiDiffReviewExecutor; readonly runExternalReview?: ExternalDiffReviewExecutor
  readonly canRework: boolean; readonly rework: (prompt: string) => Promise<{ readonly ok: boolean; readonly aborted?: boolean; readonly error?: string }>
  readonly recollectVerify: () => Promise<readonly VerifyCommandOutcome[]>
}): Promise<{ readonly ok: boolean; readonly aborted?: boolean; readonly error?: string; readonly lastResult?: DiffReviewPipelineResult }> {
  let rejectedRounds = 0, verifyResults = inp.verifyResults
  while (true) {
    const verifySummary = verifyResults.map(r => `$ ${r.command} => exit ${r.exitCode}`).join('\n')
    const pipeSignal = inp.stage === 'observe' ? AbortSignal.any([inp.signal, inp.shutdownSignal]) : inp.signal
    const res = await runDiffReviewPipeline({
      taskId: inp.task.id, taskPrompt: inp.task.prompt, workDir: inp.task.workDir, stateDir: inp.stateDir, stage: inp.stage,
      deposits: inp.deposits, getSettings: inp.getSettings, providers: inp.providers,
      verifyCommands: verifyResults.map(v => ({ command: v.command, exitCode: v.exitCode })), verifySummary, rejectedRounds, signal: pipeSignal, onPhase: inp.onPhase,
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

export interface ExecutePiTaskContext {
  readonly task: TaskRecord; readonly prompt: string; readonly resumePrompt?: string; readonly parentSessionFile?: string
  readonly declaredPaths?: readonly string[]; readonly approvalMode: ApprovalMode; readonly verifyCommands: readonly string[]
  readonly signal: AbortSignal; readonly shutdownSignal: AbortSignal; readonly maxTurns: number; readonly maxTokens: number
  readonly idleTimeoutMs?: number; readonly quotaBackoffBaseMs?: number; readonly quotaBackoffMaxMs?: number
  readonly stateDir: string; readonly sessionsDir: string; readonly memoryDir: string
  readonly bus: RuntimeEventBus; readonly appender: SpineAppender; readonly providers: ProviderManager
  readonly rulings: RulingManager; readonly getSettings: () => Settings
  readonly getTask: (id: string) => TaskRecord | undefined; readonly upsert: (rec: TaskRecord) => TaskRecord
  readonly finishFailed: (initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string, tokens?: TaskTokenUsage) => TaskRecord
  readonly isClosed: () => boolean; readonly now: () => Date
  readonly diffReviewStage: ModuleStage; readonly deposits?: readonly PostHocDepositEntry[]
  readonly onBackgroundReview?: (p: Promise<void>) => void; readonly runDiffReview: IsolatedDiffReviewer
  readonly getExtraExtensions?: (ctx: { readonly mode: TaskMode; readonly taskId: string; readonly workDir: string; readonly declaredPaths?: readonly string[]; readonly taskPrompt?: string; readonly runDiffReview?: IsolatedDiffReviewer }) => readonly InlineExtension[]
  readonly getExtraExtensionPaths?: () => readonly string[]; readonly getExtraSkillPaths?: () => readonly string[]
  readonly getRiskOracle?: () => ToolRiskOracle | undefined
  readonly registerPiSession: (taskId: string, session: AgentSession) => void; readonly unregisterPiSession: (taskId: string) => void
}

const toPiUsage = (st: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }): TaskTokenUsage => ({
  input: st.input, output: st.output, cacheRead: st.cacheRead, cacheWrite: st.cacheWrite, billable: computeBillableTaskTokens(st), total: st.total,
})

export async function executePiTask(ctx: ExecutePiTaskContext): Promise<TaskRecord> {
  const initial = ctx.task, t0 = Date.now(), settings = ctx.getSettings()
  const resolved = ctx.providers.resolveRoleModel(initial.mode === 'readonly' ? 'fastWorker' : 'codingWorker', settings)
  if (!resolved) return ctx.finishFailed(initial, '未配置可用模型接口，请先通过 /api/providers 添加模型')
  const modelId = `${resolved.model.provider}/${resolved.model.id}`
  const taskTempDir = initial.mode === 'coding' ? join(ctx.stateDir, 'task-tmp', initial.id) : undefined
  const agentDir = join(ctx.stateDir, 'agent')
  mkdirSync(agentDir, { recursive: true }); mkdirSync(ctx.sessionsDir, { recursive: true })
  const stream = createTaskStreamEmitter(ctx.bus, initial.id)
  const { capsuleText } = await injectCodingCapsule(initial, ctx.prompt, ctx.memoryDir, ctx.declaredPaths)
  const patches: Array<{ path: string; patch: string }> = [], verifyResults: VerifyCommandOutcome[] = []
  let quotaRetryCount = initial.quotaRetryCount ?? 0, assistantText = '', totUsage: TaskTokenUsage = { input: 0, output: 0, total: 0 }, totCost = 0
  const curTask = () => ctx.getTask(initial.id) ?? initial
  const patchTask = (p: Partial<TaskRecord>) => ctx.isClosed() ? undefined : ctx.upsert({ ...curTask(), ...p })
  const cancelOut = (sid: string, sf?: string) => {
    const rec = { ...curTask(), status: 'cancelled' as const, phase: undefined, nextRetryAt: undefined, ...(sid ? { sessionId: sid } : {}), ...(sf ? { sessionFile: sf } : {}), tokens: totUsage, endedAt: ctx.now().toISOString() }
    if (ctx.isClosed()) return rec
    const saved = ctx.upsert(rec); ctx.bus.emit('task.cancelled', saved); return saved
  }
  const maskExt: InlineExtension = {
    name: 'v3-context-mask', hidden: true,
    factory: pi => { pi.on('context', ev => ({ messages: maskOldToolOutputs(ev.messages as unknown as Array<{ readonly role: string; readonly content: unknown; readonly toolName?: string }>) as unknown as typeof ev.messages })) },
  }
  let activeCleanup: (() => void) | undefined

  try {
    while (true) {
      const sandbox = initial.mode === 'coding' ? createSandboxedBashOperations(initial.workDir, { ...(taskTempDir ? { tempDir: taskTempDir } : {}) }) : undefined
      let activeWatchdog: InactivityWatchdog | undefined
      const guardExt = createWorkerGuardExtension({
        task: initial, approvalMode: ctx.approvalMode, verifyCommands: ctx.verifyCommands, ...(sandbox ? { sandboxOps: sandbox.operations } : {}),
        signal: ctx.signal, bus: ctx.bus, rulings: ctx.rulings, patches, verifyResults,
        setStatus: status => { ctx.upsert({ ...curTask(), status }); if (status === 'waiting_approval') activeWatchdog?.pause(); else if (status === 'running') activeWatchdog?.touch() },
        ...(ctx.getRiskOracle ? { getRiskOracle: ctx.getRiskOracle } : {}),
      })
      const extraExts = ctx.getExtraExtensions?.({
        mode: initial.mode, taskId: initial.id, workDir: initial.workDir, ...(ctx.declaredPaths ? { declaredPaths: ctx.declaredPaths } : {}),
        ...(initial.mode === 'coding' ? { taskPrompt: initial.prompt, runDiffReview: ctx.runDiffReview } : {}),
      }) ?? []
      const hasDepositReview = extraExts.some(e => e.name === 'deposit:verify.diff-review')
      const hasSettle = extraExts.length > 0 || (initial.mode === 'coding' && ctx.verifyCommands.length > 0)
      const settlePause: InlineExtension = { name: 'v3-settle-pause', hidden: true, factory: pi => { pi.on('agent_before_settle', () => { activeWatchdog?.pause(); return undefined }) } }
      const settleResume: InlineExtension = { name: 'v3-settle-resume', hidden: true, factory: pi => { pi.on('agent_before_settle', () => { if (!ctx.signal.aborted) activeWatchdog?.touch(); return undefined }) } }
      const piSettings = SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: false } })
      const extraExtPaths = [...(ctx.getExtraExtensionPaths?.() ?? [])], extraSkillPaths = filterSkillPathsForMode(ctx.getExtraSkillPaths?.() ?? [], initial.mode)
      const loader = new DefaultResourceLoader({
        cwd: initial.workDir, agentDir, settingsManager: piSettings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        ...(extraExtPaths.length ? { additionalExtensionPaths: extraExtPaths } : {}), ...(extraSkillPaths.length ? { additionalSkillPaths: extraSkillPaths } : {}),
        appendSystemPrompt: initial.mode === 'readonly' ? [READONLY_SPEED_PROMPT] : [buildCodingEnvPrompt(initial.workDir), ...(capsuleText ? [capsuleText] : [])],
        extensionFactories: [...(hasSettle ? [settlePause] : []), createTraceRecorderExtension({ appender: ctx.appender, streamId: `ticket:${initial.id}` }), maskExt, ...extraExts, guardExt, ...(hasSettle ? [settleResume] : [])],
      })
      await loader.reload()
      const savedFile = curTask().sessionFile
      const canResume = Boolean((ctx.resumePrompt || quotaRetryCount > 0) && savedFile && existsSync(savedFile))
      const sm = canResume ? SessionManager.open(savedFile!, ctx.sessionsDir) : SessionManager.create(initial.workDir, ctx.sessionsDir)
      if (!canResume) sm.newSession({ ...(ctx.parentSessionFile ? { parentSession: ctx.parentSessionFile } : {}) })
      const sessionId = sm.getSessionId(), sessionFile = sm.getSessionFile()
      patchTask({ ...(sessionId ? { sessionId } : {}), ...(sessionFile ? { sessionFile } : {}) })
      const customTools = [createBudgetedReadToolDefinition(initial.workDir, initial.mode) as unknown as ToolDefinition, ...(sandbox ? [createBashToolDefinition(initial.workDir, { operations: sandbox.operations }) as unknown as ToolDefinition] : [])]
      const { session } = await createAgentSession({
        cwd: initial.workDir, agentDir, modelRuntime: ctx.providers.runtime, model: resolved.model, thinkingLevel: resolved.roleConfig?.thinkingLevel ?? 'low',
        tools: initial.mode === 'readonly' ? ['read', 'grep', 'find', 'ls'] : ['read', 'edit', 'write', 'grep', 'find', 'ls', 'bash'],
        customTools, resourceLoader: loader, sessionManager: sm, settingsManager: piSettings,
      })
      ctx.registerPiSession(initial.id, session)
      const onAbort = () => { void session.abort() }; ctx.signal.addEventListener('abort', onAbort, { once: true })
      let turns = 0, consecutiveErrors = 0, breakerReason: string | undefined, lastModelError: string | undefined, disposed = false
      const idleMs = ctx.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS[initial.mode]
      const watchdog = activeWatchdog = createInactivityWatchdog({ idleMs, onTimeout: () => { if (!breakerReason && !ctx.signal.aborted) { breakerReason = `任务静默无进展超过 ${idleMs}ms（inactivity timeout），已自动中止`; void session.abort() } } })
      session.subscribe(ev => {
        if (ev.type === 'message_update' || ev.type === 'tool_execution_start' || ev.type === 'tool_execution_update' || ev.type === 'tool_execution_end' || ev.type === 'turn_end') watchdog.touch()
        if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') { assistantText += ev.assistantMessageEvent.delta; stream.pushText(ev.assistantMessageEvent.delta) }
        else if (ev.type === 'message_end' && ev.message.role === 'assistant') lastModelError = ev.message.stopReason === 'error' ? (ev.message.errorMessage?.trim() || '模型请求异常中断') : undefined
        else if (ev.type === 'auto_retry_end' && !ev.success && ev.finalError) lastModelError = ev.finalError.trim()
        else if (ev.type === 'tool_execution_start') ctx.bus.emit('task.tool', { id: initial.id, phase: 'start', toolName: ev.toolName, toolCallId: ev.toolCallId })
        else if (ev.type === 'tool_execution_end') {
          ctx.bus.emit('task.tool', { id: initial.id, phase: 'end', toolName: ev.toolName, toolCallId: ev.toolCallId, isError: ev.isError, durationMs: ev.durationMs })
          consecutiveErrors = ev.isError ? consecutiveErrors + 1 : 0
          if (!breakerReason && consecutiveErrors >= MAX_CONSECUTIVE_TOOL_ERRORS) { breakerReason = `连续 ${consecutiveErrors} 次工具调用报错或被拦截，已自动熔断防止死循环`; void session.abort() }
        } else if (ev.type === 'turn_end' && !breakerReason) {
          turns += 1; totUsage = toPiUsage(session.getSessionStats().tokens); totCost = session.getSessionStats().cost; stream.emitUsage(totUsage, totCost)
          if (totUsage.billable! > ctx.maxTokens) breakerReason = `任务非缓存 Token 消耗 (${totUsage.billable}，含缓存总计 ${totUsage.total}) 超过预算上限 (${ctx.maxTokens})，已自动熔断止损`
          else if (turns >= ctx.maxTurns) breakerReason = `任务执行已达轮次上限 (${ctx.maxTurns} 轮)，已自动熔断止损`
          if (breakerReason) void session.abort()
        }
      })
      const cleanupSession = activeCleanup = () => { if (!disposed) { disposed = true; watchdog.stop(); ctx.signal.removeEventListener('abort', onAbort); ctx.unregisterPiSession(initial.id); session.dispose() } }
      let thrownErr: unknown
      try {
        await session.prompt(quotaRetryCount > 0 && canResume ? '[系统恢复] 限流退避窗口已过，请基于当前工作区现状继续完成任务。' : (ctx.resumePrompt ?? ctx.prompt))
        if (lastModelError && !breakerReason && !ctx.signal.aborted && TRANSIENT_STREAM_ERR_RE.test(lastModelError) && turns < ctx.maxTurns - 2) {
          lastModelError = undefined; watchdog.touch(); await session.prompt('[系统恢复] 上一轮上游模型连接意外中断，请基于当前工作区现状继续完成剩余修改、补单测并跑通验证后结单。')
        }
      } catch (err) { thrownErr = err }
      totUsage = toPiUsage(session.getSessionStats().tokens); totCost = session.getSessionStats().cost
      const errText = lastModelError ?? (thrownErr ? (thrownErr instanceof Error ? thrownErr.message : String(thrownErr)) : undefined)
      if (!breakerReason && !ctx.signal.aborted && !ctx.isClosed() && errText && isQuotaRateLimitError(errText) && quotaRetryCount < MAX_QUOTA_RETRIES) {
        cleanupSession(); stream.flushText()
        const wait = await awaitQuotaBackoff({ retryCount: quotaRetryCount, retryAfterMs: parseRetryAfterMs(errText), baseMs: ctx.quotaBackoffBaseMs, maxMs: ctx.quotaBackoffMaxMs, signal: ctx.signal, bus: ctx.bus, stream, now: ctx.now, upsertPatch: p => patchTask({ ...p, sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: totUsage }) })
        quotaRetryCount = wait.nextCount
        if (!wait.resumed || ctx.signal.aborted || ctx.isClosed()) return cancelOut(sessionId, sessionFile)
        continue
      }
      if (!ctx.isClosed() && !breakerReason && !errText && !ctx.signal.aborted && initial.mode === 'coding' && !hasDepositReview) {
        watchdog.pause()
        const diffRes = await runSettleDiffPipeline({
          task: initial, stateDir: ctx.stateDir, stage: ctx.diffReviewStage, deposits: ctx.deposits, getSettings: ctx.getSettings, providers: ctx.providers,
          verifyResults, signal: ctx.signal, shutdownSignal: ctx.shutdownSignal, onPhase: p => { patchTask({ phase: p }); stream.emitPhase(p) },
          onBackgroundReview: ctx.onBackgroundReview, canRework: true, recollectVerify: async () => verifyResults,
          rework: async p => {
            lastModelError = undefined; watchdog.touch()
            try { await session.prompt(p) } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) } } finally { watchdog.pause() }
            return ctx.signal.aborted ? { ok: false, aborted: true } : (breakerReason || lastModelError ? { ok: false, error: breakerReason ?? lastModelError } : { ok: true })
          },
        })
        totUsage = toPiUsage(session.getSessionStats().tokens); totCost = session.getSessionStats().cost
        if (diffRes.aborted) { cleanupSession(); stream.flushText(); return cancelOut(sessionId, sessionFile) }
        if (!diffRes.ok) breakerReason = diffRes.error ?? 'Diff 复核未通过'
      }
      cleanupSession(); stream.flushText(); stream.emitUsage(totUsage, totCost)
      const endedAt = ctx.now().toISOString()
      if (ctx.isClosed()) return cancelOut(sessionId, sessionFile)
      const recordUsage = (outcome: string) => appendUsageRecordedEvent(ctx.appender, { task: curTask(), tokens: totUsage, model: modelId, costTotal: totCost, durationMs: Date.now() - t0, sessionRef: `session:${sessionId}`, outcome }, endedAt)
      if (breakerReason) { recordUsage('failed'); return ctx.finishFailed(curTask(), breakerReason, sessionId, sessionFile, totUsage) }
      if (errText && !ctx.signal.aborted) { recordUsage('failed'); return ctx.finishFailed(curTask(), `上游模型请求中断：${errText}`, sessionId, sessionFile, totUsage) }
      if (ctx.signal.aborted) { recordUsage('cancelled'); return cancelOut(sessionId, sessionFile) }
      const changedFiles = initial.mode === 'coding' ? await collectForkPointChangedFiles(initial.workDir) : []
      const finalPatches = initial.mode === 'coding' && patches.length === 0 ? await collectGitDeliveryPatches(initial.workDir) : patches
      const delivery: DeliveryCard = { summary: assistantText.trim() || '任务已完成', changedFiles, patches: finalPatches, verifyResults, durationMs: Date.now() - t0, tokens: { input: totUsage.input, output: totUsage.output, total: totUsage.total }, costTotal: totCost, ...(sandbox ? { sandboxMode: sandbox.mode } : {}), sessionId }
      const done = ctx.upsert({ ...curTask(), status: 'completed', phase: undefined, nextRetryAt: undefined, sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: totUsage, endedAt, delivery })
      recordUsage('completed')
      ctx.appender.append({ id: `task:ended:${initial.id}${initial.reworkCount ? `:r${initial.reworkCount}` : ''}`, at: endedAt, stream: `ticket:${initial.id}`, type: 'ticket.ended', source: { kind: 'system', ref: 'task-runner' }, evidence: [{ kind: 'event', ref: `session:${sessionId}` }], taint: 'trusted', payload: { ticketId: initial.id, outcome: 'completed', mode: initial.mode, changedFiles, sessionId } })
      ctx.bus.emit('task.completed', done, endedAt); return done
    }
  } catch (err) {
    activeCleanup?.(); stream.flushText()
    const cur = curTask()
    if (ctx.isClosed() || ctx.signal.aborted) return cancelOut(cur.sessionId ?? '', cur.sessionFile)
    return ctx.finishFailed(cur, err instanceof Error ? err.message : String(err), cur.sessionId, cur.sessionFile, totUsage)
  } finally {
    activeCleanup?.(); ctx.unregisterPiSession(initial.id); stream.dispose()
    if (taskTempDir) { try { rmSync(taskTempDir, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
}
