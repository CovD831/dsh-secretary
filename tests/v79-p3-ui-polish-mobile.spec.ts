// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isAnnotatablePlan, isSecretaryPlanMessage } from '../app/src/lib/plan-sections.ts'
import { extractL1Conclusion } from '../app/src/lib/summary-cleaner.ts'
import type { FeedEntry, TaskRecord, ThreadRecord } from '../app/src/types.ts'

const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void }
}

const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const render = async (next: unknown) => { await React.act(async () => { root.render(next) }) }
  await render(el)
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, render }
}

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

function setupAppEnv(opts: { mobile: boolean; tasks?: TaskRecord[]; feed?: FeedEntry[] }) {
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

  let curWidth = opts.mobile ? 390 : 1280
  Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => curWidth })
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: opts.mobile && (query.includes('768') || query.includes('767')),
    media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  Element.prototype.scrollTo = () => {}
  class FakeWs { onopen = null; onmessage = null; onerror = null; onclose = null; close() {} }
  class FakeEs { onopen = null; onmessage = null; onerror = null; addEventListener() {} close() {} }
  globalThis.WebSocket = FakeWs as unknown as typeof WebSocket
  globalThis.EventSource = FakeEs as unknown as typeof EventSource
  const jsonRes = (body: unknown) => Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) })
  globalThis.fetch = vi.fn().mockImplementation((input: string | URL) => {
    const u = String(input)
    if (u.includes('/api/mobile/auth-check')) return jsonRes({ ok: true, isLoopback: true, mobileEnabled: false, authenticated: true })
    if (u.includes('/api/mobile/relay/nodes')) return jsonRes({ nodes: [] })
    if (u.includes('/api/settings')) return jsonRes({ workspaces: [{ id: 'demo', repository: '/tmp/demo', baseBranch: 'main' }] })
    if (u.includes('/api/feed')) return jsonRes({ items: opts.feed ?? [], latestSeq: 1 })
    if (u.includes('/api/tasks/') && u.endsWith('/diff')) return jsonRes({ files: [], branch: 'sec/x', baseBranch: 'main' })
    if (u.includes('/api/tasks')) return jsonRes({ items: opts.tasks ?? [] })
    if (u.includes('/api/health')) return jsonRes({ ok: true, latestSeq: 1, chatInFlight: false })
    if (u.includes('/api/memory')) return jsonRes({ attention: [], dreamer: { running: false } })
    if (u.includes('/api/swarms')) return jsonRes({ swarms: [] })
    if (u.includes('/api/screen/status')) return jsonRes({ available: false })
    return jsonRes({ items: [], proposals: [] })
  }) as unknown as typeof fetch

  cleanups.push(() => {
    if (origInnerWidth) Object.defineProperty(window, 'innerWidth', origInnerWidth)
    window.matchMedia = origMatchMedia; globalThis.fetch = origFetch
    globalThis.WebSocket = origWs; globalThis.EventSource = origEs
    globalThis.requestAnimationFrame = origRaf; globalThis.cancelAnimationFrame = origCancelRaf
    Element.prototype.scrollTo = origScrollTo
  })
  return {
    setWidth: (w: number) => { curWidth = w; window.dispatchEvent(new Event('resize')) },
  }
}

function makeTask(over: Partial<TaskRecord> & { id: string }): TaskRecord {
  return {
    title: '测试任务',
    mode: 'coding',
    status: 'completed',
    workDir: '/tmp/repo',
    createdAt: '2026-12-19T00:00:00.000Z',
    ...over,
  }
}

function makeThread(over: Partial<ThreadRecord> & { id: string }): ThreadRecord {
  return {
    title: '测试工位',
    harness: 'pi',
    editMode: 'worktree',
    workDir: '/tmp/repo',
    status: 'idle',
    canSteer: true,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...over,
  }
}

describe('v7.9 Packet 3: UI polish, diff nav, rework snapshots & mobile parity', () => {
  it('1. SecretaryDeliveryBar passes diff/brief tabs, freezes historical rework snapshots & disables superseded merge', async () => {
    const { SecretaryDeliveryBar } = await loadMod<{ SecretaryDeliveryBar: unknown }>('app/src/components/timeline/SecretaryDeliveryBar.tsx')
    const onOpenTask = vi.fn()

    const liveReworked = makeTask({
      id: 'tk-rw-1',
      title: '第二轮修好单测',
      mode: 'coding',
      status: 'completed',
      editMode: 'worktree',
      branch: 'sec/rw-1',
      reworkCount: 1,
      endedAt: '2026-12-19T02:00:00.000Z',
      delivery: {
        durationMs: 9000,
        changedFiles: ['a.ts', 'b.ts', 'c.ts'],
        verifyResults: [{ command: 'vitest', exitCode: 0 }],
        diffReview: { kind: 'allow', harness: 'codex' },
      },
    })
    const tkReadonly = makeTask({
      id: 'tk-ro-1',
      title: '只读核查',
      mode: 'readonly',
      status: 'completed',
      delivery: { durationMs: 1200 },
    })

    const round0Entry: FeedEntry = {
      id: 'brf-r0',
      at: '2026-12-19T01:05:00.000Z',
      role: 'secretary',
      kind: 'message',
      text: '第一轮结果',
      meta: { briefing: true, sourceTasks: [{ id: 'tk-rw-1', title: '第一轮改配置', mode: 'coding', status: 'completed' }] },
    }
    const round0Deliv: FeedEntry = {
      id: 'deliv-r0',
      at: '2026-12-19T01:04:00.000Z',
      role: 'system',
      kind: 'delivery',
      text: 'r0',
      taskId: 'tk-rw-1',
      meta: {
        title: '第一轮改配置',
        mode: 'coding',
        status: 'completed',
        editMode: 'worktree',
        branch: 'sec/rw-1',
        reworkCount: 0,
        delivery: {
          durationMs: 2000,
          changedFiles: ['old.ts'],
          verifyResults: [{ command: 'tsc', exitCode: 1 }],
          diffReview: { kind: 'deny', harness: 'codex' },
        },
      },
    }
    const round1Entry: FeedEntry = {
      id: 'brf-r1',
      at: '2026-12-19T02:01:00.000Z',
      role: 'secretary',
      kind: 'message',
      text: '第二轮结果',
      meta: {
        briefing: true,
        sourceTasks: [
          { id: 'tk-rw-1', title: '第二轮修好单测', mode: 'coding', status: 'completed' },
          { id: 'tk-ro-1', title: '只读核查', mode: 'readonly', status: 'completed' },
        ],
      },
    }
    const round1Deliv: FeedEntry = {
      id: 'deliv-r1',
      at: '2026-12-19T02:00:00.000Z',
      role: 'system',
      kind: 'delivery',
      text: 'r1',
      taskId: 'tk-rw-1',
      meta: liveReworked as unknown as Record<string, unknown>,
    }

    const taskMap = new Map([[liveReworked.id, liveReworked], [tkReadonly.id, tkReadonly]])
    const r0Mount = await mountEl(React.createElement(SecretaryDeliveryBar, {
      entry: round0Entry,
      attachedDeliveries: [round0Deliv],
      taskMap,
      threadMap: new Map(),
      onOpenTask,
    }))
    const r0Text = r0Mount.host.textContent ?? ''
    expect(r0Text).toContain('第一轮改配置')
    expect(r0Text).toContain('改动 1 文件')
    expect(r0Text).toContain('验证未过')
    expect(r0Text).toContain('复核拦截')
    expect(r0Text).toContain('已由后续轮次接续')
    expect(r0Text).not.toContain('第二轮修好单测')
    expect(r0Text).not.toContain('合并回主干')

    // Implicit reworkCount=undefined in snapshot with entry.at < live.endedAt also supersedes
    const r0NoCountMount = await mountEl(React.createElement(SecretaryDeliveryBar, {
      entry: round0Entry,
      attachedDeliveries: [{ ...round0Deliv, meta: { ...round0Deliv.meta, reworkCount: undefined } }],
      taskMap,
      threadMap: new Map(),
      onOpenTask,
    }))
    expect(r0NoCountMount.host.textContent).toContain('已由后续轮次接续')
    expect(r0NoCountMount.host.textContent).not.toContain('合并回主干')

    // Merged live task propagates 已合入 cleanly without 已由后续轮次接续
    const mergedMap = new Map([[liveReworked.id, { ...liveReworked, worktreeMergedAt: '2026-12-19T02:05:00.000Z' }]])
    const r0MergedMount = await mountEl(React.createElement(SecretaryDeliveryBar, {
      entry: round0Entry,
      attachedDeliveries: [round0Deliv],
      taskMap: mergedMap,
      threadMap: new Map(),
      onOpenTask,
    }))
    expect(r0MergedMount.host.textContent).toContain('已合入')
    expect(r0MergedMount.host.textContent).not.toContain('已由后续轮次接续')

    // Current round passes ('tk-rw-1', 'diff') and ('tk-ro-1', 'brief')
    const r1Mount = await mountEl(React.createElement(SecretaryDeliveryBar, {
      entry: round1Entry,
      attachedDeliveries: [round1Deliv],
      taskMap,
      threadMap: new Map(),
      onOpenTask,
    }))
    expect(r1Mount.host.textContent).toContain('合并回主干')
    expect(r1Mount.host.textContent).not.toContain('已由后续轮次接续')
    const btns = [...r1Mount.host.querySelectorAll<HTMLButtonElement>('button')]
    await React.act(async () => { btns.find(b => b.textContent?.includes('审阅变更'))?.click() })
    expect(onOpenTask).toHaveBeenCalledWith('tk-rw-1', 'diff')
    await React.act(async () => { btns.find(b => b.textContent?.includes('查看详情'))?.click() })
    expect(onOpenTask).toHaveBeenCalledWith('tk-ro-1', 'brief')
  })

  it('2. TaskDetailPanel honors initialTab + initialTabSeq and MobileWorkbenchShell supports direct diff jump & session return', async () => {
    const { api } = await loadMod<{ api: { getTaskDiff: (id: string) => Promise<unknown> } }>('app/src/lib/api.ts')
    vi.spyOn(api, 'getTaskDiff').mockResolvedValue({ files: [], branch: 'sec/x', baseBranch: 'main' })
    const { TaskDetailPanel } = await loadMod<{ TaskDetailPanel: unknown }>('app/src/components/dock/TaskDetailPanel.tsx')
    const { MobileWorkbenchShell } = await loadMod<{ MobileWorkbenchShell: unknown }>('app/src/components/mobile/MobileWorkbenchShell.tsx')

    const tk = makeTask({ id: 'tk-nav-1', title: '导航测试', mode: 'coding', delivery: { changedFiles: ['a.ts'], summary: 'done' } })
    const detail = await mountEl(React.createElement(TaskDetailPanel, {
      task: tk,
      workItems: [],
      initialTab: 'diff',
      initialTabSeq: 1,
      onBack: () => {},
      onTaskUpdated: () => {},
      onToast: () => {},
    }))
    const diffTabBtn = [...detail.host.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(b => b.textContent?.includes('代码变更'))
    expect(diffTabBtn?.getAttribute('aria-selected')).toBe('true')

    // Switch back to brief via same task.id + bumped initialTabSeq
    await detail.render(React.createElement(TaskDetailPanel, {
      task: tk,
      workItems: [],
      initialTab: 'brief',
      initialTabSeq: 2,
      onBack: () => {},
      onTaskUpdated: () => {},
      onToast: () => {},
    }))
    const briefTabBtn = [...detail.host.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(b => b.textContent?.includes('精炼简报'))
    expect(briefTabBtn?.getAttribute('aria-selected')).toBe('true')

    // MobileWorkbenchShell: session -> [审阅变更] -> TaskDetailPanel on diff -> back to active session
    const th = makeThread({ id: 'th-mob-1', title: '移动工位' })
    const feed: FeedEntry[] = [{
      id: 'brf-mob',
      at: '2026-12-19T01:00:00.000Z',
      role: 'secretary',
      kind: 'message',
      text: '已完成。',
      meta: { briefing: true, sourceTasks: [{ id: 'tk-nav-1', title: '导航测试', mode: 'coding', status: 'completed' }] },
    }]

    let l1Tab: 'agents' | 'focus' | 'swarms' | 'hosts' = 'agents'
    let sessionOpen = true
    let selectedTaskId: string | null = null
    let openedChannel: string | null = null

    const shellProps = () => ({
      l1Tab,
      sessionOpen,
      conn: 'open' as const,
      theme: 'dark' as const,
      toast: '',
      fleetLabel: '本机',
      isLoopback: true,
      activeFleetKey: '__local__',
      fleetEntries: [],
      relayNodes: [],
      activeThread: openedChannel === 'secretary' ? undefined : th,
      threads: [th],
      timeline: [],
      hasMore: false,
      feed,
      secBusy: false,
      secStream: '',
      secTools: [],
      tasks: [tk],
      rulings: [],
      grants: [],
      watches: [],
      workItems: [],
      workflowRuns: [],
      workflows: [],
      workspaces: [],
      swarms: [],
      recentSwarmPosts: [],
      selectedSwarmId: null,
      selectedTaskId,
      harnesses: [],
      providers: [],
      connectors: [],
      focusBadgeCount: 0,
      activeSwarmsCount: 0,
      draftValue: '',
      onSelectL1Tab: (t: typeof l1Tab) => { l1Tab = t },
      onOpenSession: (id: string) => { openedChannel = id; sessionOpen = true },
      onCloseSession: () => { sessionOpen = false },
      onDraftChange: () => {},
      onLoadMore: () => {},
      onSend: async () => {},
      onAbort: async () => {},
      onSlashAction: async () => false,
      onResolveRuling: async () => {},
      onRevokeGrant: async () => {},
      onSelectTask: (id: string | null) => { selectedTaskId = id },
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
    })

    // Start in secretary session so SecretaryFeed + SecretaryDeliveryBar is rendered
    openedChannel = 'secretary'
    const mob = await mountEl(React.createElement(MobileWorkbenchShell, shellProps()))
    const reviewBtn = [...mob.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('审阅变更'))
    expect(reviewBtn).toBeTruthy()
    await React.act(async () => { reviewBtn!.click() })
    await mob.render(React.createElement(MobileWorkbenchShell, shellProps()))

    expect(l1Tab).toBe('focus')
    expect(sessionOpen).toBe(false)
    expect(selectedTaskId).toBe('tk-nav-1')
    const mobDiffTab = [...mob.host.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(b => b.textContent?.includes('代码变更'))
    expect(mobDiffTab?.getAttribute('aria-selected')).toBe('true')

    // Returning from jumped TaskDetailPanel restores active session directly
    const backBtn = mob.host.querySelector('.task-detail-nav button') as HTMLButtonElement
    await React.act(async () => { backBtn.click() })
    await mob.render(React.createElement(MobileWorkbenchShell, shellProps()))
    expect(sessionOpen).toBe(true)
    expect(openedChannel).toBe('secretary')

    // Also verify tapping bottom 会话 tab after jumping from active thread restores onOpenSession(activeThread.id)
    l1Tab = 'agents'
    sessionOpen = true
    openedChannel = 'th-mob-1'
    selectedTaskId = null
    await mob.render(React.createElement(MobileWorkbenchShell, shellProps()))
    // Jump from secretary session with an activeThread present, or trigger MobileSessionScreen pulse jump
    openedChannel = 'secretary'
    await mob.render(React.createElement(MobileWorkbenchShell, shellProps()))
    const reviewBtn2 = [...mob.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('审阅变更'))
    await React.act(async () => { reviewBtn2!.click() })
    await mob.render(React.createElement(MobileWorkbenchShell, shellProps()))
    expect(l1Tab).toBe('focus')
    expect(sessionOpen).toBe(false)
    const sessionNavBtn = [...mob.host.querySelectorAll<HTMLButtonElement>('.mob-tab-btn')].find(b => b.textContent?.includes('会话'))
    expect(sessionNavBtn).toBeTruthy()
    await React.act(async () => { sessionNavBtn!.click() })
    await mob.render(React.createElement(MobileWorkbenchShell, shellProps()))
    expect(l1Tab).toBe('agents')
    expect(sessionOpen).toBe(true)
    expect(openedChannel).toBe('secretary')

    // Desktop App: [审阅变更] -> DiffDock TaskDetailPanel('diff'), [查看详情] -> 'brief', and resize autoClosedDockRef
    const { App } = await loadMod<{ App: unknown }>('app/src/App.tsx')
    const tkDeskCode = makeTask({ id: 'tk-desk-c', title: '编码任务', mode: 'coding', delivery: { changedFiles: ['x.ts'], summary: 'done' } })
    const tkDeskRo = makeTask({ id: 'tk-desk-r', title: '只读任务', mode: 'readonly', delivery: { summary: 'ro done' } })
    const deskFeed: FeedEntry[] = [{
      id: 'brf-desk', at: '2026-12-19T01:00:00.000Z', role: 'secretary', kind: 'message', text: '汇报',
      meta: {
        briefing: true,
        sourceTasks: [
          { id: 'tk-desk-c', title: '编码任务', mode: 'coding', status: 'completed' },
          { id: 'tk-desk-r', title: '只读任务', mode: 'readonly', status: 'completed' },
        ],
      },
    }]
    const env = setupAppEnv({ mobile: false, tasks: [tkDeskCode, tkDeskRo], feed: deskFeed })
    const appMount = await mountEl(React.createElement(App, {}))
    for (let i = 0; i < 25; i++) {
      await React.act(async () => { await new Promise(r => setTimeout(r, 15)) })
      if ([...appMount.host.querySelectorAll('button')].some(b => b.textContent?.includes('审阅变更'))) break
    }
    const dock = appMount.host.querySelector('aside.right-dock')!
    expect(dock.classList.contains('is-closed')).toBe(true)

    // Click [审阅变更] -> opens DiffDock on 代码变更 tab
    const deskReviewBtn = [...appMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('审阅变更'))!
    await React.act(async () => { deskReviewBtn.click() })
    expect(dock.classList.contains('is-closed')).toBe(false)
    const deskDiffTab = [...dock.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(b => b.textContent?.includes('代码变更'))
    expect(deskDiffTab?.getAttribute('aria-selected')).toBe('true')

    // Resize narrow (<1024) twice -> closes dock & keeps flag; resize wide (>=1024) -> restores dock open
    await React.act(async () => { env.setWidth(900) })
    await React.act(async () => { env.setWidth(820) })
    expect(dock.classList.contains('is-closed')).toBe(true)
    await React.act(async () => { env.setWidth(1200) })
    expect(dock.classList.contains('is-closed')).toBe(false)

    // Manually close dock -> narrow -> wide must stay closed
    const closeDockBtn = dock.querySelector('button[title="收起右侧栏"]') as HTMLButtonElement
    await React.act(async () => { closeDockBtn.click() })
    expect(dock.classList.contains('is-closed')).toBe(true)
    await React.act(async () => { env.setWidth(900) })
    await React.act(async () => { env.setWidth(1200) })
    expect(dock.classList.contains('is-closed')).toBe(true)

    // Click [查看详情] -> opens DiffDock & switches to 精炼简报
    const deskBriefBtn = [...appMount.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('查看详情'))!
    await React.act(async () => { deskBriefBtn.click() })
    expect(dock.classList.contains('is-closed')).toBe(false)
    const deskBriefTab = [...dock.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(b => b.textContent?.includes('精炼简报'))
    expect(deskBriefTab?.getAttribute('aria-selected')).toBe('true')
  })

  it('3. LiveActivityBar +N cap, running tautology, short-plan guard & GovernanceModal Escape', async () => {
    const { LiveActivityBar } = await loadMod<{ LiveActivityBar: unknown }>('app/src/components/timeline/LiveActivityBar.tsx')
    const { TaskBriefTab } = await loadMod<{ TaskBriefTab: unknown }>('app/src/components/dock/TaskBriefTab.tsx')
    const { SecretaryFeed } = await loadMod<{ SecretaryFeed: unknown }>('app/src/components/timeline/SecretaryFeed.tsx')
    const { GovernanceModal } = await loadMod<{ GovernanceModal: unknown }>('app/src/components/governance/GovernanceModal.tsx')

    // LiveActivityBar caps to 2 items + +N 项并行
    const items = [1, 2, 3, 4].map(i => ({
      key: `task:tk-${i}`, kind: 'task', targetId: `tk-${i}`,
      title: `任务${i}`, actionLabel: '执行中', elapsedSec: i, tone: 'running',
    }))
    const bar = await mountEl(React.createElement(LiveActivityBar, { items }))
    expect(bar.host.querySelectorAll('.live-activity-item')).toHaveLength(2)
    expect(bar.host.querySelector('.live-activity-more')?.textContent).toBe('+2 项并行')

    // Running tautology
    expect(extractL1Conclusion(makeTask({ id: 'tk-r0', status: 'running' }))).toBe('后台子代理执行中…')
    expect(extractL1Conclusion(makeTask({ id: 'tk-r1', status: 'running', phase: 'running' }))).toBe('后台子代理执行中…')
    expect(extractL1Conclusion(makeTask({ id: 'tk-rv', status: 'running', phase: 'verifying' }))).toBe('执行中 · 验证中')

    const briefMount = await mountEl(React.createElement(TaskBriefTab, {
      task: makeTask({ id: 'tk-r1', status: 'running', phase: 'running' }),
      brief: { source: 'empty', headline: '后台子代理执行中…', bullets: [], cleanMarkdown: '', rawMarkdown: '', hasFullReport: false },
      isRunning: true,
      canMerge: false,
      busyAction: '',
      runAction: async () => '',
      onOpenFile: () => {},
      onOpenReport: () => {},
      onTaskUpdated: () => {},
      onToast: () => {},
    }))
    expect(briefMount.host.querySelector('.task-brief-head .pill')?.textContent).toBe('实时状态')

    // Short-plan guard keeps isAnnotatablePlan unchanged and filters briefings / short messages in SecretaryFeed
    expect(isAnnotatablePlan('第一段。\n\n第二段。')).toBe(true)
    expect(isSecretaryPlanMessage('第一段。\n\n第二段。')).toBe(false)
    expect(isSecretaryPlanMessage('## 短步骤\n\n1. 第一步\n2. 第二步\n3. 第三步')).toBe(false)
    expect(isSecretaryPlanMessage('## 长简报\n\n' + '内容。'.repeat(100), { briefing: true })).toBe(false)
    const structuredPlan = [
      '## 实施方案与模块拆解',
      '',
      '1. 第一步：修改前端布局细节、工作区路由参数传递以及任务详情抽屉的初始页签同步逻辑。',
      '2. 第二步：补充完整的自动化单元与集成测试用例，严格验证红绿双向切换流程。',
      '3. 第三步：运行全量类型检查与样式规范检查确认无误。',
    ].join('\n')
    expect(structuredPlan.length).toBeGreaterThanOrEqual(120)
    expect(structuredPlan.length).toBeLessThan(220)
    expect(isSecretaryPlanMessage(structuredPlan, {})).toBe(true)

    const feedMount = await mountEl(React.createElement(SecretaryFeed, {
      feed: [
        { id: 'm-brief', at: 't1', role: 'secretary', kind: 'message', text: '长'.repeat(260), meta: { briefing: true } },
        { id: 'm-plan', at: 't2', role: 'secretary', kind: 'message', text: '方'.repeat(230) },
      ],
      secretaryStreamText: '',
      secretaryTools: [],
      onSendPlanFeedback: () => {},
    }))
    const articles = [...feedMount.host.querySelectorAll('article.msg-assistant')]
    expect(articles[0]?.textContent).not.toContain('逐段批注')
    expect(articles[1]?.textContent).toContain('逐段批注')

    // GovernanceModal closes on Escape
    const onClose = vi.fn()
    await mountEl(React.createElement(GovernanceModal, {
      initialTab: 'memory',
      settings: { workspaces: [] },
      providers: [],
      harnesses: [],
      workflows: [],
      onConsumeDraft: () => {},
      onStartedWorkflow: () => {},
      onClose,
      onRefresh: () => {},
    }))
    await React.act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('4. De-jargon, TimelineList idle lastError banner, App resize dock restore, and CSS/line-count hygiene', async () => {
    const { MobileSessionScreen } = await loadMod<{ MobileSessionScreen: unknown }>('app/src/components/mobile/MobileSessionScreen.tsx')
    const { TimelineList } = await loadMod<{ TimelineList: unknown }>('app/src/components/timeline/TimelineList.tsx')

    // StatusWall de-jargon & DesktopSessionStage label check
    const { projectToStatusWall } = await loadMod<{
      projectToStatusWall: (input: { threads: readonly ThreadRecord[]; rulings: readonly never[]; secBusy: boolean }) => { activeCount: number }
    }>('app/src/components/observability/status-wall-model.ts')
    expect(projectToStatusWall({ threads: [], rulings: [], secBusy: true }).activeCount).toBe(1)
    const stageSrc = readFileSync(join(process.cwd(), 'app/src/components/DesktopSessionStage.tsx'), 'utf8')
    expect(stageSrc).toContain('总秘 (零写入)')
    expect(stageSrc).not.toContain('物理零执行')

    // MobileSessionScreen de-jargon
    const mobSec = await mountEl(React.createElement(MobileSessionScreen, {
      timeline: [], feed: [], tasks: [], connectors: [], harnesses: [], providers: [], workflows: [],
      pendingRulings: [], attentionCount: 0, secBusy: false, secStream: '', secTools: [], hasMore: false,
      draftValue: '', onDraftChange: () => {}, onBack: () => {}, onLoadMore: () => {}, onOpenTask: () => {},
      onOpenThread: () => {}, onOpenFocus: () => {}, onConnectPrompt: () => {}, onSend: async () => {},
      onAbort: async () => {}, onSlashAction: async () => false, onResolveRuling: async () => {},
      onThreadUpdated: () => {}, onOpenRace: () => {}, onArchiveThread: () => {}, onToast: () => {},
    }))
    expect(mobSec.host.textContent).toContain('统筹拆单与跨仓协调')
    expect(mobSec.host.textContent).not.toContain('物理零执行')

    // TimelineList empty copy + idle lastError notice banner (only if not duplicated by error item)
    const emptySec = await mountEl(React.createElement(TimelineList, {
      mode: 'secretary', items: [], feed: [], secretaryStreamText: '', secretaryTools: [],
    }))
    expect(emptySec.host.textContent).toContain('完工主动向你汇报。')
    expect(emptySec.host.textContent).not.toContain('进度在右侧工坊可见')

    const idleThread = makeThread({ id: 'th-err', status: 'idle', lastError: '上游模型连接超时' })
    const thWithBanner = await mountEl(React.createElement(TimelineList, {
      mode: 'thread', thread: idleThread,
      items: [{ id: 'u1', kind: 'user_message', createdAt: 't', text: 'hi' }],
      feed: [], secretaryStreamText: '', secretaryTools: [],
    }))
    expect(thWithBanner.host.querySelector('.handoff-divider')?.textContent).toContain('上游模型连接超时')

    const thDupErr = await mountEl(React.createElement(TimelineList, {
      mode: 'thread', thread: idleThread,
      items: [{ id: 'e1', kind: 'error', createdAt: 't', message: '上游模型连接超时' }],
      feed: [], secretaryStreamText: '', secretaryTools: [],
    }))
    expect(thDupErr.host.querySelector('.handoff-divider')).toBeNull()

    // App.tsx resize dock auto-close & restore + CSS rules + static redlines
    const appSrc = readFileSync(join(process.cwd(), 'app/src/App.tsx'), 'utf8')
    expect(appSrc).toContain('autoClosedDockRef')
    expect(appSrc).toContain('taskDetailTabReq')

    const timelineCss = readFileSync(join(process.cwd(), 'app/src/styles/timeline.css'), 'utf8')
    expect(timelineCss).toMatch(/\.disclosure-left\s*>\s*strong\s*\{[^}]*flex:\s*0\s+0\s+auto;[^}]*max-width:\s*160px;/)
    expect(timelineCss).toContain('.live-activity-more')
    expect(timelineCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b|transition\s*:\s*all\b/i)

    const mobileCss = readFileSync(join(process.cwd(), 'app/src/styles/mobile.css'), 'utf8')
    expect(mobileCss).toContain('@media (max-width: 767px)')
    expect(mobileCss).toContain('max-width: 108px')
    expect(mobileCss).toContain('min-width: 56px')
    expect(mobileCss).toContain('.sec-delivery-actions .btn-xs')
    expect(mobileCss).toContain('.task-detail-nav .btn-xs')
    expect(mobileCss).toContain('.task-subtabs .btn-xs')
    expect(mobileCss).toContain('.empty-chip')
    expect(mobileCss).toContain('.mob-agents-empty .btn-sm')
    expect(mobileCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b|transition\s*:\s*all\b/i)

    const caps: Record<string, number> = {
      'app/src/types.ts': 295,
      'app/src/App.tsx': 290,
      'app/src/components/DesktopSessionStage.tsx': 240,
      'app/src/components/dock/DiffDock.tsx': 298,
      'app/src/components/dock/TaskDetailPanel.tsx': 295,
      'app/src/components/dock/TaskBriefTab.tsx': 295,
      'app/src/lib/summary-cleaner.ts': 298,
      'app/src/lib/plan-sections.ts': 295,
      'app/src/components/timeline/SecretaryFeed.tsx': 295,
      'app/src/components/timeline/SecretaryDeliveryBar.tsx': 295,
      'app/src/components/timeline/LiveActivityBar.tsx': 295,
      'app/src/components/timeline/TimelineList.tsx': 295,
      'app/src/components/observability/StatusWallBoard.tsx': 295,
      'app/src/components/observability/status-wall-model.ts': 295,
      'app/src/components/governance/GovernanceModal.tsx': 300,
      'app/src/components/mobile/MobileWorkbenchShell.tsx': 295,
      'app/src/components/mobile/MobileFocusScreen.tsx': 295,
      'app/src/components/mobile/MobileSessionScreen.tsx': 295,
    }
    for (const [rel, cap] of Object.entries(caps)) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8')
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0)
      expect(nonEmpty.length, `${rel} non-empty lines`).toBeLessThanOrEqual(cap)
      const comments = nonEmpty.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l)).length
      expect(comments / nonEmpty.length, `${rel} comment ratio`).toBeLessThanOrEqual(0.15)
      expect(src, `${rel} inline style`).not.toMatch(/style\s*=|style=\{\{|cssText/)
      const hexSrc = rel === 'app/src/App.tsx' ? src.replace(/.*meta\[name="theme-color"\].*/g, '') : src
      expect(hexSrc, `${rel} hex color`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(src, `${rel} alert/confirm`).not.toMatch(/\bwindow\.(alert|confirm)\s*\(/)
    }
  })
})
