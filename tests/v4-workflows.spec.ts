import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBackendApp } from '../src/server/app.ts'
import { interpolateWorkflowTemplate } from '../src/runtime/workflows/index.ts'

const temps: string[] = []
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# demo\n')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}
function writeMockClaude(dir: string): string {
  const fp = join(dir, 'mock-claude.mjs')
  writeFileSync(fp, `#!/usr/bin/env node
const args = process.argv.slice(2)
const mIdx = args.indexOf('--model')
const model = mIdx >= 0 ? args[mIdx + 1] : 'default-model'
const sep = args.indexOf('--')
const prompt = sep >= 0 ? args[sep + 1] : ''
const firstLine = prompt.split(/\\r?\\n/)[0] || ''
const out = '[model=' + model + '] ' + firstLine + (prompt.includes('老板补充意见：') ? ' | ' + prompt.split('老板补充意见：')[1].trim() : '')
console.log(JSON.stringify({ type: 'result', result: out }))
`, { mode: 0o755 })
  chmodSync(fp, 0o755)
  return fp
}

afterEach(() => {
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('Wave 3: 声明式可沉淀多步工作流引擎与控制面路由', () => {
  it('模板插值支持 input / steps.<id>.output / steps.<id>.<branch>.output / gate.<id>.note', () => {
    const out = interpolateWorkflowTemplate('需求={{input}}|方案={{steps.ideate.output}}|分支={{steps.panel.lead.output}}|批注={{gate.g1.note}}', {
      input: '重构路由',
      stepOutputs: new Map([['ideate', '方案A']]),
      branchOutputs: new Map([['panel.lead', '主帅意见']]),
      gateNotes: new Map([['g1', '优先方案A']]),
    })
    expect(out).toBe('需求=重构路由|方案=方案A|分支=主帅意见|批注=优先方案A')
  })

  it('内置配方 + 串行接力 + 同源自动折叠 + Gate 拍板附意见传下游 + 跑通即沉淀', async () => {
    const dir = makeTmp('wf-e2e-')
    const repoDir = join(dir, 'repo')
    initGitRepo(repoDir)
    const mockCli = writeMockClaude(dir)

    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { overrides: { claude: { command: mockCli } } },
        profiles: {
          // 让 ideator 与 lead 解析到完全相同的 targetKey，验证 skipIfSameTargetAs 自动折叠！
          ideator: { label: '发散位', harness: 'claude', model: 'gemini-4-hydrogen' },
          lead: { label: '主帅(降级同源)', harness: 'claude', model: 'gemini-4-hydrogen' },
          executor: { label: '执行位', harness: 'claude', model: 'gpt-6.2-sol' },
          reviewer: { label: '验收位', harness: 'claude', model: 'claude-opus-5-5' },
        },
      },
    })
    const port = await app.start(0)
    const base = `http://127.0.0.1:${port}`

    try {
      // 1. 列出 4 条内置配方
      const listRes = await (await fetch(`${base}/api/workflows`)).json() as { recipes: Array<{ id: string }> }
      expect(listRes.recipes.map(r => r.id)).toEqual(['ideate-ship', 'council', 'google-ops', 'ticket-to-pr'])

      // 2. 启动 /ideate-ship
      const startRes = await fetch(`${base}/api/workflows/ideate-ship/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: '优化登录态刷新', workspaceId: 'demo' }),
      })
      expect(startRes.status).toBe(202)
      const { run } = await startRes.json() as { run: { id: string } }

      // 3. 等待进入 Gate 拍板点
      let cur = app.workflows.getRun(run.id)
      const deadline = Date.now() + 12_000
      while (cur && cur.status === 'running' && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 80))
        cur = app.workflows.getRun(run.id)
      }
      expect(cur?.status).toBe('waiting_gate')
      // 验证第 2 步 spec 因为与 ideate 同源被自动折叠跳过！
      expect(cur?.steps[0]?.status).toBe('completed')
      expect(cur?.steps[1]?.status).toBe('skipped')
      expect(cur?.steps[1]?.skippedReason).toBe('same_target')
      expect(cur?.steps[1]?.collapsedFromStepId).toBe('ideate')
      expect(cur?.steps[2]?.status).toBe('waiting_gate')
      expect(cur?.steps[2]?.rulingId).toBeTruthy()

      // 4. 老板批准 Gate 并附带微调意见
      const rulingRes = await fetch(`${base}/api/rulings/${encodeURIComponent(cur!.steps[2]!.rulingId!)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', note: '保持无侵入刷新' }),
      })
      expect(rulingRes.status).toBe(200)

      // 5. 等待整条流水线完成
      const done = await app.workflows.waitFor(run.id)
      expect(done?.status).toBe('completed')
      expect(done?.steps[3]?.status).toBe('completed')
      expect(done?.steps[3]?.model).toBe('gpt-6.2-sol')
      expect(done?.steps[3]?.output).toContain('保持无侵入刷新')
      expect(done?.steps[4]?.status).toBe('completed')
      expect(done?.steps[4]?.model).toBe('claude-opus-5-5')

      // 6. 跑通即沉淀：从 runId 抽草稿并保存为自定义配方
      const precRes = await fetch(`${base}/api/workflows/precipitate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workflowRunId: run.id, id: 'my-ship', name: '我的发版流', save: true }),
      })
      expect(precRes.status).toBe(200)
      const precBody = await precRes.json() as { recipe: { id: string } }
      expect(precBody.recipe.id).toBe('my-ship')

      const afterList = await (await fetch(`${base}/api/workflows`)).json() as { recipes: Array<{ id: string }> }
      expect(afterList.recipes.map(r => r.id)).toContain('my-ship')

      // 7. 并行会诊 /council 实跑
      const cStart = await (await fetch(`${base}/api/workflows/council/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: '是否引入本地缓存', workspaceId: 'demo' }),
      })).json() as { run: { id: string } }
      const cDone = await app.workflows.waitFor(cStart.run.id)
      expect(cDone?.status).toBe('completed')
      expect(cDone?.steps[0]?.branches).toHaveLength(3)
      expect(cDone?.steps[0]?.branches?.every(b => b.status === 'completed')).toBe(true)
      expect(cDone?.steps[1]?.status).toBe('completed')

      // 8. Profile CRUD 接口验证
      const putProf = await fetch(`${base}/api/profiles/fast`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: '极速侦察', harness: 'pi', provider: 'magpie', model: 'deepseek-v4.1-flash' }),
      })
      expect(putProf.status).toBe(200)
      const getProfs = await (await fetch(`${base}/api/profiles`)).json() as { profiles: Record<string, { harness: string }> }
      expect(getProfs.profiles.fast?.harness).toBe('pi')
    } finally {
      await app.close()
    }
  }, 25_000)

  it('S0 回归：/ideate-ship 复核落在实现 worktree 且收到真实 diff，且普通 Spec 拍板不放行扣费门', async () => {
    const dir = makeTmp('wf-s0-fix-')
    const repoDir = join(dir, 'repo')
    initGitRepo(repoDir)
    const mockCli = join(dir, 'mock-claude-s0.mjs')
    writeFileSync(mockCli, `#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
const sep = args.indexOf('--')
const prompt = sep >= 0 ? args[sep + 1] : ''
if (prompt.includes('严格按以下已拍板 Spec 实现')) {
  writeFileSync(join(process.cwd(), 'refresh-fix.ts'), 'export const refreshed = true\\n')
  console.log(JSON.stringify({ type: 'result', result: '已口头完成实现（故意不提文件名）' }))
} else if (prompt.includes('独立复核')) {
  const hasFile = existsSync(join(process.cwd(), 'refresh-fix.ts'))
  const hasDiff = prompt.includes('refresh-fix.ts') && prompt.includes('export const refreshed = true')
  console.log(JSON.stringify({ type: 'result', result: JSON.stringify({ cwd: process.cwd(), hasFile, hasDiff }) }))
} else {
  console.log(JSON.stringify({ type: 'result', result: 'ok' }))
}
`, { mode: 0o755 })
    chmodSync(mockCli, 0o755)

    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { overrides: { claude: { command: mockCli } } },
        profiles: {
          ideator: { label: '发散位', harness: 'claude', model: 'm-ideate' },
          lead: { label: '主帅', harness: 'claude', model: 'm-ideate' },
          executor: { label: '执行位', harness: 'claude', model: 'm-exec' },
          reviewer: { label: '验收位', harness: 'claude', model: 'm-rev' },
        },
      },
    })
    const port = await app.start(0)
    const base = `http://127.0.0.1:${port}`

    const waitGateAndApprove = async (runId: string) => {
      const deadline = Date.now() + 12_000
      let cur = app.workflows.getRun(runId)
      while (cur && cur.status === 'running' && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 60))
        cur = app.workflows.getRun(runId)
      }
      expect(cur?.status).toBe('waiting_gate')
      const gateStep = cur!.steps.find(s => s.status === 'waiting_gate')!
      const res = await fetch(`${base}/api/rulings/${encodeURIComponent(gateStep.rulingId!)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(res.status).toBe(200)
      return app.workflows.waitFor(runId)
    }

    try {
      // 1. /ideate-ship：Spec 拍板后，implement 不得获得 spendGateApproved；review 必须落在同一 worktree 且收到真实 git diff
      const run1 = await app.workflows.start({ recipeId: 'ideate-ship', input: '补刷新逻辑', workspaceId: 'demo' })
      const done1 = await waitGateAndApprove(run1.id)
      expect(done1?.status).toBe('completed')
      const implTask = app.host.tasks.get(done1!.steps[3]!.taskId!)!
      const revTask = app.host.tasks.get(done1!.steps[4]!.taskId!)!
      expect(implTask.spendGateApproved).not.toBe(true)
      expect(revTask.workDir).toBe(implTask.workDir)
      expect(revTask.workDir).not.toBe(repoDir)
      const revOut = JSON.parse(done1!.steps[4]!.output || '{}') as { cwd?: string; hasFile?: boolean; hasDiff?: boolean }
      expect(revOut.hasFile).toBe(true)
      expect(revOut.hasDiff).toBe(true)

      // 2. /google-ops：显式 authorizationsSpend Gate 批准后，execute_ops 应获得 spendGateApproved=true
      const run2 = await app.workflows.start({ recipeId: 'google-ops', input: '检查额度并生图', workspaceId: 'demo' })
      const done2 = await waitGateAndApprove(run2.id)
      expect(done2?.status).toBe('completed')
      const opsTask = app.host.tasks.get(done2!.steps[2]!.taskId!)!
      expect(opsTask.spendGateApproved).toBe(true)
    } finally {
      await app.close()
    }
  }, 25_000)
})
