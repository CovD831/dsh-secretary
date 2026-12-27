// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { consumeGovSection, requestGovSection } from '../app/src/lib/gov-deep-link.ts'
import { UI_PREFS_KEY } from '../app/src/lib/ui-prefs.ts'
import type { WorkflowRecipe } from '../app/src/types.ts'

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

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

function flushRaf() {
  return React.act(async () => {
    await new Promise(r => window.setTimeout(r, 20))
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  installStorageStub()
  for (const k of ['theme', 'palette', 'accent', 'density', 'chatWidth', 'uiSize', 'codeSize']) {
    delete document.documentElement.dataset[k]
  }
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('fetch', vi.fn((url: string | URL) => {
    const u = String(url)
    const payload = u.includes('/api/routing/status')
      ? { pools: [], states: {}, traces: [] }
      : { items: [], entries: [], attention: [] }
    return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(payload) })
  }))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('v84 settings IA, fuzzy/pinyin search, and appearance workbench', () => {
  it('renders 4-group sidebar and conditionally reveals recipes only when pending agent drafts exist or advancedMode is on', async () => {
    const { GovernanceModal } = await loadMod<{ GovernanceModal: unknown }>('app/src/components/governance/GovernanceModal.tsx')
    const draft: WorkflowRecipe = {
      id: 'draft-1', name: '自动审阅流', description: 'demo', enabled: false, draftedBy: 'agent', steps: [],
    }
    const { host, renderWith } = await mountComp(GovernanceModal, {
      initialTab: 'settings', advancedMode: false, settings: { workspaces: [] },
      providers: [], harnesses: [], workflows: [], onConsumeDraft: vi.fn(), onStartedWorkflow: vi.fn(),
      onClose: vi.fn(), onRefresh: vi.fn(),
    })

    const groups = [...host.querySelectorAll('.gov-nav-group-label')].map(n => n.textContent)
    expect(groups).toEqual(['基础', '模型与工作区', '连接与安全'])
    expect(host.querySelector('[data-testid="gov-nav-general"]')?.getAttribute('aria-current')).toBe('page')
    const search = host.querySelector('[data-testid="gov-settings-search"]') as HTMLInputElement
    expect(search.placeholder).toBe('搜索设置')
    expect(search.placeholder.length).toBeLessThanOrEqual(8)
    expect(host.querySelector('[data-testid="gov-nav-general"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-personalization"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-routing"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-workspaces"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-connectors"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-vault"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-permissions"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-memory"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-appearance"]')).toBeNull()
    expect(host.querySelector('[data-testid="gov-nav-interaction"]')).toBeNull()

    const advToggle = host.querySelector('[data-testid="gov-nav-advanced-toggle"]') as HTMLButtonElement
    expect(advToggle).toBeTruthy()
    expect(advToggle.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('[data-testid="gov-nav-harnesses"]')).toBeNull()
    expect(host.querySelector('[data-testid="gov-nav-compaction"]')).toBeNull()
    expect(host.querySelector('[data-testid="gov-nav-skills"]')).toBeNull()
    expect(host.querySelector('[data-testid="gov-nav-modules"]')).toBeNull()
    expect(host.querySelector('[data-testid="gov-nav-ops"]')).toBeNull()
    expect(host.querySelector('[data-testid="gov-nav-recipes"]')).toBeNull()
    expect(host.textContent).not.toContain('工作流配方')

    await React.act(async () => { advToggle.click() })
    expect(advToggle.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('[data-testid="gov-nav-harnesses"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-compaction"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-skills"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-modules"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-ops"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="gov-nav-recipes"]')).toBeNull()
    await React.act(async () => { advToggle.click() })
    expect(advToggle.getAttribute('aria-expanded')).toBe('false')

    await React.act(async () => {
      ;(host.querySelector('[data-testid="gov-nav-vault"]') as HTMLButtonElement).click()
    })
    expect(host.querySelector('[data-setting-id="vault-panel"]')).toBeTruthy()

    await React.act(async () => {
      ;(host.querySelector('[data-testid="gov-nav-permissions"]') as HTMLButtonElement).click()
    })
    expect(host.querySelector('[data-setting-id="permissions-default-policy"]')).toBeTruthy()
    expect(host.querySelector('[data-setting-id="permissions-surfaces"]')).toBeTruthy()
    expect(host.querySelector('[data-setting-id="permissions-reset"]')).toBeTruthy()

    await renderWith({
      initialTab: 'settings', advancedMode: false, settings: { workspaces: [] },
      providers: [], harnesses: [], workflows: [draft], onConsumeDraft: vi.fn(), onStartedWorkflow: vi.fn(),
      onClose: vi.fn(), onRefresh: vi.fn(),
    })
    const recBtn = host.querySelector('[data-testid="gov-nav-recipes"]')
    expect(recBtn?.textContent).toContain('工作流配方')
    expect(recBtn?.textContent).toContain('1')
  })

  it('supports Chinese/English/pinyin search without indexing secrets, and resets 2s highlight timer on re-select', async () => {
    const { resolveInitialSection, searchSettingsCatalog } = await loadMod<{
      resolveInitialSection: (tab: string, opts: Record<string, unknown>) => string
      searchSettingsCatalog: (q: string, opts?: { includeRecipes?: boolean }) => Array<{ id: string }>
    }>('app/src/lib/settings-catalog.ts')
    expect(searchSettingsCatalog('zt').some(h => h.id === 'appearance-theme')).toBe(true)
    expect(searchSettingsCatalog('ys').some(h => h.id === 'appearance-accent')).toBe(true)
    expect(searchSettingsCatalog('gw').some(h => h.id === 'review-advisor')).toBe(true)
    expect(searchSettingsCatalog('sksd').some(h => h.id === 'routing-thinking')).toBe(true)
    expect(searchSettingsCatalog('强调色')[0]?.id).toBe('appearance-accent')
    expect(searchSettingsCatalog('advisor').some(h => h.id === 'review-advisor')).toBe(true)
    expect(searchSettingsCatalog('aqcc').some(h => h.id === 'vault-panel')).toBe(true)
    expect(searchSettingsCatalog('安全存储')[0]?.id).toBe('vault-panel')
    expect(searchSettingsCatalog('一键重置')[0]?.id).toBe('permissions-reset')
    expect(searchSettingsCatalog('工作流配方', { includeRecipes: false })).toEqual([])
    expect(searchSettingsCatalog('工作流配方', { includeRecipes: true }).some(h => h.id === 'recipes-panel')).toBe(true)
    expect(searchSettingsCatalog('sk-secret-runtime-token')).toEqual([])

    requestGovSection('compaction', 'review-advisor')
    const deep = consumeGovSection()
    expect(deep).toEqual({ section: 'compaction', highlightSettingId: 'review-advisor' })
    expect(consumeGovSection()).toBeUndefined()
    expect(resolveInitialSection('settings', {})).toBe('general')
    expect(resolveInitialSection('settings', { explicit: 'appearance' })).toBe('general')
    expect(resolveInitialSection('settings', { explicit: 'interaction' })).toBe('general')
    expect(resolveInitialSection('modules', { subModules: 'skills' })).toBe('skills')
    expect(resolveInitialSection('settings', { subSettings: 'ops' })).toBe('ops')

    vi.useFakeTimers()
    const origRaf = window.requestAnimationFrame
    const origCancelRaf = window.cancelAnimationFrame
    window.requestAnimationFrame = (cb: FrameRequestCallback) => window.setTimeout(() => cb(0), 0)
    window.cancelAnimationFrame = (id: number) => window.clearTimeout(id)
    cleanups.push(() => { window.requestAnimationFrame = origRaf; window.cancelAnimationFrame = origCancelRaf })

    const { GovernanceModal } = await loadMod<{ GovernanceModal: unknown }>('app/src/components/governance/GovernanceModal.tsx')
    const { host } = await mountComp(GovernanceModal, {
      initialTab: 'settings', advancedMode: false, settings: { workspaces: [] },
      providers: [], harnesses: [], workflows: [], onConsumeDraft: vi.fn(), onStartedWorkflow: vi.fn(),
      onClose: vi.fn(), onRefresh: vi.fn(),
    })

    const search = host.querySelector('[data-testid="gov-settings-search"]') as HTMLInputElement
    await React.act(async () => { setInputValue(search, 'gw') })
    const hitBtn = [...host.querySelectorAll<HTMLButtonElement>('.gov-search-item')].find(b => b.textContent?.includes('独立顾问'))!
    expect(hitBtn).toBeTruthy()
    await React.act(async () => { hitBtn.click() })
    await React.act(async () => { vi.advanceTimersByTime(10) })

    const target = host.querySelector('[data-setting-id="review-advisor"]') as HTMLElement
    expect(target.classList.contains('is-search-hit')).toBe(true)

    await React.act(async () => { vi.advanceTimersByTime(1200) })
    expect(target.classList.contains('is-search-hit')).toBe(true)

    await React.act(async () => { setInputValue(search, 'gw') })
    const hitBtn2 = [...host.querySelectorAll<HTMLButtonElement>('.gov-search-item')].find(b => b.textContent?.includes('独立顾问'))!
    await React.act(async () => { hitBtn2.click() })
    await React.act(async () => { vi.advanceTimersByTime(10) })
    await React.act(async () => { vi.advanceTimersByTime(1200) })
    expect(target.classList.contains('is-search-hit')).toBe(true)

    await React.act(async () => { vi.advanceTimersByTime(900) })
    expect(target.classList.contains('is-search-hit')).toBe(false)
  })

  it('clears non-empty search on first Escape and closes modal on second Escape', async () => {
    const { GovernanceModal } = await loadMod<{ GovernanceModal: unknown }>('app/src/components/governance/GovernanceModal.tsx')
    const onClose = vi.fn()
    const { host } = await mountComp(GovernanceModal, {
      initialTab: 'settings', advancedMode: false, settings: { workspaces: [] },
      providers: [], harnesses: [], workflows: [], onConsumeDraft: vi.fn(), onStartedWorkflow: vi.fn(),
      onClose, onRefresh: vi.fn(),
    })

    const search = host.querySelector('[data-testid="gov-settings-search"]') as HTMLInputElement
    await React.act(async () => { setInputValue(search, 'zt') })
    expect(search.value).toBe('zt')

    await React.act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(search.value).toBe('')
    expect(onClose).not.toHaveBeenCalled()

    await React.act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('SettingsAppearancePanel persists dsh.ui.prefs.v1 and updates document dataset attributes immediately', async () => {
    const { SettingsAppearancePanel } = await loadMod<{ SettingsAppearancePanel: unknown }>('app/src/components/governance/SettingsAppearancePanel.tsx')
    const { host, renderWith } = await mountComp(SettingsAppearancePanel, {
      mode: 'appearance', settings: { workspaces: [] }, onMessage: vi.fn(), onRefresh: vi.fn(),
    })

    await React.act(async () => {
      ;(host.querySelector('[data-testid="pref-palette-terracotta"]') as HTMLButtonElement).click()
      ;(host.querySelector('[data-testid="pref-accent-sage"]') as HTMLButtonElement).click()
      ;(host.querySelector('[data-testid="pref-ui-size-lg"]') as HTMLButtonElement).click()
    })
    await flushRaf()

    expect(document.documentElement.dataset.palette).toBe('terracotta')
    expect(document.documentElement.dataset.accent).toBe('sage')
    expect(document.documentElement.dataset.uiSize).toBe('lg')
    const storedA = JSON.parse(window.localStorage.getItem(UI_PREFS_KEY) ?? '{}')
    expect(storedA).toMatchObject({ palette: 'terracotta', accent: 'sage', uiFontScale: 'lg' })

    await renderWith({ mode: 'interaction', settings: { workspaces: [] }, onMessage: vi.fn(), onRefresh: vi.fn() })
    await React.act(async () => {
      ;(host.querySelector('[data-testid="pref-send-key-mod-enter-multiline"]') as HTMLButtonElement).click()
      ;(host.querySelector('[data-testid="pref-followup-queue"]') as HTMLButtonElement).click()
    })
    const storedB = JSON.parse(window.localStorage.getItem(UI_PREFS_KEY) ?? '{}')
    expect(storedB).toMatchObject({ sendKey: 'mod-enter-multiline', busyFollowUp: 'queue' })
  })
})
