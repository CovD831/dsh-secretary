// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as focusCountMod from '../app/src/lib/focus-count.ts'
import { extractL1Conclusion } from '../app/src/lib/summary-cleaner.ts'
import type { FeedEntry, RulingItem, SwarmSummaryView, TaskRecord, ThreadRecord, WorkflowRunRecord } from '../app/src/types.ts'

const loadAppComp = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void }
}

const cleanups: Array<() => void | Promise<void>> = []

function installStorageStub() {
  const store = new Map<string, string>()
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => { store.clear() },
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size },
  }
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  return storage
}

function makeTask(over: Partial<TaskRecord> & { id: string }): TaskRecord {
  return {
    title: over.id,
    mode: 'coding',
    status: 'completed',
    workDir: '/tmp/repo',
    createdAt: '2026-12-19T00:00:00Z',
    ...over,
  }
}

function makeThread(over: Partial<ThreadRecord> & { id: string }): ThreadRecord {
  return {
    title: over.id,
    harness: 'pi',
    editMode: 'worktree',
    workDir: '/tmp/repo',
    status: 'idle',
    canSteer: true,
    createdAt: '2026-12-19T00:00:00Z',
    updatedAt: '2026-12-19T00:00:00Z',
    ...over,
  }
}

function makeRuling(over: Partial<RulingItem> & { id: string }): RulingItem {
  return {
    status: 'pending',
    question: '允许执行命令吗？',
    createdAt: '2026-12-19T00:00:00Z',
    ...over,
  }
}

function makeSwarm(over: Partial<SwarmSummaryView> & { id: string }): SwarmSummaryView {
  return {
    title: 'Swarm',
    workspaceId: 'ws',
    goal: 'goal',
    status: 'active',
    headSeq: 1,
    autoTurnsSinceHuman: 0,
    maxAutoTurns: 5,
    createdAt: '2026-12-19T00:00:00Z',
    updatedAt: '2026-12-19T00:00:00Z',
    members: [],
    workingCount: 1,
    waitingCount: 0,
    ...over,
  }
}

async function mountComp(Comp: unknown, props: Record<string, unknown>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const renderWith = async (next: Record<string, unknown>) => {
    await React.act(async () => {
      root.render(React.createElement(Comp, next))
    })
  }
  await renderWith(props)
  cleanups.push(async () => {
    await React.act(async () => { root.unmount() })
    host.remove()
  })
  return { host, renderWith }
}

function setupAppEnv(opts: { mobile: boolean; tasks?: TaskRecord[]; rulings?: RulingItem[]; swarms?: SwarmSummaryView[] }) {
  const storage = installStorageStub()
  storage.setItem('dsh.sidebar.collapsed', 'false')
  storage.setItem('dsh.ui.advanced', 'false')

  const origInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
  const origMatchMedia = window.matchMedia
  const origFetch = globalThis.fetch
  const origWs = globalThis.WebSocket
  const origEs = globalThis.EventSource
  const origRaf = globalThis.requestAnimationFrame
  const origCancelRaf = globalThis.cancelAnimationFrame
  const origScrollTo = Element.prototype.scrollTo

  Object.defineProperty(window, 'innerWidth', { configurable: true, value: opts.mobile ? 390 : 1280 })
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: opts.mobile && (query.includes('768') || query.includes('767')),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia

  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  Element.prototype.scrollTo = () => {}

  class FakeWebSocket {
    onopen: (() => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onerror: (() => void) | null = null
    onclose: (() => void) | null = null
    close() {}
  }
  class FakeEventSource {
    onopen: (() => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onerror: (() => void) | null = null
    addEventListener() {}
    close() {}
  }
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource

  const jsonRes = (body: unknown) => Promise.resolve({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  })

  globalThis.fetch = vi.fn().mockImplementation((input: string | URL) => {
    const url = String(input)
    if (url.includes('/api/mobile/auth-check')) return jsonRes({ ok: true, isLoopback: true, mobileEnabled: false, authenticated: true })
    if (url.includes('/api/mobile/relay/nodes')) return jsonRes({ nodes: [] })
    if (url.includes('/api/settings')) return jsonRes({ workspaces: [{ id: 'demo', repository: '/tmp/demo', baseBranch: 'main' }] })
    if (url.includes('/api/providers')) return jsonRes({ items: [] })
    if (url.includes('/api/threads')) return jsonRes({ items: [] })
    if (url.includes('/api/feed')) return jsonRes({ items: [], latestSeq: 1 })
    if (url.includes('/api/tasks')) return jsonRes({ items: opts.tasks ?? [] })
    if (url.includes('/api/rulings')) return jsonRes({ items: opts.rulings ?? [] })
    if (url.includes('/api/grants')) return jsonRes({ items: [] })
    if (url.includes('/api/watches')) return jsonRes({ items: [] })
    if (url.includes('/api/health')) return jsonRes({ ok: true, latestSeq: 1, chatInFlight: false })
    if (url.includes('/api/workflows/runs')) return jsonRes({ items: [] })
    if (url.includes('/api/workflows')) return jsonRes({ items: [] })
    if (url.includes('/api/work-items')) return jsonRes({ items: [] })
    if (url.includes('/api/connectors/presets')) return jsonRes({ items: [] })
    if (url.includes('/api/connectors')) return jsonRes({ items: [] })
    if (url.includes('/api/swarms')) return jsonRes({ swarms: opts.swarms ?? [] })
    if (url.includes('/api/harnesses')) return jsonRes({ items: [] })
    if (url.includes('/api/memory')) return jsonRes({ attention: [], dreamer: { running: false } })
    if (url.includes('/api/eval/proposals')) return jsonRes({ proposals: [] })
    if (url.includes('/api/screen/status')) return jsonRes({ available: false })
    return jsonRes({})
  }) as unknown as typeof fetch

  cleanups.push(() => {
    if (origInnerWidth) Object.defineProperty(window, 'innerWidth', origInnerWidth)
    window.matchMedia = origMatchMedia
    globalThis.fetch = origFetch
    globalThis.WebSocket = origWs
    globalThis.EventSource = origEs
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancelRaf
    Element.prototype.scrollTo = origScrollTo
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  installStorageStub()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.restoreAllMocks()
})

describe('W2 frontend bugfixes', () => {
  it('Bug 1 (ui:rework-overwrites-prior-receipt-cards): preserves per-round snapshot on rework delivery cards', async () => {
    const round1Snap = makeTask({
      id: 'tk-rw',
      title: '第一轮：补全鉴权',
      status: 'completed',
      workspaceId: 'ws-alpha',
      delivery: { summary: '第一轮已修复校验逻辑', changedFiles: ['src/auth.ts'], durationMs: 1200 },
    })
    const round2Snap = makeTask({
      id: 'tk-rw',
      title: '第二轮：补充单测',
      status: 'completed',
      workspaceId: 'ws-alpha',
      delivery: { summary: '第二轮已补齐单元测试', changedFiles: ['src/auth.ts', 'tests/auth.spec.ts', 'src/types.ts'], durationMs: 3500 },
    })
    const liveTaskRound3 = makeTask({
      id: 'tk-rw',
      title: '第三轮：正在返工',
      status: 'running',
      phase: 'reworking',
      workspaceId: 'ws-beta',
      error: '第三轮临时报错',
      delivery: { summary: '第三轮尚未完成', changedFiles: ['a.ts', 'b.ts', 'c.ts', 'd.ts'], durationMs: 9900 },
    })
    const failedSnap = makeTask({
      id: 'tk-fail-then-ok',
      title: '首轮失败任务',
      status: 'failed',
      error: '首轮编译失败',
      workspaceId: 'ws-alpha',
    })
    const liveOkTask = makeTask({
      id: 'tk-fail-then-ok',
      title: '二轮修复成功',
      status: 'completed',
      workspaceId: 'ws-alpha',
      delivery: { summary: '二轮已修复并验证通过', changedFiles: ['src/fix.ts', 'src/fix2.ts'], durationMs: 4200 },
    })

    const feed: FeedEntry[] = [
      { id: 'f-1', at: '2026-12-19T01:00:00Z', role: 'system', kind: 'delivery', text: 'r1', taskId: 'tk-rw', meta: round1Snap as unknown as Record<string, unknown> },
      { id: 'f-2', at: '2026-12-19T02:00:00Z', role: 'system', kind: 'delivery', text: 'r2', taskId: 'tk-rw', meta: round2Snap as unknown as Record<string, unknown> },
      { id: 'f-3', at: '2026-12-19T03:00:00Z', role: 'system', kind: 'delivery', text: 'f1', taskId: 'tk-fail-then-ok', meta: failedSnap as unknown as Record<string, unknown> },
    ]

    const { SecretaryFeed } = await loadAppComp<{ SecretaryFeed: unknown }>('app/src/components/timeline/SecretaryFeed.tsx')
    const { host } = await mountComp(SecretaryFeed, {
      feed,
      tasks: [liveTaskRound3, liveOkTask],
      threads: [],
      secretaryStreamText: '',
      secretaryTools: [],
    })

    const cards = [...host.querySelectorAll('.delivery-receipt')]
    expect(cards).toHaveLength(3)

    expect(cards[0]!.textContent).toContain('已完成')
    expect(cards[0]!.textContent).toContain('第一轮：补全鉴权')
    expect(cards[0]!.textContent).toContain('第一轮已修复校验逻辑')
    expect(cards[0]!.textContent).toContain('改动 1 文件')
    expect(cards[0]!.textContent).toContain('1.2s')
    expect(cards[0]!.textContent).not.toContain('第三轮')
    expect(cards[0]!.textContent).not.toContain('改动 4 文件')

    expect(cards[1]!.textContent).toContain('已完成')
    expect(cards[1]!.textContent).toContain('第二轮：补充单测')
    expect(cards[1]!.textContent).toContain('第二轮已补齐单元测试')
    expect(cards[1]!.textContent).toContain('改动 3 文件')
    expect(cards[1]!.textContent).toContain('3.5s')

    expect(cards[2]!.textContent).toContain('失败')
    expect(cards[2]!.textContent).toContain('首轮失败任务')
    expect(cards[2]!.textContent).toContain('首轮编译失败')
    expect(cards[2]!.textContent).not.toContain('改动 2 文件')
    expect(cards[2]!.textContent).not.toContain('4.2s')
  })

  it('Bug 2 (ui:task-detail-running-phase-raw-english): translates all task.phase labels and hides raw English in TaskDetailPanel', async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['running', '后台子代理执行中…'],
      ['provisioning', '准备工作区'],
      ['preparing', '初始化环境'],
      ['diff_review', '复核变更'],
      ['verifying', '验证中'],
      ['settling', '收尾中'],
      ['reworking', '返工修改'],
      ['queued', '排队中'],
      ['paused', '已暂停'],
    ]
    for (const [phase, label] of cases) {
      const out = extractL1Conclusion(makeTask({ id: `tk-${phase}`, status: 'running', phase }))
      expect(out).toContain(label)
      expect(out).not.toContain(phase)
    }

    const unknownOut = extractL1Conclusion(makeTask({ id: 'tk-unk', status: 'running', phase: 'custom_unknown_phase' }))
    expect(unknownOut).toBe('执行中')
    expect(unknownOut).not.toContain('custom_unknown_phase')

    expect(extractL1Conclusion(makeTask({ id: 'tk-nophase', status: 'running' }))).toBe('后台子代理执行中…')

    const { TaskDetailPanel } = await loadAppComp<{ TaskDetailPanel: unknown }>('app/src/components/dock/TaskDetailPanel.tsx')
    const { host } = await mountComp(TaskDetailPanel, {
      task: makeTask({ id: 'tk-detail', title: '运行中任务', status: 'running', phase: 'running' }),
      workItems: [],
      onBack: () => {},
      onTaskUpdated: () => {},
      onToast: () => {},
    })
    expect(host.textContent).toContain('运行中')
    expect(host.textContent).not.toMatch(/\brunning\b/)
  })

  it('Bug 3 (ui:waiting-approval-task-double-counted-in-badge): avoids double counting waiting_approval tasks covered by pending rulings', async () => {
    const countFn = (focusCountMod as Record<string, unknown>).countUnruledAttentionTasks as
      | ((tasks: readonly TaskRecord[], rulings: readonly RulingItem[]) => number)
      | undefined
    expect(typeof countFn).toBe('function')

    const tasks: TaskRecord[] = [
      makeTask({ id: 'tk-ruled', status: 'waiting_approval' }),
      makeTask({ id: 'tk-resolved', status: 'waiting_approval' }),
      makeTask({ id: 'tk-orphan', status: 'waiting_approval' }),
      makeTask({ id: 'tk-fail', status: 'failed' }),
      makeTask({ id: 'tk-err', status: 'error' }),
      makeTask({ id: 'tk-quota', status: 'waiting_quota' }),
    ]
    const rulings: RulingItem[] = [
      makeRuling({ id: 'rl-1', status: 'pending', taskId: 'tk-ruled' }),
      makeRuling({ id: 'rl-2', status: 'resolved', taskId: 'tk-resolved' }),
    ]
    expect(countFn!(tasks, rulings)).toBe(5)

    const singleRuling = [makeRuling({ id: 'rl-single', status: 'pending', taskId: 'tk-ruled' })]
    const singleTask = [makeTask({ id: 'tk-ruled', status: 'waiting_approval' })]
    const total = focusCountMod.computeInboxTotalBadge({
      rulings: singleRuling,
      watches: [],
      threads: [],
      runs: [],
      attentionTasks: countFn!(singleTask, singleRuling),
    })
    expect(total).toBe(1)

    const { MobileFocusScreen } = await loadAppComp<{ MobileFocusScreen: unknown }>('app/src/components/mobile/MobileFocusScreen.tsx')
    const { host } = await mountComp(MobileFocusScreen, {
      rulings: singleRuling,
      grants: [],
      watches: [],
      threads: [],
      tasks: singleTask,
      workItems: [],
      workflowRuns: [],
      workspaces: [],
      selectedTaskId: null,
      onSelectTask: () => {},
      onResolveRuling: async () => {},
      onRevokeGrant: async () => {},
      onOpenThread: () => {},
      onTaskUpdated: () => {},
      onFocusRefresh: () => {},
      onWorkflowRefresh: () => {},
      onPrecipitateDraft: () => {},
      onToast: () => {},
    })
    expect(host.textContent).toContain('待拍板 (1)')
    expect(host.textContent).not.toContain('待拍板 (2)')

    const { App } = await loadAppComp<{ App: unknown }>('app/src/App.tsx')
    setupAppEnv({ mobile: false, tasks: singleTask, rulings: singleRuling })
    const appMount = await mountComp(App, {})
    for (let i = 0; i < 20; i++) {
      await React.act(async () => { await new Promise(r => setTimeout(r, 15)) })
      if (appMount.host.querySelector('.topbar')) break
    }
    const topBadge = appMount.host.querySelector('.topbar-count')
    const inboxNav = [...appMount.host.querySelectorAll('aside.sidebar button.nav-row')].find(b => b.textContent?.includes('待处理'))
    expect(topBadge?.textContent?.trim()).toBe('1')
    expect(inboxNav?.textContent).toContain('1')
    expect(inboxNav?.textContent).not.toContain('2')
  })

  it('Bug 4 (ui:sidebar-inbox-closes-task-dock): clicking 待处理 while dockTab === tasks switches to focus instead of closing dock', async () => {
    const { App } = await loadAppComp<{ App: unknown }>('app/src/App.tsx')
    setupAppEnv({ mobile: false })
    const { host } = await mountComp(App, {})
    for (let i = 0; i < 20; i++) {
      await React.act(async () => { await new Promise(r => setTimeout(r, 15)) })
      if (host.querySelector('aside.right-dock')) break
    }
    const dock = host.querySelector('aside.right-dock')!
    expect(dock.classList.contains('is-closed')).toBe(false)

    // Switch dock to focus -> 后台动态 (tasks)
    const bellBtn = [...host.querySelectorAll('.topbar-right button')].find(b => b.getAttribute('aria-label')?.includes('待办')) as HTMLButtonElement
    await React.act(async () => { bellBtn.click() })
    const bgBtn = [...dock.querySelectorAll('button.dock-tab')].find(b => b.textContent?.includes('后台动态')) as HTMLButtonElement
    await React.act(async () => { bgBtn.click() })
    expect(dock.classList.contains('is-closed')).toBe(false)
    expect(dock.querySelector('.dock-subpill.is-active')?.textContent).toContain('任务')

    // Now click sidebar 待处理: MUST stay open and switch back to focus (not close dock!)
    const inboxBtn = [...host.querySelectorAll('aside.sidebar button.nav-row')].find(b => b.textContent?.includes('待处理')) as HTMLButtonElement
    await React.act(async () => { inboxBtn.click() })
    expect(dock.classList.contains('is-closed')).toBe(false)
    expect(dock.querySelector('button.dock-tab.is-active')?.textContent).toContain('待你处理')

    // Clicking 待处理 again when already on focus closes the dock
    await React.act(async () => { inboxBtn.click() })
    expect(dock.classList.contains('is-closed')).toBe(true)
  })

  it('Bug 5 (ui:calm-mode-mobile-leaks-swarm-workflow): hides zero/completed swarm & workflow entries in Calm Mode while auto-surfacing active ones', async () => {
    const { App } = await loadAppComp<{ App: unknown }>('app/src/App.tsx')
    const { MobileWorkbenchShell } = await loadAppComp<{ MobileWorkbenchShell: unknown }>('app/src/components/mobile/MobileWorkbenchShell.tsx')
    const { MobileFocusScreen } = await loadAppComp<{ MobileFocusScreen: unknown }>('app/src/components/mobile/MobileFocusScreen.tsx')
    const { MobileAgentsHome } = await loadAppComp<{ MobileAgentsHome: unknown }>('app/src/components/mobile/MobileAgentsHome.tsx')
    const { MobileSessionScreen } = await loadAppComp<{ MobileSessionScreen: unknown }>('app/src/components/mobile/MobileSessionScreen.tsx')
    const completedSwarms = [makeSwarm({ id: 'sw-done', status: 'completed', workingCount: 0 })]
    const activeSwarms = [makeSwarm({ id: 'sw-1', status: 'active' })]
    const runningRuns: WorkflowRunRecord[] = [{
      id: 'wf-1', recipeId: 'r1', recipeName: '流水线1', input: 'test', status: 'running', currentStepIndex: 0,
      steps: [{ id: 's1', label: 'step1', kind: 'agent', status: 'running' }], createdAt: '2026-12-19T00:00:00Z', updatedAt: '2026-12-19T00:00:00Z',
    }]
    const completedRuns: WorkflowRunRecord[] = [{ ...runningRuns[0]!, id: 'wf-done', status: 'completed' }]

    const onSelectL1Tab = vi.fn()
    const baseShellProps = {
      l1Tab: 'swarms' as const,
      sessionOpen: false,
      conn: 'open' as const,
      theme: 'dark' as const,
      toast: '',
      fleetLabel: '本机',
      isLoopback: true,
      activeFleetKey: '__local__',
      fleetEntries: [],
      relayNodes: [],
      threads: [makeThread({ id: 'th-1', title: '工位1' })],
      timeline: [],
      hasMore: false,
      feed: [],
      secBusy: false,
      secStream: '',
      secTools: [],
      tasks: [],
      rulings: [],
      grants: [],
      watches: [],
      workItems: [],
      workflowRuns: completedRuns,
      workflows: [],
      workspaces: [],
      swarms: completedSwarms,
      recentSwarmPosts: [],
      selectedSwarmId: null,
      selectedTaskId: null,
      harnesses: [],
      providers: [],
      connectors: [],
      focusBadgeCount: 2,
      activeSwarmsCount: 3,
      draftValue: '',
      advancedMode: false,
      onSelectL1Tab,
      onOpenSession: () => {},
      onCloseSession: () => {},
      onDraftChange: () => {},
      onLoadMore: () => {},
      onSend: async () => {},
      onAbort: async () => {},
      onSlashAction: async () => false,
      onResolveRuling: async () => {},
      onRevokeGrant: async () => {},
      onSelectTask: () => {},
      onSelectSwarm: () => {},
      onSwarmUpdated: () => {},
      onThreadUpdated: () => {},
      onTaskUpdated: () => {},
      onFocusRefresh: () => {},
      onWorkflowRefresh: () => {},
      onPrecipitateDraft: () => {},
      onConnectPrompt: () => {},
      onOpenFleet: () => {},
      onSelectFleetKey: () => {},
      onSelectRelayNode: () => {},
      onRemoveFleetKey: () => {},
      onAddFleetEntry: () => {},
      onOpenNew: () => {},
      onOpenRace: () => {},
      onOpenSwarm: () => {},
      onOpenImport: () => {},
      onOpenCmdK: () => {},
      onOpenMobilePair: () => {},
      onOpenGov: () => {},
      onToggleTheme: () => {},
      onLogout: () => {},
      onArchiveThread: () => {},
      onRenameThread: () => {},
      onDeleteThread: () => {},
      onToast: () => {},
    }

    const shellMount = await mountComp(MobileWorkbenchShell, baseShellProps)
    expect(onSelectL1Tab).toHaveBeenCalledWith('focus')
    expect(shellMount.host.textContent).not.toContain('待办与蜂群')
    expect(shellMount.host.textContent).toContain('待办')
    expect(shellMount.host.textContent).not.toContain('蜂群协作')
    expect(shellMount.host.querySelector('.mob-tab2-bar')).toBeNull()
    const calmBadge = shellMount.host.querySelector('.mobile-tab-badge')
    expect(calmBadge?.textContent?.trim()).toBe('2')

    // Active swarm auto-surfaces in Calm Mode
    await shellMount.renderWith({ ...baseShellProps, swarms: activeSwarms, l1Tab: 'focus' })
    expect(shellMount.host.textContent).toContain('待办与蜂群')
    expect(shellMount.host.textContent).toContain('蜂群协作')
    expect(shellMount.host.querySelector('.mobile-tab-badge')?.textContent?.trim()).toBe('5')

    await shellMount.renderWith({ ...baseShellProps, advancedMode: true, l1Tab: 'focus' })
    expect(shellMount.host.textContent).toContain('待办与蜂群')
    expect(shellMount.host.textContent).toContain('蜂群协作')
    expect(shellMount.host.querySelector('.mobile-tab-badge')?.textContent?.trim()).toBe('5')

    // MobileFocusScreen hides 流水线 tab when no active workflow runs in Calm Mode, and auto-surfaces running ones
    const focusMount = await mountComp(MobileFocusScreen, {
      rulings: [], grants: [], watches: [], threads: [], tasks: [], workItems: [], workflowRuns: completedRuns, workspaces: [],
      selectedTaskId: null, focusBadgeCount: 0, advancedMode: true,
      onSelectTask: () => {}, onResolveRuling: async () => {}, onRevokeGrant: async () => {}, onOpenThread: () => {},
      onTaskUpdated: () => {}, onFocusRefresh: () => {}, onWorkflowRefresh: () => {}, onPrecipitateDraft: () => {}, onToast: () => {},
    })
    const wfTab = [...focusMount.host.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.includes('流水线')) as HTMLButtonElement
    expect(wfTab).toBeDefined()
    await React.act(async () => { wfTab.click() })
    await focusMount.renderWith({
      rulings: [], grants: [], watches: [], threads: [], tasks: [], workItems: [], workflowRuns: completedRuns, workspaces: [],
      selectedTaskId: null, focusBadgeCount: 0, advancedMode: false,
      onSelectTask: () => {}, onResolveRuling: async () => {}, onRevokeGrant: async () => {}, onOpenThread: () => {},
      onTaskUpdated: () => {}, onFocusRefresh: () => {}, onWorkflowRefresh: () => {}, onPrecipitateDraft: () => {}, onToast: () => {},
    })
    const focusTabs = [...focusMount.host.querySelectorAll('button[role="tab"]')].map(b => b.textContent ?? '')
    expect(focusTabs.some(t => t.includes('流水线'))).toBe(false)
    const rulingsTab = [...focusMount.host.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.includes('待拍板'))
    expect(rulingsTab?.getAttribute('aria-selected')).toBe('true')

    await focusMount.renderWith({
      rulings: [], grants: [], watches: [], threads: [], tasks: [], workItems: [], workflowRuns: runningRuns, workspaces: [],
      selectedTaskId: null, focusBadgeCount: 0, advancedMode: false,
      onSelectTask: () => {}, onResolveRuling: async () => {}, onRevokeGrant: async () => {}, onOpenThread: () => {},
      onTaskUpdated: () => {}, onFocusRefresh: () => {}, onWorkflowRefresh: () => {}, onPrecipitateDraft: () => {}, onToast: () => {},
    })
    const liveFocusTabs = [...focusMount.host.querySelectorAll('button[role="tab"]')].map(b => b.textContent ?? '')
    expect(liveFocusTabs.some(t => t.includes('流水线'))).toBe(true)

    // MobileAgentsHome hides static 多路赛马 & 组建蜂群 in Calm Mode
    const agentsBase = {
      conn: 'open' as const, fleetLabel: '本机', isLoopback: true, activeFleetKey: '__local__', fleetEntries: [], relayNodes: [],
      threads: [], workspaces: [], rulingsCount: 0, secretaryBusy: false, advancedMode: false,
      onOpenSession: () => {}, onQuickSendSecretary: async () => {}, onGoFocus: () => {}, onSelectFleetKey: () => {},
      onOpenFleet: () => {}, onOpenNew: () => {}, onOpenRace: () => {}, onOpenSwarm: () => {}, onOpenImport: () => {},
      onOpenCmdK: () => {}, onArchiveThread: () => {}, onRenameThread: () => {}, onDeleteThread: () => {},
    }
    const agentsMount = await mountComp(MobileAgentsHome, agentsBase)
    const plusBtn = agentsMount.host.querySelector('button[aria-label="快捷启动菜单"]') as HTMLButtonElement
    await React.act(async () => { plusBtn.click() })
    expect(agentsMount.host.textContent).not.toContain('多路赛马')
    expect(agentsMount.host.textContent).not.toContain('组建蜂群')
    await agentsMount.renderWith({ ...agentsBase, advancedMode: true })
    expect(agentsMount.host.textContent).toContain('多路赛马')
    expect(agentsMount.host.textContent).toContain('组建蜂群')

    // MobileSessionScreen hides 发起多路赛马 in Calm Mode
    const sessBase = {
      activeThread: makeThread({ id: 'th-1', title: '工位1' }), threads: [], timeline: [], feed: [], tasks: [],
      connectors: [], harnesses: [], providers: [], workflows: [], pendingRulings: [], attentionCount: 0,
      secBusy: false, secStream: '', secTools: [], hasMore: false, draftValue: '', advancedMode: false,
      onDraftChange: () => {}, onBack: () => {}, onLoadMore: () => {}, onOpenTask: () => {}, onOpenThread: () => {},
      onOpenFocus: () => {}, onConnectPrompt: () => {}, onSend: async () => {}, onAbort: async () => {},
      onSlashAction: async () => false, onResolveRuling: async () => {}, onThreadUpdated: () => {}, onOpenRace: () => {},
      onArchiveThread: () => {}, onToast: () => {},
    }
    const sessMount = await mountComp(MobileSessionScreen, sessBase)
    const moreBtn = sessMount.host.querySelector('button[aria-label="更多操作"]') as HTMLButtonElement
    await React.act(async () => { moreBtn.click() })
    expect(sessMount.host.textContent).not.toContain('发起多路赛马')
    await sessMount.renderWith({ ...sessBase, advancedMode: true })
    expect(sessMount.host.textContent).toContain('发起多路赛马')

    // Mounted App in mobile mode with completed/no active swarms keeps Calm label 待办
    setupAppEnv({ mobile: true, swarms: completedSwarms })
    const mobApp = await mountComp(App, {})
    for (let i = 0; i < 20; i++) {
      await React.act(async () => { await new Promise(r => setTimeout(r, 15)) })
      if (mobApp.host.querySelector('.mob-tabbar')) break
    }
    const tabLabels = [...mobApp.host.querySelectorAll('.mob-tab-label')].map(el => el.textContent?.trim())
    expect(tabLabels).toContain('待办')
    expect(tabLabels).not.toContain('待办与蜂群')
  })
})
