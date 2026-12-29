// @vitest-environment jsdom
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FeedEntry, ProviderSummary, RulingItem, TaskRecord, ThreadRecord, WatchItem } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const cleanups: Array<() => void | Promise<void>> = []

function installStorage() {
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

function makeThread(over: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: 'th-1', title: '测试工位', harness: 'pi', editMode: 'worktree', workDir: '/tmp/repo',
    status: 'idle', canSteer: true, createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:01:00Z',
    ...over,
  }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  installStorage()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('v10.2 frontend alignment verification', () => {
  it('1. Removes deleted PixelStudio, MobileTabBar, and GitHubTracker targets cleanly', () => {
    const removed = [
      'app/src/components/studio',
      'app/src/styles/studio.css',
      'app/public/studio',
      'assets',
      'app/src/components/MobileTabBar.tsx',
      'app/src/components/dock/GitHubTrackerPanel.tsx',
      'src/runtime/github-tracker.ts',
      'src/server/github-routes.ts',
      'tests/v6-pixel-studio.spec.ts',
      'tests/v78-pixel-crew-studio.spec.ts',
      'tests/v4-p1-github.spec.ts',
    ]
    for (const rel of removed) expect(existsSync(join(process.cwd(), rel)), rel).toBe(false)
  })

  it('2. Slot 5 快答|深谋 only shows in secretary mode; Topbar PlanTopicStrip & SecretaryFeed source pill work', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ items: [] }) })))
    const { RichComposer } = await loadMod<{ RichComposer: unknown }>('app/src/components/composer/RichComposer.tsx')
    const { Topbar } = await loadMod<{ Topbar: unknown }>('app/src/components/Topbar.tsx')
    const { SecretaryFeed } = await loadMod<{ SecretaryFeed: unknown }>('app/src/components/timeline/SecretaryFeed.tsx')

    const onBrainChange = vi.fn()
    const compProps = {
      mode: 'secretary', secretaryMode: 'fast', onSecretaryModeChange: onBrainChange,
      harnessLabel: '总秘 (零写入)', busy: false, canSteer: false, queuedMessages: [], pendingRulings: [],
      draftValue: '', onDraftChange: vi.fn(), onSend: vi.fn(async () => undefined), onAbort: vi.fn(async () => undefined),
      onSlashAction: vi.fn(async () => false), onResolveRuling: vi.fn(async () => undefined),
    }
    const rc = await mountComp(RichComposer, compProps)
    expect(rc.host.querySelector('[data-testid="composer-brain-mode"]')).toBeTruthy()
    expect(rc.host.querySelector('[data-testid="composer-brain-fast"]')?.getAttribute('aria-pressed')).toBe('true')
    await React.act(async () => { (rc.host.querySelector('[data-testid="composer-brain-plan"]') as HTMLButtonElement).click() })
    expect(onBrainChange).toHaveBeenCalledWith('plan')

    await rc.renderWith({ ...compProps, mode: 'thread', threadId: 'th-1' })
    expect(rc.host.querySelector('[data-testid="composer-brain-mode"]')).toBeNull()

    const onDispatchPlan = vi.fn(), onExitPlan = vi.fn()
    const tb = await mountComp(Topbar, {
      toast: '', desktopView: 'chat', dockOpen: false, dockTab: 'focus', theme: 'dark',
      focusBadgeCount: 0, advancedMode: false, secretaryMode: 'plan', planTopic: '重构状态墙与治理',
      onToggleViewport: vi.fn(), onToggleSidebar: vi.fn(), onChangeDesktopView: vi.fn(), onToggleInspector: vi.fn(),
      onOpenSwarms: vi.fn(), onOpenRace: vi.fn(), onDispatchPlan, onExitPlan, onToggleTheme: vi.fn(),
      onOpenGov: vi.fn(), onBackToSecretary: vi.fn(), onToast: vi.fn(),
    })
    expect(tb.host.querySelector('[data-testid="topbar-plan-strip"]')?.textContent).toContain('重构状态墙与治理')
    await React.act(async () => { (tb.host.querySelector('[data-testid="plan-dispatch-btn"]') as HTMLButtonElement).click() })
    await React.act(async () => { (tb.host.querySelector('[data-testid="plan-exit-btn"]') as HTMLButtonElement).click() })
    expect(onDispatchPlan).toHaveBeenCalledTimes(1)
    expect(onExitPlan).toHaveBeenCalledTimes(1)

    const feed: FeedEntry[] = [
      { id: 's-agy', at: 't1', role: 'secretary', kind: 'message', text: '规划完成', meta: { brainMode: 'plan', sourceBrain: 'agy' } },
      { id: 's-flag', at: 't2', role: 'secretary', kind: 'message', text: '备用规划', meta: { brainMode: 'plan', sourceBrain: 'flagship' } },
    ]
    const sf = await mountComp(SecretaryFeed, {
      feed, tasks: [], threads: [], secretaryStreamText: '', secretaryTools: [],
    })
    const pills = [...sf.host.querySelectorAll('[data-testid="sec-brain-source"]')].map(el => el.textContent)
    expect(pills).toEqual(['深谋 · agy', '深谋 · 旗舰'])
  })

  it('3. projectToStatusWall 4-column classification, Alt+1..3 safety guards, and RulingDock suppress/cycle', async () => {
    const { projectToStatusWall } = await loadMod<{
      projectToStatusWall: (i: {
        threads: readonly ThreadRecord[]; reviewedThreads?: Readonly<Record<string, string>>
        tasks?: readonly TaskRecord[]; rulings: readonly RulingItem[]; watches?: readonly WatchItem[]; secBusy: boolean
      }) => { columns: Record<'needs_you' | 'running' | 'waiting_dormant' | 'completed', readonly { id: string }[]> }
    }>('app/src/components/observability/status-wall-model.ts')
    const { StatusWallBoard } = await loadMod<{ StatusWallBoard: unknown }>('app/src/components/observability/StatusWallBoard.tsx')
    const { RulingDock } = await loadMod<{ RulingDock: unknown }>('app/src/components/composer/RulingDock.tsx')

    const rHigh: RulingItem = {
      id: 'rl-high', kind: 'tool_approval', status: 'pending', taskId: 'th-need',
      toolName: 'bash', maxGrantScope: 'once', question: '允许删除旧文件?', createdAt: 't',
    }
    const proj = projectToStatusWall({
      threads: [
        makeThread({ id: 'th-need', status: 'waiting_approval', blockedPrereq: { kind: 'missing_key', message: '缺少 OpenAI Key' } }),
        makeThread({ id: 'th-run', status: 'running' }),
        makeThread({ id: 'th-rest', status: 'resting' }),
        makeThread({ id: 'th-done', status: 'idle', diffStat: { files: 1, additions: 5, deletions: 1 } }),
      ],
      rulings: [rHigh],
      watches: [{ id: 'w-wait', title: 'CI 追踪', status: 'active', updatedAt: 't' } as unknown as WatchItem],
      secBusy: false,
    })
    expect(proj.columns.needs_you.map(c => c.id)).toContain('th-need')
    expect(proj.columns.running.map(c => c.id)).toContain('th-run')
    expect(proj.columns.waiting_dormant.map(c => c.id)).toEqual(expect.arrayContaining(['th-rest', 'watch:w-wait']))
    expect(proj.columns.completed.map(c => c.id)).toContain('th-done')

    vi.useFakeTimers()
    const onResolve = vi.fn(async () => undefined), onToast = vi.fn(), onOpenThread = vi.fn()
    const wall = await mountComp(StatusWallBoard, {
      columns: proj.columns, onOpenThread, onOpenFocus: vi.fn(), onResolveRuling: onResolve, onToast,
    })

    // Immediately (< 600ms): bare key, IME 229, cooldown blocked
    await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', bubbles: true })) })
    expect(onResolve).not.toHaveBeenCalled()

    await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true })) })
    expect(onResolve).not.toHaveBeenCalled()
    expect(onToast).toHaveBeenCalled()

    // Focus input -> Alt+1 ignored even after cooldown
    await React.act(async () => { vi.advanceTimersByTime(650) })
    const inp = document.createElement('input')
    document.body.appendChild(inp)
    cleanups.push(() => inp.remove())
    inp.focus()
    await React.act(async () => { inp.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true })) })
    expect(onResolve).not.toHaveBeenCalled()

    // Blur input & test IME 229 guard -> ignored
    inp.blur()
    await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, keyCode: 229, bubbles: true })) })
    expect(onResolve).not.toHaveBeenCalled()

    // Valid Alt+1 after 600ms fires once; Alt+3 opens thread
    await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true })) })
    expect(onResolve).toHaveBeenCalledWith('rl-high', 'approve', false, 'once')
    await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', code: 'Digit3', altKey: true, bubbles: true })) })
    expect(onOpenThread).toHaveBeenCalledWith('th-need', undefined)

    // RulingDock suppressed + 1/N cycling
    const r2: RulingItem = { id: 'rl-2', kind: 'tool_approval', status: 'pending', question: '第2条', createdAt: 't' }
    const suppressedDock = await mountComp(RulingDock, {
      pendingRulings: [rHigh, r2], queuedMessages: [], suppressed: true, onResolveRuling: vi.fn(async () => undefined),
    })
    expect(suppressedDock.host.innerHTML).toBe('')

    const onSelectIndex = vi.fn()
    const dock = await mountComp(RulingDock, {
      pendingRulings: [rHigh, r2], queuedMessages: [], activeIndex: 0, onSelectIndex, onResolveRuling: vi.fn(async () => undefined),
    })
    await React.act(async () => { (dock.host.querySelector('[data-testid="ruling-dock-next"]') as HTMLButtonElement).click() })
    await React.act(async () => { (dock.host.querySelector('[data-testid="ruling-dock-prev"]') as HTMLButtonElement).click() })
    expect(onSelectIndex).toHaveBeenNthCalledWith(1, 1)
    expect(onSelectIndex).toHaveBeenNthCalledWith(2, 1)
    void wall
  })

  it('4. FocusRulingGroups & partitionAndFoldRulings handle 4 kinds + batch folding', async () => {
    const { partitionAndFoldRulings } = await loadMod<{
      partitionAndFoldRulings: (r: readonly RulingItem[]) => {
        prereqs: readonly RulingItem[]; asks: readonly RulingItem[]; proposals: readonly RulingItem[]
        toolEntries: readonly { kind: 'single' | 'batch' }[]
      }
    }>('app/src/lib/ruling-groups.ts')
    const { FocusRulingGroups } = await loadMod<{ FocusRulingGroups: unknown }>('app/src/components/dock/FocusRulingGroups.tsx')

    const rulings: RulingItem[] = [
      { id: 't1', kind: 'tool_approval', status: 'pending', taskId: 'th-1', toolName: 'bash', question: 'Run test 1', createdAt: 't1' },
      { id: 't2', kind: 'tool_approval', status: 'pending', taskId: 'th-1', toolName: 'bash', question: 'Run test 2', createdAt: 't2' },
      { id: 'p1', kind: 'blocked_prereq', status: 'pending', prereqKind: 'missing_key', question: '缺少 Key', createdAt: 't3' },
      { id: 'a1', kind: 'secretary_ask', status: 'pending', question: '方案选型?', options: [{ id: 'o1', label: 'A', consequence: '快' }, { id: 'o2', label: 'B', consequence: '稳' }], createdAt: 't4' },
      { id: 'm1', kind: 'proposal', status: 'pending', sourceTrust: 'external_untrusted', question: 'Muse 外部建议', createdAt: 't5' },
    ]
    const folded = partitionAndFoldRulings(rulings)
    expect(folded.prereqs).toHaveLength(1)
    expect(folded.asks).toHaveLength(1)
    expect(folded.proposals).toHaveLength(1)
    expect(folded.toolEntries[0]?.kind).toBe('batch')

    const onResolve = vi.fn(async () => undefined)
    const { host } = await mountComp(FocusRulingGroups, { rulings, onResolveRuling: onResolve, onToast: vi.fn() })
    expect(host.querySelector('[data-testid="focus-prereq-section"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="focus-proposal-section"]')?.textContent).toContain('外部不可信源 · 仅提案')
    expect(host.querySelector('[data-testid="ruling-batch-card"]')).toBeTruthy()

    const toggle = host.querySelector('[data-testid="ruling-batch-toggle"]') as HTMLButtonElement
    expect(toggle.textContent).toContain('展开单批')
    await React.act(async () => { toggle.click() })
    expect(toggle.textContent).toContain('收起单批')
    expect(host.querySelector('[data-testid="focus-tool-t1"]')).toBeTruthy()

    await React.act(async () => { (host.querySelector('[data-testid="ruling-batch-approve-all"]') as HTMLButtonElement).click() })
    expect(onResolve).toHaveBeenCalledTimes(2)
    expect(onResolve).toHaveBeenNthCalledWith(1, 't1', 'approve', false, 'once')
    expect(onResolve).toHaveBeenNthCalledWith(2, 't2', 'approve', false, 'once')
  })

  it('5. fetchAssetsSummary falls back cleanly on 404 and AssetPolicyControl scopes strictly to connector/model/mcp', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })))
    const { fetchAssetsSummary, readAssetPolicyDefaults, writeAssetPolicyDefault } = await loadMod<{
      fetchAssetsSummary: (f: Record<string, unknown>) => Promise<{ source: string; items: readonly { kind: string; policyScope?: string }[] }>
      readAssetPolicyDefaults: () => Record<string, string>
      writeAssetPolicyDefault: (s: string, t: string) => Record<string, string>
    }>('app/src/lib/api-assets.ts')
    const { AssetPolicyControl } = await loadMod<{ AssetPolicyControl: unknown }>('app/src/components/governance/AssetPolicyControl.tsx')

    const providers = [{
      id: 'openai', name: 'OpenAI', enabled: true, keyConfigured: true,
      models: [{ id: 'gpt-5', name: 'GPT-5' }], defaultModel: 'gpt-5',
    }] as unknown as ProviderSummary[]
    const summary = await fetchAssetsSummary({
      providers,
      connectors: [{ id: 'c1', name: 'SSH Box', kind: 'ssh', preset: 'custom', authKind: 'none', enabled: true, secretConfigured: true }],
      mcpServers: [{ name: 'ctx7', transport: 'stdio', exposure: 'external_only', enabled: true }],
    })
    expect(summary.source).toBe('fallback')
    expect(summary.items.filter(i => i.policyScope).map(i => i.policyScope)).toEqual(['model', 'connector', 'mcp'])

    writeAssetPolicyDefault('model', 'strict')
    writeAssetPolicyDefault('vault', 'readonly')
    expect(readAssetPolicyDefaults()).toEqual({ connector: 'standard', model: 'strict', mcp: 'standard' })

    const onChange = vi.fn()
    const { host } = await mountComp(AssetPolicyControl, { scope: 'connector', value: 'standard', onChange })
    const btn = host.querySelector('[data-testid="asset-policy-connector-strict"]') as HTMLButtonElement
    await React.act(async () => { btn.click() })
    expect(onChange).toHaveBeenCalledWith('strict')
  })

  it('6. Phase 4 StatusWall mediaJobs/museTasks projection & ArtifactsDeliveryTab @media:<id> citation work cleanly', async () => {
    const { projectToStatusWall } = await loadMod<{
      projectToStatusWall: (i: Record<string, unknown>) => {
        columns: Record<'needs_you' | 'running' | 'waiting_dormant' | 'completed', readonly { id: string; source: string }[]>
      }
    }>('app/src/components/observability/status-wall-model.ts')
    const { ArtifactsDeliveryTab } = await loadMod<{ ArtifactsDeliveryTab: unknown }>('app/src/components/observability/ArtifactsDeliveryTab.tsx')

    const proj = projectToStatusWall({
      threads: [], rulings: [], secBusy: false,
      mediaJobs: [
        { id: 'mj-need', kind: 'image', status: 'blocked_prereq', prompt: 'blocked poster', createdAt: 't1', updatedAt: 't1', notice: '超出预算' },
        { id: 'mj-run', kind: 'video', status: 'polling', prompt: 'ocean dolly', createdAt: 't2', updatedAt: 't2' },
        { id: 'mj-done', kind: 'audio', status: 'completed', prompt: 'voiceover', artifactIds: ['art-1'], createdAt: 't3', updatedAt: 't3' },
      ],
      museTasks: [
        { id: 'mt-wait', title: '每日研报', prompt: '查今日热点', status: 'queued', attempts: 0, createdAt: 't4', updatedAt: 't4' },
        { id: 'mt-done', title: '竞品追踪', prompt: '总结', status: 'acked', attempts: 1, ackStatus: 'completed', ackSummary: '已整理', createdAt: 't5', updatedAt: 't5' },
        { id: 'mt-fail', title: '巡检', prompt: '查', status: 'acked', attempts: 1, ackStatus: 'failed', ackError: '超时', createdAt: 't6', updatedAt: 't6' },
      ],
    })
    expect(proj.columns.needs_you.map(c => c.id)).toEqual(expect.arrayContaining(['media:mj-need', 'muse:mt-fail']))
    expect(proj.columns.running.map(c => c.id)).toContain('media:mj-run')
    expect(proj.columns.waiting_dormant.map(c => c.id)).toContain('muse:mt-wait')
    expect(proj.columns.completed.map(c => c.id)).toEqual(expect.arrayContaining(['media:mj-done', 'muse:mt-done']))

    const onInsertFileRef = vi.fn(), onBackToWorkspace = vi.fn()
    const { host } = await mountComp(ArtifactsDeliveryTab, {
      threads: [], tasks: [],
      mediaItems: [{ id: 'art-xyz', kind: 'image', title: '手绘海报', prompt: 'warm paper atelier', url: '/api/media/artifacts/art-xyz/content', provider: 'oai', model: 'gpt-image', costStatus: 'unmeasured', createdAt: '2026-12-30T00:00:00Z' }],
      mediaJobs: [{ id: 'mj-run', kind: 'video', status: 'polling', prompt: 'ocean dolly', createdAt: 't2', updatedAt: 't2' }],
      mediaLoading: false,
      onOpenThread: vi.fn(), onInsertFileRef, onBackToWorkspace,
    })
    expect(host.querySelector('[data-testid="media-jobs-list"]')?.textContent).toContain('轮询中')
    expect(host.querySelector('[data-testid="media-card-art-xyz"]')?.textContent).toContain('未计量按次保护')
    await React.act(async () => { (host.querySelector('[data-testid="media-cite-art-xyz"]') as HTMLButtonElement).click() })
    expect(onInsertFileRef).toHaveBeenCalledWith('media:art-xyz')
    expect(onBackToWorkspace).toHaveBeenCalledTimes(1)
  })

  it('7. Phase 5A DiffDockThreadPane renders persisted comments, toggle resolve, pills, rebase & 2-step rollback', async () => {
    const fetchMock = vi.fn(async (input: string) => {
      if (input.includes('/rollback')) return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, ref: 'refs/dsh-checkpoints/th-1/r1', head: 'abc', thread: makeThread() }) }
      return { ok: true, status: 200, text: async () => JSON.stringify(makeThread()) }
    })
    vi.stubGlobal('fetch', fetchMock)
    const { DiffDockThreadPane } = await loadMod<{ DiffDockThreadPane: unknown }>('app/src/components/dock/DiffDockThreadPane.tsx')
    const thread = makeThread({
      branch: 'dsh/th-1', reworkCount: 2, activeRebase: { baseBranch: 'main' },
      checkpoints: [{ ref: 'refs/dsh-checkpoints/th-1/r1', at: '2026-12-30T00:00:00Z', label: 'r1' }],
      comments: [
        { id: 'c-open', path: 'app.ts', line: 1, side: 'new', comment: '需要补空值判断', at: '2026-12-30T00:00:00Z', resolved: false },
        { id: 'c-done', path: 'app.ts', line: 2, side: 'new', comment: '已完成', at: '2026-12-30T00:00:00Z', resolved: true },
      ],
    })
    const diff = {
      forkPoint: 'abc', baseBranch: 'main', totalAdditions: 2, totalDeletions: 0,
      files: [{ path: 'app.ts', status: 'M', additions: 2, deletions: 0, truncated: false, patch: '@@ -1,1 +1,2 @@\n+const x = 1\n+const y = 2\n' }],
    }
    const preflight = { ok: true, canMerge: false, curBranch: 'dsh/th-1', baseBranch: 'main', mainDirty: false, ahead: 1, behind: 2, conflicts: ['app.ts'], blockers: ['存在 1 个冲突'] }
    const { host } = await mountComp(DiffDockThreadPane, {
      thread, threads: [thread], diff, preflight, loading: false, selectedPath: 'app.ts',
      onSelectPath: vi.fn(), onOpenThread: vi.fn(), onRefresh: vi.fn(async () => undefined),
      onBanner: vi.fn(), onThreadUpdated: vi.fn(), onToast: vi.fn(),
    })

    const pills = host.querySelector('[data-testid="thread-delivery-pills"]')?.textContent ?? ''
    expect(pills).toContain('已返工 2 次')
    expect(pills).toContain('待处理批注 1 条')
    expect(pills).toContain('变基解冲突中 (main)')
    expect(pills).toContain('落后 main 2 个提交')
    expect(pills).toContain('冲突 1 个文件')
    expect(host.textContent).toContain('需要补空值判断')

    const btns = [...host.querySelectorAll('button')]
    const resolveBtn = btns.find(b => b.textContent?.includes('已解决'))!
    await React.act(async () => { resolveBtn.click() })
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/api/threads/th-1/comments/c-open'))).toBe(true)

    const rebaseBtn = btns.find(b => b.textContent?.includes('变基并解冲突'))!
    await React.act(async () => { rebaseBtn.click() })
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/api/threads/th-1/rebase-resolve'))).toBe(true)

    const rollbackBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('回滚检查点'))!
    const beforeCalls = fetchMock.mock.calls.length
    await React.act(async () => { rollbackBtn.click() })
    expect(fetchMock.mock.calls.length).toBe(beforeCalls)
    expect(rollbackBtn.textContent).toContain('确认回滚 (r1)?')
    await React.act(async () => { rollbackBtn.click() })
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/api/threads/th-1/rollback'))).toBe(true)
  })

  it('8. Phase 5B MobileSourceSheet achieves delivery parity: pills, persisted comments/resolve, worktree comment rework, rebase & 2-step rollback', async () => {
    const fetchMock = vi.fn(async (input: string, _init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/threads/th-1/diff')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ forkPoint: 'abc', baseBranch: 'main', totalAdditions: 2, totalDeletions: 0, files: [{ path: 'app.ts', status: 'M', additions: 2, deletions: 0, truncated: false, patch: '@@ -1,1 +1,2 @@\n+const a = 1\n+const b = 2\n' }] }) }
      }
      if (url.includes('/git-status')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ isGit: true, branch: 'dsh/th-1', files: [{ path: 'app.ts', status: 'M', staged: false }] }) }
      }
      if (url.includes('/merge-preflight')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, canMerge: false, curBranch: 'dsh/th-1', baseBranch: 'main', mainDirty: false, ahead: 1, behind: 2, conflicts: ['app.ts'], blockers: ['存在 1 个冲突'] }) }
      }
      if (url.includes('/rollback')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, ref: 'refs/dsh-checkpoints/th-1/r1', head: 'abc', thread: makeThread() }) }
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(makeThread()) }
    })
    vi.stubGlobal('fetch', fetchMock)
    const { MobileSourceSheet } = await loadMod<{ MobileSourceSheet: unknown }>('app/src/components/mobile/MobileSourceSheet.tsx')
    const thread = makeThread({
      workspaceId: 'ws', branch: 'dsh/th-1', reworkCount: 2, activeRebase: { baseBranch: 'main' },
      checkpoints: [{ ref: 'refs/dsh-checkpoints/th-1/r1', at: '2026-12-30T00:00:00Z', label: 'r1' }],
      comments: [{ id: 'c-mob', path: 'app.ts', line: 1, side: 'new', comment: '移动端补空值校验', at: '2026-12-30T00:00:00Z', resolved: false }],
    })
    const { host } = await mountComp(MobileSourceSheet, {
      thread, inline: true, onClose: vi.fn(), onThreadUpdated: vi.fn(), onToast: vi.fn(),
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 30)) })

    const pills = host.querySelector('[data-testid="mobile-thread-delivery-pills"]')?.textContent ?? ''
    expect(pills).toContain('已返工 2 次')
    expect(pills).toContain('待处理批注 1 条')
    expect(pills).toContain('变基解冲突中 (main)')
    expect(pills).toContain('落后 main 2 个提交')
    expect(pills).toContain('冲突 1 个文件')
    expect(host.textContent).toContain('移动端补空值校验')

    const btns = [...host.querySelectorAll('button')]
    await React.act(async () => { btns.find(b => b.textContent?.includes('已解决'))!.click() })
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/api/threads/th-1/comments/c-mob') && (c[1] as { method?: string })?.method === 'PATCH')).toBe(true)

    const reworkInp = host.querySelector('input[placeholder*="发返工指令"]') as HTMLInputElement
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await React.act(async () => {
      setVal.call(reworkInp, '补齐边界单测')
      reworkInp.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await React.act(async () => { (host.querySelector('button[aria-label="发送返工指令"]') as HTMLButtonElement).click() })
    const postCommentCall = fetchMock.mock.calls.find(c => String(c[0]).endsWith('/api/threads/th-1/comments') && (c[1] as { method?: string })?.method === 'POST')
    expect(postCommentCall).toBeTruthy()
    expect(String((postCommentCall![1] as { body?: string }).body)).toContain('补齐边界单测')

    await React.act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent?.includes('变基并解冲突'))!.click() })
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/api/threads/th-1/rebase-resolve'))).toBe(true)

    const rbBtn = () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('回滚'))!
    const beforeCalls = fetchMock.mock.calls.length
    await React.act(async () => { rbBtn().click() })
    expect(fetchMock.mock.calls.length).toBe(beforeCalls)
    expect(rbBtn().textContent).toContain('确认回滚 (r1)?')
    await React.act(async () => { rbBtn().click() })
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/api/threads/th-1/rollback'))).toBe(true)
  })
})
