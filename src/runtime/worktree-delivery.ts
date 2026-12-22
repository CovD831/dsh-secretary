/** Worktree 编码任务交付补全（git diff 兜底、全局串行合并锁、合并前变基重验与隔离目录清理）。 */
import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import type { WorkspaceDef } from '../workspaces/types.ts'
import { isUnmeasuredExit, runAcceptanceCommands, verifyAndRestoreProtectedPaths } from './acceptance-freeze.ts'
import { collectForkPointPatches } from './git-diff.ts'
import { allAcceptanceCommands, buildAcceptanceReport, type AcceptanceReport } from './work-item-acceptance.ts'
import type { WorkItemRecord } from './work-items.ts'
import type { TaskRecord } from './worker-guard.ts'

const execFileAsync = promisify(execFile)
const repoMergeLocks = new Map<string, Promise<void>>()
const GIT_OP_STATES = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'] as const

async function resolveGitPath(rel: string, cwd: string): Promise<string | null> {
  try {
    const out = (await git(['rev-parse', '--git-path', rel], cwd)).trim()
    return out ? resolve(cwd, out) : null
  } catch { return null }
}

async function assertNoGitOpInProgress(cwd: string, label: string): Promise<void> {
  for (const rel of GIT_OP_STATES) {
    const p = await resolveGitPath(rel, cwd)
    if (p && existsSync(p)) {
      throw badRequest(`${label}正处于未完成的 Git 合并/变基/拣选状态（${rel}），为避免破坏现场已拒绝操作`, 409)
    }
  }
}

function repoLockKey(repoDir: string): string {
  try { return realpathSync(repoDir) } catch { return resolve(repoDir) }
}

/** 全局按仓库串行互斥锁，防止并发合并同一主仓导致竞态或绿灯失效。 */
export async function withRepoMergeLock<T>(repoDir: string, fn: () => Promise<T>): Promise<T> {
  const key = repoLockKey(repoDir)
  const prev = repoMergeLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const tail = prev.then(() => gate, () => gate)
  repoMergeLocks.set(key, tail)
  await prev.catch(() => undefined)
  try { return await fn() } finally {
    release()
    if (repoMergeLocks.get(key) === tail) repoMergeLocks.delete(key)
  }
}

async function git(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
  return stdout
}

function badRequest(msg: string, statusCode = 400): Error & { statusCode: number } {
  return Object.assign(new Error(msg), { statusCode })
}

function extractGitErrorOutput(err: unknown): string {
  const e = err as { stdout?: string; stderr?: string }
  const out = [e?.stdout, e?.stderr].filter(Boolean).join('\n').trim()
  return out || (err instanceof Error ? err.message : String(err))
}

/** 将 git rebase/merge 冲突输出整理为简洁人话（剥离 Rebasing 进度与 hint 噪音并提取冲突文件名）。 */
export function formatGitConflictError(prefix: string, rawStderr: string, behindCount?: number): string {
  const files: string[] = []
  const seen = new Set<string>()
  const addFile = (p?: string) => {
    const clean = p?.trim().replace(/^"(.*)"$/, '$1')
    if (clean && !seen.has(clean)) { seen.add(clean); files.push(clean) }
  }
  const cleanLines: string[] = []
  for (const rawLine of rawStderr.split(/\r?\n|\r/)) {
    const line = rawLine.trim()
    if (!line || /^(?:Rebasing\s*\(\d+\/\d+\)|hint:|Auto-merging\s|Automatic merge failed|Could not apply\b|error:\s*could not apply\b|Command failed:)/i.test(line)) continue
    const mIn = /\bMerge conflict in\s+(.+)$/i.exec(line)
    if (mIn) { addFile(mIn[1]); continue }
    const mGen = /^CONFLICT\s*\([^)]+\):\s*(.+)$/i.exec(line)
    if (mGen) {
      const mPath = /^([^\s]+)(?:\s+(?:deleted|modified|added|renamed)\b|$)/i.exec(mGen[1]!.trim())
      if (mPath) addFile(mPath[1])
      continue
    }
    cleanLines.push(line)
  }
  const lead = behindCount && behindCount > 0 && !prefix.includes('主干')
    ? `主干已有新提交（领先 ${behindCount} 个）且${prefix}`
    : prefix
  if (files.length > 0) {
    const listed = files.slice(0, 4).join('、') + (files.length > 4 ? ` 等 ${files.length} 个文件` : '')
    return `${lead}（涉及 ${listed}）；已安全中止并保留原分支，请让总秘基于最新主干重新整理后再合入`
  }
  const detail = cleanLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 140)
  return detail
    ? `${lead}；已安全中止并保留原分支（${detail}）`
    : `${lead}；已安全中止并保留原分支，请让总秘基于最新主干重新整理后再合入`
}

/** 采集自 fork-point（merge-base）以来的真实 git diff（含已提交改动与未跟踪纯文本新文件兜底）。 */
export async function collectGitDeliveryPatches(
  cwd: string,
  baseBranch?: string,
): Promise<Array<{ path: string; patch: string }>> {
  return collectForkPointPatches(cwd, baseBranch)
}

export interface MergeWorktreeOutcome {
  readonly ok: true
  readonly branch: string
  readonly baseBranch: string
  readonly mergedCommit: string
  readonly autoCommitted: boolean
  readonly worktreeRemoved: boolean
  readonly rebased: boolean
  readonly reverified: boolean
}

export interface MergeWorktreeOptions {
  readonly stateDir?: string
  readonly workItem?: WorkItemRecord
  readonly onAcceptanceReport?: (report: AcceptanceReport) => void
  readonly verifyOps?: BashOperations
  readonly extraVerifyCommands?: readonly string[]
  readonly now?: () => Date
}

/** 显式由老板触发的安全合入（全局每仓串行锁）：主干前进时强制变基并重跑冻结验收/验证命令，防止过期绿灯合入。 */
export async function mergeWorktreeTask(
  task: TaskRecord,
  workspace: WorkspaceDef,
  opts?: MergeWorktreeOptions,
): Promise<MergeWorktreeOutcome> {
  if (task.editMode !== 'worktree' || !task.branch) throw badRequest('仅 worktree 隔离模式的编码任务支持一键合并')
  if (task.worktreeMergedAt) throw badRequest('该任务的 Worktree 分支已合并过')
  if (!existsSync(task.workDir)) throw badRequest(`Worktree 目录已不存在：${task.workDir}`)

  const branch = task.branch
  const repoDir = workspace.repository
  const baseBranch = workspace.baseBranch || 'main'

  return withRepoMergeLock(repoDir, async () => {
    await assertNoGitOpInProgress(repoDir, '主仓库')
    await assertNoGitOpInProgress(task.workDir, 'Worktree')
    const curBranch = (await git(['symbolic-ref', '--short', 'HEAD'], repoDir).catch(() => '')).trim()
    if (curBranch !== baseBranch) {
      throw badRequest(`主仓库当前在分支 "${curBranch || '(detached)'}"，并非基线分支 "${baseBranch}"；请先手动切回 "${baseBranch}" 再合并`, 409)
    }
    const mainDirty = (await git(['status', '--porcelain'], repoDir)).trim()
    if (mainDirty) {
      throw badRequest('主仓库存在未提交改动，为避免覆盖你的工作树已拒绝合并；请先提交或暂存主仓改动', 409)
    }

    let autoCommitted = false
    const wtDirty = (await git(['status', '--porcelain'], task.workDir)).trim()
    if (wtDirty) {
      await git(['add', '-A'], task.workDir)
      const msg = `sec(${task.id}): ${(task.title || 'coding task').replace(/[\r\n]+/g, ' ').slice(0, 72)}`
      await git(['commit', '-m', msg], task.workDir)
      autoCommitted = true
    }

    const aheadCount = Number((await git(['rev-list', '--count', `${baseBranch}..${branch}`], repoDir)).trim() || '0')
    if (aheadCount === 0) throw badRequest(`分支 ${branch} 相对 ${baseBranch} 无新改动可合并`)

    let rebased = false
    let reverified = false
    const behindCount = Number((await git(['rev-list', '--count', `${branch}..${baseBranch}`], repoDir)).trim() || '0')
    if (behindCount > 0) {
      try {
        await git(['rebase', baseBranch], task.workDir)
        rebased = true
      } catch (err) {
        await git(['rebase', '--abort'], task.workDir).catch(() => undefined)
        throw badRequest(formatGitConflictError('主干已有新提交且与当前分支修改存在冲突', extractGitErrorOutput(err), behindCount), 409)
      }
    }

    const contract = opts?.workItem?.acceptance
    if (contract?.frozenHash && opts?.stateDir && opts.workItem) {
      const { tamperBlockers } = verifyAndRestoreProtectedPaths({
        stateDir: opts.stateDir, workItemId: opts.workItem.id, workDir: task.workDir, contract,
      })
      if (tamperBlockers.length > 0) {
        throw badRequest(`合并前校验检出受保护验收文件被篡改，已中止合并并还原快照：${tamperBlockers.join('；')}`, 409)
      }
      if (rebased) {
        const cmds = allAcceptanceCommands(contract)
        if (cmds.length > 0) {
          const results = await runAcceptanceCommands(task.workDir, cmds, opts.verifyOps)
          const bad = results.filter(r => r.exitCode !== 0 || isUnmeasuredExit(r.exitCode, r.outputTail))
          if (bad.length > 0) {
            const report = buildAcceptanceReport({
              contract, workItemId: opts.workItem.id, round: (task.reworkCount ?? 0) + 1,
              commandResults: results, at: (opts.now?.() ?? new Date()).toISOString(),
            })
            opts.onAcceptanceReport?.(report)
            throw badRequest(`主干已前进并完成变基，但重跑验收命令未通过（或超时未测），已中止合并并保留 Worktree：${bad.map(b => `${b.command} (exit ${b.exitCode ?? 'null'})`).join('；')}`, 409)
          }
          reverified = true
        }
      }
    } else if (rebased) {
      const verifyCmds = opts?.extraVerifyCommands?.length ? opts.extraVerifyCommands : (workspace.verifyCommands ?? [])
      if (verifyCmds.length > 0) {
        const results = await runAcceptanceCommands(task.workDir, verifyCmds, opts?.verifyOps)
        const bad = results.filter(r => r.exitCode !== 0 || isUnmeasuredExit(r.exitCode, r.outputTail))
        if (bad.length > 0) {
          throw badRequest(`主干已前进并完成变基，但重跑工作区验证命令失败，已中止合并并保留 Worktree：${bad.map(b => `${b.command} (exit ${b.exitCode ?? 'null'})`).join('；')}`, 409)
        }
        reverified = true
      }
    }

    const mergeHeadPath = await resolveGitPath('MERGE_HEAD', repoDir)
    const hadMergeHeadBefore = Boolean(mergeHeadPath && existsSync(mergeHeadPath))
    try {
      await git(['merge', '--no-edit', branch], repoDir)
    } catch (err) {
      if (!hadMergeHeadBefore && mergeHeadPath && existsSync(mergeHeadPath)) {
        await git(['merge', '--abort'], repoDir).catch(() => undefined)
      }
      throw badRequest(formatGitConflictError('与当前分支修改存在冲突', extractGitErrorOutput(err)), 409)
    }

    const mergedCommit = (await git(['rev-parse', '--short', 'HEAD'], repoDir)).trim()
    let worktreeRemoved = false
    try {
      await git(['worktree', 'remove', '--', task.workDir], repoDir)
      await git(['branch', '-d', '--', branch], repoDir).catch(() => undefined)
      worktreeRemoved = true
    } catch { /* 清理失败不影响已成功合入 */ }

    return { ok: true, branch, baseBranch, mergedCommit, autoCommitted, worktreeRemoved, rebased, reverified }
  })
}

/** 显式清理隔离 Worktree 目录与已合并分支（传 discardUnmerged=true 时同时丢弃未合并临时分支）。 */
export async function cleanupWorktreeTask(
  task: TaskRecord,
  workspace: WorkspaceDef,
  discardUnmerged = false,
): Promise<{ readonly ok: true; readonly branch?: string; readonly removed: boolean }> {
  if (task.editMode !== 'worktree') throw badRequest('该任务不是 worktree 隔离模式')
  const repoDir = workspace.repository
  if (existsSync(task.workDir)) {
    if (!discardUnmerged) {
      await assertNoGitOpInProgress(task.workDir, 'Worktree')
      const wtDirty = (await git(['status', '--porcelain'], task.workDir)).trim()
      if (wtDirty) {
        throw badRequest('Worktree 存在未提交改动，为避免丢失现场已拒绝清理；如需强制丢弃请使用显式放弃', 409)
      }
      await git(['worktree', 'remove', '--', task.workDir], repoDir)
    } else {
      await git(['worktree', 'remove', '--force', '--', task.workDir], repoDir)
    }
  } else {
    await git(['worktree', 'prune'], repoDir).catch(() => undefined)
  }
  if (task.branch) {
    await git(['branch', discardUnmerged ? '-D' : '-d', '--', task.branch], repoDir).catch(() => undefined)
  }
  return { ok: true, ...(task.branch ? { branch: task.branch } : {}), removed: true }
}
