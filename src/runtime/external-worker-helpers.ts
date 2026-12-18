/** 外部 CLI Worker 辅助函数：暂态路径过滤、验证命令运行、Token 合并换算与事后路径范围核验。 */
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { evaluateChangedPaths } from '../judgement/gates/changed-paths.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { ExternalTokenUsage } from './cli-adapters/types.ts'
import type { PostHocDepositEntry } from './diff-review-pipeline.ts'
import { collectForkPointChangedFiles, collectForkPointDiffSummary } from './git-diff.ts'
import { createSandboxedBashOperations } from './sandbox.ts'
import { computeBillableTaskTokens, type DiffLineComment, type TaskTokenUsage, type VerifyCommandOutcome } from './worker-types.ts'

const TRANSIENT_JUNK_RE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$|(?:^|\/)\.DS_Store$/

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

export async function evaluateExternalChangedPaths(inp: {
  readonly taskId: string; readonly workDir: string; readonly declaredPaths?: readonly string[]
  readonly deposits?: readonly PostHocDepositEntry[]; readonly observedTools: readonly { readonly tool: string; readonly hasDiff?: boolean }[]
  readonly appender: SpineAppender; readonly isClosed: () => boolean; readonly now: () => Date
}): Promise<string[]> {
  const cpDep = inp.deposits?.find(d => (d.id === 'verify.changed-paths' || d.manifest.id === 'verify.changed-paths') && (d.stage === 'active' || d.stage === 'enforce'))
  if (!cpDep || !inp.declaredPaths?.length || inp.isClosed()) return []
  const diff = await collectForkPointDiffSummary(inp.workDir)
  if (diff.changedFiles.length === 0 && diff.gitDirty !== null) return []
  const cpV = evaluateChangedPaths({
    declaredPaths: inp.declaredPaths, sessionDiffPaths: null,
    gitDirtyPaths: diff.gitDirty, untrackedPaths: diff.untracked,
    gitWorktreeObserved: diff.gitDirty !== null && diff.untracked !== null,
    toolCalls: inp.observedTools,
  })
  inp.appender.append({
    id: `mod:inv:${cpDep.id}:${inp.taskId}:${Date.now()}`, at: inp.now().toISOString(), stream: `ticket:${inp.taskId}`, type: 'module.invoked',
    source: { kind: 'system', ref: `module:${cpDep.id}` }, evidence: [], taint: 'trusted',
    payload: {
      moduleId: cpDep.id, hook: 'post_hoc', stage: cpDep.stage,
      outcome: cpV.kind === 'allow' ? 'allow' : cpV.kind === 'deny' ? 'deny' : 'unmeasured',
      ...(cpV.kind === 'deny' ? { wouldBlock: true, reason: cpV.blockers.join('；') } : cpV.kind === 'unmeasured' ? { reason: `${cpV.cause}: ${cpV.detail}` } : {}),
      taskId: inp.taskId,
    },
  })
  if (cpV.kind === 'deny') return [...cpV.blockers]
  if (cpV.kind === 'unmeasured' && cpDep.stage === 'enforce') return [`verify.changed-paths unmeasured (${cpV.cause}): ${cpV.detail}`]
  return []
}
