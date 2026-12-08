/** Worktree 编码任务交付补全（git diff 兜底、显式安全合并回主分支与隔离目录清理）。 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import type { WorkspaceDef } from '../workspaces/types.ts'
import { collectForkPointPatches } from './git-diff.ts'
import type { TaskRecord } from './worker-guard.ts'

const execFileAsync = promisify(execFile)

async function git(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
  return stdout
}

function badRequest(msg: string, statusCode = 400): Error & { statusCode: number } {
  return Object.assign(new Error(msg), { statusCode })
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
}

/** 显式由老板触发的安全合入：校验主仓干净且位于基线分支 → 提交隔离树未提交改动 → 本地 merge → 清理 worktree。 */
export async function mergeWorktreeTask(task: TaskRecord, workspace: WorkspaceDef): Promise<MergeWorktreeOutcome> {
  if (task.editMode !== 'worktree' || !task.branch) throw badRequest('仅 worktree 隔离模式的编码任务支持一键合并')
  if (task.worktreeMergedAt) throw badRequest('该任务的 Worktree 分支已合并过')
  if (!existsSync(task.workDir)) throw badRequest(`Worktree 目录已不存在：${task.workDir}`)

  const repoDir = workspace.repository
  const baseBranch = workspace.baseBranch || 'main'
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

  const aheadCount = Number((await git(['rev-list', '--count', `${baseBranch}..${task.branch}`], repoDir)).trim() || '0')
  if (aheadCount === 0) throw badRequest(`分支 ${task.branch} 相对 ${baseBranch} 无新改动可合并`)

  try {
    await git(['merge', '--no-edit', task.branch], repoDir)
  } catch (err) {
    await git(['merge', '--abort'], repoDir).catch(() => undefined)
    const detail = (err as { stderr?: string })?.stderr || (err instanceof Error ? err.message : String(err))
    throw badRequest(`合并发生冲突，已自动回滚主仓（未破坏工作树）：${detail.trim().slice(0, 200)}`, 409)
  }

  const mergedCommit = (await git(['rev-parse', '--short', 'HEAD'], repoDir)).trim()
  let worktreeRemoved = false
  try {
    await git(['worktree', 'remove', '--', task.workDir], repoDir)
    await git(['branch', '-d', '--', task.branch], repoDir).catch(() => undefined)
    worktreeRemoved = true
  } catch { /* 清理失败不影响已成功合入 */ }

  return { ok: true, branch: task.branch, baseBranch, mergedCommit, autoCommitted, worktreeRemoved }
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
    await git(['worktree', 'remove', '--force', '--', task.workDir], repoDir)
  } else {
    await git(['worktree', 'prune'], repoDir).catch(() => undefined)
  }
  if (task.branch) {
    await git(['branch', discardUnmerged ? '-D' : '-d', '--', task.branch], repoDir).catch(() => undefined)
  }
  return { ok: true, ...(task.branch ? { branch: task.branch } : {}), removed: true }
}
