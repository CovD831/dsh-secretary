import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve('scripts/clean-dev-bloat.mjs')
const tempDirs: string[] = []

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function runCleaner(root: string, extraArgs: string[]) {
  const raw = execFileSync(process.execPath, [SCRIPT, `--root=${root}`, ...extraArgs], { encoding: 'utf8' })
  return JSON.parse(raw) as {
    dryRun: boolean
    rootDir: string
    keepWaves: number
    candidatesCount: number
    totalBytes: number
    freedBytes: number
    prunedWorktrees: string[]
    deletedBranches: string[]
    items: Array<{ kind: string; path: string; bytes: number }>
  }
}

function seedFixtureRepo(): { root: string; wtPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'v89-repo-slim-'))
  tempDirs.push(root)
  git(root, ['init', '-b', 'main'])
  git(root, ['config', 'user.email', 'test@example.com'])
  git(root, ['config', 'user.name', 'Repo Slim Test'])
  writeFileSync(join(root, 'README.md'), 'fixture\n')
  git(root, ['add', 'README.md'])
  git(root, ['commit', '-m', 'init'])

  git(root, ['checkout', '-b', 'qa/th-merged'])
  writeFileSync(join(root, 'merged.txt'), 'merged\n')
  git(root, ['add', 'merged.txt'])
  git(root, ['commit', '-m', 'merged branch'])
  git(root, ['checkout', 'main'])
  git(root, ['merge', '--no-ff', 'qa/th-merged', '-m', 'merge qa/th-merged'])

  git(root, ['checkout', '-b', 'qa/th-unmerged'])
  writeFileSync(join(root, 'unmerged.txt'), 'wip\n')
  git(root, ['add', 'unmerged.txt'])
  git(root, ['commit', '-m', 'unmerged branch'])
  git(root, ['checkout', 'main'])

  const wtPath = join(root, '..', `v89-wt-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`)
  git(root, ['worktree', 'add', '--detach', wtPath, 'HEAD'])
  rmSync(wtPath, { recursive: true, force: true })

  writeFileSync(join(root, '.env'), 'DUMMY=1\n')
  for (const rel of [
    '.local/home',
    '.local/default-home',
    '.local/dsh-live',
    '.local/v1-art-archive',
    '.local/home-keep',
    '.local/home-1700000000-123',
    '.local/default-home-worker-1700000001-456',
  ]) {
    const dir = join(root, rel)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'data.bin'), 'x'.repeat(128))
  }

  const archives = join(root, '.artifacts', 'swarm', 'archives')
  mkdirSync(archives, { recursive: true })
  const baseSec = 1_700_000_000
  for (let i = 1; i <= 4; i++) {
    const d = join(archives, `wave-${i}`)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'artifact.bin'), 'a'.repeat(256))
    const ts = new Date((baseSec + i * 100) * 1000)
    utimesSync(d, ts, ts)
  }

  return { root, wtPath }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
})

describe('clean-dev-bloat', () => {
  it('dry-run reports bloat without mutating disk or git, then apply removes only safe targets', () => {
    const { root } = seedFixtureRepo()
    const dry = runCleaner(root, ['--dry-run', '--keep-waves=2'])
    expect(dry.dryRun).toBe(true)
    expect(dry.keepWaves).toBe(2)
    expect(dry.freedBytes).toBe(0)
    expect(dry.totalBytes).toBe(2 * 128 + 2 * 256)
    expect(dry.items.map(i => i.path).sort()).toEqual([
      '.artifacts/swarm/archives/wave-1',
      '.artifacts/swarm/archives/wave-2',
      '.local/default-home-worker-1700000001-456',
      '.local/home-1700000000-123',
    ])
    expect(dry.prunedWorktrees.length).toBe(1)
    expect(dry.deletedBranches).toEqual(['qa/th-merged'])
    expect(dry.candidatesCount).toBe(6)
    expect(existsSync(join(root, '.local/home-1700000000-123'))).toBe(true)
    expect(existsSync(join(root, '.artifacts/swarm/archives/wave-1'))).toBe(true)
    expect(git(root, ['branch', '--list', 'qa/th-merged'])).toContain('qa/th-merged')

    const applied = runCleaner(root, ['--apply', '--keep-waves=2'])
    expect(applied.dryRun).toBe(false)
    expect(applied.freedBytes).toBe(dry.totalBytes)
    expect(applied.prunedWorktrees.length).toBe(1)
    expect(applied.deletedBranches).toEqual(['qa/th-merged'])

    expect(existsSync(join(root, '.local/home-1700000000-123'))).toBe(false)
    expect(existsSync(join(root, '.local/default-home-worker-1700000001-456'))).toBe(false)
    expect(existsSync(join(root, '.artifacts/swarm/archives/wave-1'))).toBe(false)
    expect(existsSync(join(root, '.artifacts/swarm/archives/wave-2'))).toBe(false)

    for (const kept of [
      '.env',
      '.local/home',
      '.local/default-home',
      '.local/dsh-live',
      '.local/v1-art-archive',
      '.local/home-keep',
      '.artifacts/swarm/archives/wave-3',
      '.artifacts/swarm/archives/wave-4',
    ]) {
      expect(existsSync(join(root, kept))).toBe(true)
    }

    expect(git(root, ['worktree', 'list', '--porcelain'])).not.toContain('prunable')
    expect(git(root, ['branch', '--list', 'qa/th-merged'])).toBe('')
    expect(git(root, ['branch', '--list', 'qa/th-unmerged'])).toContain('qa/th-unmerged')
  })
})
