// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, HarnessProbe, ProviderSummary } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...a: unknown[]) => unknown
  useState: <T>(init: T) => [T, (next: T) => void]
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, items: [], pools: [], states: {}, traces: [] }), { status: 200 })))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  const unmount = async () => { await React.act(async () => { root.unmount() }); host.remove() }
  cleanups.push(unmount)
  return { host, unmount }
}

function findBtn(root: Element, text: string): HTMLButtonElement {
  const btn = [...root.querySelectorAll('button')].find(b => b.textContent?.includes(text))
  if (!btn) throw new Error(`Button not found: ${text}`)
  return btn
}

describe('v85 segmented control, compaction dirty state & governance modal focus craft', () => {
  it('SegmentedControl exposes radiogroup/radio ARIA state, roving tabindex, and arrow/Home/End navigation', async () => {
    const { SegmentedControl } = await loadMod<{ SegmentedControl: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/SegmentedControl.tsx',
    )
    const onChange = vi.fn()
    const options = [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
      { value: 'c', label: 'Gamma' },
    ]
    function Harness() {
      const [val, setVal] = React.useState('b')
      return React.createElement(SegmentedControl, {
        options,
        value: val,
        ariaLabel: '测试分段开关',
        testId: 'seg-demo',
        onChange: (next: string) => { onChange(next); setVal(next) },
      })
    }
    const { host } = await mountEl(React.createElement(Harness))
    const group = host.querySelector('[data-testid="seg-demo"]') as HTMLElement
    expect(group.getAttribute('role')).toBe('radiogroup')
    expect(group.getAttribute('aria-label')).toBe('测试分段开关')

    const btnA = host.querySelector('[data-testid="seg-demo-a"]') as HTMLButtonElement
    const btnB = host.querySelector('[data-testid="seg-demo-b"]') as HTMLButtonElement
    const btnC = host.querySelector('[data-testid="seg-demo-c"]') as HTMLButtonElement

    expect([btnA, btnB, btnC].map(b => b.getAttribute('role'))).toEqual(['radio', 'radio', 'radio'])
    expect([btnA, btnB, btnC].map(b => b.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false'])
    expect([btnA, btnB, btnC].map(b => b.tabIndex)).toEqual([-1, 0, -1])

    btnB.focus()
    await React.act(async () => {
      btnB.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(document.activeElement).toBe(btnC)
    expect(btnC.getAttribute('aria-checked')).toBe('true')
    expect(onChange).toHaveBeenLastCalledWith('c')

    await React.act(async () => {
      btnC.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(document.activeElement).toBe(btnA)
    expect(btnA.getAttribute('aria-checked')).toBe('true')
    expect(onChange).toHaveBeenLastCalledWith('a')

    await React.act(async () => {
      btnA.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
    expect(document.activeElement).toBe(btnC)
    expect(onChange).toHaveBeenLastCalledWith('c')

    await React.act(async () => {
      btnC.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    })
    expect(document.activeElement).toBe(btnA)
    expect(btnA.tabIndex).toBe(0)
    expect(btnC.tabIndex).toBe(-1)

    await React.act(async () => {
      btnA.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    })
    expect(document.activeElement).toBe(btnC)
    expect(onChange).toHaveBeenLastCalledWith('c')
  })

  it('SettingsCompactionPanel tracks dirty pill, discards edits, and saves segmented changes via Cmd+S / PATCH', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) as Record<string, unknown> : undefined
      calls.push({ url: String(input), method: init?.method ?? 'GET', body })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }))
    const { SettingsCompactionPanel } = await loadMod<{ SettingsCompactionPanel: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/SettingsCompactionPanel.tsx',
    )
    const providers: ProviderSummary[] = [
      { id: 'p1', name: 'P1', api: 'openai-completions', baseUrl: 'https://example.com/v1', keyConfigured: true, models: [{ id: 'gpt-5', name: 'GPT-5' }] },
    ]
    const harnesses: HarnessProbe[] = [{ id: 'pi', label: 'Pi', available: true, readiness: 'ready', authSource: 'byok' }]
    const settings: AppSettings = {
      workspaces: [],
      compaction: { enabled: true, reserveTokens: 16384, cacheWarming: 'off' },
      review: { deliveryMode: 'auto', advisorMode: 'off', customRules: 'Keep' },
    }
    const onMessage = vi.fn(), onRefresh = vi.fn()
    const { host } = await mountEl(React.createElement(SettingsCompactionPanel, { settings, providers, harnesses, onMessage, onRefresh }))

    expect(host.querySelector('[data-testid="compaction-dirty-pill"]')).toBeNull()
    expect(host.querySelectorAll('select')).toHaveLength(0)

    await React.act(async () => {
      ;(host.querySelector('[data-testid="compaction-cache-seg-streaming"]') as HTMLButtonElement).click()
    })
    expect(host.querySelector('[data-testid="compaction-dirty-pill"]')?.textContent).toContain('有未保存更改')
    expect((host.querySelector('[data-testid="compaction-cache-seg-streaming"]') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true')

    await React.act(async () => { findBtn(host, '放弃修改').click() })
    expect(host.querySelector('[data-testid="compaction-dirty-pill"]')).toBeNull()
    expect((host.querySelector('[data-testid="compaction-cache-seg-off"]') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true')
    expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(0)

    await React.act(async () => {
      ;(host.querySelector('[data-testid="compaction-cache-seg-idle"]') as HTMLButtonElement).click()
      ;(host.querySelector('[data-testid="review-delivery-seg-always"]') as HTMLButtonElement).click()
      ;(host.querySelector('[data-testid="review-advisor-seg-pre-delivery"]') as HTMLButtonElement).click()
    })
    expect(host.querySelector('[data-testid="compaction-dirty-pill"]')).toBeTruthy()

    const rootSection = host.querySelector('.gov-section') as HTMLElement
    await React.act(async () => {
      rootSection.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }))
    })
    const patch = calls.find(c => c.method === 'PATCH' && c.url.endsWith('/api/settings'))
    expect(patch?.body).toEqual({
      compaction: { enabled: true, reserveTokens: 16384, cacheWarming: 'idle' },
      review: { deliveryMode: 'always', advisorMode: 'pre-delivery', customRules: 'Keep' },
    })
    expect(host.querySelector('[data-testid="compaction-dirty-pill"]')).toBeNull()
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('GovernanceModal focuses search on / outside form controls, ignores / inside inputs, and restores opener focus on close', async () => {
    const { GovernanceModal } = await loadMod<{ GovernanceModal: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/GovernanceModal.tsx',
    )
    const opener = document.createElement('button')
    opener.textContent = 'Open Settings'
    document.body.appendChild(opener)
    opener.focus()
    cleanups.push(() => { opener.remove() })

    const onClose = vi.fn()
    const { host, unmount } = await mountEl(React.createElement(GovernanceModal, {
      initialTab: 'settings', advancedMode: false, settings: { workspaces: [] },
      providers: [], harnesses: [], workflows: [],
      onConsumeDraft: vi.fn(), onStartedWorkflow: vi.fn(), onClose, onRefresh: vi.fn(),
    }))

    const search = host.querySelector('[data-testid="gov-settings-search"]') as HTMLInputElement
    const navBtn = host.querySelector('[data-testid="gov-nav-interaction"]') as HTMLButtonElement
    navBtn.focus()
    await React.act(async () => {
      navBtn.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(search)

    const outsideInput = document.createElement('input')
    host.appendChild(outsideInput)
    outsideInput.focus()
    const evInInput = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true })
    await React.act(async () => { outsideInput.dispatchEvent(evInInput) })
    expect(evInInput.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(outsideInput)

    const outsideTa = document.createElement('textarea')
    host.appendChild(outsideTa)
    outsideTa.focus()
    const evInTa = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true })
    await React.act(async () => { outsideTa.dispatchEvent(evInTa) })
    expect(evInTa.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(outsideTa)

    const editableDiv = document.createElement('div')
    editableDiv.setAttribute('contenteditable', '')
    editableDiv.tabIndex = 0
    host.appendChild(editableDiv)
    editableDiv.focus()
    const evInCe = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true })
    await React.act(async () => { editableDiv.dispatchEvent(evInCe) })
    expect(evInCe.defaultPrevented).toBe(false)

    const preventedEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    preventedEsc.preventDefault()
    await React.act(async () => { navBtn.dispatchEvent(preventedEsc) })
    expect(onClose).not.toHaveBeenCalled()

    await unmount()
    expect(document.activeElement).toBe(opener)

    const deferOpener = document.createElement('button')
    document.body.appendChild(deferOpener)
    deferOpener.focus()
    cleanups.push(() => { deferOpener.remove() })
    const m2 = await mountEl(React.createElement(GovernanceModal, {
      initialTab: 'settings', advancedMode: false, settings: { workspaces: [] },
      providers: [], harnesses: [], workflows: [],
      onConsumeDraft: vi.fn(), onStartedWorkflow: vi.fn(), onClose: vi.fn(), onRefresh: vi.fn(),
    }))
    const origFocus = deferOpener.focus.bind(deferOpener)
    let focusCalls = 0
    deferOpener.focus = (opts?: FocusOptions) => { focusCalls += 1; if (focusCalls > 1) origFocus(opts) }
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    await m2.unmount()
    await new Promise(r => setTimeout(r, 15))
    expect(focusCalls).toBeGreaterThanOrEqual(2)
    expect(document.activeElement).toBe(deferOpener)
  })
})
