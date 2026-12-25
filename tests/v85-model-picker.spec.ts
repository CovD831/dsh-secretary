// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_UI_PREFS,
  MAX_RECENT_MODELS,
  isModelDisabled,
  modelPrefKey,
  patchUiPrefs,
  readUiPrefs,
  recordRecentModel,
  setProviderDisabledModels,
  toggleFavoriteModel,
} from '../app/src/lib/ui-prefs.ts'
import { buildModelPickerSections } from '../app/src/components/model-picker/model-picker-menu.ts'
import { consumeGovSection } from '../app/src/lib/gov-deep-link.ts'
import type { AppSettings, HarnessProbe, ProviderSummary, RoutingPoolSummary } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...a: unknown[]) => unknown
  useState: <T>(init: T) => [T, (next: T | ((prev: T) => T)) => void]
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

function createMemoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() { return data.size },
    clear() { data.clear() },
    getItem(k: string) { return data.get(k) ?? null },
    key(i: number) { return [...data.keys()][i] ?? null },
    removeItem(k: string) { data.delete(k) },
    setItem(k: string, v: string) { data.set(k, String(v)) },
  }
}

function setInputVal(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

const cleanups: Array<() => void | Promise<void>> = []

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host }
}

function findBtn(root: Element, text: string): HTMLButtonElement {
  const hit = [...root.querySelectorAll('button')].find(b => b.textContent?.includes(text))
  if (!hit) throw new Error(`Button not found: ${text}`)
  return hit
}

const manyModels = Array.from({ length: 8 }, (_, i) => ({ id: `m-${i + 1}`, name: `Model ${i + 1}` }))
const providers: ProviderSummary[] = [
  { id: 'p-big', name: 'BigAPI', api: 'openai-completions', baseUrl: 'https://big.example/v1', keyConfigured: true, models: manyModels },
  { id: 'p-alt', name: 'AltAPI', api: 'anthropic-messages', baseUrl: 'https://alt.example', keyConfigured: true, models: [{ id: 'claude-x', name: 'Claude X' }] },
]
const pools: RoutingPoolSummary[] = [
  { id: 'pool-a', name: 'Claude Pool', api: 'anthropic-messages', strategy: 'order', affinity: 'auto', members: [{ providerId: 'p-alt', enabled: true }], models: [{ id: 'claude-x', name: 'Claude X' }] },
]
const harnesses: HarnessProbe[] = [
  { id: 'pi', label: 'Pi', available: true, readiness: 'ready', authSource: 'byok' },
]

beforeEach(() => {
  const storage = createMemoryStorage()
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  consumeGovSection()
})

describe('v85 model picker curation, search, folding & routing role cards', () => {
  it('persists favorites, caps recents at 5, isolates provider disables, and preserves curation on appearance reset', () => {
    const k1 = modelPrefKey('p-big', 'm-1')
    expect(k1).toBe('p-big::m-1')

    expect(toggleFavoriteModel(k1).favoriteModels).toEqual([k1])
    expect(toggleFavoriteModel(k1).favoriteModels).toEqual([])
    toggleFavoriteModel(k1)

    expect(recordRecentModel('').recentModels).toEqual([])
    for (let i = 1; i <= 7; i++) recordRecentModel(modelPrefKey('p-big', `m-${i}`))
    const recents = readUiPrefs().recentModels
    expect(recents).toHaveLength(MAX_RECENT_MODELS)
    expect(recents[0]).toBe('p-big::m-7')
    recordRecentModel('p-big::m-4')
    expect(readUiPrefs().recentModels[0]).toBe('p-big::m-4')
    expect(readUiPrefs().recentModels).toHaveLength(MAX_RECENT_MODELS)

    setProviderDisabledModels('p-alt', ['claude-x'], new Set())
    setProviderDisabledModels('p-big', ['m-1', 'm-2', 'm-3'], new Set(['m-2']))
    const d = readUiPrefs().disabledModels
    expect(isModelDisabled(d, 'p-alt', 'claude-x')).toBe(true)
    expect(isModelDisabled(d, 'p-big', 'm-1')).toBe(true)
    expect(isModelDisabled(d, 'p-big', 'm-2')).toBe(false)
    expect(isModelDisabled(d, 'p-big', 'm-3')).toBe(true)

    patchUiPrefs({
      themeMode: DEFAULT_UI_PREFS.themeMode,
      palette: DEFAULT_UI_PREFS.palette,
      accent: DEFAULT_UI_PREFS.accent,
      uiFontScale: DEFAULT_UI_PREFS.uiFontScale,
      codeFontScale: DEFAULT_UI_PREFS.codeFontScale,
      density: DEFAULT_UI_PREFS.density,
      chatWidth: DEFAULT_UI_PREFS.chatWidth,
    })
    expect(readUiPrefs().favoriteModels).toEqual([k1])
    expect(readUiPrefs().disabledModels).toContain('p-alt::claude-x')
  })

  it('builds curated sections with pools, favorites, recents, folding, active orphan preservation, and custom search input', () => {
    const secs = buildModelPickerSections({
      providers,
      pools,
      nativeModels: ['native-1'],
      currentValue: 'p-big::m-2',
      emptyLabel: '自动回退',
      favoriteModels: ['p-big::m-1'],
      recentModels: ['p-big::m-1', 'p-big::m-3'],
      disabledModels: ['p-big::m-2', 'p-big::m-4'],
    })

    expect(secs.map(s => s.id)).toEqual(['default', 'favorites', 'recent', 'pools', 'native', 'prov-p-big', 'prov-p-alt'])
    expect(secs.find(s => s.id === 'favorites')?.items.map(i => i.value)).toEqual(['p-big::m-1'])
    expect(secs.find(s => s.id === 'recent')?.items.map(i => i.value)).toEqual(['p-big::m-3'])
    expect(secs.find(s => s.id === 'pools')?.items[0]?.subLabel).toContain('[池]')

    const bigSec = secs.find(s => s.id === 'prov-p-big')!
    expect(bigSec.items.some(i => i.value === 'p-big::m-2')).toBe(true)
    expect(bigSec.items.some(i => i.value === 'p-big::m-4')).toBe(false)
    expect(bigSec.hiddenCount).toBe(1)

    const orphan = buildModelPickerSections({ providers, currentValue: 'gone::old-model', emptyLabel: '默认' })
    expect(orphan.find(s => s.id === 'current')?.items[0]?.value).toBe('gone::old-model')

    const searched = buildModelPickerSections({ providers, pools, currentValue: '', query: 'my-custom-id', allowCustomInput: true })
    expect(searched[0]?.items[0]?.isCustom).toBe(true)
    expect(searched[0]?.items[0]?.label).toContain('my-custom-id')

    const unfolded = buildModelPickerSections({ providers, currentValue: '', query: 'm-8' })
    expect(unfolded[0]?.items.map(i => i.value)).toEqual(['p-big::m-8'])
  })

  it('mounts ModelPickerPopover and ProviderModelFilterPicker with live favorite/recent/filter sync', async () => {
    const { ModelPickerPopover } = await loadMod<{ ModelPickerPopover: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/model-picker/ModelPickerPopover.tsx',
    )
    const { ProviderModelFilterPicker } = await loadMod<{ ProviderModelFilterPicker: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/ProviderModelFilterPicker.tsx',
    )

    const onChange = vi.fn()
    const mp = await mountEl(React.createElement(ModelPickerPopover, {
      testId: 'mp-test',
      value: '',
      emptyLabel: '自动',
      providers,
      pools,
      onChange,
    }))

    await React.act(async () => { (mp.host.querySelector('[data-testid="mp-test"]') as HTMLButtonElement).click() })
    const moreBtn = findBtn(mp.host, '展开其余')
    await React.act(async () => { moreBtn.click() })
    expect(mp.host.querySelector('[data-testid="mp-opt-p-big::m-8"]')).toBeTruthy()

    const optRow = mp.host.querySelector('[data-testid="mp-opt-p-big::m-8"]')!.parentElement!
    const starBtn = optRow.querySelector('.mp-star-btn') as HTMLButtonElement
    await React.act(async () => { starBtn.click() })
    expect(readUiPrefs().favoriteModels).toContain('p-big::m-8')

    starBtn.focus()
    const escOnStar = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await React.act(async () => { starBtn.dispatchEvent(escOnStar) })
    expect(escOnStar.defaultPrevented).toBe(true)
    expect(mp.host.querySelector('.mp-popover')).toBeNull()

    await React.act(async () => { (mp.host.querySelector('[data-testid="mp-test"]') as HTMLButtonElement).click() })
    await React.act(async () => { setInputVal(mp.host.querySelector('.mp-search-input') as HTMLInputElement, 'm-8') })
    await React.act(async () => { document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(mp.host.querySelector('.mp-popover')).toBeNull()
    await React.act(async () => { (mp.host.querySelector('[data-testid="mp-test"]') as HTMLButtonElement).click() })
    expect((mp.host.querySelector('.mp-search-input') as HTMLInputElement).value).toBe('')
    await React.act(async () => { (mp.host.querySelector('[data-testid="mp-opt-p-big::m-8"]') as HTMLButtonElement).click() })
    expect(onChange).toHaveBeenCalledWith('p-big::m-8')
    expect(readUiPrefs().recentModels[0]).toBe('p-big::m-8')

    const flt = await mountEl(React.createElement(ProviderModelFilterPicker, { mode: 'live', providerId: 'p-big', models: manyModels }))
    const search = flt.host.querySelector('input[type="text"]') as HTMLInputElement
    await React.act(async () => { setInputVal(search, 'm-2') })
    const cb = flt.host.querySelector('input[type="checkbox"]') as HTMLInputElement
    await React.act(async () => { cb.click() })
    expect(isModelDisabled(readUiPrefs().disabledModels, 'p-big', 'm-2')).toBe(true)
  })

  it('mounts SettingsRoutingPanel with auto-save role cards, failure rollback, lazy fallback, and deep links', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
    let failNextPatch = false
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input), method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
      calls.push({ url, method, body })
      if (method === 'PATCH' && failNextPatch) {
        failNextPatch = false
        return new Response(JSON.stringify({ error: 'boom' }), { status: 500 })
      }
      if (url.includes('/api/routing')) return new Response(JSON.stringify({ proxyActive: false, pools, states: {}, traces: [] }), { status: 200 })
      if (url.includes('/presets')) return new Response(JSON.stringify([]), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    }))

    const { SettingsRoutingPanel } = await loadMod<{ SettingsRoutingPanel: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/SettingsRoutingPanel.tsx',
    )
    const settings: AppSettings = {
      approvalMode: 'smart-auto',
      briefingMode: 'receipt',
      workspaces: [],
      models: { codingWorker: { provider: 'p-alt', model: 'claude-x', thinkingLevel: 'medium' } },
    }
    const { host } = await mountEl(React.createElement(SettingsRoutingPanel, {
      settings, providers, harnesses, onMessage: vi.fn(), onRefresh: vi.fn(),
    }))

    expect(host.querySelector('[data-testid="routing-dirty-pill"]')).toBeNull()
    expect(host.querySelector('[data-testid="routing-discard"]')).toBeNull()
    expect(host.querySelector('[data-setting-id="routing-approval"]')).toBeNull()
    expect(host.querySelector('[data-testid="role-fallback-codingWorker"]')).toBeNull()
    expect(host.textContent).toContain('仅在右侧工坊与交付条展示回执')

    await React.act(async () => { (host.querySelector('[data-testid="role-add-fallback-codingWorker"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="role-fallback-codingWorker"]')).toBeTruthy()

    failNextPatch = true
    await React.act(async () => { (host.querySelector('[data-testid="role-thinking-codingWorker-xhigh"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="role-thinking-codingWorker-medium"]')?.getAttribute('aria-checked')).toBe('true')
    expect((host.querySelector('[data-testid="role-thinking-codingWorker-medium"]') as HTMLButtonElement).tabIndex).toBe(0)
    expect((host.querySelector('[data-testid="role-thinking-codingWorker-xhigh"]') as HTMLButtonElement).tabIndex).toBe(-1)

    await React.act(async () => { (host.querySelector('[data-testid="role-thinking-codingWorker-default"]') as HTMLButtonElement).click() })
    const patch = calls.filter(c => c.method === 'PATCH' && c.url.endsWith('/api/settings')).at(-1)
    expect('approvalMode' in (patch?.body ?? {})).toBe(false)
    expect('briefingMode' in (patch?.body ?? {})).toBe(false)
    expect('thinkingLevel' in (patch?.body?.models as Record<string, Record<string, unknown>>).codingWorker!).toBe(false)

    await React.act(async () => { findBtn(host, '前往「通用」设置').click() })
    expect(consumeGovSection()).toEqual({ section: 'general', highlightSettingId: 'interaction-briefing' })

    await React.act(async () => { (host.querySelector('[data-testid="routing-drill-harnesses"]') as HTMLButtonElement).click() })
    expect(consumeGovSection()).toEqual({ section: 'harnesses' })

    await React.act(async () => { (host.querySelector('[data-testid="routing-drill-compaction"]') as HTMLButtonElement).click() })
    expect(consumeGovSection()).toEqual({ section: 'compaction' })
  })
})
