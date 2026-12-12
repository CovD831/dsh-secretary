import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validateRecipeDraft } from '../app/src/components/governance/recipe-validate.ts'
import { createDeclarativeGuardModule } from '../src/modules/depositor.ts'
import { ModuleManager } from '../src/modules/loader.ts'
import type { SpineAppender } from '../src/spine/types.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('v4.3 S3: Governance modular view & recipe validation', () => {
  it('validates legal recipe draft with parallel branches, cwdFromStep, and authorizesSpend', () => {
    const res = validateRecipeDraft({
      id: 'ship-flow',
      name: '研发交付流',
      description: '方案 -> 编码 -> 复核',
      stepsJson: JSON.stringify([
        { kind: 'agent', id: 'plan', label: '方案', profile: 'ideator', mode: 'readonly', prompt: '分析 {{input}}' },
        { kind: 'gate', id: 'approve', label: '审批', showStepOutput: 'plan', authorizesSpend: true, question: '确认执行？' },
        { kind: 'agent', id: 'code', label: '编码', profile: 'executor', mode: 'coding', editMode: 'worktree', capabilities: ['github'], prompt: '实现' },
        {
          kind: 'parallel', id: 'check', label: '并行核验',
          branches: [
            { id: 'rev', label: '审查', profile: 'reviewer', mode: 'readonly', cwdFromStep: 'code', skipIfSameTargetAs: 'code', prompt: '审 diff' },
          ],
        },
      ]),
    })
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
    expect(res.steps).toHaveLength(4)
    expect(res.steps[1]?.authorizesSpend).toBe(true)
    expect(res.steps[3]?.branches?.[0]?.cwdFromStep).toBe('code')
  })

  it('reports exact field paths on invalid recipe JSON, capabilities, duplicate IDs, and dangling refs', () => {
    const badJson = validateRecipeDraft({ id: 'Bad_ID', name: '', description: '', stepsJson: '{not json' })
    expect(badJson.ok).toBe(false)
    expect(badJson.errors.some(e => e.startsWith('id:'))).toBe(true)
    expect(badJson.errors.some(e => e.startsWith('name:'))).toBe(true)
    expect(badJson.errors.some(e => e.startsWith('steps:'))).toBe(true)

    const badSteps = validateRecipeDraft({
      id: 'ok-id',
      name: '测试配方',
      description: '',
      stepsJson: JSON.stringify([
        { kind: 'agent', id: 's1', profile: 'executor', mode: 'coding', capabilities: ['nonexistent'], cwdFromStep: 'missing', prompt: 'do' },
        { kind: 'gate', id: 's1', showStepOutput: 'ghost', question: '' },
      ]),
    })
    expect(badSteps.ok).toBe(false)
    expect(badSteps.errors.some(e => e.includes('steps[0].capabilities[0]'))).toBe(true)
    expect(badSteps.errors.some(e => e.includes('steps[0].cwdFromStep'))).toBe(true)
    expect(badSteps.errors.some(e => e.includes('steps[1].id'))).toBe(true)
    expect(badSteps.errors.some(e => e.includes('steps[1].question'))).toBe(true)
    expect(badSteps.errors.some(e => e.includes('steps[1].showStepOutput'))).toBe(true)
  })

  it('ModuleManager.inspect returns all 5 DEPOSIT.md prose sections for an admitted deposit package', async () => {
    const stateDir = makeTemp('s3-mod-inspect-')
    const modDir = join(stateDir, 'modules')
    mkdirSync(modDir, { recursive: true })
    const store = new StateStore(join(stateDir, 'state.json'))
    try {
      const appender: SpineAppender = { append: () => ({ seq: 1, id: '1' }) }
      const mgr = new ModuleManager({ moduleDirs: [modDir], store, appender })
      const created = await createDeclarativeGuardModule(mgr, {
        id: 'no-lock-edit',
        name: '禁止篡改锁文件',
        intent: '防止工位在非依赖升级任务中修改锁文件',
        ruleType: 'path_rules',
        stage: 'observe',
        forbiddenGlobs: ['pnpm-lock.yaml'],
        repairHint: '请还原 pnpm-lock.yaml 后重新提交',
      })
      expect(created.ok).toBe(true)
      const detail = mgr.inspect(created.module!.id)
      expect(detail).toBeDefined()
      expect(detail?.info.hooks).toEqual(['tool_call', 'agent_before_settle'])
      expect(detail?.casesCount).toBeGreaterThanOrEqual(2)
      expect(detail?.sections?.intent).toContain('防止工位')
      expect(detail?.sections?.criterion).toBeTruthy()
      expect(detail?.sections?.examples).toBeTruthy()
      expect(detail?.sections?.exceptions).toBeTruthy()
      expect(detail?.sections?.repairHint).toContain('pnpm-lock.yaml')
    } finally {
      store.close()
    }
  })
})
