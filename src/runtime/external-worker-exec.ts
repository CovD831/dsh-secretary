/** 外部异构 CLI Worker 执行器、结单验证与行内 Diff 批注返工辅助。 */
import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import type { Settings } from '../policy.ts'
import type { SpineAppender } from '../spine/types.ts'
import { runExternalWorker } from './cli-adapters/registry.ts'
import type { ExternalHarnessId, ExternalTokenUsage } from './cli-adapters/types.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { IsolatedDiffReviewer } from './isolated-verifier.ts'
import type { ProviderManager } from './providers.ts'
import { createSandboxedBashOperations } from './sandbox.ts'
import {
  computeBillableTaskTokens,
  type DeliveryCard,
  type DiffLineComment,
  type TaskRecord,
  type TaskTokenUsage,
  type VerifyCommandOutcome,
} from './worker-guard.ts'
import { collectGitDeliveryPatches } from './worktree-delivery.ts'

const execFileAsync = promisify(execFile)
const TRANSIENT_JUNK_RE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$|(?:^|\/)\.DS_Store$/

export function filterTransientChangedFiles(paths: readonly string[]): string[] {
  return paths.map(p => p.trim()).filter(p => Boolean(p) && !TRANSIENT_JUNK_RE.test(p))
}

export async function gitChangedFiles(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', timeout: 5000 })
    return filterTransientChangedFiles(stdout.split(/\r?\n/).filter(Boolean).map(l => l.slice(3)))
  } catch { return [] }
}

/** 构造行内 Diff 批注返工提示词，要求直接在当前 worktree 原分支修改并验证。 */
export function buildDiffCommentReworkPrompt(comment: DiffLineComment, originalPrompt: string): string {
  const orig = originalPrompt.trim().slice(0, 600)
  return [
    `老板对当前 worktree 分支的 Diff 提出了行内修改批注，请直接在当前工作目录原分支上完成修改并运行验证：`,
    `- 目标文件：${comment.path}`,
    `- 批注行号：第 ${comment.line} 行`,
    `- 批注内容：${comment.comment}`,
    orig ? `\n原始任务背景：${orig}` : '',
  ].filter(Boolean).join('\n')
}

export async function runVerifyCommandsInWorkdir(
  workDir: string,
  commands: readonly string[],
  sandboxOps?: BashOperations,
  signal?: AbortSignal,
): Promise<VerifyCommandOutcome[]> {
  if (commands.length === 0) return []
  const ops = sandboxOps ?? createSandboxedBashOperations(workDir).operations
  const results: VerifyCommandOutcome[] = []
  for (const cmd of commands) {
    let out = ''
    const res = await ops.exec(cmd, workDir, {
      onData: buf => { out += buf.toString('utf8') },
      ...(signal ? { signal } : {}),
      timeout: 120,
    })
    results.push({ command: cmd, exitCode: res.exitCode, outputTail: out.slice(-800) })
  }
  return results
}

function toTaskTokenUsage(raw?: ExternalTokenUsage): TaskTokenUsage | undefined {
  if (!raw) return undefined
  const input = raw.input ?? 0
  const output = raw.output ?? 0
  const total = raw.total ?? (input + output)
  const usage = { input, output, ...(raw.cachedInput !== undefined ? { cacheRead: raw.cachedInput } : {}), total }
  return { ...usage, billable: computeBillableTaskTokens(usage) }
}

function mergeTokenUsage(a?: ExternalTokenUsage, b?: ExternalTokenUsage): ExternalTokenUsage | undefined {
  if (!a && !b) return undefined
  const input = (a?.input ?? 0) + (b?.input ?? 0)
  const output = (a?.output ?? 0) + (b?.output ?? 0)
  const hasCached = a?.cachedInput !== undefined || b?.cachedInput !== undefined
  const cachedInput = hasCached ? (a?.cachedInput ?? 0) + (b?.cachedInput ?? 0) : undefined
  const total = (a?.total ?? ((a?.input ?? 0) + (a?.output ?? 0))) + (b?.total ?? ((b?.input ?? 0) + (b?.output ?? 0)))
  return { input, output, ...(cachedInput !== undefined ? { cachedInput } : {}), total }
}

export interface ExecuteExternalTaskContext {
  readonly task: TaskRecord
  readonly prompt: string
  readonly resumeSessionId?: string
  readonly verifyCommands: readonly string[]
  readonly signal: AbortSignal
  readonly stateDir: string
  readonly bus: RuntimeEventBus
  readonly appender: SpineAppender
  readonly getSettings: () => Settings
  readonly providers?: Pick<ProviderManager, 'resolveExternalCliEnv'>
  readonly getTask: (id: string) => TaskRecord | undefined
  readonly upsert: (rec: TaskRecord) => TaskRecord
  readonly finishFailed: (initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string, tokens?: TaskTokenUsage) => TaskRecord
  readonly isClosed: () => boolean
  readonly now: () => Date
  readonly runDiffReview?: IsolatedDiffReviewer
}

export async function executeExternalTask(ctx: ExecuteExternalTaskContext): Promise<TaskRecord> {
  const t0 = Date.now()
  const harness = ctx.task.harness as ExternalHarnessId
  const override = ctx.getSettings().harnesses?.overrides?.[harness]
  const overrideEnv = override?.providerId ? ctx.providers?.resolveExternalCliEnv(override.providerId, harness) : undefined
  const taskTempDir = join(ctx.stateDir, 'task-tmp', ctx.task.id)
  const sandbox = ctx.task.mode === 'coding'
    ? createSandboxedBashOperations(ctx.task.workDir, { tempDir: taskTempDir })
    : undefined
  const defaultTimeoutMs = ctx.task.mode === 'readonly' ? 180_000 : 600_000

  try {
    const runOnce = (prompt: string, resumeSessionId?: string) => runExternalWorker({
      harness,
      taskId: ctx.task.id,
      mode: ctx.task.mode,
      workDir: ctx.task.workDir,
      prompt,
      ...(resumeSessionId ? { resumeSessionId } : {}),
      tempDir: taskTempDir,
      timeoutMs: defaultTimeoutMs,
      ...(overrideEnv ? { env: overrideEnv } : {}),
      signal: ctx.signal,
      ...(override ? { config: override } : {}),
      onTool: ev => ctx.bus.emit('task.tool', {
        id: ctx.task.id,
        phase: ev.phase,
        toolName: ev.name,
        ...(ev.summary ? { summary: ev.summary } : {}),
        ...(ev.isError !== undefined ? { isError: ev.isError } : {}),
      }),
    })

    let res = await runOnce(ctx.prompt, ctx.resumeSessionId)
    let sessionId = res.externalSessionId ?? ctx.task.externalSessionId
    let totalTokens = res.tokens
    let totalCost = res.costTotal ?? 0
    const handleAbortOrClose = (tok?: ExternalTokenUsage): TaskRecord | undefined => {
      const usage = toTaskTokenUsage(tok)
      if (ctx.isClosed()) {
        return { ...ctx.task, status: 'cancelled', ...(sessionId ? { externalSessionId: sessionId } : {}), ...(usage ? { tokens: usage } : {}), endedAt: ctx.now().toISOString() }
      }
      if (ctx.signal.aborted) {
        const cancelled = ctx.upsert({ ...(ctx.getTask(ctx.task.id) ?? ctx.task), status: 'cancelled', ...(sessionId ? { externalSessionId: sessionId } : {}), ...(usage ? { tokens: usage } : {}), endedAt: ctx.now().toISOString() })
        ctx.bus.emit('task.cancelled', cancelled)
        return cancelled
      }
      return undefined
    }
    const stopped1 = handleAbortOrClose(totalTokens)
    if (stopped1) return stopped1
    if (res.exitCode !== 0 || Boolean(res.error)) {
      const cur = sessionId ? ctx.upsert({ ...(ctx.getTask(ctx.task.id) ?? ctx.task), externalSessionId: sessionId }) : ctx.task
      return ctx.finishFailed(cur, res.error || `${harness} exited with code ${res.exitCode}`, undefined, undefined, toTaskTokenUsage(totalTokens))
    }

    let verifyResults: VerifyCommandOutcome[] = []
    let changedFiles: string[] = []
    let patches: Array<{ path: string; patch: string }> = []
    if (ctx.task.mode === 'coding') {
      verifyResults = await runVerifyCommandsInWorkdir(ctx.task.workDir, ctx.verifyCommands, sandbox?.operations, ctx.signal)
      changedFiles = await gitChangedFiles(ctx.task.workDir)
      patches = await collectGitDeliveryPatches(ctx.task.workDir)

      if (changedFiles.length > 0 && ctx.runDiffReview && sessionId && !ctx.signal.aborted && !ctx.isClosed()) {
        const changedCodeLines = patches.reduce((n, p) => n + p.patch.split('\n').length, 0)
        const verifySummary = verifyResults.map(r => `$ ${r.command} => exit ${r.exitCode}`).join('\n')
        const review = await ctx.runDiffReview({
          taskPrompt: ctx.task.prompt, workDir: ctx.task.workDir,
          codeChangedPaths: changedFiles, changedPaths: changedFiles, changedCodeLines, verifySummary,
        })
        const blockers = review.status === 'ok' && review.verdict === 'request_changes'
          ? review.findings.filter(f => f.severity === 'critical' || f.severity === 'high')
          : []
        if (blockers.length > 0) {
          const reworkPrompt = [
            '独立对抗 Diff 复核发现阻断问题，请在当前目录修复并重新验证：',
            ...blockers.map(b => `- [${b.severity}] ${b.file}${b.line ? `:${b.line}` : ''}: ${b.issue}`),
          ].join('\n')
          const reworkRes = await runOnce(reworkPrompt, sessionId)
          sessionId = reworkRes.externalSessionId ?? sessionId
          totalTokens = mergeTokenUsage(totalTokens, reworkRes.tokens)
          totalCost += reworkRes.costTotal ?? 0
          const stopped2 = handleAbortOrClose(totalTokens)
          if (stopped2) return stopped2
          if (reworkRes.exitCode !== 0 || Boolean(reworkRes.error)) {
            const cur = sessionId ? ctx.upsert({ ...(ctx.getTask(ctx.task.id) ?? ctx.task), externalSessionId: sessionId }) : ctx.task
            return ctx.finishFailed(cur, reworkRes.error || `${harness} rework exited with code ${reworkRes.exitCode}`, undefined, undefined, toTaskTokenUsage(totalTokens))
          }
          res = reworkRes
          verifyResults = await runVerifyCommandsInWorkdir(ctx.task.workDir, ctx.verifyCommands, sandbox?.operations, ctx.signal)
          changedFiles = await gitChangedFiles(ctx.task.workDir)
          patches = await collectGitDeliveryPatches(ctx.task.workDir)
        }
      }
    }

    const stoppedFinal = handleAbortOrClose(totalTokens)
    if (stoppedFinal) return stoppedFinal

    const tokenUsage = toTaskTokenUsage(totalTokens)
    const delivery: DeliveryCard = {
      summary: res.summary || '任务已完成',
      changedFiles,
      patches,
      verifyResults,
      durationMs: Date.now() - t0,
      tokens: { input: tokenUsage?.input ?? 0, output: tokenUsage?.output ?? 0, total: tokenUsage?.total ?? 0 },
      costTotal: totalCost,
      sandboxMode: res.sandboxMode,
      preToolGuardStatus: res.preToolGuardStatus,
      harness,
      ...(sessionId ? { sessionId } : {}),
    }
    const failedVerify = verifyResults.filter(v => v.exitCode !== 0)
    if (failedVerify.length > 0) {
      const errMsg = `验证命令失败：${failedVerify.map(v => `${v.command} (exit ${v.exitCode})`).join('; ')}`
      const cur = ctx.upsert({
        ...(ctx.getTask(ctx.task.id) ?? ctx.task),
        ...(sessionId ? { externalSessionId: sessionId } : {}),
        ...(tokenUsage ? { tokens: tokenUsage } : {}),
        delivery,
      })
      return ctx.finishFailed(cur, errMsg, undefined, undefined, tokenUsage)
    }
    const endedAt = ctx.now().toISOString()
    const done = ctx.upsert({
      ...(ctx.getTask(ctx.task.id) ?? ctx.task),
      status: 'completed',
      ...(sessionId ? { externalSessionId: sessionId } : {}),
      ...(tokenUsage ? { tokens: tokenUsage } : {}),
      endedAt,
      delivery,
    })
    const eventSuffix = ctx.task.reworkCount ? `:r${ctx.task.reworkCount}` : ''
    ctx.appender.append({
      id: `task:ended:${ctx.task.id}${eventSuffix}`,
      at: endedAt,
      stream: `ticket:${ctx.task.id}`,
      type: 'ticket.ended',
      source: { kind: 'system', ref: 'task-runner' },
      evidence: sessionId ? [{ kind: 'event', ref: `external-session:${sessionId}` }] : [],
      taint: 'trusted',
      payload: { ticketId: ctx.task.id, outcome: 'completed', mode: ctx.task.mode, harness, changedFiles, ...(sessionId ? { externalSessionId: sessionId } : {}) },
    })
    ctx.bus.emit('task.completed', done, endedAt)
    return done
  } catch (err) {
    return ctx.finishFailed(ctx.task, err instanceof Error ? err.message : String(err))
  } finally {
    if (taskTempDir) { try { rmSync(taskTempDir, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
}
