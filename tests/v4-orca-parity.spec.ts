import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { clearThreadDiffStatCache, collectThreadDiffStat } from '../src/runtime/direct-threads/diff-stat.ts'
import { createBackendApp } from '../src/server/app.ts'

const tempDirs: string[] = []
afterEach(() => {
  clearThreadDiffStatCache()
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function initRepo(prefix: string): string {
  const repo = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(repo)
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
  git(['init', '-b', 'main'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'app.ts'), 'const a = 1\nconst b = 2\n', 'utf8')
  git(['add', 'app.ts'])
  git(['commit', '-m', 'init'])
  return repo
}

describe('P0 Orca parity: diffStat aggregation & /api/threads enrichment', () => {
  it('collectThreadDiffStat handles clean repo, tracked+untracked changes, binary skip, non-git dir, and TTL cache', async () => {
    const repo = initRepo('orca-diff-')
    expect(await collectThreadDiffStat(repo, 'main')).toEqual({ additions: 0, deletions: 0, files: 0 })

    clearThreadDiffStatCache()
    writeFileSync(join(repo, 'app.ts'), 'const a = 10\nconst b = 20\nconst c = 30\n', 'utf8')
    writeFileSync(join(repo, 'extra.txt'), 'line1\nline2\nline3\n', 'utf8')
    writeFileSync(join(repo, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]))

    const stat1 = await collectThreadDiffStat(repo, 'main')
    expect(stat1).toEqual({ additions: 6, deletions: 2, files: 2 })

    // TTL 缓存命中：修改文件后未清缓存仍返回旧统计
    writeFileSync(join(repo, 'extra.txt'), 'line1\n', 'utf8')
    expect(await collectThreadDiffStat(repo, 'main')).toEqual({ additions: 6, deletions: 2, files: 2 })

    clearThreadDiffStatCache()
    expect(await collectThreadDiffStat(repo, 'main')).toEqual({ additions: 4, deletions: 2, files: 2 })

    const nonGit = mkdtempSync(join(tmpdir(), 'orca-nongit-'))
    tempDirs.push(nonGit)
    expect(await collectThreadDiffStat(nonGit)).toBeUndefined()
    expect(await collectThreadDiffStat(join(nonGit, 'missing'))).toBeUndefined()
  })

  it('GET /api/threads enriches active worktree threads with accurate diffStat', async () => {
    const repo = initRepo('orca-e2e-repo-')
    const stateDir = mkdtempSync(join(tmpdir(), 'orca-e2e-state-'))
    tempDirs.push(stateDir)

    const app = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
      },
    })
    const port = await app.start(0)
    try {
      const createRes = await fetch(`http://127.0.0.1:${port}/api/threads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws1', editMode: 'worktree', title: 'DiffStat E2E' }),
      })
      expect(createRes.status).toBe(201)
      const { thread } = (await createRes.json()) as { thread: { id: string; workDir: string } }

      writeFileSync(join(thread.workDir, 'app.ts'), 'const a = 1\nconst b = 99\nconst d = 4\n', 'utf8')
      writeFileSync(join(thread.workDir, 'notes.md'), 'hello\nworld\n', 'utf8')
      clearThreadDiffStatCache()

      const listRes = await fetch(`http://127.0.0.1:${port}/api/threads`)
      expect(listRes.status).toBe(200)
      const body = (await listRes.json()) as { threads: Array<{ id: string; diffStat?: { additions: number; deletions: number; files: number } }> }
      const found = body.threads.find(t => t.id === thread.id)
      expect(found?.diffStat).toEqual({ additions: 4, deletions: 1, files: 2 })
    } finally {
      await app.close()
    }
  })
})
