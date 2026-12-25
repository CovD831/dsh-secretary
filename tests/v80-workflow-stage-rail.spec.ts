// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { validateRecipeDraft } from '../app/src/components/governance/recipe-validate.ts'
import {
  addParallelBranch, buildRailNodesFromRun, buildRailNodesFromSteps, changeWorkflowStepKind,
  insertWorkflowStep, listAvailableTemplateChips, moveWorkflowStep, parseEditableSteps,
  pickDefaultRunSelection, removeParallelBranch, removeWorkflowStep, serializeEditableSteps,
  updateParallelBranch, type EditableWorkflowStep,
} from '../app/src/lib/workflow-rail.ts'
import type { WorkflowRunRecord } from '../app/src/types-focus.ts'
import { BUILTIN_WORKFLOW_RECIPES } from '../src/runtime/workflows/store.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const cleanups: Array<() => void | Promise<void>> = []

function mountTest() {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, render: (el: unknown) => React.act(async () => { root.render(el) }) }
}

function setInputVal(el: HTMLInputElement | HTMLTextAreaElement, val: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, val)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

function setSelectVal(el: HTMLSelectElement, val: string) {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(el, val)
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

beforeEach(() => { ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

describe('v8.0 Track A: Workflow Stage Rail & Run Snapshot Playback', () => {
  it('round-trips /ideate-ship, /council, /google-ops cleanly and strips invalid/blank fields', () => {
    for (const r of BUILTIN_WORKFLOW_RECIPES) {
      const parsed = parseEditableSteps(r.steps)
      expect(parsed).toBeTruthy()
      const json = serializeEditableSteps(parsed!)
      const check = validateRecipeDraft({ id: r.id, name: r.name, description: r.description, stepsJson: json })
      expect(check.ok, `${r.id}: ${check.errors.join('; ')}`).toBe(true)
      expect(check.errors).toEqual([])
    }

    const messy = parseEditableSteps([
      { kind: 'agent', id: 'a1', label: '   ', profile: 'ideator', mode: 'readonly', editMode: 'worktree', capabilities: [], cwdFromStep: '', prompt: 'go' },
      { kind: 'parallel', id: 'p1', branches: [{ id: 'b1', profile: 'lead', mode: 'readonly', editMode: 'in-place', skipIfSameTargetAs: 'a1', prompt: 'x' }] },
      { kind: 'gate', id: 'g1', authorizesSpend: false, showStepOutput: '', question: 'ok?' },
    ])!
    const serialized = JSON.parse(serializeEditableSteps(messy)) as Array<Record<string, unknown>>
    expect(serialized[0]).not.toHaveProperty('editMode')
    expect(serialized[0]).not.toHaveProperty('capabilities')
    expect(serialized[0]).not.toHaveProperty('label')
    expect(serialized[0]).not.toHaveProperty('cwdFromStep')
    expect((serialized[1]!['branches'] as Array<Record<string, unknown>>)[0]).not.toHaveProperty('skipIfSameTargetAs')
    expect((serialized[1]!['branches'] as Array<Record<string, unknown>>)[0]).not.toHaveProperty('editMode')
    expect(serialized[2]).not.toHaveProperty('authorizesSpend')
    expect(serialized[2]).not.toHaveProperty('showStepOutput')
  })

  it('preserves profile/mode/prompt across agent <-> parallel and auto-cleans dangling refs on delete/move/kind-change', () => {
    const base: EditableWorkflowStep[] = [
      { kind: 'agent', id: 'plan', label: '方案', profile: 'ideator', mode: 'coding', editMode: 'worktree', prompt: 'plan {{input}}' },
      { kind: 'parallel', id: 'panel', branches: [{ id: 'rev', profile: 'reviewer', mode: 'readonly', cwdFromStep: 'plan', prompt: 'check' }] },
      { kind: 'gate', id: 'g1', showStepOutput: 'panel', question: 'confirm?' },
      { kind: 'agent', id: 'impl', profile: 'executor', mode: 'coding', cwdFromStep: 'plan', skipIfSameTargetAs: 'plan', prompt: 'code' },
    ]

    const afterDelete = removeWorkflowStep(base, 0)
    expect(afterDelete[0]?.kind === 'parallel' && afterDelete[0].branches[0]?.cwdFromStep).toBeUndefined()
    expect(afterDelete[1]?.kind === 'gate' && afterDelete[1].showStepOutput).toBe('panel')
    expect(afterDelete[2]?.kind === 'agent' && afterDelete[2].cwdFromStep).toBeUndefined()
    expect(afterDelete[2]?.kind === 'agent' && afterDelete[2].skipIfSameTargetAs).toBeUndefined()

    const afterMove = moveWorkflowStep(base, 1, 3)
    const movedGate = afterMove.find(s => s.id === 'g1')
    expect(movedGate?.kind === 'gate' && movedGate.showStepOutput).toBeUndefined()

    const planToParallel = changeWorkflowStepKind(base, 0, 'parallel')
    expect(planToParallel[0]?.kind).toBe('parallel')
    if (planToParallel[0]?.kind === 'parallel') {
      expect(planToParallel[0].branches[0]).toMatchObject({ profile: 'ideator', mode: 'coding', editMode: 'worktree', prompt: 'plan {{input}}' })
    }
    expect(planToParallel[1]?.kind === 'parallel' && planToParallel[1].branches[0]?.cwdFromStep).toBeUndefined()
    expect(planToParallel[3]?.kind === 'agent' && planToParallel[3].skipIfSameTargetAs).toBeUndefined()

    const backToAgent = changeWorkflowStepKind(planToParallel, 0, 'agent')
    expect(backToAgent[0]?.kind === 'agent' && backToAgent[0].prompt).toBe('plan {{input}}')
    expect(backToAgent[0]?.kind === 'agent' && backToAgent[0].profile).toBe('ideator')

    const panelToGate = changeWorkflowStepKind(base, 1, 'gate')
    expect(panelToGate[2]?.kind === 'gate' && panelToGate[2].showStepOutput).toBeUndefined()

    let capped = base
    for (let i = 0; i < 6; i += 1) capped = addParallelBranch(capped, 1)
    expect(capped[1]?.kind === 'parallel' && capped[1].branches).toHaveLength(5)
    const afterRemBr = removeParallelBranch(base, 1, 0)[1]
    expect(afterRemBr?.kind === 'parallel' ? afterRemBr.branches.length : 0).toBe(1)
    const updatedBr = updateParallelBranch(base, 1, 0, { skipIfSameTargetAs: 'plan', mode: 'readonly', editMode: 'worktree' })
    expect(updatedBr[1]?.kind === 'parallel' && updatedBr[1].branches[0]?.skipIfSameTargetAs).toBeUndefined()
    expect(updatedBr[1]?.kind === 'parallel' && updatedBr[1].branches[0]?.editMode).toBeUndefined()
  })

  it('derives exact template chips per preceding step kind and never fabricates static fields on run nodes', () => {
    const steps: EditableWorkflowStep[] = [
      { kind: 'agent', id: 'ro', profile: 'ideator', mode: 'readonly', prompt: 'a' },
      { kind: 'agent', id: 'co', profile: 'executor', mode: 'coding', editMode: 'worktree', prompt: 'b' },
      { kind: 'parallel', id: 'pa', branches: [{ id: 'b1', profile: 'lead', mode: 'readonly', prompt: 'c' }] },
      { kind: 'gate', id: 'gt', question: 'ok?' },
      { kind: 'agent', id: 'tail', profile: 'reviewer', mode: 'readonly', prompt: 'd' },
    ]
    const chips = listAvailableTemplateChips(steps, 4).map(c => c.expr)
    expect(chips).toEqual([
      '{{input}}',
      '{{steps.ro.output}}',
      '{{steps.co.output}}', '{{steps.co.files}}', '{{steps.co.diff}}',
      '{{steps.pa.output}}', '{{steps.pa.b1.output}}',
      '{{gate.gt.note}}',
    ])
    expect(chips).not.toContain('{{steps.gt.output}}')
    expect(chips).not.toContain('{{steps.tail.output}}')

    const run: WorkflowRunRecord = {
      id: 'wf-1', recipeId: 'council', recipeName: '会诊', input: 'test', status: 'waiting_gate', currentStepIndex: 2,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      steps: [
        { id: 's1', kind: 'agent', label: '发散', status: 'completed', harness: 'pi', model: 'deepseek-chat', taskId: 'tk-1', output: 'plan' },
        { id: 's2', kind: 'agent', label: '审校', status: 'skipped', skippedReason: 'same_target', collapsedFromStepId: 's1', resolvedFromFallback: true, harness: 'pi', output: 'plan' },
        { id: 'g1', kind: 'gate', label: '拍板', status: 'waiting_gate', rulingId: 'rul-9' },
        { id: 'p1', kind: 'parallel', label: '并行', status: 'pending', branches: [{ id: 'b1', label: '主帅', profile: 'lead', status: 'pending' }] },
      ],
    }
    const nodes = buildRailNodesFromRun(run)
    expect(nodes[0]?.mode).toBeUndefined()
    expect(nodes[0]?.editMode).toBeUndefined()
    expect(nodes[0]?.capabilities).toBeUndefined()
    expect(nodes[1]).toMatchObject({ skippedReason: 'same_target', collapsedFromStepId: 's1', resolvedFromFallback: true })
    expect(nodes[2]?.rulingId).toBe('rul-9')
    expect(nodes[2]?.question).toBeUndefined()
    expect(nodes[2]?.showStepOutput).toBeUndefined()
    expect(nodes[2]?.authorizesSpend).toBeUndefined()
    expect(nodes[3]?.branches?.[0]?.mode).toBeUndefined()
    expect(pickDefaultRunSelection(run)).toEqual({ stepId: 'g1' })
  })

  it('renders WorkflowStageRail in edit & run modes with Fork-Join lanes and selection controls', async () => {
    const { WorkflowStageRail } = await loadMod<{ WorkflowStageRail: unknown }>('app/src/components/governance/WorkflowStageRail.tsx')
    const steps = parseEditableSteps(BUILTIN_WORKFLOW_RECIPES[1]!.steps)!
    const onSelect = vi.fn()
    const onInsertStep = vi.fn()
    const onMoveStep = vi.fn()
    const onRemoveStep = vi.fn()
    const { host, render } = mountTest()

    await render(React.createElement(WorkflowStageRail, {
      mode: 'edit', nodes: buildRailNodesFromSteps(steps), selection: { stepId: 'panel' },
      onSelect, onInsertStep, onMoveStep, onRemoveStep,
    }))
    expect(host.querySelectorAll('.wf-fork-grid .wf-branch-lane')).toHaveLength(3)
    const btns = [...host.querySelectorAll('button')]
    await React.act(async () => { btns.find(b => (b.textContent ?? '').includes('步骤'))?.click() })
    expect(onInsertStep).toHaveBeenCalledWith(0, 'agent')
    await React.act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="下移步骤"]')?.click() })
    expect(onMoveStep).toHaveBeenCalledWith(0, 1)
    await React.act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="删除步骤"]')?.click() })
    expect(onRemoveStep).toHaveBeenCalledWith(0)
    await React.act(async () => { host.querySelector<HTMLButtonElement>('[data-branch-id="ideator"]')?.click() })
    expect(onSelect).toHaveBeenCalledWith({ stepId: 'panel', branchId: 'ideator' })
  })

  it('renders WorkflowStepEditor with preset profiles, filtered refs, cursor chip insert, and hidden chips on gate', async () => {
    const { WorkflowStepEditor } = await loadMod<{ WorkflowStepEditor: unknown }>('app/src/components/governance/WorkflowStepEditor.tsx')
    let steps: EditableWorkflowStep[] = [
      { kind: 'agent', id: 'plan', profile: 'ideator', mode: 'coding', editMode: 'worktree', prompt: 'p0' },
      { kind: 'parallel', id: 'panel', branches: [{ id: 'b1', profile: 'lead', mode: 'readonly', prompt: 'hello world' }] },
      { kind: 'gate', id: 'confirm', question: 'ship?' },
    ]
    const onChangeSteps = vi.fn((next: EditableWorkflowStep[]) => { steps = next })
    const onSelect = vi.fn()
    const { host, render } = mountTest()

    await render(React.createElement(WorkflowStepEditor, { steps, selection: { stepId: 'panel', branchId: 'b1' }, onChangeSteps, onSelect }))
    expect(host.querySelector('select[aria-label="同源自动折叠"]')).toBeNull()
    expect(host.querySelector('select[aria-label="工作区策略"]')).toBeNull()
    const chipBtns = [...host.querySelectorAll('.wf-var-chip')]
    expect(chipBtns.map(b => b.textContent)).toEqual(['{{input}}', '{{steps.plan.output}}', '{{steps.plan.files}}', '{{steps.plan.diff}}'])
    const ta = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Prompt 提示词"]')!
    await React.act(async () => {
      ta.focus()
      ta.setSelectionRange(6, 6)
      ta.dispatchEvent(new Event('select', { bubbles: true }))
    })
    await React.act(async () => { chipBtns[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(steps[1]?.kind === 'parallel' && steps[1].branches[0]?.prompt).toBe('hello {{steps.plan.output}}world')

    await render(React.createElement(WorkflowStepEditor, { steps, selection: { stepId: 'confirm' }, onChangeSteps, onSelect }))
    expect(host.querySelector('.wf-chip-bar')).toBeNull()
    const showOpts = [...host.querySelectorAll('select[aria-label="审阅前置输出"] option')].map(o => (o as HTMLOptionElement).value)
    expect(showOpts).toEqual(['', 'plan', 'panel'])
  })

  it('keeps editStepsJson as single source of truth in WorkflowRecipesTab and locks broken JSON until fixed', async () => {
    const { WorkflowRecipesTab } = await loadMod<{ WorkflowRecipesTab: unknown }>('app/src/components/governance/WorkflowRecipesTab.tsx')
    const { host, render } = mountTest()
    await render(React.createElement(WorkflowRecipesTab, {
      recipes: [BUILTIN_WORKFLOW_RECIPES[0]!],
      workspaces: [{ id: 'w1', repository: '/tmp/repo', baseBranch: 'main' }],
      onMessage: () => {}, onRefresh: () => {}, onStartedRun: () => {}, onConsumeDraft: () => {},
    }))

    expect(host.querySelectorAll('.gov-row')).toHaveLength(1)
    const editBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === '编辑')!
    await React.act(async () => { editBtn.click() })
    expect(host.querySelector('.wf-workbench-grid')).toBeTruthy()

    const modeSelect = host.querySelector<HTMLSelectElement>('select[aria-label="执行模式"]')!
    await React.act(async () => { setSelectVal(modeSelect, 'coding') })
    const jsonToggle = [...host.querySelectorAll('.wf-seg-btn')].find(b => b.textContent?.includes('JSON 源码')) as HTMLButtonElement
    await React.act(async () => { jsonToggle.click() })
    const jsonTa = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="步骤定义 JSON"]')!
    expect(JSON.parse(jsonTa.value)[0].mode).toBe('coding')

    await React.act(async () => { setInputVal(jsonTa, '{bad json') })
    expect(host.querySelector('.banner-err')).toBeTruthy()
    const visualToggle = [...host.querySelectorAll('.wf-seg-btn')].find(b => b.textContent?.includes('可视化编排')) as HTMLButtonElement
    expect(visualToggle.disabled).toBe(true)

    await React.act(async () => { setInputVal(jsonTa, serializeEditableSteps(insertWorkflowStep([], 0, 'agent'))) })
    expect(visualToggle.disabled).toBe(false)
    await React.act(async () => { visualToggle.click() })
    expect(host.querySelector('.wf-workbench-grid')).toBeTruthy()
  })

  it('plays back snapshots in WorkflowRunPanel with branch click, per-run reset, and auto-opened gatePlanText fallback', async () => {
    const { WorkflowRunPanel } = await loadMod<{ WorkflowRunPanel: unknown }>('app/src/components/dock/WorkflowRunPanel.tsx')
    const onOpenTask = vi.fn()
    const runs: WorkflowRunRecord[] = [
      {
        id: 'run-a', recipeId: 'ideate-ship', recipeName: '发散交付', input: 'build rail', status: 'waiting_gate', currentStepIndex: 1,
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        steps: [
          { id: 'plan', kind: 'agent', label: '分析方案', status: 'completed', harness: 'claude', model: 'opus', taskId: 'tk-plan', output: '# 方案一\n新增轨道组件' },
          { id: 'gate_1', kind: 'gate', label: '老板拍板', status: 'waiting_gate', rulingId: 'rul-a' },
        ],
      },
      {
        id: 'run-b', recipeId: 'council', recipeName: '并行会诊', input: 'review', status: 'completed', currentStepIndex: 0,
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        steps: [
          {
            id: 'panel', kind: 'parallel', label: '三路并行', status: 'completed', output: '总结论',
            branches: [
              { id: 'lead', label: '主帅', profile: 'lead', harness: 'claude', model: 'opus', taskId: 'tk-lead', status: 'completed', output: '主帅详细观点' },
              { id: 'exec', label: '执行', profile: 'executor', harness: 'codex', taskId: 'tk-exec', status: 'completed', output: '执行观点' },
            ],
          },
        ],
      },
    ]

    const { host, render } = mountTest()
    await render(React.createElement(WorkflowRunPanel, {
      runs, onOpenTask, onPrecipitate: () => {}, onRefresh: () => {}, onToast: () => {},
    }))

    expect(host.querySelector('.wf-run-strip')).toBeTruthy()
    expect(host.textContent).toContain('拍板放行')
    expect(host.textContent).toContain('中止流水线')
    expect(host.textContent).toContain('逐段批注方案')
    expect(host.textContent).toContain('新增轨道组件')

    await React.act(async () => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('逐段批注方案'))!
      btn.click()
    })
    expect(host.querySelector('.plan-annotate-wrap')).toBeTruthy()

    await React.act(async () => { host.querySelector<HTMLButtonElement>('[data-step-id="plan"] .wf-node-select')?.click() })
    expect(host.textContent).not.toContain('拍板放行')

    await React.act(async () => {
      const runBBtn = [...host.querySelectorAll<HTMLButtonElement>('.wf-run-strip button')].find(b => b.textContent?.includes('/council'))!
      runBBtn.click()
    })
    expect(host.textContent).toContain('总结论')

    await React.act(async () => { host.querySelector<HTMLButtonElement>('[data-branch-id="lead"]')?.click() })
    expect(host.textContent).toContain('主帅详细观点')
    await React.act(async () => {
      const detailBtn = [...host.querySelectorAll<HTMLButtonElement>('.wf-snapshot-card button')].find(b => b.textContent?.includes('详情'))!
      detailBtn.click()
    })
    expect(onOpenTask).toHaveBeenCalledWith('tk-lead')

    await React.act(async () => {
      const runABtn = [...host.querySelectorAll<HTMLButtonElement>('.wf-run-strip button')].find(b => b.textContent?.includes('/ideate-ship'))!
      runABtn.click()
    })
    expect(host.textContent).toContain('拍板放行')
    expect([...host.querySelectorAll<HTMLButtonElement>('button')].some(b => b.textContent?.includes('停止'))).toBe(true)
    expect([...host.querySelectorAll<HTMLButtonElement>('button')].some(b => b.textContent?.includes('沉淀为配方'))).toBe(true)
  })

  it('obeys CSP, zero raw hex, zero SVG defs/url(#), and zero transition:all across owned files', () => {
    const tsFiles = [
      'app/src/lib/workflow-rail.ts',
      'app/src/components/governance/WorkflowStageRail.tsx',
      'app/src/components/governance/WorkflowStepEditor.tsx',
      'app/src/components/governance/WorkflowRecipesTab.tsx',
      'app/src/components/dock/WorkflowRunPanel.tsx',
    ]
    for (const f of tsFiles) {
      const raw = readFileSync(f, 'utf8')
      expect(raw).not.toMatch(/style=\{\{|style="|cssText/)
      expect(raw).not.toMatch(/<defs|url\(#/i)
      expect(raw).not.toMatch(/window\.(?:alert|confirm)/)
      expect(raw).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    }
    const css = readFileSync('app/src/styles/workflow-rail.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(css).not.toMatch(/transition\s*:\s*all/i)
  })

  it('supports check step editing in WorkflowStepEditor and renders 打回返工 vs 中止流水线 + exit badge in WorkflowRunPanel', async () => {
    const { WorkflowStepEditor } = await loadMod<{ WorkflowStepEditor: unknown }>('app/src/components/governance/WorkflowStepEditor.tsx')
    const { WorkflowRunPanel } = await loadMod<{ WorkflowRunPanel: unknown }>('app/src/components/dock/WorkflowRunPanel.tsx')

    const steps: EditableWorkflowStep[] = [
      { kind: 'agent', id: 'impl', label: '实现', profile: 'executor', mode: 'coding', editMode: 'worktree', prompt: 'go' },
      { kind: 'check', id: 'chk', label: '单测门', command: 'pnpm test', cwdFromStep: 'impl', reworkToStep: 'impl', maxReworks: 2 },
    ]
    const onChangeSteps = vi.fn()
    const ed = mountTest()
    await ed.render(React.createElement(WorkflowStepEditor, {
      steps, selection: { stepId: 'chk' }, onChangeSteps, onSelect: () => {},
    }))
    expect(ed.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="校验命令"]')?.value).toBe('pnpm test')
    expect(ed.host.querySelector<HTMLSelectElement>('select[aria-label="失败打回步骤"]')?.value).toBe('impl')
    expect(ed.host.querySelector<HTMLSelectElement>('select[aria-label="返工上限"]')?.value).toBe('2')

    const runs: WorkflowRunRecord[] = [
      {
        id: 'run-rw-open', recipeId: 'rw-flow', recipeName: '可打回流', input: 'test', status: 'waiting_gate', currentStepIndex: 2,
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        steps: [
          { id: 'impl', kind: 'agent', label: '实现', status: 'completed', reworkCount: 1 },
          { id: 'chk', kind: 'check', label: '脚本门', status: 'completed', command: 'pnpm test', exitCode: 0, reworkCount: 1, maxReworks: 2, reworkToStep: 'impl' },
          { id: 'gt', kind: 'gate', label: '验收', status: 'waiting_gate', rulingId: 'rul-open', reworkToStep: 'impl', maxReworks: 1 },
        ],
      },
      {
        id: 'run-rw-exhausted', recipeId: 'rw-exhausted', recipeName: '已达上限流', input: 'test2', status: 'waiting_gate', currentStepIndex: 1,
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        steps: [
          { id: 'impl', kind: 'agent', label: '实现', status: 'completed', reworkCount: 1 },
          { id: 'gt', kind: 'gate', label: '验收', status: 'waiting_gate', rulingId: 'rul-ex', reworkToStep: 'impl', maxReworks: 1, reworkCount: 1 },
        ],
      },
    ]
    const panel = mountTest()
    await panel.render(React.createElement(WorkflowRunPanel, {
      runs, onOpenTask: () => {}, onPrecipitate: () => {}, onRefresh: () => {}, onToast: () => {},
    }))
    expect(panel.host.textContent).toContain('exit=0')
    expect(panel.host.textContent).toContain('返工 1/2')
    expect(panel.host.textContent).toContain('打回返工')

    await React.act(async () => {
      const btn = [...panel.host.querySelectorAll<HTMLButtonElement>('.wf-run-strip button')].find(b => b.textContent?.includes('/rw-exhausted'))!
      btn.click()
    })
    expect(panel.host.textContent).toContain('中止流水线')
  })
})
