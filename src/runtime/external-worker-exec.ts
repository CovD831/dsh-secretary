/** 外部异构 CLI Worker 执行器：全量轨迹落盘、PGID 跟踪、胶囊注入、限流退避续跑、4 段 Diff 复核与统一记账。 */
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { evaluateChangedPaths } from '../judgement/gates/changed-paths.ts'
import { evaluateDiffReview } from '../judgement/gates/diff-review.ts'
import { extractPreToolGuardPolicy } from '../modules/flywheel.ts'
import type { ModuleStage } from '../modules/types.ts'
import type { Settings } from '../policy.ts'
import type { SpineAppender } from '../spine/types.ts'
import { createExternalTraceRecorder } from '../trace/external-recorder.ts'
import { cleanupClaudePreToolHook, prepareClaudePreToolHook, type PreparedClaudePreToolHook } from './cli-adapters/claude-pretool-hook.ts'
import { runExternalWorker } from './cli-adapters/registry.ts'
import type { ExternalHarnessId, ExternalTokenUsage } from './cli-adapters/types.ts'
import { runSettleDiffPipeline, type PostHocDepositEntry } from './diff-review-pipeline.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { collectForkPointChangedFiles, collectForkPointDiffSummary } from './git-diff.ts'
import type { IsolatedDiffReviewer } from './isolated-verifier.ts'
import { isQuotaRateLimitError } from './long-run-control.ts'
import type { ProviderManager } from './providers.ts'
import { createSandboxedBashOperations } from './sandbox.ts'
import { buildCapabilityPrompt, EXTERNAL_CAPABILITY_SPEND_PATTERNS, resolveCapabilitySandboxOpts } from './capabilities.ts'
import {
  computeBillableTaskTokens, type DeliveryCard, type DiffLineComment, type TaskRecord,
  type TaskTokenUsage, type VerifyCommandOutcome,
} from './worker-guard.ts'
import {
  appendUsageRecordedEvent, awaitQuotaBackoff, createDiffReviewTracker, createTaskStreamEmitter, injectCodingCapsule,
} from './worker-pi-exec.ts'
import { collectGitDeliveryPatches } from './worktree-delivery.ts'

const TRANSIENT_JUNK_RE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$|(?:^|\/)\.DS_Store$/
const MAX_QUOTA_RETRIES = 3

export function filterTransientChangedFiles(paths: readonly string[]): string[] {
  return paths.map(p => p.trim()).filter(p => Boolean(p) && !TRANSIENT_JUNK_RE.test(p))
}

export const gitChangedFiles = collectForkPointChangedFiles

export function buildDiffCommentReworkPrompt(comment: DiffLineComment, originalPrompt: string): string {
  const orig = originalPrompt.trim().slice(0, 600)
  return [
    `老板对当前 worktree 分支的 Diff 提出了行内修改批注，请直接在当前工作目录原分支上完成修改并运行验证：`,
    `- 目标文件：${comment.path}`, `- 批注行号：第 ${comment.line} 行`, `- 批注内容：${comment.comment}`,
    orig ? `\n原始任务背景：${orig}` : '',
  ].filter(Boolean).join('\n')
}

export async function runVerifyCommandsInWorkdir(
  workDir: string, commands: readonly string[], sandboxOps?: BashOperations, signal?: AbortSignal,
): Promise<VerifyCommandOutcome[]> {
  if (commands.length === 0) return []
  const ops = sandboxOps ?? createSandboxedBashOperations(workDir).operations
  const results: VerifyCommandOutcome[] = []
  for (const cmd of commands) {
    let out = ''
    const res = await ops.exec(cmd, workDir, { onData: buf => { out += buf.toString('utf8') }, ...(signal ? { signal } : {}), timeout: 120 })
    results.push({ command: cmd, exitCode: res.exitCode, outputTail: out.slice(-800) })
  }
  return results
}

export function toTaskTokenUsage(raw?: ExternalTokenUsage): TaskTokenUsage | undefined {
  if (!raw) return undefined
  const input = raw.input ?? 0, output = raw.output ?? 0
  const total = raw.total ?? (input + output + (raw.cachedInput ?? 0) + (raw.cacheWrite ?? 0))
  const usage = { input, output, total, ...(raw.cachedInput !== undefined ? { cacheRead: raw.cachedInput } : {}), ...(raw.cacheWrite !== undefined ? { cacheWrite: raw.cacheWrite } : {}) }
  return { ...usage, billable: computeBillableTaskTokens(usage) }
}

export function mergeTokenUsage(a?: ExternalTokenUsage, b?: ExternalTokenUsage): ExternalTokenUsage | undefined {
  if (!a && !b) return undefined
  const input = (a?.input ?? 0) + (b?.input ?? 0), output = (a?.output ?? 0) + (b?.output ?? 0)
  const cachedInput = (a?.cachedInput !== undefined || b?.cachedInput !== undefined) ? (a?.cachedInput ?? 0) + (b?.cachedInput ?? 0) : undefined
  const cacheWrite = (a?.cacheWrite !== undefined || b?.cacheWrite !== undefined) ? (a?.cacheWrite ?? 0) + (b?.cacheWrite ?? 0) : undefined
  const totalOf = (u?: ExternalTokenUsage) => (u ? (u.total ?? ((u.input ?? 0) + (u.output ?? 0) + (u.cachedInput ?? 0) + (u.cacheWrite ?? 0))) : 0)
  return { input, output, ...(cachedInput !== undefined ? { cachedInput } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}), total: totalOf(a) + totalOf(b) }
}

export interface ExecuteExternalTaskContext {
  readonly task: TaskRecord; readonly prompt: string; readonly resumeSessionId?: string; readonly declaredPaths?: readonly string[]
  readonly verifyCommands: readonly string[]; readonly signal: AbortSignal; readonly shutdownSignal?: AbortSignal
  readonly idleTimeoutMs?: number; readonly maxTokens?: number; readonly maxTurns?: number
  readonly quotaBackoffBaseMs?: number; readonly quotaBackoffMaxMs?: number
  readonly stateDir: string; readonly sessionsDir?: string; readonly memoryDir?: string
  readonly bus: RuntimeEventBus; readonly appender: SpineAppender; readonly getSettings: () => Settings
  readonly providers?: ProviderManager; readonly getTask: (id: string) => TaskRecord | undefined
  readonly upsert: (rec: TaskRecord) => TaskRecord
  readonly finishFailed: (initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string, tokens?: TaskTokenUsage) => TaskRecord
  readonly isClosed: () => boolean; readonly now: () => Date
  readonly diffReviewStage?: ModuleStage; readonly deposits?: readonly PostHocDepositEntry[]
  readonly onBackgroundReview?: (p: Promise<void>) => void; readonly setActivePgid?: (id: string, pgid: number | null) => void
  readonly runDiffReview?: IsolatedDiffReviewer
}

export async function executeExternalTask(ctx: ExecuteExternalTaskContext): Promise<TaskRecord> {
  const t0 = Date.now(), harness = ctx.task.harness as ExternalHarnessId, settings = ctx.getSettings()
  const baseOverride = settings.harnesses?.overrides?.[harness]
  const providerId = ctx.task.provider ?? baseOverride?.providerId
  const override = {
    ...(baseOverride ?? {}),
    ...(ctx.task.model ? { model: ctx.task.model } : {}),
    ...(ctx.task.effort ? { effort: ctx.task.effort } : {}),
    ...(providerId ? { providerId } : {}),
    ...(ctx.task.strictIsolation !== undefined ? { strictIsolation: ctx.task.strictIsolation } : {}),
  }
  const overrideEnv = providerId ? ctx.providers?.resolveExternalCliEnv(providerId, harness) : undefined
  const capSandbox = resolveCapabilitySandboxOpts(ctx.task.capabilities)
  const capPrompt = buildCapabilityPrompt(ctx.task.capabilities, ctx.task.workDir)
  const taskTempDir = join(ctx.stateDir, 'task-tmp', ctx.task.id)
  const sandbox = ctx.task.mode === 'coding' ? createSandboxedBashOperations(ctx.task.workDir, { tempDir: taskTempDir }) : undefined
  const defaultTimeoutMs = ctx.task.mode === 'readonly' ? 180_000 : 600_000
  const traceFile = ctx.task.externalTracePath ?? join(ctx.sessionsDir ?? join(ctx.stateDir, 'sessions'), `${ctx.task.id}.jsonl`)
  const traceRec = createExternalTraceRecorder({
    sessionId: ctx.task.id, workDir: ctx.task.workDir, harness,
    ...(override?.model ? { model: override.model } : {}), filePath: traceFile, now: ctx.now,
  })
  const curTask = () => ctx.getTask(ctx.task.id) ?? ctx.task
  const patchTask = (p: Partial<TaskRecord>) => (ctx.isClosed() ? undefined : ctx.upsert({ ...curTask(), ...p }))
  patchTask({ sessionFile: traceFile, externalTracePath: traceFile })

  let sessionId = ctx.task.externalSessionId, persistedSid = ctx.task.externalSessionId
  let totalTokens: ExternalTokenUsage | undefined, totalCost = 0
  let preparedHook: PreparedClaudePreToolHook | undefined
  const observedTools: Array<{ tool: string; hasDiff?: boolean }> = []
  const stream = createTaskStreamEmitter(ctx.bus, ctx.task.id)
  const persistSessionId = (sid: string): void => {
    if (!sid) return
    sessionId = sid
    if (sid === persistedSid) return
    persistedSid = sid
    try { const cur = curTask(); if (cur.externalSessionId !== sid) ctx.upsert({ ...cur, externalSessionId: sid }) } catch { /* ignore */ }
  }
  const clearPgid = () => { try { ctx.setActivePgid?.(ctx.task.id, null) } catch { /* ignore */ } }
  const recordUsage = (usage: TaskTokenUsage | undefined, outcome: string) => {
    if (!usage || ctx.isClosed()) return
    appendUsageRecordedEvent(ctx.appender, {
      task: curTask(), tokens: usage, ...(override?.model ? { model: override.model } : {}),
      costTotal: totalCost, durationMs: Date.now() - t0, ...(sessionId ? { sessionRef: `external-session:${sessionId}` } : {}), outcome,
    }, ctx.now().toISOString())
  }
  const handleAbortOrClose = (tok?: ExternalTokenUsage): TaskRecord | undefined => {
    const usage = toTaskTokenUsage(tok)
    if (ctx.isClosed()) {
      const rec: TaskRecord = { ...curTask(), status: 'cancelled', phase: undefined, nextRetryAt: undefined, activePgid: undefined, ...(sessionId ? { externalSessionId: sessionId } : {}), ...(usage ? { tokens: usage } : {}), endedAt: ctx.now().toISOString() }
      if (sessionId) { try { ctx.upsert(rec) } catch { /* ignore */ } }
      return rec
    }
    if (ctx.signal.aborted) {
      recordUsage(usage, 'cancelled')
      const cancelled = ctx.upsert({ ...curTask(), status: 'cancelled', phase: undefined, nextRetryAt: undefined, activePgid: undefined, ...(sessionId ? { externalSessionId: sessionId } : {}), ...(usage ? { tokens: usage } : {}), endedAt: ctx.now().toISOString() })
      ctx.bus.emit('task.cancelled', cancelled); return cancelled
    }
    return undefined
  }
  const runOnce = async (prompt: string, resumeSessionId?: string) => {
    try {
      return await runExternalWorker({
        harness, taskId: ctx.task.id, mode: ctx.task.mode, workDir: ctx.task.workDir, prompt,
        ...(resumeSessionId ? { resumeSessionId } : {}), tempDir: taskTempDir, timeoutMs: defaultTimeoutMs,
        ...(capSandbox.extraWriteDirs.length ? { extraWriteDirs: capSandbox.extraWriteDirs } : {}),
        ...(capSandbox.preserveXdgConfig ? { preserveXdgConfig: true } : {}),
        ...(preparedHook ? { preToolHook: { command: preparedHook.command, matcher: preparedHook.matcher } } : {}),
        ...(ctx.idleTimeoutMs !== undefined ? { idleTimeoutMs: ctx.idleTimeoutMs } : {}),
        ...(ctx.maxTokens !== undefined ? { maxTokens: ctx.maxTokens } : {}), ...(ctx.maxTurns !== undefined ? { maxTurns: ctx.maxTurns } : {}),
        ...(overrideEnv ? { env: overrideEnv } : {}), signal: ctx.signal, ...(override ? { config: override } : {}),
        onSessionId: persistSessionId, onPgid: pgid => { try { ctx.setActivePgid?.(ctx.task.id, pgid) } catch { /* ignore */ } },
        onText: delta => stream.pushText(delta),
        onUsage: (u, cost) => { const tu = toTaskTokenUsage(mergeTokenUsage(totalTokens, u)); if (tu) stream.emitUsage(tu, cost !== undefined ? totalCost + cost : totalCost) },
        onTool: ev => {
          if (ev.phase === 'start') observedTools.push({ tool: ev.name })
          traceRec.recordToolEvent(ev)
          ctx.bus.emit('task.tool', { id: ctx.task.id, phase: ev.phase, toolName: ev.name, ...(ev.summary ? { summary: ev.summary } : {}), ...(ev.isError !== undefined ? { isError: ev.isError } : {}) })
        },
      })
    } finally { clearPgid() }
  }

  try {
    const declaredPaths = ctx.declaredPaths?.length ? ctx.declaredPaths : ctx.task.declaredPaths
    if (harness === 'claude' && ctx.task.mode === 'coding') {
      const basePolicy = extractPreToolGuardPolicy(ctx.deposits)
      const spendForbids = ctx.task.spendGateApproved ? [] : EXTERNAL_CAPABILITY_SPEND_PATTERNS
      preparedHook = prepareClaudePreToolHook({
        stateDir: ctx.stateDir, taskId: ctx.task.id, workDir: ctx.task.workDir,
        policy: { ...basePolicy, forbidPatterns: [...basePolicy.forbidPatterns, ...spendForbids] },
        ...(declaredPaths?.length ? { declaredPaths } : {}),
      })
    }
    traceRec.recordUserPrompt(ctx.prompt)
    const promptWithCap = capPrompt ? `${capPrompt}\n\n${ctx.prompt}` : ctx.prompt
    const { fullPrompt } = ctx.resumeSessionId ? { fullPrompt: promptWithCap } : await injectCodingCapsule(ctx.task, promptWithCap, ctx.memoryDir, declaredPaths)
    let quotaRetryCount = 0, res
    while (true) {
      const hasResumeSid = quotaRetryCount > 0 && Boolean(sessionId)
      res = await runOnce(hasResumeSid ? '[系统恢复] 限流退避窗口已过，请基于当前工作区现状继续完成任务。' : fullPrompt, quotaRetryCount > 0 ? sessionId : ctx.resumeSessionId)
      if (res.externalSessionId) persistSessionId(res.externalSessionId)
      totalTokens = mergeTokenUsage(totalTokens, res.tokens); totalCost += res.costTotal ?? 0
      if (res.summary) traceRec.recordAssistantText(res.summary, res.tokens, res.costTotal)
      const stopped = handleAbortOrClose(totalTokens)
      if (stopped) { traceRec.recordFinish({ ...res, tokens: totalTokens, costTotal: totalCost }); return stopped }
      const failed = res.exitCode !== 0 || Boolean(res.error)
      const qErr = failed ? (res.quotaLimited ?? (isQuotaRateLimitError(res.error ?? '') ? { reason: res.error! } : undefined)) : undefined
      if (qErr && quotaRetryCount < MAX_QUOTA_RETRIES && !ctx.signal.aborted && !ctx.isClosed()) {
        stream.flushText()
        const wait = await awaitQuotaBackoff({
          retryCount: quotaRetryCount, retryAfterMs: qErr.retryAfterMs, baseMs: ctx.quotaBackoffBaseMs, maxMs: ctx.quotaBackoffMaxMs,
          signal: ctx.signal, bus: ctx.bus, stream, now: ctx.now, upsertPatch: p => patchTask({ ...p, ...(sessionId ? { externalSessionId: sessionId } : {}) }),
        })
        quotaRetryCount = wait.nextCount
        const stoppedWait = handleAbortOrClose(totalTokens)
        if (!wait.resumed || stoppedWait) { traceRec.recordFinish({ ...res, tokens: totalTokens, costTotal: totalCost }); return stoppedWait ?? handleAbortOrClose(totalTokens)! }
        continue
      }
      if (res.exitCode !== 0 || Boolean(res.error)) {
        stream.flushText(); traceRec.recordFinish({ ...res, tokens: totalTokens, costTotal: totalCost })
        const tu = toTaskTokenUsage(totalTokens); recordUsage(tu, 'failed')
        const cur = sessionId ? ctx.upsert({ ...curTask(), externalSessionId: sessionId, phase: undefined, nextRetryAt: undefined }) : curTask()
        return ctx.finishFailed(cur, res.error || `${harness} exited with code ${res.exitCode}`, undefined, traceFile, tu)
      }
      break
    }

    let verifyResults: VerifyCommandOutcome[] = [], changedFiles: string[] = [], patches: Array<{ path: string; patch: string }> = [], unaddressedBlockers: string[] = []
    const reviewStage = ctx.diffReviewStage ?? 'observe'
    const diffTracker = createDiffReviewTracker({ appender: ctx.appender, bus: ctx.bus, stage: reviewStage, getTask: curTask, upsert: ctx.upsert, isClosed: ctx.isClosed, now: ctx.now })
    if (ctx.task.mode === 'coding') {
      const collectState = async () => {
        verifyResults = await runVerifyCommandsInWorkdir(ctx.task.workDir, ctx.verifyCommands, sandbox?.operations, ctx.signal)
        changedFiles = await gitChangedFiles(ctx.task.workDir); patches = await collectGitDeliveryPatches(ctx.task.workDir)
        return verifyResults
      }
      await collectState()
      const usePipeline = Boolean(ctx.diffReviewStage || ctx.deposits?.length || ctx.providers || settings.harnesses?.defaults?.diffReview)
      if (usePipeline) {
        const diffRes = await runSettleDiffPipeline({
          taskId: ctx.task.id, taskPrompt: ctx.task.prompt, workDir: ctx.task.workDir, stateDir: ctx.stateDir, stage: reviewStage, deposits: ctx.deposits,
          getSettings: ctx.getSettings, providers: ctx.providers, verifyResults, signal: ctx.signal,
          shutdownSignal: ctx.shutdownSignal ?? ctx.signal, onPhase: p => { patchTask({ phase: p }); stream.emitPhase(p) },
          onBackgroundReview: ctx.onBackgroundReview, onObserveComplete: diffTracker.onObserveComplete,
          ...(ctx.runDiffReview ? { runPiReview: ctx.runDiffReview } : {}),
          canRework: Boolean(sessionId), recollectVerify: collectState,
          rework: async rwPrompt => {
            const rwRes = await runOnce(rwPrompt, sessionId!)
            if (rwRes.externalSessionId) persistSessionId(rwRes.externalSessionId)
            totalTokens = mergeTokenUsage(totalTokens, rwRes.tokens); totalCost += rwRes.costTotal ?? 0
            if (rwRes.summary) traceRec.recordAssistantText(rwRes.summary, rwRes.tokens, rwRes.costTotal); res = rwRes
            if (ctx.signal.aborted || ctx.isClosed()) return { ok: false, aborted: true }
            return rwRes.exitCode !== 0 || Boolean(rwRes.error) ? { ok: false, error: rwRes.error || `${harness} rework exited with code ${rwRes.exitCode}` } : { ok: true }
          },
        })
        if (!diffRes.aborted && diffRes.lastResult) diffTracker.recordSync(diffRes.lastResult)
        if (diffRes.aborted) { const s = handleAbortOrClose(totalTokens); if (s) return s }
        if (!diffRes.ok) unaddressedBlockers = [diffRes.error ?? 'Diff 复核未通过']
      } else if (changedFiles.length > 0 && ctx.runDiffReview && !ctx.signal.aborted && !ctx.isClosed()) {
        const review = await ctx.runDiffReview({ taskPrompt: ctx.task.prompt, workDir: ctx.task.workDir, codeChangedPaths: changedFiles, changedPaths: changedFiles, changedCodeLines: patches.reduce((n, p) => n + p.patch.split('\n').length, 0), verifySummary: verifyResults.map(r => `$ ${r.command} => exit ${r.exitCode}`).join('\n') })
        const v = evaluateDiffReview({ workflowRiskTier: 'elevated', codeChangedPaths: changedFiles, changedPaths: changedFiles, review })
        const at = ctx.now().toISOString()
        diffTracker.setFallback(v.kind === 'unmeasured' ? { kind: 'unmeasured', cause: v.cause, detail: v.detail, tier: 'elevated', harness: 'pi', mode: 'isolated-fallback', at }
          : v.kind === 'deny' ? { kind: 'deny', detail: v.blockers.join('; '), tier: 'elevated', harness: 'pi', mode: 'isolated-fallback', at }
          : { kind: 'allow', ...(review.status === 'ok' && review.summary ? { detail: review.summary } : {}), tier: 'elevated', harness: 'pi', mode: 'isolated-fallback', at })
        const blockers = review.status === 'ok' && review.verdict === 'request_changes' ? review.findings.filter(f => f.severity === 'critical' || f.severity === 'high') : []
        if (blockers.length > 0) {
          const lines = blockers.map(b => `- [${b.severity}] ${b.file}${b.line ? `:${b.line}` : ''}: ${b.issue}`)
          if (sessionId) {
            const rwRes = await runOnce(['独立对抗 Diff 复核发现阻断问题，请在当前目录修复并重新验证：', ...lines].join('\n'), sessionId)
            if (rwRes.externalSessionId) persistSessionId(rwRes.externalSessionId)
            totalTokens = mergeTokenUsage(totalTokens, rwRes.tokens); totalCost += rwRes.costTotal ?? 0
            const s2 = handleAbortOrClose(totalTokens); if (s2) return s2
            if (rwRes.exitCode !== 0 || Boolean(rwRes.error)) return ctx.finishFailed(curTask(), rwRes.error || `${harness} rework exited with code ${rwRes.exitCode}`, undefined, traceFile, toTaskTokenUsage(totalTokens))
            res = rwRes; await collectState()
          } else unaddressedBlockers = lines
        }
      }
      const cpDep = ctx.deposits?.find(d => (d.id === 'verify.changed-paths' || d.manifest.id === 'verify.changed-paths') && (d.stage === 'active' || d.stage === 'enforce'))
      if (cpDep && declaredPaths?.length && !ctx.isClosed()) {
        const diff = await collectForkPointDiffSummary(ctx.task.workDir)
        if (diff.changedFiles.length > 0 || diff.gitDirty === null) {
          const cpV = evaluateChangedPaths({ declaredPaths, sessionDiffPaths: null, gitDirtyPaths: diff.gitDirty, untrackedPaths: diff.untracked, toolCalls: diff.gitDirty !== null ? [] : observedTools })
          ctx.appender.append({
            id: `mod:inv:${cpDep.id}:${ctx.task.id}:${Date.now()}`, at: ctx.now().toISOString(), stream: `ticket:${ctx.task.id}`, type: 'module.invoked',
            source: { kind: 'system', ref: `module:${cpDep.id}` }, evidence: [], taint: 'trusted',
            payload: { moduleId: cpDep.id, hook: 'post_hoc', stage: cpDep.stage, outcome: cpV.kind === 'allow' ? 'allow' : cpV.kind === 'deny' ? 'deny' : 'unmeasured', ...(cpV.kind === 'deny' ? { wouldBlock: true, reason: cpV.blockers.join('；') } : cpV.kind === 'unmeasured' ? { reason: `${cpV.cause}: ${cpV.detail}` } : {}), taskId: ctx.task.id },
          })
          if (cpV.kind === 'deny') unaddressedBlockers.push(...cpV.blockers)
          else if (cpV.kind === 'unmeasured' && cpDep.stage === 'enforce') unaddressedBlockers.push(`verify.changed-paths unmeasured (${cpV.cause}): ${cpV.detail}`)
        }
      }
    }

    const stoppedFinal = handleAbortOrClose(totalTokens); if (stoppedFinal) return stoppedFinal
    stream.flushText()
    const tokenUsage = toTaskTokenUsage(totalTokens)
    if (tokenUsage) stream.emitUsage(tokenUsage, totalCost)
    traceRec.recordFinish({ ...res, tokens: totalTokens, costTotal: totalCost })
    const blockerNote = unaddressedBlockers.length > 0 ? `\n\n[Diff 复核阻断]\n${unaddressedBlockers.join('\n')}` : ''
    const latestDiffReview = diffTracker.latest()
    const delivery: DeliveryCard = {
      summary: (res.summary || '任务已完成') + blockerNote, changedFiles, patches, verifyResults, durationMs: Date.now() - t0,
      tokens: { input: tokenUsage?.input ?? 0, output: tokenUsage?.output ?? 0, total: tokenUsage?.total ?? 0 },
      costTotal: totalCost, sandboxMode: res.sandboxMode, preToolGuardStatus: res.preToolGuardStatus ?? 'unmeasured', harness,
      ...(latestDiffReview ? { diffReview: latestDiffReview } : {}), ...(sessionId ? { sessionId } : {}),
    }
    const failedVerify = verifyResults.filter(v => v.exitCode !== 0)
    if (failedVerify.length > 0 || unaddressedBlockers.length > 0) {
      recordUsage(tokenUsage, 'failed')
      const reasons = [...(failedVerify.length > 0 ? [`验证命令失败：${failedVerify.map(v => `${v.command} (exit ${v.exitCode})`).join('; ')}`] : []), ...(unaddressedBlockers.length > 0 ? [`Diff 复核发现阻断问题：\n${unaddressedBlockers.join('\n')}`] : [])]
      const cur = ctx.upsert({ ...curTask(), phase: undefined, nextRetryAt: undefined, ...(sessionId ? { externalSessionId: sessionId } : {}), ...(tokenUsage ? { tokens: tokenUsage } : {}), delivery })
      return ctx.finishFailed(cur, reasons.join('\n'), undefined, traceFile, tokenUsage)
    }
    const endedAt = ctx.now().toISOString()
    const done = ctx.upsert({ ...curTask(), status: 'completed', phase: undefined, nextRetryAt: undefined, activePgid: undefined, ...(sessionId ? { externalSessionId: sessionId } : {}), ...(tokenUsage ? { tokens: tokenUsage } : {}), endedAt, delivery })
    recordUsage(tokenUsage, 'completed')
    ctx.appender.append({
      id: `task:ended:${ctx.task.id}${ctx.task.reworkCount ? `:r${ctx.task.reworkCount}` : ''}`, at: endedAt, stream: `ticket:${ctx.task.id}`, type: 'ticket.ended',
      source: { kind: 'system', ref: 'task-runner' }, evidence: sessionId ? [{ kind: 'event', ref: `external-session:${sessionId}` }] : [], taint: 'trusted',
      payload: { ticketId: ctx.task.id, outcome: 'completed', mode: ctx.task.mode, harness, changedFiles, ...(sessionId ? { externalSessionId: sessionId } : {}) },
    })
    ctx.bus.emit('task.completed', done, endedAt); return done
  } catch (err) {
    clearPgid(); stream.flushText()
    return ctx.finishFailed(curTask(), err instanceof Error ? err.message : String(err), undefined, traceFile, toTaskTokenUsage(totalTokens))
  } finally {
    clearPgid(); stream.dispose()
    if (preparedHook) cleanupClaudePreToolHook(preparedHook.hookDir)
    if (taskTempDir) { try { rmSync(taskTempDir, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
}
