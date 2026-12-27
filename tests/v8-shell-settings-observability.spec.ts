// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { consumeGovSection } from '../app/src/lib/gov-deep-link.ts'
import type { ThreadRecord } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...a: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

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
  return storage
}

async function mountComp(Comp: unknown, props: Record<string, unknown>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const renderWith = async (next: Record<string, unknown>) => { await React.act(async () => { root.render(React.createElement(Comp, next)) }) }
  await renderWith(props)
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, renderWith }
}

function makeThread(over: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: 'th-1', title: '测试工位', harness: 'pi', editMode: 'worktree', workDir: '/tmp/repo',
    status: 'idle', canSteer: true, createdAt: '2026-12-27T00:00:00Z', updatedAt: '2026-12-27T00:01:00Z',
    ...over,
  }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  installStorage()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  consumeGovSection()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('v9.0 Mist Precision Shell: Single Collapsible Sidebar, StatusBar, Settings & Observability', () => {
  it('1. AppRail renders 5 core slots (+ expand/new) and ThreadSidebar collapses in-place with status filter', async () => {
    const { AppRail } = await loadMod<{ AppRail: unknown }>('app/src/components/AppRail.tsx')
    const { ThreadSidebar } = await loadMod<{ ThreadSidebar: unknown }>('app/src/components/sidebar/ThreadSidebar.tsx')
    const onSelectWorkspace = vi.fn(), onSelectObservability = vi.fn(), onToggleFocus = vi.fn()
    const onOpenSettings = vi.fn(), onToggleTheme = vi.fn(), onExpand = vi.fn(), onNewThread = vi.fn()

    const rail = await mountComp(AppRail, {
      appPage: 'workspace', settingsOpen: false, focusDockOpen: false, focusBadgeCount: 120, activeAgentsCount: 2,
      theme: 'dark', onSelectWorkspace, onSelectObservability, onToggleFocus, onOpenSettings, onToggleTheme, onExpand, onNewThread,
    })
    expect(rail.host.querySelector('[data-testid="rail-workspace"]')?.getAttribute('aria-current')).toBe('page')
    expect(rail.host.querySelector('[data-testid="rail-observability"] .rail-live-dot')).toBeTruthy()
    expect(rail.host.querySelector('[data-testid="rail-focus"] .rail-badge')?.textContent).toBe('99+')
    for (const tid of ['rail-expand', 'rail-new', 'rail-observability', 'rail-focus', 'rail-settings', 'rail-theme']) {
      await React.act(async () => { (rail.host.querySelector(`[data-testid="${tid}"]`) as HTMLButtonElement).click() })
    }
    expect(onExpand).toHaveBeenCalledTimes(1); expect(onNewThread).toHaveBeenCalledTimes(1)
    expect(onSelectObservability).toHaveBeenCalledTimes(1); expect(onToggleFocus).toHaveBeenCalledTimes(1)
    expect(onOpenSettings).toHaveBeenCalledTimes(1); expect(onToggleTheme).toHaveBeenCalledTimes(1)

    const thRun = makeThread({ id: 'th-r', title: '运行工位', status: 'running' })
    const thIdle = makeThread({ id: 'th-i', title: '闲置工位', status: 'idle' })
    const sb = await mountComp(ThreadSidebar, {
      collapsed: false, activeId: 'secretary', appPage: 'workspace', dockOpen: false, dockTab: 'focus', theme: 'dark',
      conn: 'open', fleetLabel: '本机', fleetCount: 1, threads: [thRun, thIdle], workspaces: [],
      pendingRulingsCount: 0, focusBadgeCount: 0, attentionTasksCount: 0, activeSwarmsCount: 0, secretaryBusy: false,
      onOpenFleet: vi.fn(), onSelect: vi.fn(), onSelectObservability: vi.fn(), onToggleCollapse: vi.fn(),
      onOpenFocus: vi.fn(), onOpenNew: vi.fn(), onOpenRace: vi.fn(), onOpenSwarm: vi.fn(), onOpenImport: vi.fn(),
      onOpenGov: vi.fn(), onOpenCmdK: vi.fn(), onToggleTheme: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(),
    })
    expect(sb.host.querySelector('[data-testid="nav-observability"]')).toBeTruthy()
    expect(sb.host.querySelectorAll('.nav-row-title-text')).toHaveLength(2)
    const runFilter = [...sb.host.querySelectorAll('.sidebar-filter-pill')].find(b => b.textContent === '运行中') as HTMLButtonElement
    await React.act(async () => { runFilter.click() })
    expect([...sb.host.querySelectorAll('.nav-row-title-text')].map(n => n.textContent)).toEqual(['运行工位'])

    await sb.renderWith({
      collapsed: true, activeId: 'secretary', appPage: 'workspace', dockOpen: false, dockTab: 'focus', theme: 'dark',
      conn: 'open', fleetLabel: '本机', fleetCount: 1, threads: [thRun, thIdle], workspaces: [],
      pendingRulingsCount: 0, focusBadgeCount: 0, attentionTasksCount: 0, activeSwarmsCount: 0, secretaryBusy: false,
      onOpenFleet: vi.fn(), onSelect: vi.fn(), onSelectObservability: vi.fn(), onToggleCollapse: vi.fn(),
      onOpenFocus: vi.fn(), onOpenNew: vi.fn(), onOpenRace: vi.fn(), onOpenSwarm: vi.fn(), onOpenImport: vi.fn(),
      onOpenGov: vi.fn(), onOpenCmdK: vi.fn(), onToggleTheme: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(),
    })
    expect(sb.host.querySelector('aside.sidebar.is-collapsed .app-rail')).toBeTruthy()
    expect(sb.host.querySelector('[data-testid="nav-observability"]')).toBeNull()
  })

  it('2. GovernanceModal defaults to general, aligns header & content, removes duplicate X, and enforces tiered Esc', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ items: [], entries: [], attention: [], pools: [], states: {}, traces: [] }) })))
    const { GovernanceModal } = await loadMod<{ GovernanceModal: unknown }>('app/src/components/governance/GovernanceModal.tsx')
    const { isComposerCovered } = await loadMod<{ isComposerCovered: (d?: Document | null) => boolean }>('app/src/components/composer/useRulingDockGuard.ts')
    const onClose = vi.fn()
    const { host } = await mountComp(GovernanceModal, {
      initialTab: 'settings', advancedMode: true, focusBadgeCount: 3, settings: { workspaces: [] },
      providers: [], harnesses: [], workflows: [], onConsumeDraft: vi.fn(), onStartedWorkflow: vi.fn(),
      onClose, onRefresh: vi.fn(),
    })

    const shell = host.querySelector('[data-testid="gov-page-shell"]') as HTMLElement
    expect(shell).toBeTruthy()
    expect(host.querySelector('.modal-backdrop')).toBeNull()
    expect(isComposerCovered(document)).toBe(true)
    expect(host.querySelector('[data-testid="gov-nav-general"]')?.getAttribute('aria-current')).toBe('page')
    expect(host.querySelector('.gov-main-head button[aria-label="关闭"]')).toBeNull()
    expect([...host.querySelectorAll('.gov-nav-group-label')].map(n => n.textContent)).toEqual(['基础', '模型与工作区', '连接与安全'])

    const headInner = host.querySelector('.gov-main-head-inner') as HTMLElement
    const bodyInner = host.querySelector('.gov-main-inner') as HTMLElement
    expect(headInner.classList.contains('is-wide-content')).toBe(false)
    expect(bodyInner.classList.contains('is-wide-content')).toBe(false)
    await React.act(async () => { (host.querySelector('[data-testid="gov-nav-modules"]') as HTMLButtonElement).click() })
    expect(headInner.classList.contains('is-wide-content')).toBe(true)
    expect(bodyInner.classList.contains('is-wide-content')).toBe(true)

    const backBtn = host.querySelector('[data-testid="gov-back-btn"]') as HTMLButtonElement
    expect(backBtn.textContent).toContain('返回工作台')
    expect(backBtn.textContent).toContain('3')

    const subBackdrop = document.createElement('div')
    subBackdrop.className = 'modal-backdrop'
    document.body.appendChild(subBackdrop)
    cleanups.push(() => subBackdrop.remove())
    await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onClose).not.toHaveBeenCalled()

    subBackdrop.remove()
    await React.act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('3. ObservabilityPage & StatusBar show honest metrics, empty CTA, PixelStudio toggle, and telemetry jump', async () => {
    const { ObservabilityPage } = await loadMod<{ ObservabilityPage: unknown }>('app/src/components/observability/ObservabilityPage.tsx')
    const { StatusBar } = await loadMod<{ StatusBar: unknown }>('app/src/components/StatusBar.tsx')
    const { ComposerTelemetryBar } = await loadMod<{ ComposerTelemetryBar: unknown }>('app/src/components/composer/ComposerTelemetryBar.tsx')
    const onOpenThread = vi.fn(), onOpenObs = vi.fn(), onBack = vi.fn(), onSettings = vi.fn()

    const thPaid = makeThread({ id: 'th-paid', title: '付费工位', status: 'running', model: 'claude-4', tokens: { input: 2000, output: 500, cacheRead: 8000, total: 10_500, billable: 2500 }, costTotal: 0.12 })
    const thFree = makeThread({ id: 'th-free', title: '订阅工位', status: 'idle', tokens: { input: 1000, output: 500, total: 1500 } })

    const obs = await mountComp(ObservabilityPage, {
      theme: 'dark', threads: [thPaid, thFree], reviewedThreads: {}, tasks: [], rulings: [], secBusy: false,
      focusBadgeCount: 0, onOpenThread, onOpenTask: vi.fn(), onOpenFocus: vi.fn(), onBackToWorkspace: vi.fn(), onOpenSettings: vi.fn(),
    })

    expect(obs.host.querySelector('[data-testid="obs-mode-seg-list"]')?.getAttribute('aria-checked')).toBe('true')
    expect(obs.host.querySelector('[data-testid="obs-kpi-billable"]')?.textContent).toBe('4k')
    expect(obs.host.querySelector('[data-testid="obs-kpi-total"]')?.textContent).toBe('12k')
    expect(obs.host.querySelector('[data-testid="obs-kpi-cache"]')?.textContent).toBe('73%')
    expect(obs.host.querySelector('[data-testid="obs-kpi-cost"]')?.textContent).toBe('$0.1200')
    expect(obs.host.textContent).toContain('部分计价 (1/2 会话)')

    await React.act(async () => { (obs.host.querySelector('.obs-thread-link') as HTMLButtonElement).click() })
    expect(onOpenThread).toHaveBeenCalledWith('th-paid')

    await React.act(async () => { (obs.host.querySelector('[data-testid="obs-mode-seg-pixel"]') as HTMLButtonElement).click() })
    for (let i = 0; i < 30; i++) {
      await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
      if (obs.host.querySelector('canvas.studio-canvas')) break
    }
    expect(obs.host.querySelector('canvas.studio-canvas')).toBeTruthy()

    window.localStorage.removeItem('dsh.obs.mode')
    const emptyObs = await mountComp(ObservabilityPage, {
      theme: 'dark', threads: [], reviewedThreads: {}, tasks: [], rulings: [], secBusy: false,
      focusBadgeCount: 0, onOpenThread: vi.fn(), onOpenTask: vi.fn(), onOpenFocus: vi.fn(), onBackToWorkspace: onBack, onOpenSettings: vi.fn(),
    })
    await React.act(async () => { (emptyObs.host.querySelector('[data-testid="obs-empty-cta"]') as HTMLButtonElement).click() })
    expect(onBack).toHaveBeenCalledTimes(1)

    const sb = await mountComp(StatusBar, {
      threads: [thPaid], tasks: [], secBusy: false, conn: 'open', fleetLabel: '本机', fleetCount: 1,
      doctor: { tier: 'static', checkedAt: '2026-12-27T00:00:00Z', ok: false, checks: [{ id: 'providers/configured', label: '模型', status: 'warn', detail: '未配置 BYOK' }] },
      onOpenObservability: onOpenObs, onOpenFleet: vi.fn(), onOpenSettings: onSettings,
    })
    expect(sb.host.querySelector('[data-testid="statusbar-usage"]')?.textContent).toContain('2.5k')
    await React.act(async () => { (sb.host.querySelector('[data-testid="statusbar-usage"]') as HTMLButtonElement).click() })
    await React.act(async () => { (sb.host.querySelector('[data-testid="statusbar-doctor"]') as HTMLButtonElement).click() })
    expect(onOpenObs).toHaveBeenCalledTimes(1)
    expect(onSettings).toHaveBeenCalledWith('settings')

    const tel = await mountComp(ComposerTelemetryBar, { mode: 'thread', thread: thPaid, onOpenObservability: onOpenObs })
    await React.act(async () => { (tel.host.querySelector('[data-testid="composer-telemetry-bar"]') as HTMLButtonElement).click() })
    await React.act(async () => { (tel.host.querySelector('[data-testid="telemetry-open-observability"]') as HTMLButtonElement).click() })
    expect(onOpenObs).toHaveBeenCalledTimes(2)
  })

  it('4. App defaults to expanded 256px sidebar, single-source chrome, StatusBar & <1280px Space Concession', async () => {
    installStorage()
    const origW = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const origMM = window.matchMedia
    const origFetch = globalThis.fetch
    const origWs = globalThis.WebSocket
    const origEs = globalThis.EventSource
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    const origScrollTo = Element.prototype.scrollTo
    Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => 1100 })
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: false, media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia
    globalThis.requestAnimationFrame = () => 1
    globalThis.cancelAnimationFrame = () => {}
    Element.prototype.scrollTo = () => {}
    class FakeWs { close() {} }
    class FakeEs { addEventListener() {} close() {} }
    globalThis.WebSocket = FakeWs as unknown as typeof WebSocket
    globalThis.EventSource = FakeEs as unknown as typeof EventSource
    const jsonRes = (b: unknown) => Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(b) })
    globalThis.fetch = vi.fn().mockImplementation((u: string | URL) => {
      const s = String(u)
      if (s.includes('/api/mobile/auth-check')) return jsonRes({ ok: true, isLoopback: true, mobileEnabled: false, authenticated: true })
      if (s.includes('/api/mobile/relay/nodes')) return jsonRes({ nodes: [] })
      if (s.includes('/api/settings')) return jsonRes({ workspaces: [{ id: 'demo', repository: '/tmp/demo', baseBranch: 'main' }] })
      if (s.includes('/api/memory')) return jsonRes({ attention: [], dreamer: { running: false } })
      if (s.includes('/api/swarms')) return jsonRes({ swarms: [] })
      if (s.includes('/api/health')) return jsonRes({ ok: true, latestSeq: 1, chatInFlight: false })
      if (s.includes('/api/im-monitor/')) return jsonRes({ config: { enabled: false }, signals: [], unreadCount: 0 })
      return jsonRes({ items: [], proposals: [] })
    })
    cleanups.push(() => {
      if (origW) Object.defineProperty(window, 'innerWidth', origW)
      window.matchMedia = origMM; globalThis.fetch = origFetch; globalThis.WebSocket = origWs; globalThis.EventSource = origEs
      globalThis.requestAnimationFrame = origRaf; globalThis.cancelAnimationFrame = origCancelRaf; Element.prototype.scrollTo = origScrollTo
    })

    const { App } = await loadMod<{ App: unknown }>('app/src/App.tsx')
    const { host } = await mountComp(App, {})
    for (let i = 0; i < 20; i++) {
      await React.act(async () => { await new Promise(r => setTimeout(r, 15)) })
      if (host.querySelector('[data-testid="nav-focus"]')) break
    }
    const sidebar = host.querySelector('aside.sidebar')!
    const dock = host.querySelector('aside.right-dock')!
    expect(sidebar.classList.contains('is-collapsed')).toBe(false)
    expect(host.querySelector('.app-rail')).toBeNull()
    expect(dock.classList.contains('is-closed')).toBe(true)
    expect(host.querySelector('.desktop-canvas')).toBeTruthy()
    expect(host.querySelector('.statusbar')).toBeTruthy()
    expect(host.querySelector('.topbar-left button[aria-label*="左栏"]')).toBeNull()
    expect(host.querySelector('.topbar-right button[aria-label="切换待办面板"]')).toBeNull()

    await React.act(async () => { (host.querySelector('[data-testid="nav-focus"]') as HTMLButtonElement).click() })
    expect(dock.classList.contains('is-closed')).toBe(false)
    expect(sidebar.classList.contains('is-collapsed')).toBe(true)
    expect(host.querySelector('[data-testid="rail-expand"]')).toBeTruthy()

    await React.act(async () => { (host.querySelector('[data-testid="statusbar-usage"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="observability-page"]')).toBeTruthy()
    expect(host.querySelector('.workspace-body')?.classList.contains('is-hidden')).toBe(true)

    await React.act(async () => { (host.querySelector('[data-testid="rail-settings"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="gov-nav-general"]')?.getAttribute('aria-current')).toBe('page')
  })

  it('5. Enforces line caps, zero raw hex, zero inline style, and zero transition:all across v9.0 shell files', () => {
    const caps: Record<string, number> = {
      'app/src/components/AppRail.tsx': 300,
      'app/src/components/StatusBar.tsx': 300,
      'app/src/components/sidebar/ThreadSidebar.tsx': 240,
      'app/src/components/sidebar/thread-sidebar-model.ts': 300,
      'app/src/components/governance/GovernanceModal.tsx': 300,
      'app/src/components/observability/ObservabilityPage.tsx': 300,
      'app/src/components/timeline/EmptyStageCards.tsx': 165,
    }
    for (const [rel, cap] of Object.entries(caps)) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8')
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0)
      expect(nonEmpty.length, `${rel} lines`).toBeLessThanOrEqual(cap)
      expect(src, `${rel} inline style`).not.toMatch(/style\s*=|style=\{\{|cssText/)
      expect(src, `${rel} hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    }
    for (const rel of ['app/src/styles/layout.css', 'app/src/styles/governance.css', 'app/src/styles/observability.css']) {
      const stripped = readFileSync(join(process.cwd(), rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
      expect(stripped, `${rel} hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(stripped, `${rel} transition:all`).not.toMatch(/transition\s*:\s*all\b/i)
    }
  })
})
