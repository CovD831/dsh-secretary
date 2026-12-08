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

async function gitOut(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', timeout: 5000 })
  return stdout
}

async function resolveGitForkPoint(cwd: string, baseBranch?: string): Promise<string | undefined> {
  let base = baseBranch?.trim()
  if (!base) {
    const branch = (await gitOut(['symbolic-ref', '--short', 'HEAD'], cwd).catch(() => '')).trim()
    if (branch) base = (await gitOut(['config', '--get', `branch.${branch}.base`], cwd).catch(() => '')).trim()
  }
  if (base) {
    const mb = (await gitOut(['merge-base', base, 'HEAD'], cwd).catch(() => '')).trim()
    if (mb) return mb
  }
  return (await gitOut(['rev-parse', '--verify', 'HEAD'], cwd).catch(() => '')).trim() || undefined
}

export async function gitChangedFiles(cwd: string, baseBranch?: string): Promise<string[]> {
  try {
    const forkPoint = await resolveGitForkPoint(cwd, baseBranch)
    if (forkPoint) {
      const [diffOut, untrackedOut] = await Promise.all([
        gitOut(['diff', '--name-only', forkPoint], cwd),
        gitOut(['ls-files', '--others', '--exclude-standard'], cwd),
      ])
      return filterTransientChangedFiles([...new Set([...diffOut.split(/\r?\n/), ...untrackedOut.split(/\r?\n/)])])
    }
    const statusOut = await gitOut(['status', '--porcelain'], cwd)
    return filterTransientChangedFiles(statusOut.split(/\r?\n/).filter(Boolean).map(l => l.slice(3)))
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

export function toTaskTokenUsage(raw?: ExternalTokenUsage): TaskTokenUsage | undefined {
  if (!raw) return undefined
  const input = raw.input ?? 0, output = raw.output ?? 0
  const total = raw.total ?? (input + output + (raw.cachedInput ?? 0) + (raw.cacheWrite ?? 0))
  const usage = {
    input, output, total,
    ...(raw.cachedInput !== undefined ? { cacheRead: raw.cachedInput } : {}),
    ...(raw.cacheWrite !== undefined ? { cacheWrite: raw.cacheWrite } : {}),
  }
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

  let sessionId = ctx.task.externalSessionId
  let persistedSessionId = ctx.task.externalSessionId
  const curTask = () => ctx.getTask(ctx.task.id) ?? ctx.task
  const persistSessionId = (sid: string): void => {
    if (!sid) return
    sessionId = sid
    if (sid === persistedSessionId) return
    persistedSessionId = sid
    try {
      const cur = curTask()
      if (cur.externalSessionId !== sid) ctx.upsert({ ...cur, externalSessionId: sid })
    } catch { /* ignore teardown write failure */ }
  }

  try {
    const runOnce = (prompt: string, resumeSessionId?: string) => runExternalWorker({
      harness, taskId: ctx.task.id, mode: ctx.task.mode, workDir: ctx.task.workDir, prompt,
      ...(resumeSessionId ? { resumeSessionId } : {}), tempDir: taskTempDir, timeoutMs: defaultTimeoutMs,
      ...(overrideEnv ? { env: overrideEnv } : {}), signal: ctx.signal, ...(override ? { config: override } : {}),
      onSessionId: persistSessionId,
      onTool: ev => ctx.bus.emit('task.tool', {
        id: ctx.task.id, phase: ev.phase, toolName: ev.name,
        ...(ev.summary ? { summary: ev.summary } : {}), ...(ev.isError !== undefined ? { isError: ev.isError } : {}),
      }),
    })

    let res = await runOnce(ctx.prompt, ctx.resumeSessionId)
    if (res.externalSessionId) persistSessionId(res.externalSessionId)
    let totalTokens = res.tokens
    let totalCost = res.costTotal ?? 0
    const handleAbortOrClose = (tok?: ExternalTokenUsage): TaskRecord | undefined => {
      const usage = toTaskTokenUsage(tok)
      if (ctx.isClosed()) {
        const rec: TaskRecord = { ...curTask(), status: 'cancelled', ...(sessionId ? { externalSessionId: sessionId } : {}), ...(usage ? { tokens: usage } : {}), endedAt: ctx.now().toISOString() }
        if (sessionId) { try { ctx.upsert(rec) } catch { /* ignore */ } }
        return rec
      }
      if (ctx.signal.aborted) {
        const cancelled = ctx.upsert({ ...curTask(), status: 'cancelled', ...(sessionId ? { externalSessionId: sessionId } : {}), ...(usage ? { tokens: usage } : {}), endedAt: ctx.now().toISOString() })
        ctx.bus.emit('task.cancelled', cancelled)
        return cancelled
      }
      return undefined
    }
    const stopped1 = handleAbortOrClose(totalTokens)
    if (stopped1) return stopped1
    if (res.exitCode !== 0 || Boolean(res.error)) {
      const cur = sessionId ? ctx.upsert({ ...curTask(), externalSessionId: sessionId }) : curTask()
      return ctx.finishFailed(cur, res.error || `${harness} exited with code ${res.exitCode}`, undefined, undefined, toTaskTokenUsage(totalTokens))
    }

    let verifyResults: VerifyCommandOutcome[] = []
    let changedFiles: string[] = []
    let patches: Array<{ path: string; patch: string }> = []
    let unaddressedBlockers: string[] = []
    if (ctx.task.mode === 'coding') {
      verifyResults = await runVerifyCommandsInWorkdir(ctx.task.workDir, ctx.verifyCommands, sandbox?.operations, ctx.signal)
      changedFiles = await gitChangedFiles(ctx.task.workDir)
      patches = await collectGitDeliveryPatches(ctx.task.workDir)

      if (changedFiles.length > 0 && ctx.runDiffReview && !ctx.signal.aborted && !ctx.isClosed()) {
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
          const blockerLines = blockers.map(b => `- [${b.severity}] ${b.file}${b.line ? `:${b.line}` : ''}: ${b.issue}`)
          if (sessionId) {
            const reworkPrompt = ['独立对抗 Diff 复核发现阻断问题，请在当前目录修复并重新验证：', ...blockerLines].join('\n')
            const reworkRes = await runOnce(reworkPrompt, sessionId)
            if (reworkRes.externalSessionId) persistSessionId(reworkRes.externalSessionId)
            totalTokens = mergeTokenUsage(totalTokens, reworkRes.tokens)
            totalCost += reworkRes.costTotal ?? 0
            const stopped2 = handleAbortOrClose(totalTokens)
            if (stopped2) return stopped2
            if (reworkRes.exitCode !== 0 || Boolean(reworkRes.error)) {
              const cur = sessionId ? ctx.upsert({ ...curTask(), externalSessionId: sessionId }) : curTask()
              return ctx.finishFailed(cur, reworkRes.error || `${harness} rework exited with code ${reworkRes.exitCode}`, undefined, undefined, toTaskTokenUsage(totalTokens))
            }
            res = reworkRes
            verifyResults = await runVerifyCommandsInWorkdir(ctx.task.workDir, ctx.verifyCommands, sandbox?.operations, ctx.signal)
            changedFiles = await gitChangedFiles(ctx.task.workDir)
            patches = await collectGitDeliveryPatches(ctx.task.workDir)
          } else {
            unaddressedBlockers = blockerLines
          }
        }
      }
    }

    const stoppedFinal = handleAbortOrClose(totalTokens)
    if (stoppedFinal) return stoppedFinal

    const tokenUsage = toTaskTokenUsage(totalTokens)
    const blockerNote = unaddressedBlockers.length > 0
      ? `\n\n[Diff 复核阻断（缺少 externalSessionId，无法自动 --resume 返工）]\n${unaddressedBlockers.join('\n')}`
      : ''
    const delivery: DeliveryCard = {
      summary: (res.summary || '任务已完成') + blockerNote,
      changedFiles, patches, verifyResults, durationMs: Date.now() - t0,
      tokens: { input: tokenUsage?.input ?? 0, output: tokenUsage?.output ?? 0, total: tokenUsage?.total ?? 0 },
      costTotal: totalCost, sandboxMode: res.sandboxMode, preToolGuardStatus: res.preToolGuardStatus, harness,
      ...(sessionId ? { sessionId } : {}),
    }
    const failedVerify = verifyResults.filter(v => v.exitCode !== 0)
    if (failedVerify.length > 0 || unaddressedBlockers.length > 0) {
      const reasons = [
        ...(failedVerify.length > 0 ? [`验证命令失败：${failedVerify.map(v => `${v.command} (exit ${v.exitCode})`).join('; ')}`] : []),
        ...(unaddressedBlockers.length > 0 ? [`Diff 复核发现阻断问题（无 externalSessionId 无法自动返工）：\n${unaddressedBlockers.join('\n')}`] : []),
      ]
      const cur = ctx.upsert({ ...curTask(), ...(sessionId ? { externalSessionId: sessionId } : {}), ...(tokenUsage ? { tokens: tokenUsage } : {}), delivery })
      return ctx.finishFailed(cur, reasons.join('\n'), undefined, undefined, tokenUsage)
    }
    const endedAt = ctx.now().toISOString()
    const done = ctx.upsert({ ...curTask(), status: 'completed', ...(sessionId ? { externalSessionId: sessionId } : {}), ...(tokenUsage ? { tokens: tokenUsage } : {}), endedAt, delivery })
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
    const cur = sessionId ? { ...curTask(), externalSessionId: sessionId } : ctx.task
    return ctx.finishFailed(cur, err instanceof Error ? err.message : String(err))
  } finally {
    if (taskTempDir) { try { rmSync(taskTempDir, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
}
