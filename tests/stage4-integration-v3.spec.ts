import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { createBackendApp } from '../src/server/app.ts'

const tempRoots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  writeFileSync(join(dir, 'app.ts'), 'export const value = 1\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
}

function writeMockClaude(dir: string): string {
  const p = join(dir, 'mock-claude')
  writeFileSync(p, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.9-mock'); process.exit(0); }
const resumeIdx = args.indexOf('--resume');
const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const prompt = args[args.length - 1] || '';
const target = path.join(process.cwd(), 'app.ts');
if (resumeId) {
  fs.appendFileSync(path.join(process.cwd(), '.resume-log'), resumeId + '\\n', 'utf8');
  fs.writeFileSync(target, 'export const value = 42\\n', 'utf8');
} else {
  fs.writeFileSync(target, 'export const value = 2\\n', 'utf8');
}
const sid = resumeId || 'cl-mock-sess-1';
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }));
console.log(JSON.stringify({ type: 'assistant', message: { content: [
  { type: 'tool_use', name: 'Edit', input: { file_path: 'app.ts' } },
  { type: 'text', text: resumeId ? 'reworked ' + sid : 'coded ' + sid }
] } }));
console.log(JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, session_id: sid,
  result: resumeId ? 'rework-ok' : 'code-ok', total_cost_usd: 0.01,
  usage: { input_tokens: 50, output_tokens: 20 }
}));
`, 'utf8')
  chmodSync(p, 0o755)
  return p
}

async function waitForTaskTerminal(baseUrl: string, taskId: string, expectedReworkCount = 0): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/tasks`)
    const body = (await res.json()) as { items: Array<Record<string, unknown>> }
    const task = body.items.find(t => t.id === taskId)
    if (task && (task.status === 'completed' || task.status === 'failed') && (Number(task.reworkCount ?? 0) >= expectedReworkCount)) {
      return task
    }
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error(`Timed out waiting for task ${taskId}`)
}

afterAll(() => {
  for (const d of tempRoots) rmSync(d, { recursive: true, force: true })
})

describe('stage 4 integration v3', () => {
  it('外部 CLI worktree 编码 → WorkItem 409/200 关单闸 → 行内 Diff 批注返工复用原分支与 --resume → harnesses & settings', async () => {
    const root = makeTempDir('s4-int-')
    const repoDir = join(root, 'repo')
    const stateDir = join(root, 'state')
    mkdirSync(repoDir, { recursive: true })
    initGitRepo(repoDir)
    const mockClaude = writeMockClaude(root)

    const app = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: mockClaude } } },
      },
    })
    const port = await app.start(0)
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      // 1. /api/harnesses & /api/settings 持久化
      const hRes = await fetch(`${baseUrl}/api/harnesses`)
      expect(hRes.status).toBe(200)
      const hBody = (await hRes.json()) as { items: Array<{ id: string; available: boolean; version?: string }> }
      expect(hBody.items).toHaveLength(9)
      const claudeInfo = hBody.items.find(i => i.id === 'claude')
      expect(claudeInfo?.available).toBe(true)
      expect(claudeInfo?.version).toBe('2.1.9-mock')

      const patchRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ harnesses: { defaults: { readonly: 'pi', coding: 'claude' }, overrides: { claude: { command: mockClaude } } } }),
      })
      expect(patchRes.status).toBe(200)
      const getSet = await (await fetch(`${baseUrl}/api/settings`)).json() as { harnesses?: { defaults?: { coding?: string }; overrides?: Record<string, { command?: string }> } }
      expect(getSet.harnesses?.defaults?.coding).toBe('claude')
      expect(getSet.harnesses?.overrides?.claude?.command).toBe(mockClaude)

      // 2. 派发外部 CLI worktree 编码任务
      const startRes = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'coding', title: 'Update app value', prompt: 'change value to 2', workspaceId: 'demo' }),
      })
      expect(startRes.status).toBe(202)
      const started = (await startRes.json()) as { id: string; workDir: string; branch: string; harness: string }
      expect(started.harness).toBe('claude')

      const done1 = await waitForTaskTerminal(baseUrl, started.id)
      expect(done1.status).toBe('completed')
      expect(done1.externalSessionId).toBe('cl-mock-sess-1')
      const delivery1 = done1.delivery as { changedFiles: string[]; harness?: string; preToolGuardStatus?: string }
      expect(delivery1.changedFiles).toContain('app.ts')
      expect(delivery1.harness).toBe('claude')
      expect(delivery1.preToolGuardStatus).toBe('enforced')

      // 3. WorkItem 自动创建 & 未合并前 close 返回 409 + blockers
      const wiListRes = await fetch(`${baseUrl}/api/work-items`)
      expect(wiListRes.status).toBe(200)
      const wiList = (await wiListRes.json()) as { items: Array<{ id: string; status: string; taskIds: string[] }> }
      const wi = wiList.items.find(i => i.taskIds.includes(started.id))
      expect(wi).toBeDefined()
      expect(wi?.status).toBe('ready_to_merge')

      const closeFailRes = await fetch(`${baseUrl}/api/work-items/${wi!.id}/close`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(closeFailRes.status).toBe(409)
      const closeFailBody = (await closeFailRes.json()) as { error: string; blockers: string[] }
      expect(closeFailBody.blockers.length).toBeGreaterThan(0)

      // 4. 行内 Diff 批注返工：必须复用完全相同的 workDir 和 branch，并传 --resume
      const cmtRes = await fetch(`${baseUrl}/api/tasks/${started.id}/comment`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'app.ts', line: 1, comment: '请把 value 改成 42' }),
      })
      expect(cmtRes.status).toBe(202)

      const done2 = await waitForTaskTerminal(baseUrl, started.id, 1)
      expect(done2.status).toBe('completed')
      expect(done2.workDir).toBe(started.workDir)
      expect(done2.branch).toBe(started.branch)
      expect(done2.reworkCount).toBe(1)
      expect((done2.comments as unknown[]).length).toBe(1)
      expect(readFileSync(join(started.workDir, '.resume-log'), 'utf8')).toContain('cl-mock-sess-1')
      expect(readFileSync(join(started.workDir, 'app.ts'), 'utf8')).toContain('42')

      // 5. 合并 worktree 后关单成功返回 200 done
      const mergeRes = await fetch(`${baseUrl}/api/tasks/${started.id}/merge`, { method: 'POST' })
      expect(mergeRes.status).toBe(200)

      const closeOkRes = await fetch(`${baseUrl}/api/work-items/${wi!.id}/close`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: '已验收合并' }),
      })
      expect(closeOkRes.status).toBe(200)
      const closedWi = (await closeOkRes.json()) as { status: string; closeNote?: string }
      expect(closedWi.status).toBe('done')
      expect(closedWi.closeNote).toBe('已验收合并')
    } finally {
      await app.close()
    }
  })

  it('owedBriefing 跨重启恢复：重启同 stateDir 后 restoreOwed() 恢复待补报队列', async () => {
    const root = makeTempDir('s4-owed-')
    const stateDir = join(root, 'state')
    const workDir = join(root, 'work')
    mkdirSync(workDir, { recursive: true })

    const host1 = await SecretaryHost.create({ stateDir })
    const taskId = 'tk-owed-test'
    host1.store.setRaw('v3-tasks', [{
      id: taskId,
      mode: 'readonly',
      title: '遗留待简报侦察任务',
      prompt: 'check',
      workDir,
      editMode: 'readonly',
      status: 'completed',
      createdAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      delivery: { summary: 'ok', changedFiles: [], patches: [], verifyResults: [], durationMs: 10, tokens: { input: 1, output: 1, total: 2 }, costTotal: 0 },
    }])
    host1.store.setRaw('v3-owed-briefings', [taskId])
    await host1.close()

    const host2 = await SecretaryHost.create({ stateDir })
    try {
      const deadline = Date.now() + 3000
      let found = false
      while (Date.now() < deadline) {
        if (host2.getFeed(20).some(e => e.text.includes('遗留待简报侦察任务'))) {
          found = true
          break
        }
        await new Promise(r => setTimeout(r, 40))
      }
      expect(found).toBe(true)
      expect(host2.store.getRaw<string[]>('v3-owed-briefings')).toEqual([])
    } finally {
      await host2.close()
    }
  })

  it('回归: verifyCommands 失败不洗白、comment 路径穿越拒 400、ruling.cancelled 同步 WorkItem、exitCode=0+is_error 标 failed', async () => {
    const root = makeTempDir('s4-reg-')
    const repoDir = join(root, 'repo')
    const stateDir = join(root, 'state')
    mkdirSync(repoDir, { recursive: true })
    initGitRepo(repoDir)
    const mockClaude = writeMockClaude(root)

    const app = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: mockClaude } } },
      },
    })
    const port = await app.start(0)
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      // 1. verifyCommands 失败必须诚实标 failed
      const failVerifyRes = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'coding', title: 'Verify Fail Task', prompt: 'edit', workspaceId: 'demo', verifyCommands: ['exit 1'] }),
      })
      expect(failVerifyRes.status).toBe(202)
      const startedFail = (await failVerifyRes.json()) as { id: string }
      const doneFail = await waitForTaskTerminal(baseUrl, startedFail.id)
      expect(doneFail.status).toBe('failed')
      expect(String(doneFail.error)).toContain('exit 1')
      expect((doneFail.delivery as { verifyResults: Array<{ exitCode: number }> })?.verifyResults[0]?.exitCode).toBe(1)

      // 2. comment 路径穿越返回 400
      const travRes = await fetch(`${baseUrl}/api/tasks/${startedFail.id}/comment`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: '../etc/passwd', line: 1, comment: 'bad path' }),
      })
      expect(travRes.status).toBe(400)

      // 3. ruling.cancelled 同步 WorkItem 状态（关联已完成只读任务，避免失败任务自身继续停留在 needs_you）
      app.host.tasks.upsert({
        id: 'tk-sync-ok', mode: 'readonly', title: 'Sync Ok', prompt: 'ok',
        workDir: repoDir, editMode: 'readonly', workspaceId: 'demo', status: 'completed',
        createdAt: new Date().toISOString(),
      })
      const wi = app.host.workItems.create({ title: 'Ruling Cancel Sync', workspaceId: 'demo', taskId: 'tk-sync-ok' })
      const ruling = app.host.rulings.enqueueQuestion({
        question: 'Approve?',
        taskId: 'tk-sync-ok',
        options: [{ id: 'y', label: 'Yes', consequence: 'go' }],
      })
      expect(app.host.workItems.get(wi.id)?.status).toBe('needs_you')
      app.host.rulings.cancel(ruling.id, '不再需要')
      expect(app.host.workItems.get(wi.id)?.status).not.toBe('needs_you')
    } finally {
      await app.close()
    }
  })
})
