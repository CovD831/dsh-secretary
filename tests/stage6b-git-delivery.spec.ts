/** Stage 6B · Wave 1A 红绿验收：结构化单文件 Diff、merge-tree 预检、单文件回滚、检查点/批量批注/解决/PR/重试与变基解冲。 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import {
  buildBatchDiffCommentReworkPrompt, checkMergePreflight, collectStructuredTaskDiff,
  createPullRequestForTask, createReworkCheckpoint, finalizeWorktreeRebase, prepareWorktreeRebase,
  revertWorktreeFile, rollbackToCheckpoint,
} from '../src/runtime/git-delivery-ops.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import type { TaskRecord } from '../src/runtime/worker-guard.ts'
import { TaskRunner } from '../src/runtime/workers.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { provisionWorktree, type WorkspaceDef } from '../src/workspaces/index.ts'

const temps: string[] = []
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }) })

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

function gitSync(args: readonly string[], cwd: string): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()
}

function writeExec(dir: string, name: string, code: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/usr/bin/env node\n${code}\n`, 'utf8')
  chmodSync(p, 0o755)
  return p
}

function initRepo(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n', 'utf8')
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const app = 1\nexport const keep = true\n', 'utf8')
  writeFileSync(join(dir, 'src', 'old.ts'), 'export const legacy = 1\n', 'utf8')
  writeFileSync(join(dir, 'src', 'remove.ts'), 'export const gone = 1\n', 'utf8')
  gitSync(['init', '-b', 'main'], dir)
  gitSync(['config', 'user.email', 'test@local'], dir)
  gitSync(['config', 'user.name', 'Tester'], dir)
  gitSync(['add', '-A'], dir)
  gitSync(['commit', '-m', 'init'], dir)
}

async function createRunnerFixture(settings: Partial<Settings> = {}) {
  const root = mkTmp('s6b-runner-')
  const stateDir = join(root, 'state'), sessionsDir = join(stateDir, 'sessions'), memoryDir = join(stateDir, 'memory')
  mkdirSync(stateDir, { recursive: true })
  const store = new StateStore(join(stateDir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const appender = createSpineAppender(store, { kick: () => {} })
  const providers = await ProviderManager.create(stateDir)
  const rulings = new RulingManager(store, appender, bus)
  const runner = new TaskRunner({
    stateDir, sessionsDir, memoryDir, store, appender, bus, providers, rulings,
    getSettings: () => SettingsSchema.parse(settings),
    getDiffReviewStage: () => 'disabled',
  })
  return { root, stateDir, store, bus, runner }
}

describe('Stage 6B Wave 1A: 结构化 Diff、merge-tree 预检与单文件回滚', () => {
  it('1. collectStructuredTaskDiff 突破 24KB 全局截断、单文件上限 64KB 并过滤 .env* 与瞬态垃圾', async () => {
    const root = mkTmp('s6b-diff-')
    const repo = join(root, 'repo'), wt = join(root, 'wt')
    initRepo(repo)
    const ws: WorkspaceDef = { id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }
    await provisionWorktree({ ticketId: 'tk-diff', executionName: 'tk-diff', targetDir: wt, workspace: ws })

    // 两个各 ~28KB 的文件（合计 ~56KB > 原 24KB 全局限制），且均未超过 64KB 单文件上限
    const lines28k = Array.from({ length: 420 }, (_, i) => `export const a${i} = "${'x'.repeat(50)}"`).join('\n') + '\n'
    writeFileSync(join(wt, 'src', 'big-a.ts'), lines28k, 'utf8')
    writeFileSync(join(wt, 'src', 'big-b.ts'), lines28k.replace(/a/g, 'b'), 'utf8')
    // 超过 64KB 的超大单文件（仅该文件 truncated: true）
    const lines80k = Array.from({ length: 1200 }, (_, i) => `export const h${i} = "${'z'.repeat(55)}"`).join('\n') + '\n'
    writeFileSync(join(wt, 'src', 'huge.ts'), lines80k, 'utf8')
    // 修改、删除、重命名、以及应被过滤的 .env* / .DS_Store / __pycache__
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const app = 2\nexport const keep = true\n', 'utf8')
    gitSync(['mv', 'src/old.ts', 'src/renamed.ts'], wt)
    gitSync(['rm', 'src/remove.ts'], wt)
    writeFileSync(join(wt, '.env'), 'SECRET=top\n', 'utf8')
    writeFileSync(join(wt, '.env.local'), 'TOKEN=abc\n', 'utf8')
    writeFileSync(join(wt, '.DS_Store'), 'junk', 'utf8')
    mkdirSync(join(wt, '__pycache__'), { recursive: true })
    writeFileSync(join(wt, '__pycache__', 'x.pyc'), 'pyc', 'utf8')
    gitSync(['add', 'src/app.ts', 'src/big-a.ts'], wt)
    gitSync(['commit', '-m', 'feat: partial commit'], wt)

    const diff = await collectStructuredTaskDiff(wt, 'main')
    expect(diff.baseBranch).toBe('main')
    expect(diff.forkPoint).toMatch(/^[0-9a-f]{40}$/)
    const byPath = new Map(diff.files.map(f => [f.path, f]))
    expect(byPath.has('.env')).toBe(false)
    expect(byPath.has('.env.local')).toBe(false)
    expect(byPath.has('.DS_Store')).toBe(false)
    expect(byPath.has('__pycache__/x.pyc')).toBe(false)

    expect(byPath.get('src/big-a.ts')?.truncated).toBe(false)
    expect(byPath.get('src/big-b.ts')?.truncated).toBe(false)
    expect(Buffer.byteLength(byPath.get('src/big-a.ts')!.patch, 'utf8')).toBeGreaterThan(24_000)
    expect(Buffer.byteLength(byPath.get('src/big-b.ts')!.patch, 'utf8')).toBeGreaterThan(24_000)
    expect(byPath.get('src/huge.ts')?.truncated).toBe(true)
    expect(Buffer.byteLength(byPath.get('src/huge.ts')!.patch, 'utf8')).toBeLessThanOrEqual(65_536)
    expect(byPath.get('src/app.ts')?.status).toBe('M')
    expect(byPath.get('src/remove.ts')?.status).toBe('D')
    expect(byPath.get('src/renamed.ts')?.status).toBe('R')
    expect(diff.totalAdditions).toBeGreaterThan(2000)
    expect(diff.totalDeletions).toBeGreaterThanOrEqual(2)
  })

  it('2. checkMergePreflight 只读探测干净可合并与真实 merge-tree 同文件冲突', async () => {
    const root = mkTmp('s6b-preflight-')
    const repo = join(root, 'repo'), wt = join(root, 'wt')
    initRepo(repo)
    const ws: WorkspaceDef = { id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }
    const prov = await provisionWorktree({ ticketId: 'tk-pf', executionName: 'tk-pf', targetDir: wt, workspace: ws })
    const task: TaskRecord = {
      id: 'tk-pf', mode: 'coding', title: 'pf', prompt: 'pf', workDir: wt, editMode: 'worktree',
      branch: prov.branch, status: 'completed', createdAt: new Date().toISOString(),
    }

    // 1) worktree 分支提交改动，主仓干净 -> canMerge: true
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const app = 99\nexport const keep = true\n', 'utf8')
    gitSync(['add', 'src/app.ts'], wt)
    gitSync(['commit', '-m', 'wt change'], wt)
    const clean = await checkMergePreflight(task, ws)
    expect(clean.ok).toBe(true)
    expect(clean.canMerge).toBe(true)
    expect(clean.ahead).toBe(1)
    expect(clean.behind).toBe(0)
    expect(clean.conflicts).toEqual([])
    expect(clean.blockers).toEqual([])

    // 2) 主仓产生未提交脏文件 -> mainDirty: true, canMerge: false
    writeFileSync(join(repo, 'dirty.txt'), 'uncommitted', 'utf8')
    const dirtyPf = await checkMergePreflight(task, ws)
    expect(dirtyPf.mainDirty).toBe(true)
    expect(dirtyPf.canMerge).toBe(false)
    rmSync(join(repo, 'dirty.txt'))

    // 3) 主仓推进并修改同一行制造真实冲突 -> behind: 1, conflicts: ['src/app.ts'], canMerge: false（且主仓工作树未被污染）
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 777\nexport const keep = true\n', 'utf8')
    gitSync(['add', 'src/app.ts'], repo)
    gitSync(['commit', '-m', 'main conflict'], repo)
    const conflicted = await checkMergePreflight(task, ws)
    expect(conflicted.ok).toBe(true)
    expect(conflicted.canMerge).toBe(false)
    expect(conflicted.ahead).toBe(1)
    expect(conflicted.behind).toBe(1)
    expect(conflicted.conflicts).toEqual(['src/app.ts'])
    expect(gitSync(['status', '--porcelain'], repo)).toBe('')

    // 4) Minor 3: 未提交脏 worktree（ahead=0 提交数）与主仓改同一行 -> 必须真实探测出冲突并计入 ahead
    const wtDirty = join(root, 'wt-dirty')
    const provDirty = await provisionWorktree({ ticketId: 'tk-pf-dirty', executionName: 'tk-pf-dirty', targetDir: wtDirty, workspace: ws })
    const dirtyTask: TaskRecord = {
      id: 'tk-pf-dirty', mode: 'coding', title: 'pf-dirty', prompt: 'pf-dirty', workDir: wtDirty, editMode: 'worktree',
      branch: provDirty.branch, status: 'completed', createdAt: new Date().toISOString(),
    }
    // 主仓在 wtDirty 派生后再推进一个冲突提交，而 wtDirty 保持 0 提交但有未提交脏改动
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 778\nexport const keep = true\n', 'utf8')
    gitSync(['add', 'src/app.ts'], repo)
    gitSync(['commit', '-m', 'main conflict 2'], repo)

    const headBeforeDirty = gitSync(['rev-parse', 'HEAD'], wtDirty)
    writeFileSync(join(wtDirty, 'src', 'app.ts'), 'export const app = 888\nexport const keep = true\n', 'utf8')
    const dirtyConflict = await checkMergePreflight(dirtyTask, ws)
    expect(dirtyConflict.ok).toBe(true)
    expect(dirtyConflict.canMerge).toBe(false)
    expect(dirtyConflict.ahead).toBe(1)
    expect(dirtyConflict.conflicts).toEqual(['src/app.ts'])
    expect(gitSync(['rev-parse', 'HEAD'], wtDirty)).toBe(headBeforeDirty)
    expect(gitSync(['status', '--porcelain'], wtDirty)).toBe('M src/app.ts')
  })

  it('3. revertWorktreeFile 回滚已改文件、删除新增文件，并严拒绝对路径/.. /.git/.env*/越界软链', async () => {
    const root = mkTmp('s6b-revert-')
    const repo = join(root, 'repo'), wt = join(root, 'wt'), outside = join(root, 'outside.txt')
    initRepo(repo)
    writeFileSync(outside, 'do not delete', 'utf8')
    const ws: WorkspaceDef = { id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }
    const prov = await provisionWorktree({ ticketId: 'tk-rev', executionName: 'tk-rev', targetDir: wt, workspace: ws })
    const task: TaskRecord = {
      id: 'tk-rev', mode: 'coding', title: 'rev', prompt: 'rev', workDir: wt, editMode: 'worktree',
      branch: prov.branch, status: 'completed', createdAt: new Date().toISOString(),
    }

    writeFileSync(join(wt, 'src', 'app.ts'), 'export const app = 999\n', 'utf8')
    writeFileSync(join(wt, 'src', 'added-untracked.ts'), 'export const u = 1\n', 'utf8')
    writeFileSync(join(wt, 'src', 'added-committed.ts'), 'export const c = 1\n', 'utf8')
    gitSync(['add', 'src/app.ts', 'src/added-committed.ts'], wt)
    gitSync(['commit', '-m', 'changes'], wt)

    const r1 = await revertWorktreeFile(task, 'src/app.ts')
    expect(r1.action).toBe('restored')
    expect(readFileSync(join(wt, 'src', 'app.ts'), 'utf8')).toContain('export const app = 1')

    const r2 = await revertWorktreeFile(task, 'src/added-untracked.ts')
    expect(r2.action).toBe('removed')
    expect(existsSync(join(wt, 'src', 'added-untracked.ts'))).toBe(false)

    const r3 = await revertWorktreeFile(task, 'src/added-committed.ts')
    expect(r3.action).toBe('removed')
    expect(existsSync(join(wt, 'src', 'added-committed.ts'))).toBe(false)

    // 路径安全护栏
    await expect(revertWorktreeFile(task, '/etc/passwd')).rejects.toThrow()
    await expect(revertWorktreeFile(task, '../outside.txt')).rejects.toThrow()
    await expect(revertWorktreeFile(task, '.git/HEAD')).rejects.toThrow()
    await expect(revertWorktreeFile(task, '.GIT/HEAD')).rejects.toThrow()
    await expect(revertWorktreeFile(task, '.env')).rejects.toThrow()
    await expect(revertWorktreeFile(task, '.env.local')).rejects.toThrow()
    mkdirSync(join(wt, 'linkdir'), { recursive: true })
    symlinkSync(root, join(wt, 'linkdir', 'escape'))
    await expect(revertWorktreeFile(task, 'linkdir/escape/outside.txt')).rejects.toThrow()
    await expect(revertWorktreeFile(task, 'linkdir/escape/newsub/f.ts')).rejects.toThrow()
    expect(existsSync(outside)).toBe(true)

    // B1 回归：字面名 * / Next.js [id] / 前导 : pathspec magic / .en[v] 绝不展开为 glob 误伤其他文件
    await expect(revertWorktreeFile(task, ':(glob).env')).rejects.toThrow()
    await expect(revertWorktreeFile(task, ':!src/app.ts')).rejects.toThrow()

    // Repro 1: 新增字面名 * 并回滚，绝不误删其他 tracked 文件
    writeFileSync(join(wt, '*'), 'star-file\n', 'utf8')
    gitSync(['add', '--', '*'], wt)
    await revertWorktreeFile(task, '*')
    expect(existsSync(join(wt, '*'))).toBe(false)
    expect(existsSync(join(wt, 'src', 'app.ts'))).toBe(true)

    // Repro 2: 主仓基线存在 app/[id]/page.tsx 与 app/i/page.tsx，修改两者后仅回滚 app/[id]/page.tsx，app/i/page.tsx 必须保持修改状态
    mkdirSync(join(repo, 'app', '[id]'), { recursive: true })
    mkdirSync(join(repo, 'app', 'i'), { recursive: true })
    writeFileSync(join(repo, 'app', '[id]', 'page.tsx'), 'export const id = 1\n', 'utf8')
    writeFileSync(join(repo, 'app', 'i', 'page.tsx'), 'export const i = 1\n', 'utf8')
    gitSync(['add', 'app/[id]/page.tsx', 'app/i/page.tsx'], repo)
    gitSync(['commit', '-m', 'nextjs baseline'], repo)

    const wtNx = join(root, 'wt-nx')
    const provNx = await provisionWorktree({ ticketId: 'tk-nx', executionName: 'tk-nx', targetDir: wtNx, workspace: ws })
    const nxTask: TaskRecord = {
      id: 'tk-nx', mode: 'coding', title: 'nx', prompt: 'nx', workDir: wtNx, editMode: 'worktree',
      branch: provNx.branch, status: 'completed', createdAt: new Date().toISOString(),
    }
    writeFileSync(join(wtNx, 'app', '[id]', 'page.tsx'), 'export const id = 2\n', 'utf8')
    writeFileSync(join(wtNx, 'app', 'i', 'page.tsx'), 'export const i = 2\n', 'utf8')
    writeFileSync(join(wtNx, '.env'), 'SECRET=keep\n', 'utf8')

    const dDyn = await collectStructuredTaskDiff(wtNx, 'main')
    expect(dDyn.files.some(f => f.path === 'app/[id]/page.tsx')).toBe(true)

    const revNx = await revertWorktreeFile(nxTask, 'app/[id]/page.tsx')
    expect(revNx.action).toBe('restored')
    expect(readFileSync(join(wtNx, 'app', '[id]', 'page.tsx'), 'utf8')).toBe('export const id = 1\n')
    expect(readFileSync(join(wtNx, 'app', 'i', 'page.tsx'), 'utf8')).toBe('export const i = 2\n')

    await revertWorktreeFile(nxTask, '.en[v]')
    expect(readFileSync(join(wtNx, '.env'), 'utf8')).toBe('SECRET=keep\n')
  })
})

describe('Stage 6B Wave 1A: 检查点、批量批注返工、PR、重试与变基解决冲突', () => {
  it('4. createReworkCheckpoint / rollbackToCheckpoint 保留脏改动与忽略目录并安全回退，且拒绝非法 Ref', async () => {
    const root = mkTmp('s6b-cp-')
    const repo = join(root, 'repo'), wt = join(root, 'wt')
    initRepo(repo)
    const ws: WorkspaceDef = { id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }
    const prov = await provisionWorktree({ ticketId: 'tk-cp', executionName: 'tk-cp', targetDir: wt, workspace: ws })
    const task: TaskRecord = {
      id: 'tk-cp', mode: 'coding', title: 'cp', prompt: 'cp', workDir: wt, editMode: 'worktree',
      branch: prov.branch, status: 'completed', createdAt: new Date().toISOString(),
    }

    mkdirSync(join(wt, 'node_modules'), { recursive: true })
    writeFileSync(join(wt, 'node_modules', 'keep.js'), 'keep', 'utf8')
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const app = 2\n', 'utf8')
    writeFileSync(join(wt, 'src', 'cp-untracked.ts'), 'export const cp = 1\n', 'utf8')
    const headBefore = gitSync(['rev-parse', 'HEAD'], wt)

    const cp = await createReworkCheckpoint(task, 'r1')
    expect(cp.ref).toBe('refs/dsh-checkpoints/tk-cp/r1')
    expect(gitSync(['rev-parse', 'HEAD'], wt)).toBe(headBefore)

    // 模拟返工破坏：修改、提交、再写垃圾未追踪文件
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const app = 999\n', 'utf8')
    writeFileSync(join(wt, 'src', 'bad-new.ts'), 'bad\n', 'utf8')
    gitSync(['add', '-A'], wt)
    gitSync(['commit', '-m', 'bad rework'], wt)
    writeFileSync(join(wt, 'src', 'bad-untracked.ts'), 'bad2\n', 'utf8')

    await expect(rollbackToCheckpoint(task, 'refs/heads/main')).rejects.toThrow()
    await expect(rollbackToCheckpoint(task, 'refs/dsh-checkpoints/other/r1')).rejects.toThrow()
    const rb = await rollbackToCheckpoint(task, cp.ref)
    expect(rb.head).toBe(headBefore)
    expect(gitSync(['rev-parse', 'HEAD'], wt)).toBe(headBefore)
    expect(readFileSync(join(wt, 'src', 'app.ts'), 'utf8')).toBe('export const app = 2\n')
    expect(readFileSync(join(wt, 'src', 'cp-untracked.ts'), 'utf8')).toBe('export const cp = 1\n')
    expect(existsSync(join(wt, 'src', 'bad-new.ts'))).toBe(false)
    expect(existsSync(join(wt, 'src', 'bad-untracked.ts'))).toBe(false)
    expect(existsSync(join(wt, 'node_modules', 'keep.js'))).toBe(true)

    // 验证 commentAndRework 单条委托保持 100% 向后兼容
    const fixCompat = await createRunnerFixture({
      workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
      harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: writeExec(mkTmp('s6b-c-'), 'c', `
        const args = process.argv.slice(2); const p = args[args.length - 1] || '';
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sc-1' }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sc-1', result: args.includes('--resume') ? (p.includes('SINGLE_COMPAT') ? 'COMPAT_OK' : 'BAD') : 'INIT' }));
      `) } } },
    })
    try {
      const tc = await fixCompat.runner.start({ mode: 'coding', title: 'compat', prompt: 'init', workspaceId: 'ws1' })
      await fixCompat.runner.waitFor(tc.id)
      await fixCompat.runner.commentAndRework(tc.id, { path: 'src/app.ts', line: 1, comment: 'SINGLE_COMPAT' })
      const tcDone = await fixCompat.runner.waitFor(tc.id)
      expect(tcDone?.status).toBe('completed')
      expect(tcDone?.delivery?.summary).toBe('COMPAT_OK')
      expect(tcDone?.checkpoints?.length).toBe(1)
    } finally { await fixCompat.runner.shutdown(); fixCompat.store.close() }
  })

  it('5. batchCommentAndRework 批量批注 + 自动检查点 + resolveComment + buildBatchDiffCommentReworkPrompt 过滤已解决项', async () => {
    const repoRoot = mkTmp('s6b-batch-')
    const repo = join(repoRoot, 'repo'), binDir = join(repoRoot, 'bin')
    mkdirSync(binDir, { recursive: true })
    initRepo(repo)

    const cli = writeExec(binDir, 'claude-batch', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const prompt = args[args.length - 1] || '';
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-batch-1' }));
      if (!args.includes('--resume')) {
        fs.writeFileSync('src/app.ts', 'export const app = 10\\nexport const keep = true\\n');
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-batch-1', result: 'INIT_DONE' }));
      } else {
        fs.writeFileSync('src/app.ts', 'export const app = 20\\nexport const keep = true\\n');
        const hasBoth = prompt.includes('FIRST_NOTE') && prompt.includes('SECOND_NOTE');
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-batch-1', result: hasBoth ? 'BATCH_OK' : 'MISSING:' + prompt }));
      }
    `)
    const fix = await createRunnerFixture({
      workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
      harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: cli } } },
    })
    try {
      const t1 = await fix.runner.start({ mode: 'coding', title: 'batch-task', prompt: 'do work', workspaceId: 'ws1' })
      const d1 = await fix.runner.waitFor(t1.id)
      expect(d1?.status).toBe('completed')

      // 非法批注在写库与打检查点前被拦截
      await expect(fix.runner.batchCommentAndRework(t1.id, [{ path: '../evil', line: 1, comment: 'bad' }])).rejects.toThrow()
      expect(fix.runner.get(t1.id)?.checkpoints).toBeUndefined()

      // B2 并发锁回归：同 tick 并发两次 batchCommentAndRework 严格 1 成功 1 抛 409
      const concurrent = await Promise.allSettled([
        fix.runner.batchCommentAndRework(t1.id, [{ path: 'src/app.ts', line: 1, side: 'new', comment: 'CONCURRENT_NOTE' }]),
        fix.runner.batchCommentAndRework(t1.id, [{ path: 'src/app.ts', line: 2, side: 'old', comment: 'CONCURRENT_NOTE_2' }]),
      ])
      expect(concurrent.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      const rejected = concurrent.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      expect(rejected).toHaveLength(1)
      expect((rejected[0]!.reason as { statusCode?: number }).statusCode).toBe(409)
      await fix.runner.waitFor(t1.id)

      const rw = await fix.runner.batchCommentAndRework(t1.id, [
        { path: 'src/app.ts', line: 1, side: 'new', comment: 'FIRST_NOTE' },
        { path: 'src/app.ts', line: 2, side: 'old', comment: 'SECOND_NOTE' },
      ])
      expect(rw.checkpoints?.length).toBe(2)
      expect(rw.checkpoints![1]!.ref).toBe(`refs/dsh-checkpoints/${t1.id}/r2`)
      expect(rw.comments?.length).toBe(3)
      expect(rw.comments![1]!.side).toBe('new')

      const rwDone = await fix.runner.waitFor(t1.id)
      expect(rwDone?.status).toBe('completed')
      expect(rwDone?.delivery?.summary).toBe('BATCH_OK')

      // resolveComment 切换状态并校验 buildBatchDiffCommentReworkPrompt 只保留未解决批注
      const c1 = rwDone!.comments![1]!.id
      const resolvedTask = fix.runner.resolveComment(t1.id, c1, true)
      expect(resolvedTask.comments![1]!.resolved).toBe(true)
      expect(resolvedTask.comments![1]!.resolvedAt).toBeTruthy()
      const filteredPrompt = buildBatchDiffCommentReworkPrompt(resolvedTask.comments!, resolvedTask.prompt)
      expect(filteredPrompt).not.toContain('FIRST_NOTE')
      expect(filteredPrompt).toContain('SECOND_NOTE')

      const reopened = fix.runner.resolveComment(t1.id, c1, false)
      expect(reopened.comments![1]!.resolved).toBe(false)
      expect(reopened.comments![1]!.resolvedAt).toBeUndefined()
    } finally {
      await fix.runner.shutdown(); fix.store.close()
    }
  }, 15_000)

  it('6. createPullRequestForTask 严禁自动推送，缺 gh/未推送报 400，显式 push:true 正常创建 PR', async () => {
    const root = mkTmp('s6b-pr-')
    const bare = join(root, 'origin.git'), repo = join(root, 'repo'), wt = join(root, 'wt'), binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    initRepo(repo)
    gitSync(['init', '--bare', bare], root)
    gitSync(['remote', 'add', 'origin', bare], repo)
    gitSync(['push', '-u', 'origin', 'main'], repo)

    const ws: WorkspaceDef = { id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }
    const prov = await provisionWorktree({ ticketId: 'tk-pr', executionName: 'tk-pr', targetDir: wt, workspace: ws })
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const app = 42\n', 'utf8')
    gitSync(['add', 'src/app.ts'], wt)
    gitSync(['commit', '-m', 'pr feature'], wt)

    const task: TaskRecord = {
      id: 'tk-pr', mode: 'coding', title: 'Add PR feature', prompt: 'p', workDir: wt, editMode: 'worktree',
      branch: prov.branch, status: 'completed', createdAt: new Date().toISOString(),
      delivery: { summary: 'done', brief: 'Brief body', changedFiles: ['src/app.ts'], patches: [], verifyResults: [], durationMs: 10, tokens: { input: 1, output: 1, total: 2 }, costTotal: 0 },
    }
    const ghOk = writeExec(binDir, 'gh-ok', `
      const args = process.argv.slice(2);
      if (args[0] === '--version') { console.log('gh version 2.60.0'); process.exit(0); }
      if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in'); process.exit(0); }
      if (args[0] === 'pr' && args[1] === 'create') { console.log('https://github.com/acme/repo/pull/101'); process.exit(0); }
      process.exit(1);
    `)
    const ghLoggedOut = writeExec(binDir, 'gh-noauth', `
      if (process.argv[2] === '--version') { console.log('gh version 2.60.0'); process.exit(0); }
      console.error('You are not logged into any GitHub hosts'); process.exit(1);
    `)

    await expect(createPullRequestForTask(task, ws, { ghCommand: '/nonexistent/gh-missing' })).rejects.toThrow(/未安装/)
    await expect(createPullRequestForTask(task, ws, { ghCommand: ghLoggedOut })).rejects.toThrow(/尚未登录/)
    // 未传 push:true 且未推送 -> 拒绝且绝不自动推送
    await expect(createPullRequestForTask(task, ws, { ghCommand: ghOk })).rejects.toThrow(/尚未推送/)
    expect(gitSync(['ls-remote', '--heads', 'origin', prov.branch], wt)).toBe('')

    // 显式传 push:true -> 推送并创建 PR
    const pr = await createPullRequestForTask(task, ws, { ghCommand: ghOk, push: true })
    expect(pr.ok).toBe(true)
    expect(pr.pushed).toBe(true)
    expect(pr.prUrl).toBe('https://github.com/acme/repo/pull/101')
    expect(gitSync(['ls-remote', '--heads', 'origin', prov.branch], wt)).toContain(prov.branch)

    // Minor 3: 非 http(s) 输出绝不返回为可点击 prUrl
    const ghBadUrl = writeExec(binDir, 'gh-badurl', `
      const args = process.argv.slice(2);
      if (args[0] === '--version') { console.log('gh version 2.60.0'); process.exit(0); }
      if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in'); process.exit(0); }
      if (args[0] === 'pr' && args[1] === 'create') { console.log('javascript:alert(1)'); process.exit(0); }
      process.exit(1);
    `)
    const badPr = await createPullRequestForTask(task, ws, { ghCommand: ghBadUrl })
    expect(badPr.ok).toBe(true)
    expect(badPr.prUrl).toBeUndefined()
  })

  it('7. retryTask 支持失败/完成任务重试与切换 Harness（保留 retryOf，运行中拒收 409）；rebaseResolveConflicts 变基解决冲突', async () => {
    const root = mkTmp('s6b-retry-rb-')
    const repo = join(root, 'repo'), binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    initRepo(repo)

    const claudeCli = writeExec(binDir, 'claude-rb', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const prompt = args[args.length - 1] || '';
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-rb-1' }));
      if (prompt.includes('变基以解决合并冲突')) {
        fs.writeFileSync('src/app.ts', 'export const app = 200\\nexport const keep = true\\n');
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-rb-1', result: 'REBASE_RESOLVED' }));
      } else {
        fs.writeFileSync('src/app.ts', 'export const app = 100\\nexport const keep = true\\n');
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-rb-1', result: 'CLAUDE_OK' }));
      }
    `)
    const codexCli = writeExec(binDir, 'codex-retry', `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } }));
        else if (msg.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1' } } }));
        else if (msg.method === 'turn/start') {
          const prompt = msg.params.input[0].text || '';
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't1', status: 'inProgress', items: [] } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'CODEX_RETRY:' + prompt } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 't1', status: 'completed' } } }));
        }
      });
    `)
    const slowCli = writeExec(binDir, 'claude-slow', `
      setTimeout(() => { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'SLOW_DONE' })); }, 400);
    `)

    const ws = { id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2' as const, editMode: 'worktree' as const }
    const fix = await createRunnerFixture({
      workspaces: [ws],
      harnesses: { defaults: { coding: 'claude', readonly: 'claude' }, overrides: { claude: { command: claudeCli }, codex: { command: codexCli } } },
    })
    try {
      // A) 首次任务完成并在分支上提交
      const t1 = await fix.runner.start({ mode: 'coding', title: 'rb-task', prompt: 'update app', workspaceId: 'ws1' })
      const d1 = await fix.runner.waitFor(t1.id)
      expect(d1?.status).toBe('completed')
      gitSync(['add', 'src/app.ts'], d1!.workDir)
      gitSync(['commit', '-m', 'wt app=100'], d1!.workDir)

      // 主仓冲突提交 -> checkMergePreflight 报冲突
      writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 50\\nexport const keep = true\\n', 'utf8')
      gitSync(['add', 'src/app.ts'], repo)
      gitSync(['commit', '-m', 'main app=50'], repo)
      const pfBefore = await checkMergePreflight(fix.runner.get(t1.id)!, ws)
      expect(pfBefore.conflicts).toEqual(['src/app.ts'])

      // B) rebaseResolveConflicts 自动检查点 + 变基解决冲突 + 收敛
      const rbStarted = await fix.runner.rebaseResolveConflicts(t1.id)
      expect(rbStarted.checkpoints?.length).toBe(1)
      const rbDone = await fix.runner.waitFor(t1.id)
      expect(rbDone?.status).toBe('completed')
      const pfAfter = await checkMergePreflight(rbDone!, ws)
      expect(pfAfter.canMerge).toBe(true)
      expect(pfAfter.behind).toBe(0)
      expect(pfAfter.conflicts).toEqual([])

      // C) retryTask 切换 Harness 到 codex 并保留 retryOf 引用
      const retried = await fix.runner.retryTask(t1.id, { harness: 'codex' })
      expect(retried.id).not.toBe(t1.id)
      expect(retried.retryOf).toBe(t1.id)
      expect(retried.harness).toBe('codex')
      const retriedDone = await fix.runner.waitFor(retried.id)
      expect(retriedDone?.status).toBe('completed')
      expect(retriedDone?.delivery?.summary).toContain('CODEX_RETRY')

      // D) 运行中任务 retryTask 必须拒收 409
      const fix2 = await createRunnerFixture({
        workspaces: [ws],
        harnesses: { defaults: { readonly: 'claude' }, overrides: { claude: { command: slowCli } } },
      })
      try {
        const running = await fix2.runner.start({ mode: 'readonly', title: 'slow', prompt: 'wait', harness: 'claude', cwd: repo })
        await expect(fix2.runner.retryTask(running.id)).rejects.toMatchObject({ statusCode: 409 })
        await fix2.runner.waitFor(running.id)
      } finally {
        await fix2.runner.shutdown(); fix2.store.close()
      }
    } finally {
      await fix.runner.shutdown(); fix.store.close()
    }
  }, 20_000)

  it('8. #124 回归：rebaseResolveConflicts 失败时自动中止变基不卡死在 detached HEAD；finalizeWorktreeRebase 拦截已暂存冲突标记', async () => {
    const root = mkTmp('s6b-rb-abort-')
    const repo = join(root, 'repo'), binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    initRepo(repo)

    const failOnRebaseCli = writeExec(binDir, 'claude-rb-fail', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const prompt = args[args.length - 1] || '';
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-rbf-1' }));
      if (prompt.includes('变基以解决合并冲突')) {
        console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, session_id: 'sid-rbf-1', errors: ['rebase failed'] }));
        process.exit(1);
      }
      fs.writeFileSync('src/app.ts', 'export const app = 100\\n');
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-rbf-1', result: 'OK' }));
    `)

    const ws = { id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2' as const, editMode: 'worktree' as const }
    const fix = await createRunnerFixture({
      workspaces: [ws],
      harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: failOnRebaseCli } } },
    })
    const wt2 = join(root, 'wt2')
    const prov2 = await provisionWorktree({ ticketId: 'tk-st', executionName: 'tk-st', targetDir: wt2, workspace: ws })
    writeFileSync(join(wt2, 'src', 'app.ts'), 'export const app = 200\n', 'utf8')
    gitSync(['add', 'src/app.ts'], wt2)
    gitSync(['commit', '-m', 'wt2 change'], wt2)
    try {
      const t1 = await fix.runner.start({ mode: 'coding', title: 'rb-abort', prompt: 'work', workspaceId: 'ws1' })
      const d1 = await fix.runner.waitFor(t1.id)
      gitSync(['add', 'src/app.ts'], d1!.workDir)
      gitSync(['commit', '-m', 'wt change'], d1!.workDir)

      // 制造主仓冲突
      writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 50\n', 'utf8')
      gitSync(['add', 'src/app.ts'], repo)
      gitSync(['commit', '-m', 'main conflict'], repo)

      // A) 变基失败时必须自动 git rebase --abort，恢复原分支而非卡死在 detached HEAD
      await fix.runner.rebaseResolveConflicts(t1.id)
      const failDone = await fix.runner.waitFor(t1.id)
      expect(failDone?.status).toBe('failed')
      expect(gitSync(['symbolic-ref', '--short', 'HEAD'], failDone!.workDir)).toBe(failDone!.branch)
      const rmPath = gitSync(['rev-parse', '--git-path', 'rebase-merge'], failDone!.workDir)
      expect(existsSync(rmPath)).toBe(false)
      // 且由于已中止变基，仍可再次发起变基或回退
      const finNoop = await finalizeWorktreeRebase(failDone!.workDir)
      expect(finNoop).toEqual({ ok: true, rebased: false })
    } finally {
      await fix.runner.shutdown(); fix.store.close()
    }

    // B) 若某文件仍含冲突标记且已被 git add 暂存，finalizeWorktreeRebase 必须拦截并安全中止变基
    const task2: TaskRecord = { id: 'tk-st', mode: 'coding', title: 'st', prompt: 'st', workDir: wt2, editMode: 'worktree', branch: prov2.branch, status: 'completed', createdAt: new Date().toISOString() }
    const prep2 = await prepareWorktreeRebase(task2, 'main')
    expect(prep2.rebasedCleanly).toBe(false)
    writeFileSync(join(wt2, 'src', 'app.ts'), '<<<<<<< HEAD\nmain\n=======\nwt\n>>>>>>> x\n', 'utf8')
    gitSync(['add', 'src/app.ts'], wt2)
    const fin = await finalizeWorktreeRebase(wt2, 'main')
    expect(fin.ok).toBe(false)
    if (!fin.ok) expect(fin.error).toContain('冲突标记')
    expect(gitSync(['symbolic-ref', '--short', 'HEAD'], wt2)).toBe(prov2.branch)
  }, 20_000)
})
