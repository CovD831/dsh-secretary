// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCompactPlan, type HitBox } from '../app/src/components/studio/plans.ts'
import { projectThreadsToStudio } from '../app/src/components/studio/project-threads.ts'
import { buildActors, drawDynamicScene } from '../app/src/components/studio/scene.ts'
import { sharedAssets } from '../app/src/components/studio/sprites.ts'
import type { FeedEntry, SwarmSummaryView, TaskRecord, ThreadRecord, WorkflowRunRecord } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void }
}

async function loadAppComp(dir: string, name: string) {
  return import(`../app/src/components/${dir}/${name}.tsx`)
}

function makeMockCtx() {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    globalCompositeOperation: 'source-over',
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    fillText: vi.fn(),
    measureText: (t: string) => ({ width: t.length * 6 }),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    ellipse: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    createRadialGradient: () => ({ addColorStop: vi.fn() }),
  } as unknown as CanvasRenderingContext2D
}

function installLocalStorageStub() {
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
}

function makeThread(over: Partial<ThreadRecord> & { id: string }): ThreadRecord {
  return {
    title: over.id,
    harness: 'pi',
    editMode: 'worktree',
    workDir: '/tmp/repo',
    status: 'idle',
    canSteer: true,
    createdAt: '2026-12-18T00:00:00Z',
    updatedAt: '2026-12-18T00:00:00Z',
    ...over,
  }
}

function makeTask(over: Partial<TaskRecord> & { id: string }): TaskRecord {
  return {
    mode: 'coding',
    title: over.id,
    prompt: 'do work',
    workDir: '/tmp/repo',
    editMode: 'worktree',
    status: 'running',
    createdAt: '2026-12-18T00:00:00Z',
    ...over,
  }
}

function makeDockProps(over: Record<string, unknown> = {}) {
  return {
    open: true,
    activeTab: 'focus',
    theme: 'dark' as const,
    advancedMode: false,
    threads: [] as ThreadRecord[],
    tasks: [] as TaskRecord[],
    rulings: [],
    grants: [],
    watches: [],
    workspaces: [],
    focusBadgeCount: 0,
    workflowRuns: [] as WorkflowRunRecord[],
    workItems: [],
    swarms: [] as SwarmSummaryView[],
    recentSwarmPosts: [],
    selectedSwarmId: null,
    harnesses: [],
    providers: [],
    selectedTaskId: null,
    onSelectTask: vi.fn(),
    onSelectSwarm: vi.fn(),
    onSwarmUpdated: vi.fn(),
    onOpenThread: vi.fn(),
    onResolveRuling: vi.fn(async () => {}),
    onRevokeGrant: vi.fn(async () => {}),
    onTabChange: vi.fn(),
    onClose: vi.fn(),
    onThreadUpdated: vi.fn(),
    onTaskUpdated: vi.fn(),
    onFocusRefresh: vi.fn(),
    onWorkflowRefresh: vi.fn(),
    onPrecipitateDraft: vi.fn(),
    onToast: vi.fn(),
    ...over,
  }
}

const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  installLocalStorageStub()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function mountComponent(Comp: unknown, props: Record<string, unknown>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const renderWith = async (nextProps: Record<string, unknown>) => {
    await React.act(async () => {
      root.render(React.createElement(Comp, nextProps))
    })
  }
  await renderWith(props)
  cleanups.push(async () => {
    await React.act(async () => { root.unmount() })
    host.remove()
  })
  return { host, renderWith }
}

describe('w1-frontend-studio-dock: targeted bug regressions', () => {
  it('Bug 1: routes Pixel Studio working task sprite clicks to task detail via open-task', async () => {
    const task = makeTask({ id: 'tk-work-1', title: '修复登录鉴权', status: 'running' })
    const proj = projectThreadsToStudio({ threads: [], tasks: [task], rulings: [], secBusy: false })
    expect(proj.snapshot.workers[0]).toMatchObject({ id: 'tk-work-1', actionType: 'open-task' })

    const dummyImg = { width: 128, height: 96, naturalWidth: 128, naturalHeight: 96 } as unknown as HTMLImageElement
    const prevSec = sharedAssets.images.char_secretary
    const prevWorker = sharedAssets.images.char_worker
    const prevLoaded = sharedAssets.loaded
    sharedAssets.images.char_secretary = dummyImg
    sharedAssets.images.char_worker = dummyImg
    sharedAssets.loaded = true

    const origGetCtx = HTMLCanvasElement.prototype.getContext
    const origRect = HTMLCanvasElement.prototype.getBoundingClientRect
    const origClientW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origClientH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    HTMLCanvasElement.prototype.getContext = (() => makeMockCtx()) as unknown as typeof HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 380, bottom: 224, width: 380, height: 224, x: 0, y: 0, toJSON: () => ({}) })
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 380 })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 224 })
    globalThis.requestAnimationFrame = () => 1
    globalThis.cancelAnimationFrame = () => {}

    cleanups.push(() => {
      HTMLCanvasElement.prototype.getContext = origGetCtx
      HTMLCanvasElement.prototype.getBoundingClientRect = origRect
      if (origClientW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientW)
      if (origClientH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientH)
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
      sharedAssets.loaded = prevLoaded
      if (prevSec) sharedAssets.images.char_secretary = prevSec
      else delete sharedAssets.images.char_secretary
      if (prevWorker) sharedAssets.images.char_worker = prevWorker
      else delete sharedAssets.images.char_worker
    })

    const plan = {
      cols: 12,
      rows: 8,
      tiles: [],
      stone: [],
      entrance: { u: 3, v: 8 },
      walls: [],
      wallMounts: [],
      rugs: [],
      entities: [
        { id: 'sec-desk', assetId: 'reception_desk', u: 1.4, v: 2.3, size: [3, 2] as const, suiteKind: 'reception' as const },
        { id: 'dev-cluster', assetId: 'desk_cluster', u: 5.9, v: 1.4, size: [4, 3] as const, suiteKind: 'workstation' as const },
      ],
      lights: [],
    }
    const actors = buildActors(plan, proj.snapshot)
    expect(actors.find(a => a.id === 'tk-work-1')?.actionType).toBe('open-task')

    const boxes: HitBox[] = drawDynamicScene(
      makeMockCtx(),
      plan,
      proj.snapshot,
      1,
      0,
      (u, v) => ({ x: u * 16, y: v * 8 }),
      null,
      new Map(),
    )
    const taskBox = boxes.find(b => b.id === 'tk-work-1')
    expect(taskBox).toMatchObject({ id: 'tk-work-1', actionType: 'open-task', taskId: 'tk-work-1' })

    const fullPlan = buildCompactPlan()
    const multiActors = buildActors(fullPlan, {
      secretary: 'idle',
      workers: [
        { id: 'th-a', title: 'T', harness: 'pi', status: 'working', tag: 'pi', subtitle: 'run', actionType: 'open-thread' },
        { id: 'tk-b', title: 'K', harness: 'pi', status: 'working', tag: '开发', subtitle: 'work', actionType: 'open-task' },
        { id: 'fc-c', title: 'F', harness: 'pi', status: 'needsDecision', tag: '关注', subtitle: 'wait', actionType: 'open-focus' },
      ],
    })
    expect(multiActors.find(a => a.id === 'th-a')).toMatchObject({ actionType: 'open-thread', threadId: 'th-a' })
    expect(multiActors.find(a => a.id === 'tk-b')).toMatchObject({ actionType: 'open-task', threadId: undefined })
    expect(multiActors.find(a => a.id === 'fc-c')).toMatchObject({ actionType: 'open-focus', threadId: undefined })

    const { DiffDock } = await loadAppComp('dock', 'DiffDock')
    await loadAppComp('studio', 'PixelStudioPane')
    const onSelectTask = vi.fn()
    const onTabChange = vi.fn()
    const onOpenThread = vi.fn()
    const { host } = await mountComponent(DiffDock, makeDockProps({
      activeTab: 'studio',
      tasks: [task],
      onSelectTask,
      onTabChange,
      onOpenThread,
    }))
    let canvas: HTMLCanvasElement | null = null
    for (let i = 0; i < 40 && !canvas; i++) {
      await React.act(async () => {
        await new Promise(resolve => setTimeout(resolve, 25))
      })
      canvas = host.querySelector('canvas.studio-canvas') as HTMLCanvasElement | null
    }
    expect(canvas).not.toBeNull()
    const ox = Math.round(380 * 0.5 - (12 * 0.5 - 8 * 0.5) * 16)
    const oy = Math.round(224 * 0.56 - (12 * 0.5 + 8 * 0.5) * 8)
    const toScreen = (u: number, v: number) => ({ x: ox + (u - v) * 16, y: oy + (u + v) * 8 })
    const p = toScreen(5.9 + 0.67 + 0.5, 1.4 - 1.87 + 0.5)
    const clickX = Math.round(p.x)
    const clickY = Math.round(p.y - 24)
    await React.act(async () => {
      canvas!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: clickX, clientY: clickY }))
    })
    expect(onSelectTask).toHaveBeenCalledWith('tk-work-1')
    expect(onTabChange).toHaveBeenCalledWith('tasks')
    expect(onOpenThread).not.toHaveBeenCalled()
    expect(onTabChange).not.toHaveBeenCalledWith('focus')
  })

  it('Bug 2: hides Swarm/Workflows in zero/completed Calm Mode and auto-surfaces active ones', async () => {
    const { DiffDock } = await loadAppComp('dock', 'DiffDock')
    const onTabChange = vi.fn()
    const mkSwarm = (status: SwarmSummaryView['status']): SwarmSummaryView => ({
      id: `sw-${status}`,
      title: 'Swarm',
      workspaceId: 'demo',
      goal: 'goal',
      status,
      headSeq: 1,
      autoTurnsSinceHuman: 0,
      maxAutoTurns: 5,
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:00:00Z',
      members: [],
      workingCount: status === 'active' ? 1 : 0,
      waitingCount: 0,
    })
    const completedSwarm = mkSwarm('completed')
    const activeSwarm = mkSwarm('active')
    const runningRun: WorkflowRunRecord = {
      id: 'wf-run',
      recipeId: 'r1',
      recipeName: 'Flow',
      input: 'go',
      status: 'running',
      currentStepIndex: 0,
      steps: [{ id: 's1', label: 's1', kind: 'agent', status: 'running' }],
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:00:00Z',
    }
    const completedRun: WorkflowRunRecord = { ...runningRun, id: 'wf-done', status: 'completed' }

    const { host, renderWith } = await mountComponent(DiffDock, makeDockProps({
      advancedMode: false,
      activeTab: 'focus',
      swarms: [completedSwarm],
      workflowRuns: [completedRun],
      tasks: [makeTask({ id: 'tk-1' })],
      onTabChange,
    }))

    const bgBtn = [...host.querySelectorAll('button.dock-tab')].find(b => b.textContent?.includes('后台动态')) as HTMLButtonElement
    expect(bgBtn).toBeDefined()
    await React.act(async () => { bgBtn.click() })
    expect(onTabChange).toHaveBeenLastCalledWith('tasks')

    await renderWith(makeDockProps({
      advancedMode: false,
      activeTab: 'tasks',
      swarms: [completedSwarm],
      workflowRuns: [completedRun],
      tasks: [makeTask({ id: 'tk-1' })],
      onTabChange,
    }))
    const calmLabels = [...host.querySelectorAll('.dock-subpill')].map(el => el.textContent?.trim())
    expect(calmLabels.some(l => l?.startsWith('蜂群'))).toBe(false)
    expect(calmLabels.some(l => l?.startsWith('流水线'))).toBe(false)
    expect(calmLabels.some(l => l?.startsWith('任务'))).toBe(true)
    expect(calmLabels).toContain('GitHub')

    onTabChange.mockClear()
    await renderWith(makeDockProps({
      advancedMode: false,
      activeTab: 'swarms',
      swarms: [completedSwarm],
      workflowRuns: [completedRun],
      tasks: [makeTask({ id: 'tk-1' })],
      onTabChange,
    }))
    expect(onTabChange).toHaveBeenCalledWith('tasks')

    onTabChange.mockClear()
    await renderWith(makeDockProps({
      advancedMode: false,
      activeTab: 'workflows',
      swarms: [completedSwarm],
      workflowRuns: [completedRun],
      tasks: [makeTask({ id: 'tk-1' })],
      onTabChange,
    }))
    expect(onTabChange).toHaveBeenCalledWith('tasks')

    // Active swarm / running workflow auto-surfaces even in Calm Mode
    onTabChange.mockClear()
    await renderWith(makeDockProps({
      advancedMode: false,
      activeTab: 'swarms',
      swarms: [activeSwarm],
      workflowRuns: [runningRun],
      tasks: [makeTask({ id: 'tk-1' })],
      onTabChange,
    }))
    expect(onTabChange).not.toHaveBeenCalled()
    const liveCalmLabels = [...host.querySelectorAll('.dock-subpill')].map(el => el.textContent?.trim())
    expect(liveCalmLabels.some(l => l?.startsWith('蜂群'))).toBe(true)
    expect(liveCalmLabels.some(l => l?.startsWith('流水线'))).toBe(true)

    onTabChange.mockClear()
    await renderWith(makeDockProps({
      advancedMode: false,
      activeTab: 'focus',
      swarms: [activeSwarm],
      workflowRuns: [],
      tasks: [makeTask({ id: 'tk-1' })],
      onTabChange,
    }))
    const bgBtnLive = [...host.querySelectorAll('button.dock-tab')].find(b => b.textContent?.includes('后台动态')) as HTMLButtonElement
    await React.act(async () => { bgBtnLive.click() })
    expect(onTabChange).toHaveBeenLastCalledWith('swarms')

    // advancedMode=true always exposes Swarm & Workflows even when zero/completed
    await renderWith(makeDockProps({
      advancedMode: true,
      activeTab: 'tasks',
      swarms: [completedSwarm],
      workflowRuns: [completedRun],
      tasks: [makeTask({ id: 'tk-1' })],
      onTabChange,
    }))
    const advLabels = [...host.querySelectorAll('.dock-subpill')].map(el => el.textContent?.trim())
    expect(advLabels.some(l => l?.startsWith('蜂群'))).toBe(true)
    expect(advLabels.some(l => l?.startsWith('流水线'))).toBe(true)
  })

  it('Bug 3: keeps only a single .nav-row.is-active channel in ThreadSidebar and uses aria-pressed on 待处理', async () => {
    const { ThreadSidebar } = await loadAppComp('sidebar', 'ThreadSidebar')
    const baseProps = {
      collapsed: false,
      activeId: 'secretary',
      dockOpen: true,
      dockTab: 'focus',
      theme: 'dark' as const,
      advancedMode: false,
      conn: 'open' as const,
      fleetLabel: '本机',
      fleetCount: 1,
      threads: [makeThread({ id: 'th-1', title: '修复测试' })],
      workspaces: [],
      pendingRulingsCount: 0,
      focusBadgeCount: 1,
      attentionTasksCount: 0,
      activeSwarmsCount: 0,
      secretaryBusy: false,
      onOpenFleet: vi.fn(),
      onSelect: vi.fn(),
      onOpenFocus: vi.fn(),
      onOpenNew: vi.fn(),
      onOpenRace: vi.fn(),
      onOpenSwarm: vi.fn(),
      onOpenImport: vi.fn(),
      onOpenGov: vi.fn(),
      onOpenCmdK: vi.fn(),
      onToggleTheme: vi.fn(),
      onArchive: vi.fn(),
      onDelete: vi.fn(),
    }

    const { host, renderWith } = await mountComponent(ThreadSidebar, baseProps)
    const activeRows = [...host.querySelectorAll('.nav-row.is-active')]
    expect(activeRows).toHaveLength(1)
    expect(activeRows[0]?.textContent).toContain('总秘')

    const inboxBtn = [...host.querySelectorAll('button.nav-row')].find(b => b.textContent?.includes('待处理')) as HTMLButtonElement
    expect(inboxBtn).toBeDefined()
    expect(inboxBtn.classList.contains('is-active')).toBe(false)
    expect(inboxBtn.getAttribute('aria-pressed')).toBe('true')

    await renderWith({ ...baseProps, activeId: 'th-1', dockOpen: true, dockTab: 'focus' })
    const threadActive = [...host.querySelectorAll('.nav-row.is-active')]
    expect(threadActive).toHaveLength(1)
    expect(threadActive[0]?.textContent).toContain('修复测试')
    expect(inboxBtn.classList.contains('is-active')).toBe(false)
    expect(inboxBtn.getAttribute('aria-pressed')).toBe('true')

    await renderWith({ ...baseProps, activeId: 'secretary', dockOpen: true, dockTab: 'tasks' })
    expect(inboxBtn.getAttribute('aria-pressed')).toBe('false')
  })

  it('Bug 4: renders non-error watch and thread delivery receipts with StreamingMarkdown (no raw ** or backticks)', async () => {
    const { SecretaryFeed } = await loadAppComp('timeline', 'SecretaryFeed')
    const feed: FeedEntry[] = [
      {
        id: 'fd-watch-1',
        at: '2026-12-18T10:00:00Z',
        role: 'system',
        kind: 'delivery',
        text: 'fallback text',
        meta: {
          watchId: 'w-1',
          watchTitle: 'CI 构建观察',
          watchKind: 'command',
          brief: '构建 **全部通过**，产物位于 `app/dist/index.html`',
        },
      },
      {
        id: 'fd-thread-1',
        at: '2026-12-18T10:01:00Z',
        role: 'system',
        kind: 'delivery',
        text: 'fallback thread text',
        meta: {
          threadId: 'th-1',
          threadTitle: '鉴权修复',
          status: 'completed',
          brief: '已修复 **Token 刷新** 竞态（详见 `src/auth.ts`）',
        },
      },
      {
        id: 'fd-thread-err',
        at: '2026-12-18T10:02:00Z',
        role: 'system',
        kind: 'delivery',
        text: 'err',
        meta: {
          threadId: 'th-2',
          threadTitle: '失败工位',
          status: 'error',
          error: 'API error (502): upstream unavailable',
        },
      },
    ]

    const { host } = await mountComponent(SecretaryFeed, {
      feed,
      tasks: [],
      threads: [],
      secretaryStreamText: '',
      secretaryTools: [],
    })

    const leads = [...host.querySelectorAll('.delivery-receipt .delivery-receipt-lead')]
    expect(leads).toHaveLength(3)

    const watchLead = leads[0]!
    expect(watchLead.querySelector('strong')?.textContent).toBe('全部通过')
    expect(watchLead.querySelector('code')?.textContent).toBe('app/dist/index.html')
    expect(watchLead.textContent).not.toContain('**')
    expect(watchLead.textContent).not.toContain('`')

    const threadLead = leads[1]!
    expect(threadLead.querySelector('strong')?.textContent).toBe('Token 刷新')
    expect(threadLead.querySelector('code')?.textContent).toBe('src/auth.ts')
    expect(threadLead.textContent).not.toContain('**')
    expect(threadLead.textContent).not.toContain('`')

    const errLead = leads[2]!
    expect(errLead.textContent).toContain('502')
  })
})
