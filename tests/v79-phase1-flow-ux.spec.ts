// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  canShowRecipesTab, canShowSwarmSurface, canShowWorkflowSurface,
  hasActiveSwarms, hasActiveWorkflowRuns, listPendingAgentDraftWorkflows,
} from '../app/src/lib/calm-surface.ts'
import {
  hasLiveUnmergedDiff, isThreadPendingReview, pruneReviewedMap,
  readReviewedMap, threadReviewFingerprint, writeReviewedMap,
} from '../app/src/lib/thread-review-state.ts'
import type {
  DoctorReport, HarnessProbe, SwarmSummaryView, ThreadRecord, ThreadTimelineItem, WorkflowRecipe, WorkflowRunRecord,
} from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...a: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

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

async function mountComp(Comp: unknown, props: Record<string, unknown>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const renderWith = async (next: Record<string, unknown>) => {
    await React.act(async () => { root.render(React.createElement(Comp, next)) })
  }
  await renderWith(props)
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, renderWith }
}

function makeThread(over: Partial<ThreadRecord> & { id: string }): ThreadRecord {
  return {
    title: over.id,
    harness: 'pi',
    editMode: 'worktree',
    workDir: '/tmp/repo',
    status: 'idle',
    canSteer: true,
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T01:00:00Z',
    ...over,
  }
}

function jsonResp(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  installStorageStub()
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.scrollTo = vi.fn()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('v79 Phase 1 flow UX: calm auto-surface, doctor, rescue bar, and pending review', () => {
  it('evaluates calm-surface matrix and auto-surfaces GovernanceModal recipes tab on pending agent drafts', async () => {
    const activeSwarm = { id: 'sw-1', status: 'active' } as SwarmSummaryView
    const doneSwarm = { id: 'sw-2', status: 'completed' } as SwarmSummaryView
    const runActive = { id: 'r-1', status: 'running' } as WorkflowRunRecord
    const runGate = { id: 'r-2', status: 'waiting_gate' } as WorkflowRunRecord
    const runDone = { id: 'r-3', status: 'completed' } as WorkflowRunRecord
    const agentDraft: WorkflowRecipe = {
      id: 'draft-flow', name: '自动起草流', description: '先查后改', enabled: false, draftedBy: 'agent',
      steps: [{ kind: 'agent', id: 's1', label: '调研' }],
    }
    const bossDisabled: WorkflowRecipe = { ...agentDraft, id: 'boss-disabled', draftedBy: 'boss' }
    const enabledFlow: WorkflowRecipe = { ...agentDraft, id: 'ready-flow', enabled: true }

    expect(hasActiveSwarms([doneSwarm])).toBe(false)
    expect(hasActiveSwarms([doneSwarm, activeSwarm])).toBe(true)
    expect(hasActiveWorkflowRuns([runDone])).toBe(false)
    expect(hasActiveWorkflowRuns([runGate])).toBe(true)
    expect(canShowSwarmSurface(false, [doneSwarm])).toBe(false)
    expect(canShowSwarmSurface(false, [activeSwarm])).toBe(true)
    expect(canShowWorkflowSurface(false, [runDone])).toBe(false)
    expect(canShowWorkflowSurface(false, [runActive])).toBe(true)
    expect(listPendingAgentDraftWorkflows([agentDraft, bossDisabled, enabledFlow]).map(w => w.id)).toEqual(['draft-flow'])
    expect(canShowRecipesTab(false, 'settings', [bossDisabled, enabledFlow])).toBe(false)
    expect(canShowRecipesTab(false, 'settings', [agentDraft])).toBe(true)

    vi.stubGlobal('fetch', vi.fn(() => jsonResp({ items: [], entries: [], attention: [] })))
    const { GovernanceModal } = await loadMod<{ GovernanceModal: unknown }>('app/src/components/governance/GovernanceModal.tsx')
    const { host, renderWith } = await mountComp(GovernanceModal, {
      initialTab: 'settings',
      advancedMode: false,
      settings: { workspaces: [] },
      providers: [],
      harnesses: [],
      workflows: [bossDisabled],
      onConsumeDraft: vi.fn(),
      onStartedWorkflow: vi.fn(),
      onClose: vi.fn(),
      onRefresh: vi.fn(),
    })
    expect(host.textContent).not.toContain('工作流配方')

    await renderWith({
      initialTab: 'settings',
      advancedMode: false,
      settings: { workspaces: [] },
      providers: [],
      harnesses: [],
      workflows: [agentDraft],
      onConsumeDraft: vi.fn(),
      onStartedWorkflow: vi.fn(),
      onClose: vi.fn(),
      onRefresh: vi.fn(),
    })
    const opsTab = host.querySelector('[data-testid="gov-nav-ops"]') as HTMLButtonElement
    expect(opsTab).toBeTruthy()
    expect(opsTab.textContent).toContain('1')
    await React.act(async () => { opsTab.click() })
    expect((host.querySelector('[data-testid="gov-frozen-experiments"]') as HTMLDetailsElement).open).toBe(true)
    expect(host.textContent).toContain('自动起草流')
  })

  it('renders WorkflowDraftBanner for agent drafts, enables via POST /api/workflows/:id/enabled, and supports dismiss', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/api/workflows/auto-ship/enabled')) {
        return jsonResp({
          recipe: { id: 'auto-ship', name: '自动发布流', description: '先测后合', enabled: true, draftedBy: 'agent', steps: [] },
        })
      }
      return jsonResp({})
    })
    vi.stubGlobal('fetch', fetchMock)

    const { WorkflowDraftBanner } = await loadMod<{ WorkflowDraftBanner: unknown }>('app/src/components/timeline/WorkflowDraftBanner.tsx')
    const onEnabled = vi.fn()
    const onOpenRecipe = vi.fn()
    const onToast = vi.fn()
    const draft: WorkflowRecipe = {
      id: 'auto-ship',
      name: '自动发布流',
      description: '先测后合',
      enabled: false,
      draftedBy: 'agent',
      steps: [{ id: 'check', label: '跑单测' }, { id: 'ship', label: '合入主干' }],
    }
    const nonAgent: WorkflowRecipe = { ...draft, id: 'manual', draftedBy: 'boss' }

    const { host, renderWith } = await mountComp(WorkflowDraftBanner, {
      workflows: [nonAgent], onEnabled, onOpenRecipe, onToast,
    })
    expect(host.innerHTML).toBe('')

    await renderWith({ workflows: [nonAgent, draft], onEnabled, onOpenRecipe, onToast })
    expect(host.textContent).toContain('自动发布流')
    expect(host.textContent).toContain('/auto-ship')
    expect(host.textContent).toContain('跑单测 → 合入主干')

    const editBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('查看编辑')) as HTMLButtonElement
    await React.act(async () => { editBtn.click() })
    expect(onOpenRecipe).toHaveBeenCalledWith(draft)

    const enableBtn = host.querySelector('[data-testid="workflow-draft-enable-auto-ship"]') as HTMLButtonElement
    await React.act(async () => { enableBtn.click() })
    expect(fetchMock).toHaveBeenCalledWith('/api/workflows/auto-ship/enabled', expect.objectContaining({ method: 'POST' }))
    expect(onEnabled).toHaveBeenCalledWith(expect.objectContaining({ id: 'auto-ship', enabled: true }))
    expect(onToast).toHaveBeenCalled()

    const dismissBtn = host.querySelector('button[aria-label="收起工作流草稿 auto-ship"]') as HTMLButtonElement
    await React.act(async () => { dismissBtn.click() })
    expect(host.querySelector('[data-testid="workflow-draft-card-auto-ship"]')).toBeNull()
  })

  it('wires DoctorHealthStrip and SettingsDoctorCard to GET /api/doctor?tier=static|connect', async () => {
    const okDoc: DoctorReport = {
      ok: true, tier: 'static', checkedAt: '2026-12-20T12:00:00Z',
      summary: { ok: 2, warn: 0, fail: 0 },
      checks: [{ id: 'env/git', tier: 'static', status: 'ok', detail: 'git 2.45' }],
    }
    const warnDoc: DoctorReport = {
      ok: false, tier: 'static', checkedAt: '2026-12-20T12:00:00Z',
      summary: { ok: 1, warn: 1, fail: 1 },
      checks: [
        { id: 'env/git', tier: 'static', status: 'ok', detail: 'git 2.45' },
        { id: 'providers/configured', tier: 'static', status: 'warn', detail: '尚未配置 BYOK', fixHint: '打开设置添加 Provider' },
        { id: 'workspaces/repos', tier: 'static', status: 'fail', detail: '仓库目录不存在', fixHint: '核对绝对路径' },
      ],
    }
    const connectDoc: DoctorReport = {
      ok: true, tier: 'connect', checkedAt: '2026-12-20T12:01:00Z',
      summary: { ok: 3, warn: 0, fail: 0 },
      checks: [
        { id: 'daemon/health', tier: 'connect', status: 'ok', detail: '后台服务健康 (HTTP 200)', fixHint: '无需操作' },
      ],
    }

    const { DoctorHealthStrip } = await loadMod<{ DoctorHealthStrip: unknown }>('app/src/components/timeline/DoctorHealthStrip.tsx')
    const onOpenSettings = vi.fn()
    const onRecheck = vi.fn(async () => {})
    const stripMount = await mountComp(DoctorHealthStrip, { doctor: okDoc, onOpenSettings, onRecheck })
    expect(stripMount.host.innerHTML).toBe('')

    await stripMount.renderWith({ doctor: warnDoc, onOpenSettings, onRecheck })
    expect(stripMount.host.textContent).toContain('环境检查发现 2 项待处理')
    const cfgBtn = [...stripMount.host.querySelectorAll('button')].find(b => b.textContent?.includes('去配置')) as HTMLButtonElement
    await React.act(async () => { cfgBtn.click() })
    expect(onOpenSettings).toHaveBeenCalledTimes(1)

    const recheckBtn = [...stripMount.host.querySelectorAll('button')].find(b => b.textContent?.includes('重新体检')) as HTMLButtonElement
    await React.act(async () => { recheckBtn.click() })
    expect(onRecheck).toHaveBeenCalledWith('connect')

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('tier=connect')) return jsonResp(connectDoc)
      return jsonResp(warnDoc)
    })
    vi.stubGlobal('fetch', fetchMock)
    const { SettingsDoctorCard } = await loadMod<{ SettingsDoctorCard: unknown }>('app/src/components/governance/SettingsDoctorCard.tsx')
    const onMessage = vi.fn()
    const cardMount = await mountComp(SettingsDoctorCard, { onMessage })
    await React.act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalledWith('/api/doctor?tier=static', expect.anything())
    expect(cardMount.host.textContent).toContain('建议：核对绝对路径')

    const fullBtn = [...cardMount.host.querySelectorAll('button')].find(b => b.textContent?.includes('全面连通体检')) as HTMLButtonElement
    await React.act(async () => { fullBtn.click() })
    expect(fetchMock).toHaveBeenCalledWith('/api/doctor?tier=connect', expect.anything())
    expect(cardMount.host.textContent).toContain('后台服务健康 (HTTP 200)')
  })

  it('renders ThreadErrorRescueBar on error and supports testHarness, handoff, and retry', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      const s = String(url)
      if (s.includes('/api/harnesses/codex/test')) {
        return jsonResp({ ok: true, harness: 'codex', status: 'ok', protocol: 'codex-json', latencyMs: 142, authSource: 'native', summary: 'Codex 握手成功' })
      }
      if (s.includes('/api/threads/th-err/handoff')) {
        return jsonResp({ thread: makeThread({ id: 'th-err', harness: 'pi', status: 'idle' }) })
      }
      return jsonResp({})
    })
    vi.stubGlobal('fetch', fetchMock)

    const { ThreadErrorRescueBar } = await loadMod<{ ThreadErrorRescueBar: unknown }>('app/src/components/timeline/ThreadErrorRescueBar.tsx')
    const onRetry = vi.fn(async () => {})
    const onThreadUpdated = vi.fn()
    const onToast = vi.fn()
    const harnesses: HarnessProbe[] = [
      { id: 'pi', label: 'Pi', available: true, readiness: 'ready' },
      { id: 'codex', label: 'Codex', available: true, readiness: 'ready' },
      { id: 'claude', label: 'Claude', available: false, readiness: 'uninstalled' },
    ]
    const timeline: ThreadTimelineItem[] = [
      { id: 'u1', kind: 'user_message', createdAt: '2026-12-20T00:00:00Z', text: '修复构建', files: ['src/index.ts'] },
      { id: 'e1', kind: 'error', createdAt: '2026-12-20T00:01:00Z', message: 'Codex 子进程断开' },
    ]

    const { host, renderWith } = await mountComp(ThreadErrorRescueBar, {
      thread: makeThread({ id: 'th-err', harness: 'codex', status: 'idle', lastError: '' }),
      timeline: [timeline[0]!],
      harnesses,
      busy: false,
      onRetry,
      onThreadUpdated,
      onToast,
    })
    expect(host.innerHTML).toBe('')

    await renderWith({
      thread: makeThread({ id: 'th-err', harness: 'codex', status: 'error', lastError: 'Codex 子进程断开' }),
      timeline,
      harnesses,
      busy: false,
      onRetry,
      onThreadUpdated,
      onToast,
    })
    expect(host.querySelector('[data-testid="thread-error-rescue-bar"]')).not.toBeNull()

    const testBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('测通当前执行器')) as HTMLButtonElement
    await React.act(async () => { testBtn.click() })
    expect(fetchMock).toHaveBeenCalledWith('/api/harnesses/codex/test', expect.objectContaining({ method: 'POST' }))
    expect(host.textContent).toContain('Codex 握手成功')
    expect(host.textContent).toContain('142ms')

    const retryBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('重试上一轮')) as HTMLButtonElement
    await React.act(async () => { retryBtn.click() })
    expect(onRetry).toHaveBeenCalledWith('修复构建', ['src/index.ts'])

    const handoffBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('交接')) as HTMLButtonElement
    await React.act(async () => { handoffBtn.click() })
    expect(fetchMock).toHaveBeenCalledWith('/api/threads/th-err/handoff', expect.objectContaining({ method: 'POST' }))
    expect(onThreadUpdated).toHaveBeenCalledWith(expect.objectContaining({ id: 'th-err', harness: 'pi' }))
  })

  it('tracks pending review state, surfaces 待验收 in Sidebar & Studio, keeps non-chat pulse, and shows rework banner', async () => {
    const thReview = makeThread({
      id: 'th-rev',
      title: '完成表单校验',
      harness: 'codex',
      status: 'idle',
      updatedAt: '2026-12-20T01:00:00Z',
      diffStat: { files: 2, additions: 18, deletions: 4 },
    })
    const thIdle = makeThread({ id: 'th-old', title: '更早闲置', status: 'idle', updatedAt: '2026-12-20T05:00:00Z' })
    const thResting = makeThread({ id: 'th-rest', title: '休眠中', status: 'resting', updatedAt: '2026-12-20T06:00:00Z' })

    expect(hasLiveUnmergedDiff(thReview)).toBe(true)
    expect(isThreadPendingReview(thReview, {})).toBe(true)
    expect(isThreadPendingReview(thReview, {}, 'th-rev', 'changes')).toBe(false)
    const fp = threadReviewFingerprint(thReview)
    expect(isThreadPendingReview(thReview, { 'th-rev': fp })).toBe(false)
    const thReworked = { ...thReview, updatedAt: '2026-12-20T02:00:00Z', diffStat: { files: 2, additions: 22, deletions: 4 } }
    expect(isThreadPendingReview(thReworked, { 'th-rev': fp })).toBe(true)

    writeReviewedMap({ 'th-rev': fp, stale: 'x' })
    expect(pruneReviewedMap(readReviewedMap(), [thReview])).toEqual({ 'th-rev': fp })

    // StatusWall compatibility when reviewedThreads omitted vs passed
    const { projectToStatusWall } = await loadMod<{
      projectToStatusWall: (i: {
        threads: readonly ThreadRecord[]
        reviewedThreads?: Readonly<Record<string, string>>
        rulings: readonly never[]
        secBusy: boolean
      }) => { columns: Record<'needs_you' | 'running' | 'waiting_dormant' | 'completed', readonly { harness?: string; pendingReview?: boolean; tag: string }[]> }
    }>('app/src/components/observability/status-wall-model.ts')
    expect(projectToStatusWall({ threads: [thReview], rulings: [], secBusy: false }).columns.completed[0]?.harness).toBe('codex')
    expect(projectToStatusWall({ threads: [thReview], reviewedThreads: {}, rulings: [], secBusy: false }).columns.completed[0]).toMatchObject({ pendingReview: true, tag: '待验收' })

    const { ThreadSidebar } = await loadMod<{ ThreadSidebar: unknown }>('app/src/components/sidebar/ThreadSidebar.tsx')
    const sbMount = await mountComp(ThreadSidebar, {
      collapsed: false, activeId: 'secretary', dockOpen: false, dockTab: 'studio', theme: 'dark',
      advancedMode: false, conn: 'open', fleetLabel: '本机', fleetCount: 1,
      threads: [thIdle, thResting, thReview], reviewedThreads: {}, workspaces: [],
      pendingRulingsCount: 0, focusBadgeCount: 0, attentionTasksCount: 0, activeSwarmsCount: 0, secretaryBusy: false,
      onOpenFleet: vi.fn(), onSelect: vi.fn(), onOpenFocus: vi.fn(), onOpenNew: vi.fn(), onOpenRace: vi.fn(),
      onOpenSwarm: vi.fn(), onOpenImport: vi.fn(), onOpenGov: vi.fn(), onOpenCmdK: vi.fn(), onToggleTheme: vi.fn(),
      onArchive: vi.fn(), onDelete: vi.fn(),
    })
    const titles = [...sbMount.host.querySelectorAll('.nav-row-title-text')].map(n => n.textContent)
    expect(titles).toEqual(['完成表单校验', '休眠中', '更早闲置'])
    expect(sbMount.host.querySelector('.pulse-dot.is-review')).not.toBeNull()
    expect(sbMount.host.textContent).toContain('待验收')

    await sbMount.renderWith({
      collapsed: false, activeId: 'secretary', dockOpen: false, dockTab: 'studio', theme: 'dark',
      advancedMode: false, conn: 'open', fleetLabel: '本机', fleetCount: 1,
      threads: [thIdle, thResting, thReview], reviewedThreads: { 'th-rev': fp }, workspaces: [],
      pendingRulingsCount: 0, focusBadgeCount: 0, attentionTasksCount: 0, activeSwarmsCount: 0, secretaryBusy: false,
      onOpenFleet: vi.fn(), onSelect: vi.fn(), onOpenFocus: vi.fn(), onOpenNew: vi.fn(), onOpenRace: vi.fn(),
      onOpenSwarm: vi.fn(), onOpenImport: vi.fn(), onOpenGov: vi.fn(), onOpenCmdK: vi.fn(), onToggleTheme: vi.fn(),
      onArchive: vi.fn(), onDelete: vi.fn(),
    })
    expect(sbMount.host.querySelector('.pulse-dot.is-review')).toBeNull()
    expect(sbMount.host.textContent).not.toContain('待验收')

    // StatusWallBoard jumps directly to 'changes' when clicking pendingReview diff button
    const { StatusWallBoard } = await loadMod<{ StatusWallBoard: unknown }>('app/src/components/observability/StatusWallBoard.tsx')
    const onOpenThreadWall = vi.fn()
    const wallProj = projectToStatusWall({ threads: [thReview], reviewedThreads: {}, rulings: [], secBusy: false })
    const wallMount = await mountComp(StatusWallBoard, {
      columns: wallProj.columns,
      onOpenThread: onOpenThreadWall, onOpenFocus: vi.fn(),
    })
    expect(wallMount.host.textContent).toContain('待验收')
    const diffBtn = wallMount.host.querySelector('[data-testid="wall-diff-th-rev"]') as HTMLButtonElement
    await React.act(async () => { diffBtn.click() })
    expect(onOpenThreadWall).toHaveBeenCalledWith('th-rev', 'changes')

    // DesktopSessionStage keeps LiveActivityBar in changes view & DiffDockThreadPane shows rework banner
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/diff')) return jsonResp({ forkPoint: null, baseBranch: 'main', totalAdditions: 1, totalDeletions: 0, files: [{ path: 'a.ts', status: 'M', additions: 1, deletions: 0, patch: '@@ -1,1 +1,1 @@\n-old\n+new', truncated: false }] })
      if (String(url).includes('/merge-preflight')) return jsonResp({ ok: true, canMerge: true, curBranch: 'sec/x', baseBranch: 'main', mainDirty: false, ahead: 1, behind: 0, conflicts: [], blockers: [] })
      if (String(url).includes('/messages')) return jsonResp({ ok: true, appliedDelivery: 'auto' })
      return jsonResp({})
    })
    vi.stubGlobal('fetch', fetchMock)

    const { DesktopSessionStage } = await loadMod<{ DesktopSessionStage: unknown }>('app/src/components/DesktopSessionStage.tsx')
    const onOpenThreadStage = vi.fn()
    const stageMount = await mountComp(DesktopSessionStage, {
      desktopView: 'changes',
      activeThread: thReview,
      threads: [thReview],
      timeline: [],
      feed: [],
      tasks: [],
      secBusy: false,
      secStream: '',
      secTools: [],
      hasMore: false,
      rulings: [],
      workflows: [],
      connectors: [],
      draftValue: '',
      onDraftChange: vi.fn(),
      onLoadMore: vi.fn(),
      onSend: vi.fn(async () => {}),
      onAbort: vi.fn(async () => {}),
      onPromoteQueue: vi.fn(async () => {}),
      onRemoveQueue: vi.fn(async () => {}),
      onSlashAction: vi.fn(async () => false),
      onHashSwitch: vi.fn(async () => {}),
      onResolveRuling: vi.fn(async () => {}),
      onOpenTask: vi.fn(),
      onOpenThread: onOpenThreadStage,
      onOpenFocus: vi.fn(),
      onConnectPrompt: vi.fn(),
      onThreadUpdated: vi.fn(),
      onInsertFileRef: vi.fn(),
      livePulseItems: [{ key: 'thread:th-rev', kind: 'thread', targetId: 'th-rev', title: '完成表单校验', actionLabel: 'edit · a.ts', elapsedSec: 4, tone: 'running' }],
      onToast: vi.fn(),
    })
    await React.act(async () => { await Promise.resolve() })
    const pulseBtn = stageMount.host.querySelector('.live-activity-item') as HTMLButtonElement
    expect(pulseBtn).not.toBeNull()
    await React.act(async () => { pulseBtn.click() })
    expect(onOpenThreadStage).toHaveBeenCalledWith('th-rev', 'chat')

    // Submit an inline diff comment inside DiffDockThreadPane and verify rework banner -> jump to chat
    const { DiffDockThreadPane } = await loadMod<{ DiffDockThreadPane: unknown }>('app/src/components/dock/DiffDockThreadPane.tsx')
    const onOpenThreadPane = vi.fn()
    const paneMount = await mountComp(DiffDockThreadPane, {
      thread: thReview,
      threads: [thReview],
      diff: { forkPoint: null, baseBranch: 'main', totalAdditions: 1, totalDeletions: 0, files: [{ path: 'a.ts', status: 'M', additions: 1, deletions: 0, patch: '@@ -1,1 +1,1 @@\n-old\n+new', truncated: false }] },
      preflight: null,
      loading: false,
      selectedPath: 'a.ts',
      onSelectPath: vi.fn(),
      onOpenThread: onOpenThreadPane,
      onRefresh: vi.fn(async () => {}),
      onBanner: vi.fn(),
      onThreadUpdated: vi.fn(),
      onToast: vi.fn(),
    })
    const cmtBtn = paneMount.host.querySelector('.diff-cmt-btn') as HTMLButtonElement
    await React.act(async () => { cmtBtn.click() })
    const cmtInput = paneMount.host.querySelector('.diff-comment-row input, .diff-comment-row textarea') as HTMLInputElement | HTMLTextAreaElement
    expect(cmtInput).not.toBeNull()
    await React.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(cmtInput), 'value')?.set
      setter?.call(cmtInput, '请改用常量')
      cmtInput.dispatchEvent(new Event('input', { bubbles: true }))
      cmtInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const sendAllBtn = [...paneMount.host.querySelectorAll('.diff-comment-row button')].find(b => b.textContent?.includes('发回')) as HTMLButtonElement
    expect(sendAllBtn).toBeDefined()
    await React.act(async () => { sendAllBtn.click() })
    const reworkBar = paneMount.host.querySelector('[data-testid="rework-sent-bar"]')
    expect(reworkBar).not.toBeNull()
    const jumpChatBtn = [...reworkBar!.querySelectorAll('button')].find(b => b.textContent?.includes('查看返工对话')) as HTMLButtonElement
    await React.act(async () => { jumpChatBtn.click() })
    expect(onOpenThreadPane).toHaveBeenCalledWith('th-rev', 'chat')
  })

  it('persists seen review fingerprint via useThreadReviewState when viewing changes or diff dock, and re-arms on rework', async () => {
    const { useThreadReviewState } = await loadMod<{
      useThreadReviewState: (threads: ThreadRecord[], activeId: string, desktopView: 'chat' | 'changes' | 'files' | 'persist', dockOpen: boolean, dockTab: string) => Record<string, string>
    }>('app/src/hooks/useThreadReviewState.ts')

    let latestMap: Record<string, string> = {}
    function Probe(props: { threads: ThreadRecord[]; activeId: string; desktopView: 'chat' | 'changes' | 'files' | 'persist'; dockOpen: boolean; dockTab: string }) {
      latestMap = useThreadReviewState(props.threads, props.activeId, props.desktopView, props.dockOpen, props.dockTab)
      return React.createElement('span', null, Object.keys(latestMap).join(','))
    }

    const th = makeThread({
      id: 'th-hook',
      status: 'idle',
      updatedAt: '2026-12-20T01:00:00Z',
      diffStat: { files: 1, additions: 5, deletions: 1 },
    })

    const { renderWith } = await mountComp(Probe, {
      threads: [th], activeId: 'secretary', desktopView: 'chat', dockOpen: true, dockTab: 'studio',
    })
    expect(isThreadPendingReview(th, latestMap)).toBe(true)

    // Viewing changes marks fingerprint seen and persists to localStorage
    await renderWith({
      threads: [th], activeId: 'th-hook', desktopView: 'changes', dockOpen: false, dockTab: 'studio',
    })
    expect(isThreadPendingReview(th, latestMap)).toBe(false)
    expect(readReviewedMap()['th-hook']).toBe(threadReviewFingerprint(th))

    // Leaving changes keeps it seen; rework producing new diffStat re-arms pending review
    const reworked = { ...th, updatedAt: '2026-12-20T02:00:00Z', diffStat: { files: 2, additions: 9, deletions: 2 } }
    await renderWith({
      threads: [reworked], activeId: 'secretary', desktopView: 'chat', dockOpen: true, dockTab: 'studio',
    })
    expect(isThreadPendingReview(reworked, latestMap)).toBe(true)

    // Opening right Diff dock clears reworked pending review as well
    await renderWith({
      threads: [reworked], activeId: 'th-hook', desktopView: 'chat', dockOpen: true, dockTab: 'diff',
    })
    expect(isThreadPendingReview(reworked, latestMap)).toBe(false)
  })
})
