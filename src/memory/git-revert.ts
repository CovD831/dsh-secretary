/** Safe memory Git revert helpers that enforce M0 append-only truth isolation. */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { GitRepoLock } from '../spine/git-sink.ts'
import { redactValue } from '../spine/redact.ts'
import type { SpineAppender } from '../spine/types.ts'
import { isolatedGitEnv } from './proposal-check.ts'

const execFileAsync = promisify(execFile)
const HASH_RE = /^[0-9a-f]{7,40}$/i
const HEADER_HASH_RE = /^[0-9a-f]{40}$/i

export const MEMORY_REVERTABLE_PREFIXES = ['m1/', 'm2/', 'm3/', 'm4/', 'm6/'] as const

export interface MemoryCommitInfo {
  readonly hash: string
  readonly shortHash: string
  readonly at: string
  readonly subject: string
  readonly files: readonly string[]
  readonly revertable: boolean
}

export interface RevertMemoryCommitResult {
  readonly ok: true
  readonly revertedHash: string
  readonly revertCommit: string
  readonly files: readonly string[]
}

function httpErr(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode })
}

function isRevertableFile(relPath: string): boolean {
  if (!relPath || relPath.startsWith('m0/')) return false
  return MEMORY_REVERTABLE_PREFIXES.some(prefix => relPath.startsWith(prefix))
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    env: isolatedGitEnv(),
    maxBuffer: 8 * 1024 * 1024,
  })
  return stdout
}

export async function listMemoryCommits(
  memoryDir: string,
  lock: GitRepoLock,
  limit = 20,
): Promise<MemoryCommitInfo[]> {
  const root = resolve(memoryDir)
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 20
  return lock.run(async () => {
    if (!existsSync(join(root, '.git'))) return []
    const hasHead = await runGit(root, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false)
    if (!hasHead) return []

    const raw = await runGit(root, [
      '-c', 'core.quotePath=false',
      'log', '--no-renames', '-n', String(safeLimit), '--format=%H%x1f%h%x1f%aI%x1f%s', '--name-only',
    ]).catch(() => '')
    if (!raw.trim()) return []

    const commits: Array<{ hash: string; shortHash: string; at: string; subject: string; files: string[] }> = []
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      if (line.includes('\x1f')) {
        const parts = line.split('\x1f')
        if (parts.length >= 4 && HEADER_HASH_RE.test(parts[0]!)) {
          commits.push({ hash: parts[0]!, shortHash: parts[1]!, at: parts[2]!, subject: parts.slice(3).join('\x1f'), files: [] })
          continue
        }
      }
      const cur = commits[commits.length - 1]
      if (cur) cur.files.push(line)
    }

    return commits.map(c => ({
      ...c,
      revertable: c.files.length > 0 && c.files.every(isRevertableFile),
    }))
  })
}

export async function revertMemoryCommit(input: {
  readonly memoryDir: string
  readonly lock: GitRepoLock
  readonly commitHash: string
  readonly appender: SpineAppender
  readonly reason?: string
  readonly now?: () => Date
}): Promise<RevertMemoryCommitResult> {
  const rawHash = input.commitHash?.trim() ?? ''
  if (!HASH_RE.test(rawHash)) throw httpErr(400, '非法 commitHash 格式（须为 7–40 位十六进制提交哈希）')
  const root = resolve(input.memoryDir)

  return input.lock.run(async () => {
    if (!existsSync(join(root, '.git'))) throw httpErr(404, `记忆 Git 仓库不存在: ${root}`)
    if (existsSync(join(root, '.git', 'REVERT_HEAD'))) {
      throw httpErr(409, '记忆仓库存在未完成的 REVERT_HEAD 状态，请先清理后再执行回滚')
    }
    const fullHash = await runGit(root, ['rev-parse', '--verify', `${rawHash}^{commit}`]).then(s => s.trim(), () => '')
    if (!fullHash) throw httpErr(404, `未找到目标提交: ${rawHash}`)

    const parents = (await runGit(root, ['rev-list', '--parents', '-n', '1', fullHash])).trim().split(/\s+/).filter(Boolean)
    if (parents.length > 2) throw httpErr(400, '禁止回滚合并提交 (merge commit)')

    const diffRaw = await runGit(root, [
      '-c', 'core.quotePath=false', 'diff-tree', '--no-renames', '--no-commit-id', '--name-only', '-r', '--root', fullHash,
    ])
    const files = diffRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    if (files.length === 0 || files.some(f => !isRevertableFile(f))) {
      throw httpErr(400, '禁止回滚：该提交为空或触及 m0/ 追加式真相源或非 m1–m6 记忆目录')
    }

    const staged = (await runGit(root, ['-c', 'core.quotePath=false', 'diff', '--cached', '--name-only'])).trim()
    if (staged) throw httpErr(409, '记忆仓库暂存区存在未提交变更，请先提交或清理后再回滚')

    // Only inspect m1..m6 working tree so unflushed m0/ shards do not block safe memory reverts.
    const dirty = (await runGit(root, [
      '-c', 'core.quotePath=false', 'status', '--porcelain', '--', 'm1', 'm2', 'm3', 'm4', 'm6',
    ])).trim()
    if (dirty) throw httpErr(409, '记忆仓库 m1–m6 存在未提交改动，请先提交或清理后再回滚')

    const hasName = await runGit(root, ['config', '--local', '--get', '--', 'user.name']).then(s => Boolean(s.trim()), () => false)
    const hasEmail = await runGit(root, ['config', '--local', '--get', '--', 'user.email']).then(s => Boolean(s.trim()), () => false)
    const identityArgs = [...(hasName ? [] : ['-c', 'user.name=dsh-memory']), ...(hasEmail ? [] : ['-c', 'user.email=memory@dsh.local'])]

    try {
      await runGit(root, [...identityArgs, 'revert', '--no-edit', fullHash])
    } catch (err) {
      await runGit(root, ['revert', '--abort']).catch(() => {})
      const msg = err instanceof Error
        ? `${err.message} ${String((err as { stdout?: unknown; stderr?: unknown }).stdout ?? '')} ${String((err as { stderr?: unknown }).stderr ?? '')}`
        : String(err)
      if (/nothing (?:added )?to commit|no changes added to commit|previous cherry-pick is now empty|empty/i.test(msg)) {
        throw httpErr(409, '该提交的变更已被后续提交抵消（空回滚），已自动中止还原仓库')
      }
      throw httpErr(409, '回滚发生合并冲突，已自动中止还原仓库；请改用墓碑 (tombstone) 废止对应记忆条目')
    }

    const revertCommit = (await runGit(root, ['rev-parse', 'HEAD'])).trim()
    const rawReason = input.reason?.trim()
    const reason = rawReason ? String(redactValue(rawReason).value) : undefined
    input.appender.append({
      id: `mem:reverted:${fullHash.slice(0, 12)}:${randomUUID().slice(0, 8)}`,
      at: (input.now ?? (() => new Date()))().toISOString(),
      stream: 'memory:revert',
      type: 'memory.reverted',
      source: { kind: 'human', ref: 'boss' },
      evidence: [{ kind: 'commit', ref: fullHash }, { kind: 'commit', ref: revertCommit }],
      taint: 'trusted',
      payload: { revertedHash: fullHash, revertCommit, files, ...(reason ? { reason } : {}) },
    })

    return { ok: true, revertedHash: fullHash, revertCommit, files }
  })
}
