import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { freezeAcceptanceInWorktree, normalizeAcceptanceInput } from '../src/runtime/work-item-acceptance.ts'
import { mergeWorktreeTask, withRepoMergeLock } from '../src/runtime/worktree-delivery.ts'
import { createBackendApp } from '../src/server/app.ts'
import type { WorkspaceDef } from '../src/workspaces/types.ts'

const temps: string[] = []
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'shared.txt'), 'v1\n')
  writeFileSync(join(dir, 'check.mjs'), 'import { readFileSync } from "node:fs"\nconst s = readFileSync("shared.txt", "utf8").trim()\nconst b = readFileSync("feature.txt", "utf8").trim()\nprocess.exit(s === "v1" && b === "ok" ? 0 : 1)\n')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

afterEach(() => {
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('S2: 按工作区编码信号量 + 全局串行合并锁与变基重验', () => {
  it('同工作区编码任务按 FIFO 排队（queued → running），只读任务不被阻塞，且支持排队中取消', async () => {
    const dir = makeTmp('s2-sem-')
    const repoA = join(dir, 'repoA')
    const repoB = join(dir, 'repoB')
    initRepo(repoA); initRepo(repoB)
    const latch = join(dir, 'release-t1')
    const mockCli = join(dir, 'mock-cli.mjs')
    writeFileSync(mockCli, `#!/usr/bin/env node
import { existsSync } from 'node:fs'
const args = process.argv.slice(2)
const prompt = args[args.indexOf('--') + 1] || ''
if (prompt.includes('HOLD_LATCH')) {
  while (!existsSync(${JSON.stringify(latch)})) await new Promise(r => setTimeout(r, 30))
}
console.log(JSON.stringify({ type: 'result', result: 'ok:' + Date.now() + ':' + prompt.slice(0, 20) }))
`, { mode: 0o755 })
    chmodSync(mockCli, 0o755)

    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [
          { id: 'ws-a', repository: repoA, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', maxConcurrentCoding: 1 },
          { id: 'ws-b', repository: repoB, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', maxConcurrentCoding: 1 },
        ],
        harnesses: { defaults: { coding: 'claude', readonly: 'claude' }, overrides: { claude: { command: mockCli } } },
      },
    })
    const events: string[] = []
    const unsub = app.host.bus.subscribe(ev => {
      if (ev.type === 'task.completed' || ev.type === 'task.updated') {
        const d = ev.data as { id?: string; title?: string; status?: string }
        if (d.title) events.push(`${ev.type}:${d.title}:${d.status}`)
      }
    })
    try {
      const t1 = await app.host.tasks.start({ mode: 'coding', title: 'T1', prompt: 'HOLD_LATCH', workspaceId: 'ws-a' })
      const t2 = await app.host.tasks.start({ mode: 'coding', title: 'T2', prompt: 'TASK_2', workspaceId: 'ws-a' })
      const t3 = await app.host.tasks.start({ mode: 'coding', title: 'T3', prompt: 'TASK_3', workspaceId: 'ws-a' })
      expect(t1.status).toBe('running')
      expect(t2.status).toBe('queued')
      expect(t3.status).toBe('queued')
      expect(app.host.tasks.isTaskBusy(t2.id)).toBe(true)

      // 同仓只读任务不受编码信号量阻塞
      const ro = await app.host.tasks.start({ mode: 'readonly', title: 'RO', prompt: 'READ_ONLY', workspaceId: 'ws-a' })
      const roDone = await app.host.tasks.waitFor(ro.id)
      expect(roDone?.status).toBe('completed')

      // 异仓编码任务不受 ws-a 阻塞
      const tb = await app.host.tasks.start({ mode: 'coding', title: 'TB', prompt: 'REPO_B', workspaceId: 'ws-b' })
      const tbDone = await app.host.tasks.waitFor(tb.id)
      expect(tbDone?.status).toBe('completed')

      // 排队中直接取消 t2
      expect(app.host.tasks.cancel(t2.id)).toBe(true)
      const t2Done = await app.host.tasks.waitFor(t2.id)
      expect(t2Done?.status).toBe('cancelled')

      // 放行 t1 后，t3 自动出队执行并完成
      writeFileSync(latch, 'go')
      const [d1, d3] = await Promise.all([app.host.tasks.waitFor(t1.id), app.host.tasks.waitFor(t3.id)])
      expect(d1?.status).toBe('completed')
      expect(d3?.status).toBe('completed')
      const t1DoneIdx = events.indexOf('task.completed:T1:completed')
      const t3StartIdx = events.indexOf('task.updated:T3:running')
      expect(t1DoneIdx).toBeGreaterThanOrEqual(0)
      expect(t3StartIdx).toBeGreaterThan(t1DoneIdx)
    } finally {
      unsub()
      writeFileSync(latch, 'go')
      await app.close()
    }
  }, 25_000)

  it('合并前主干前进时自动变基并重跑验收命令：绿灯失效则 409 拦合并保现场，通过则标记 rebased+reverified', async () => {
    const dir = makeTmp('s2-merge-')
    const repo = join(dir, 'repo')
    const stateDir = join(dir, 'state')
    initRepo(repo)
    const ws: WorkspaceDef = { id: 'demo', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }

    const wtA = join(stateDir, 'worktrees', 'tk-a')
    const wtB = join(stateDir, 'worktrees', 'tk-b')
    const wtC = join(stateDir, 'worktrees', 'tk-c')
    mkdirSync(join(stateDir, 'worktrees'), { recursive: true })
    execFileSync('git', ['worktree', 'add', '-b', 'sec/tk-a', wtA, 'main'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['worktree', 'add', '-b', 'sec/tk-b', wtB, 'main'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['worktree', 'add', '-b', 'sec/tk-c', wtC, 'main'], { cwd: repo, stdio: 'ignore' })

    // 冻结 B 的验收单（基线上 feature.txt 不存在，check.mjs 真红；要求 shared.txt 仍为 v1 且 feature.txt 为 ok）
    const frozenB = await freezeAcceptanceInWorktree({
      stateDir, workItemId: 'wi-b', workDir: wtB,
      contract: normalizeAcceptanceInput({
        items: [{ id: 'ac-1', criterion: 'feature 与主干兼容', command: 'node check.mjs' }],
        protectedPaths: ['check.mjs'],
      }),
    })
    // A 修改 shared.txt -> v2，B 新增 feature.txt -> ok（A 与 B 无文本冲突，但语义冲突！）
    writeFileSync(join(wtA, 'shared.txt'), 'v2\n')
    writeFileSync(join(wtB, 'feature.txt'), 'ok\n')
    // C 新增 independent.txt，其验收命令在主干前进后依然通过
    const frozenC = await freezeAcceptanceInWorktree({
      stateDir, workItemId: 'wi-c', workDir: wtC,
      contract: normalizeAcceptanceInput({
        items: [{ id: 'ac-c', criterion: 'independent.txt 存在', command: 'node -e "const fs=require(\'fs\');process.exit(fs.existsSync(\'independent.txt\')?0:1)"' }],
      }),
    })
    writeFileSync(join(wtC, 'independent.txt'), 'yes\n')

    const now = new Date().toISOString()
    const mkTask = (id: string, workDir: string, branch: string) => ({
      id, mode: 'coding' as const, title: id, prompt: id, workspaceId: 'demo',
      workDir, editMode: 'worktree' as const, branch, status: 'completed' as const, createdAt: now,
    })

    // 1. 先合 A（主干未前进，正常合入）
    const outA = await mergeWorktreeTask(mkTask('tk-a', wtA, 'sec/tk-a'), ws)
    expect(outA.ok).toBe(true)
    expect(outA.rebased).toBe(false)

    // 2. 再合 B：A 已令 main 前进（shared.txt=v2），B 变基无冲突但重跑 check.mjs 必 FAIL → 必须 409 拒绝合并并保留 worktree！
    let reportedFail = false
    await expect(mergeWorktreeTask(mkTask('tk-b', wtB, 'sec/tk-b'), ws, {
      stateDir,
      workItem: { id: 'wi-b', number: 1, title: 'B', status: 'ready_to_merge', taskIds: ['tk-b'], rulingIds: [], acceptance: frozenB, createdAt: now, updatedAt: now },
      onAcceptanceReport: r => { if (r.overall === 'fail') reportedFail = true },
    })).rejects.toMatchObject({ statusCode: 409 })
    expect(reportedFail).toBe(true)
    expect(existsSync(wtB)).toBe(true)

    // 3. 再合 C：同样落后 main，但变基后重跑验收命令通过 → 成功合入且 rebased=true, reverified=true
    const outC = await mergeWorktreeTask(mkTask('tk-c', wtC, 'sec/tk-c'), ws, {
      stateDir,
      workItem: { id: 'wi-c', number: 2, title: 'C', status: 'ready_to_merge', taskIds: ['tk-c'], rulingIds: [], acceptance: frozenC, createdAt: now, updatedAt: now },
    })
    expect(outC.ok).toBe(true)
    expect(outC.rebased).toBe(true)
    expect(outC.reverified).toBe(true)
  }, 20_000)

  it('withRepoMergeLock 严格串行化同一仓库的并发合并调用', async () => {
    const dir = makeTmp('s2-lock-')
    const events: string[] = []
    await Promise.all([
      withRepoMergeLock(dir, async () => {
        events.push('a:start')
        await new Promise(r => setTimeout(r, 60))
        events.push('a:end')
      }),
      withRepoMergeLock(dir, async () => {
        events.push('b:start')
        await new Promise(r => setTimeout(r, 10))
        events.push('b:end')
      }),
    ])
    expect(events).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
  })
})
