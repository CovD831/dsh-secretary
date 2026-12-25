import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRecipeDraft } from '../app/src/components/governance/recipe-validate.ts'
import {
  buildRailNodesFromSteps, cleanStepReferences, insertWorkflowStep, listAvailableTemplateChips,
  parseEditableSteps, serializeEditableSteps, type EditableWorkflowStep,
} from '../app/src/lib/workflow-rail.ts'
import { readM0Events } from '../src/rsi/online-collector.ts'
import { classifyCapabilityCommand } from '../src/runtime/capabilities.ts'
import { classifyToolRisk } from '../src/runtime/sandbox.ts'
import { WorkflowRecipeSchema } from '../src/runtime/workflows/index.ts'
import { createBackendApp } from '../src/server/app.ts'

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
  const fp = join(dir, 'mock-claude-wf.mjs')
  writeFileSync(fp, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('mock-claude 1.0.0'); process.exit(0) }
const sep = args.indexOf('--')
const prompt = sep >= 0 ? args[sep + 1] : ''
appendFileSync(join(process.cwd(), 'runs.log'), (prompt.includes('[工作流打回返工') ? 'rework' : 'init') + '\\n')
if (prompt.includes('GATE_FLOW')) {
  const val = prompt.includes('补上 boundary case') ? 'gate-fixed' : 'gate-draft'
  writeFileSync(join(process.cwd(), 'gate.txt'), val + '\\n')
  console.log(JSON.stringify({ type: 'result', result: 'wrote:' + val }))
} else if (prompt.includes('[工作流打回返工') && prompt.includes('BROKEN_VALUE')) {
  writeFileSync(join(process.cwd(), 'target.txt'), 'ok\\n')
  console.log(JSON.stringify({ type: 'result', result: 'fixed target.txt' }))
} else {
  writeFileSync(join(process.cwd(), 'target.txt'), 'bad\\n')
  console.log(JSON.stringify({ type: 'result', result: 'initial target.txt' }))
}
`, { mode: 0o755 })
  chmodSync(fp, 0o755)
  return fp
}

afterEach(() => {
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('[MECH-028] 外部不可逆写命令补盲与多段能力分类阻断', () => {
  it('精准拦截 curl/wget/publish/docker/kubectl/helm/terraform 外部写操作且不误伤只读与 --dry-run', () => {
    const dir = '/tmp/ws'
    const askCmds = [
      'curl --json \'{"ok":true}\' https://api.example.com/hook',
      'curl -F file=@report.txt https://api.example.com/upload',
      'curl -T artifact.tgz https://api.example.com/put',
      'curl -sS -X PATCH https://api.example.com/items/1',
      'wget --post-data="a=1" https://api.example.com/hook',
      'pnpm publish --access public',
      'pnpm publish --dry-run && pnpm publish',
      'twine upload dist/*',
      'docker push ghcr.io/org/app:v1',
      'kubectl apply -f k8s/deploy.yaml',
      'helm upgrade prod ./chart',
      'terraform destroy -auto-approve',
    ]
    for (const cmd of askCmds) {
      expect(classifyToolRisk('bash', { command: cmd }, dir).risk, cmd).toBe('ask')
    }

    const safeCmds = [
      'curl -fsSL https://example.com/install.sh',
      'curl -sS -X GET https://api.example.com/items',
      'pnpm publish --dry-run',
      'npm pack --dry-run',
      'pnpm test',
    ]
    for (const cmd of safeCmds) {
      expect(classifyToolRisk('bash', { command: cmd }, dir).risk, cmd).toBe('safe')
    }
  })

  it('修复串联命令绕过：前段 readonly 后段 spend 必须升级为 spend/ask', () => {
    expect(classifyCapabilityCommand('gh pr list && gh issue delete 9')).toMatchObject({ capability: 'github', action: 'spend' })
    expect(classifyToolRisk('bash', { command: 'gh pr list && gh issue delete 9' }, '/tmp/ws').risk).toBe('ask')
    expect(classifyCapabilityCommand('gflow credits && gflow mystery')).toMatchObject({ capability: 'gflow', action: 'spend' })
    expect(classifyToolRisk('bash', { command: 'gflow credits && gflow mystery' }, '/tmp/ws').risk).toBe('ask')
    expect(classifyCapabilityCommand('gh pr list --limit 5 | head -n 3')).toMatchObject({ capability: 'github', action: 'readonly' })
    expect(classifyToolRisk('bash', { command: 'gh pr list --limit 5 | head -n 3' }, '/tmp/ws').risk).toBe('safe')
  })
})

describe('[MECH-028] 工作流零 Token check 步骤与有界打回返工', () => {
  it('Schema 拒绝 maxReworks > 2 或非前置 agent 的 reworkToStep', () => {
    expect(() => WorkflowRecipeSchema.parse({
      id: 'bad-cap', name: 'bad', description: '',
      steps: [
        { kind: 'agent', id: 'a1', profile: 'executor', mode: 'coding', prompt: 'x' },
        { kind: 'check', id: 'c1', command: 'echo ok', reworkToStep: 'a1', maxReworks: 3 },
      ],
    })).toThrow()

    expect(() => WorkflowRecipeSchema.parse({
      id: 'bad-target', name: 'bad', description: '',
      steps: [
        { kind: 'parallel', id: 'p1', branches: [{ id: 'b1', profile: 'lead', mode: 'readonly', prompt: 'x' }] },
        { kind: 'check', id: 'c1', command: 'echo ok', reworkToStep: 'p1', maxReworks: 1 },
        { kind: 'agent', id: 'a2', profile: 'executor', mode: 'coding', prompt: 'y' },
      ],
    })).toThrow()
  })

  it('check 失败同 Worktree 原地返工一次后通过，并校验上限耗尽、硬红线不返工与 gate 打回返工', async () => {
    const dir = makeTmp('wf-check-rw-')
    const repoDir = join(dir, 'repo')
    initGitRepo(repoDir)
    const mockCli = writeMockClaude(dir)

    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { overrides: { claude: { command: mockCli } } },
        profiles: { executor: { label: '执行位', harness: 'claude', model: 'm-exec' } },
      },
    })
    await app.start(0)

    try {
      // 1. check 首次失败 -> 同 worktree 同 taskId 打回返工 -> 携带报错修好后第 2 次 check 通过
      app.workflows.saveRecipe({
        id: 'code-check-pass', name: '编码+脚本门闭环', description: '',
        steps: [
          { kind: 'agent', id: 'impl', label: '实现', profile: 'executor', mode: 'coding', editMode: 'worktree', prompt: 'write target\n{{rework.feedback}}' },
          {
            kind: 'check', id: 'verify', label: '脚本门', cwdFromStep: 'impl', reworkToStep: 'impl', maxReworks: 2,
            command: 'node -e "const fs = require(\'fs\'); if (fs.readFileSync(\'target.txt\',\'utf8\').trim() !== \'ok\') { console.error(\'BROKEN_VALUE\'); process.exit(2) }; console.log(\'ALL_OK\')"',
          },
        ],
      })
      const run1 = await app.workflows.start({ recipeId: 'code-check-pass', input: '修复目标值', workspaceId: 'demo' })
      const done1 = await app.workflows.waitFor(run1.id)
      expect(done1?.status).toBe('completed')
      expect(done1?.steps[0]?.reworkCount).toBe(1)
      expect(done1?.steps[1]?.status).toBe('completed')
      expect(done1?.steps[1]?.exitCode).toBe(0)
      expect(done1?.steps[1]?.reworkCount).toBe(1)
      expect(done1?.steps[1]?.output).toContain('ALL_OK')

      const implTask = app.host.tasks.get(done1!.steps[0]!.taskId!)!
      expect(implTask.reworkCount).toBe(1)
      expect(readFileSync(join(implTask.workDir, 'target.txt'), 'utf8').trim()).toBe('ok')
      expect(readFileSync(join(implTask.workDir, 'runs.log'), 'utf8').trim().split('\n')).toEqual(['init', 'rework'])
      const spineRows = await readM0Events({ db: app.host.store.db, memoryDir: app.host.memoryDir })
      expect(spineRows.some(e => e.stream === `workflow:${run1.id}` && e.type === 'workflow.rework')).toBe(true)

      // 2. 返工次数耗尽后诚实失败（maxReworks=1 => 共跑 2 次实现 + 2 次 check 后失败）
      app.workflows.saveRecipe({
        id: 'code-check-exhaust', name: '返工耗尽测试', description: '',
        steps: [
          { kind: 'agent', id: 'impl', profile: 'executor', mode: 'coding', editMode: 'worktree', prompt: 'try' },
          { kind: 'check', id: 'verify', cwdFromStep: 'impl', reworkToStep: 'impl', maxReworks: 1, command: 'node -e "console.error(\'ALWAYS_FAIL\'); process.exit(3)"' },
        ],
      })
      const run2 = await app.workflows.start({ recipeId: 'code-check-exhaust', input: '必败脚本', workspaceId: 'demo' })
      const done2 = await app.workflows.waitFor(run2.id)
      expect(done2?.status).toBe('failed')
      expect(done2?.steps[0]?.reworkCount).toBe(1)
      expect(done2?.steps[1]?.status).toBe('failed')
      expect(done2?.steps[1]?.exitCode).toBe(3)
      expect(done2?.steps[1]?.reworkCount).toBe(1)
      const exhaustTask = app.host.tasks.get(done2!.steps[0]!.taskId!)!
      expect(readFileSync(join(exhaustTask.workDir, 'runs.log'), 'utf8').trim().split('\n')).toEqual(['init', 'rework'])

      // 3. 硬红线 check 命令（cat .env）立即阻断失败，禁止触发打回循环
      app.workflows.saveRecipe({
        id: 'check-redline', name: '硬红线阻断', description: '',
        steps: [
          { kind: 'agent', id: 'impl', profile: 'executor', mode: 'coding', editMode: 'worktree', prompt: 'try' },
          { kind: 'check', id: 'verify', cwdFromStep: 'impl', reworkToStep: 'impl', maxReworks: 2, command: 'cat .env' },
        ],
      })
      const run3 = await app.workflows.start({ recipeId: 'check-redline', input: '禁读环境', workspaceId: 'demo' })
      const done3 = await app.workflows.waitFor(run3.id)
      expect(done3?.status).toBe('failed')
      expect(done3?.steps[1]?.exitCode).toBe(126)
      expect(done3?.steps[0]?.reworkCount).toBeUndefined()
      const redTask = app.host.tasks.get(done3!.steps[0]!.taskId!)!
      expect(readFileSync(join(redTask.workDir, 'runs.log'), 'utf8').trim().split('\n')).toEqual(['init'])

      // 4. gate 驳回打回上游 agent 并透传老板意见，第二轮批准后完成
      app.workflows.saveRecipe({
        id: 'gate-rework-flow', name: '拍板门打回测试', description: '',
        steps: [
          { kind: 'agent', id: 'impl', profile: 'executor', mode: 'coding', editMode: 'worktree', prompt: 'GATE_FLOW {{rework.feedback}}' },
          { kind: 'gate', id: 'review', label: '老板验收', showStepOutput: 'impl', reworkToStep: 'impl', maxReworks: 1, question: '请验收' },
        ],
      })
      const run4 = await app.workflows.start({ recipeId: 'gate-rework-flow', input: '验收返工', workspaceId: 'demo' })
      const waitGate = async (targetRework?: number) => {
        const deadline = Date.now() + 12_000
        let cur = app.workflows.getRun(run4.id)
        while (Date.now() < deadline) {
          if (cur?.status === 'waiting_gate' && (targetRework === undefined || cur.steps[1]?.reworkCount === targetRework)) return cur
          await new Promise(r => setTimeout(r, 60))
          cur = app.workflows.getRun(run4.id)
        }
        return cur
      }
      const g1 = await waitGate()
      expect(g1?.status).toBe('waiting_gate')
      app.host.rulings.resolve(g1!.steps[1]!.rulingId!, { decision: 'reject', note: '补上 boundary case' })

      const g2 = await waitGate(1)
      expect(g2?.status).toBe('waiting_gate')
      expect(g2?.steps[0]?.reworkCount).toBe(1)
      app.host.rulings.resolve(g2!.steps[1]!.rulingId!, { decision: 'approve' })

      const done4 = await app.workflows.waitFor(run4.id)
      expect(done4?.status).toBe('completed')
      const gateTask = app.host.tasks.get(done4!.steps[0]!.taskId!)!
      expect(readFileSync(join(gateTask.workDir, 'gate.txt'), 'utf8').trim()).toBe('gate-fixed')
    } finally {
      await app.close()
    }
  }, 45_000)

  it('前端 workflow-rail 与 recipe-validate 支持 check/reworkToStep 往返、模板芯片与删步级联自清理', () => {
    const raw: EditableWorkflowStep[] = [
      { kind: 'agent', id: 'impl', label: '实现', profile: 'executor', mode: 'coding', editMode: 'worktree', prompt: 'code {{rework.feedback}}' },
      { kind: 'check', id: 'chk', label: '单测门', command: 'pnpm test', cwdFromStep: 'impl', timeoutSeconds: 60, reworkToStep: 'impl', maxReworks: 2 },
      { kind: 'gate', id: 'gt', label: '验收', showStepOutput: 'chk', reworkToStep: 'impl', maxReworks: 1, question: 'ok?' },
    ]
    const json = serializeEditableSteps(raw)
    expect(validateRecipeDraft({ id: 'flow-1', name: '带脚本门流', description: '', stepsJson: json }).ok).toBe(true)
    const parsed = parseEditableSteps(json)!
    expect(parsed[1]).toMatchObject({ kind: 'check', command: 'pnpm test', cwdFromStep: 'impl', timeoutSeconds: 60, reworkToStep: 'impl', maxReworks: 2 })
    expect(parsed[2]).toMatchObject({ kind: 'gate', showStepOutput: 'chk', reworkToStep: 'impl', maxReworks: 1 })
    expect(buildRailNodesFromSteps(parsed)[1]).toMatchObject({ kind: 'check', reworkToStep: 'impl', maxReworks: 2 })

    const chips = listAvailableTemplateChips(parsed, 2).map(c => c.expr)
    expect(chips).toContain('{{steps.chk.output}}')

    const inserted = insertWorkflowStep(raw, 1, 'check')
    expect(inserted[1]?.kind).toBe('check')

    const afterDelete = cleanStepReferences(raw.slice(1))
    expect(afterDelete[0]?.kind === 'check' && afterDelete[0].cwdFromStep).toBeUndefined()
    expect(afterDelete[0]?.kind === 'check' && afterDelete[0].reworkToStep).toBeUndefined()
    expect(afterDelete[0]?.kind === 'check' && afterDelete[0].maxReworks).toBeUndefined()
    expect(afterDelete[1]?.kind === 'gate' && afterDelete[1].reworkToStep).toBeUndefined()
    expect(afterDelete[1]?.kind === 'gate' && afterDelete[1].maxReworks).toBeUndefined()

    const badTarget = validateRecipeDraft({
      id: 'bad-rw', name: '坏引用', description: '',
      stepsJson: JSON.stringify([{ kind: 'check', id: 'chk', command: 'echo 1', reworkToStep: 'missing' }]),
    })
    expect(badTarget.ok).toBe(false)
    expect(badTarget.errors.some(e => e.includes('reworkToStep'))).toBe(true)
  })
})
