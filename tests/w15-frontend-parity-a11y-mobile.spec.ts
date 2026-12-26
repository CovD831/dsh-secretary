// @vitest-environment jsdom
import { readFileSync, rmSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { validateRecipeDraft } from '../app/src/components/governance/recipe-validate.ts'
import { buildTopbarIslandModel, type IslandGateView } from '../app/src/lib/topbar-island.ts'
import { listAvailableTemplateChips, type EditableWorkflowStep } from '../app/src/lib/workflow-rail.ts'
import type { CapabilityId, RulingItem, WorkItemRecord, WorkflowRunRecord } from '../app/src/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { WorkflowRunner } from '../src/runtime/workflows/runner.ts'
import { StateStore } from '../src/storage/state-store.ts'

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

async function mount(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return host
}

function setInputVal(input: HTMLInputElement, val: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, val)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

describe('w15 frontend parity, rework honesty, a11y & mobile touch targets', () => {
  it('1. accepts ego capability in types, SettingsTab (Chinese label), and recipe-validate', async () => {
    const egoCap: CapabilityId = 'ego'
    expect(egoCap).toBe('ego')

    const recipeCheck = validateRecipeDraft({
      id: 'ego-demo',
      name: '受控浏览器测试',
      description: '验证 ego 能力包',
      stepsJson: JSON.stringify([
        { kind: 'agent', id: 'browse', profile: 'executor', mode: 'readonly', capabilities: ['ego'], prompt: '{{input}}' },
      ]),
    })
    expect(recipeCheck.ok, recipeCheck.errors.join('; ')).toBe(true)
    expect(recipeCheck.steps[0]?.capabilities).toEqual(['ego'])

    const { SettingsTab } = await loadMod<{ SettingsTab: unknown }>('app/src/components/governance/SettingsTab.tsx')
    const host = await mount(React.createElement(SettingsTab, {
      initialSubTab: 'harnesses',
      hideSubTabs: true,
      settings: { workspaces: [] },
      providers: [],
      harnesses: [],
      onMessage: vi.fn(),
      onRefresh: vi.fn(),
    }))
    const presetBar = host.querySelector('.topbar-group.gov-preset-bar')
    expect(presetBar?.textContent).toContain('+受控浏览器')
    expect(presetBar?.textContent).not.toMatch(/受控浏览器\s*[（(]ego[)）]/)
  })

  it('2. shows rework copy on reworkable workflow.gate rulings and exposes {{rework.feedback}} chip', async () => {
    const { RulingDock } = await loadMod<{ RulingDock: unknown }>('app/src/components/composer/RulingDock.tsx')
    const reworkRuling: RulingItem = {
      id: 'rl-rw-1',
      status: 'pending',
      question: '验收是否通过？',
      toolName: 'workflow.gate',
      canRework: true,
      createdAt: '2026-12-25T00:00:00Z',
    }
    const dockHost = await mount(React.createElement(RulingDock, {
      pendingRulings: [reworkRuling],
      queuedMessages: [],
      onResolveRuling: vi.fn(async () => undefined),
    }))
    expect(dockHost.textContent).toContain('打回返工')
    expect(dockHost.textContent).not.toContain('中止流水线')

    const dockWithNote = await mount(React.createElement(RulingDock, {
      pendingRulings: [reworkRuling],
      queuedMessages: [],
      rejectReason: '补上边界单测',
      onResolveRuling: vi.fn(async () => undefined),
    }))
    expect(dockWithNote.textContent).toContain('带意见打回')

    const runs: WorkflowRunRecord[] = [{
      id: 'wf-1', recipeId: 'rw', recipeName: '返工流', input: 'x', status: 'waiting_gate', currentStepIndex: 1,
      createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z',
      steps: [
        { id: 'impl', kind: 'agent', label: '实现', status: 'completed' },
        { id: 'gt', kind: 'gate', label: '审批', status: 'waiting_gate', rulingId: 'rl-rw-runs', reworkToStep: 'impl', maxReworks: 2, reworkCount: 0 },
      ],
    }]
    const dockFromRuns = await mount(React.createElement(RulingDock, {
      pendingRulings: [{ id: 'rl-rw-runs', status: 'pending', question: '通过吗？', toolName: 'workflow.gate', createdAt: '2026-12-25T00:00:00Z' }],
      queuedMessages: [],
      workflowRuns: runs,
      onResolveRuling: vi.fn(async () => undefined),
    }))
    expect(dockFromRuns.textContent).toContain('打回返工')

    const { TopbarFocusPopover } = await loadMod<{ TopbarFocusPopover: unknown }>('app/src/components/TopbarFocusPopover.tsx')
    const gates: Array<IslandGateView & { readonly canRework?: boolean }> = [
      { key: 'g-rw', rulingId: 'rl-g-rw', recipeLabel: '返工流', stepTitle: '门禁复核', canRework: true },
    ]
    const popHost = await mount(React.createElement(TopbarFocusPopover, {
      rulings: [], gates, attentionRows: [],
      onResolveRuling: vi.fn(async () => undefined),
      onOpenFocusDock: vi.fn(),
      onClose: vi.fn(),
    }))
    const rejectBtn = popHost.querySelector('[data-testid="island-gate-reject-g-rw"]') as HTMLButtonElement
    expect(rejectBtn.textContent).toBe('打回返工')
    const noteInput = popHost.querySelector('[data-testid="island-gate-note-g-rw"]') as HTMLInputElement
    await React.act(async () => { setInputVal(noteInput, '再补一个反例') })
    expect(rejectBtn.textContent).toBe('带意见打回')

    const steps: EditableWorkflowStep[] = [
      { kind: 'agent', id: 'impl', label: '实现', profile: 'executor', mode: 'coding', prompt: 'go' },
      { kind: 'agent', id: 'other', label: '汇总', profile: 'lead', mode: 'readonly', prompt: 'sum' },
      { kind: 'gate', id: 'gt', label: '验收', question: 'ok?', reworkToStep: 'impl', maxReworks: 1 },
    ]
    expect(listAvailableTemplateChips(steps, 0).map(c => c.expr)).toContain('{{rework.feedback}}')
    expect(listAvailableTemplateChips(steps, 1).map(c => c.expr)).not.toContain('{{rework.feedback}}')
  })

  it('3. adds aria-label on sidebar archive/delete buttons and clips .topbar-left overflow', async () => {
    const { ThreadSidebar } = await loadMod<{ ThreadSidebar: unknown }>('app/src/components/sidebar/ThreadSidebar.tsx')
    const host = await mount(React.createElement(ThreadSidebar, {
      collapsed: false, activeId: 'th-1', dockOpen: false, dockTab: 'diff', theme: 'light',
      conn: 'open', fleetLabel: '本机', fleetCount: 1, workspaces: [],
      threads: [{
        id: 'th-1', title: '长标题测试工位会话', harness: 'pi', editMode: 'worktree', workDir: '/tmp/repo',
        status: 'idle', canSteer: true, createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z',
      }],
      pendingRulingsCount: 0, focusBadgeCount: 0, attentionTasksCount: 0, activeSwarmsCount: 0, secretaryBusy: false,
      onOpenFleet: vi.fn(), onSelect: vi.fn(), onOpenFocus: vi.fn(), onOpenNew: vi.fn(),
      onOpenRace: vi.fn(), onOpenSwarm: vi.fn(), onOpenImport: vi.fn(), onOpenGov: vi.fn(),
      onOpenCmdK: vi.fn(), onToggleTheme: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(),
    }))
    expect(host.querySelector('button[aria-label="归档"]')).toBeTruthy()
    expect(host.querySelector('button[aria-label="删除线程"]')).toBeTruthy()

    const layoutCss = readFileSync(join(process.cwd(), 'app/src/styles/layout.css'), 'utf8')
    expect(layoutCss).toMatch(/\.topbar-left\s*\{[^}]*overflow:\s*hidden/)
    expect(layoutCss).toMatch(/\.topbar-left\s*\{[^}]*min-width:\s*0/)
  })

  it('4. aligns Matter actions top-right, ensures >=44px mobile controls, and removes raw emojis/(App)', async () => {
    const { FocusMatterSection } = await loadMod<{ FocusMatterSection: unknown }>('app/src/components/dock/FocusMatterSection.tsx')
    const matter: WorkItemRecord = {
      id: 'wi-1', number: 12, title: '跟进移动端长标题事项避免动作按钮掉到左下角', kind: 'matter',
      status: 'tracking', taskIds: [], rulingIds: [], createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z',
    }
    const matterHost = await mount(React.createElement(FocusMatterSection, {
      workItems: [matter], workspaces: [], onRefreshFocus: vi.fn(), onToast: vi.fn(),
    }))
    expect(matterHost.querySelector('.matter-card-head .gov-row-main')).toBeTruthy()
    expect(matterHost.querySelector('.matter-card-actions button[aria-label="标记结项"]')).toBeTruthy()
    expect(matterHost.querySelector('.matter-card-actions button[aria-label="取消事项"]')).toBeTruthy()

    const { MobileLockScreen } = await loadMod<{ MobileLockScreen: unknown }>('app/src/components/MobileLockScreen.tsx')
    const lockHost = await mount(React.createElement(MobileLockScreen, {
      claiming: false, claimError: '', fleetCount: 0,
      onSelectRelayNode: vi.fn(), onClaimPin: vi.fn(async () => undefined),
      onClaimPairUrl: vi.fn(async () => undefined), onOpenFleetDrawer: vi.fn(),
    }))
    expect(lockHost.textContent).not.toContain('📷')
    expect(lockHost.textContent).not.toContain('📲')
    expect(lockHost.querySelector('.mobile-lock-cta svg')).toBeTruthy()

    const installSrc = readFileSync(join(process.cwd(), 'app/src/components/MobileInstallBar.tsx'), 'utf8')
    expect(installSrc).not.toContain('📲')
    expect(installSrc).not.toContain('(App)')

    const mobileCss = readFileSync(join(process.cwd(), 'app/src/styles/mobile.css'), 'utf8')
    const mob767 = mobileCss.slice(mobileCss.indexOf('@media (max-width: 767px)'))
    expect(mob767).toContain('.mob-chip')
    expect(mob767).toContain('.matter-card-actions .btn')
    expect(mob767).toContain('min-height: 44px')

    const govCss = readFileSync(join(process.cwd(), 'app/src/styles/governance.css'), 'utf8')
    expect(govCss).toMatch(/\.matter-card-head\s*>\s*\.gov-row-main\s*\{[^}]*flex:\s*1\s+1\s+160px[^}]*min-width:\s*0/)
    const gov767 = govCss.slice(govCss.indexOf('@media (max-width: 767px)'))
    expect(gov767).toMatch(/\.gov-nav-item\s*\{[^}]*min-height:\s*44px/)
  })

  it('5. propagates live canRework from WorkflowRunner -> RulingManager -> topbar-island and exposes ego in WorkflowStepEditor', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'w15-wf-rw-'))
    cleanups.push(() => { rmSync(tmp, { recursive: true, force: true }) })
    const store = new StateStore(join(tmp, 'state.sqlite'))
    cleanups.push(() => { store.close() })
    const bus = new RuntimeEventBus()
    const appender = { append: () => ({ seq: 1 }) } as never
    const rulings = new RulingManager(store, appender, bus)
    const tasks = {
      get: () => undefined,
      cancel: () => false,
      start: async () => ({ id: 'tk-mock', title: 'mock', mode: 'readonly', status: 'queued', workDir: tmp, createdAt: new Date().toISOString() }),
      waitFor: async () => ({ id: 'tk-mock', title: 'mock', mode: 'readonly', status: 'completed', workDir: tmp, createdAt: new Date().toISOString(), delivery: { summary: 'done' } }),
    }
    const runner = new WorkflowRunner({
      stateDir: tmp, store, appender, bus,
      tasks: tasks as never, rulings, providers: { resolveRoleModel: () => undefined, resolveExplicitModel: () => undefined } as never,
      getSettings: () => ({ paused: false, approvalMode: 'always-ask', briefingMode: 'receipt', models: {}, workspaces: [] }),
      probeHarnessesFn: async () => [{ id: 'pi', available: true } as never],
    })
    runner.saveRecipe({
      id: 'w15-gate-rw', name: '门禁返工实测', description: '',
      steps: [
        { kind: 'agent', id: 'impl', label: '实现', profile: 'executor', mode: 'readonly', prompt: 'go {{rework.feedback}}' },
        { kind: 'gate', id: 'gt', label: '拍板门', question: '通过？', reworkToStep: 'impl', maxReworks: 1 },
      ],
    })
    const waitPending = async () => {
      for (let i = 0; i < 80; i += 1) {
        const p = rulings.list({ status: 'pending' }).find(r => r.toolName === 'workflow.gate')
        if (p) return p
        await new Promise(r => setTimeout(r, 15))
      }
      throw new Error('timed out waiting for workflow.gate ruling')
    }

    const started = await runner.start({ recipeId: 'w15-gate-rw', input: 'check' })
    const r1 = await waitPending()
    expect(r1.canRework).toBe(true)
    const island1 = buildTopbarIslandModel({ rulings: [r1], threads: [], tasks: [], workflowRuns: runner.listRuns() })
    expect((island1.gates[0] as { canRework?: boolean } | undefined)?.canRework).toBe(true)
    const orphanIsland1 = buildTopbarIslandModel({ rulings: [r1], threads: [], tasks: [], workflowRuns: [] })
    expect((orphanIsland1.gates[0] as { canRework?: boolean } | undefined)?.canRework).toBe(true)

    rulings.resolve(r1.id, { decision: 'reject', note: '补单测' })
    const r2 = await waitPending()
    expect(r2.id).not.toBe(r1.id)
    expect(r2.canRework).toBeFalsy()
    const island2 = buildTopbarIslandModel({ rulings: [r2], threads: [], tasks: [], workflowRuns: runner.listRuns() })
    expect((island2.gates[0] as { canRework?: boolean } | undefined)?.canRework).toBeFalsy()

    rulings.resolve(r2.id, { decision: 'reject', note: '中止' })
    const finalRun = await runner.waitFor(started.id)
    expect(finalRun?.status).toBe('cancelled')

    const { WorkflowStepEditor } = await loadMod<{ WorkflowStepEditor: unknown }>('app/src/components/governance/WorkflowStepEditor.tsx')
    const onChangeSteps = vi.fn()
    const edHost = await mount(React.createElement(WorkflowStepEditor, {
      steps: [{ kind: 'agent', id: 's1', profile: 'executor', mode: 'readonly', prompt: 'go' }] satisfies EditableWorkflowStep[],
      selection: { stepId: 's1' }, onChangeSteps, onSelect: vi.fn(),
    }))
    const egoLabel = [...edHost.querySelectorAll('.wf-cap-row label')].find(l => l.textContent?.includes('受控浏览器'))
    expect(egoLabel).toBeTruthy()
    expect(egoLabel?.textContent).not.toMatch(/受控浏览器\s*[（(]ego[)）]/)
    await React.act(async () => { (egoLabel?.querySelector('input') as HTMLInputElement).click() })
    expect(onChangeSteps).toHaveBeenCalledWith([expect.objectContaining({ capabilities: ['ego'] })])
  })
})
