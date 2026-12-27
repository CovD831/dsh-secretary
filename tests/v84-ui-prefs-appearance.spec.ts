// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_UI_PREFS,
  UI_PREFS_EVENT,
  UI_PREFS_KEY,
  applyUiPrefsToDom,
  getComposerPlaceholder,
  patchUiPrefs,
  readUiPrefs,
  resetUiPrefs,
  resolveComposerEnterDecision,
  resolveEffectiveTheme,
  writeUiPrefs,
} from '../app/src/lib/ui-prefs.ts'

type RGB = readonly [number, number, number]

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

function parseBlockTokens(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(`^${escaped}\\s*\\{([\\s\\S]*?)\\}`, 'm').exec(css)
  if (!m) throw new Error(`Missing CSS block for ${selector}`)
  const out: Record<string, string> = {}
  for (const kv of m[1]!.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;}]+)/gi)) {
    out[kv[1]!] = kv[2]!.trim()
  }
  return out
}

function parseHex(hex: string): RGB {
  const h = hex.replace('#', '').trim()
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

function compositeOver(rgba: string, bg: RGB): RGB {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/.exec(rgba)
  if (!m) throw new Error(`Invalid rgba: ${rgba}`)
  const a = m[4] === undefined ? 1 : Number(m[4])
  return [
    Math.round(Number(m[1]) * a + bg[0] * (1 - a)),
    Math.round(Number(m[2]) * a + bg[1] * (1 - a)),
    Math.round(Number(m[3]) * a + bg[2] * (1 - a)),
  ]
}

function luminance([r, g, b]: RGB): number {
  const lin = (v: number) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastRatio(a: RGB, b: RGB): number {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (l1 + 0.05) / (l2 + 0.05)
}

const cleanups: Array<() => void | Promise<void>> = []

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, root }
}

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

beforeEach(() => {
  const storage = createMemoryStorage()
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  for (const key of Object.keys(document.documentElement.dataset)) delete document.documentElement.dataset[key]
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.restoreAllMocks()
})

describe('v84 ui-prefs, controlled palettes/accents, composer & timeline prefs', () => {
  it('validates read/write/patch/reset persistence and dispatches dsh:ui-prefs events', () => {
    expect(readUiPrefs()).toEqual(DEFAULT_UI_PREFS)
    window.localStorage.setItem(UI_PREFS_KEY, '{broken json')
    expect(readUiPrefs()).toEqual(DEFAULT_UI_PREFS)
    window.localStorage.setItem(UI_PREFS_KEY, JSON.stringify({ palette: 'neon', accent: 'purple', expandToolsByDefault: true, chatWidth: 'wide' }))
    expect(readUiPrefs()).toEqual({ ...DEFAULT_UI_PREFS, expandToolsByDefault: true, chatWidth: 'wide' })

    const events: unknown[] = []
    const onEvt = (e: Event) => events.push((e as CustomEvent).detail)
    window.addEventListener(UI_PREFS_EVENT, onEvt)
    try {
      const updated = patchUiPrefs({ palette: 'atelier', accent: 'sage', density: 'compact' })
      expect(updated.palette).toBe('atelier')
      expect(updated.accent).toBe('sage')
      expect(updated.density).toBe('compact')
      expect(updated.expandToolsByDefault).toBe(true)
      expect(events).toHaveLength(1)

      const rewritten = writeUiPrefs({ ...updated, uiFontScale: 'lg', codeFontScale: 'sm' })
      expect(rewritten.uiFontScale).toBe('lg')
      expect(rewritten.codeFontScale).toBe('sm')
      expect(readUiPrefs()).toEqual(rewritten)

      const reset = resetUiPrefs()
      expect(reset).toEqual(DEFAULT_UI_PREFS)
      expect(events).toHaveLength(3)
    } finally {
      window.removeEventListener(UI_PREFS_EVENT, onEvt)
    }
  })

  it('resolves effective theme and projects/clears documentElement dataset attributes', () => {
    expect(resolveEffectiveTheme('dark', false)).toBe('dark')
    expect(resolveEffectiveTheme('light', true)).toBe('light')
    expect(resolveEffectiveTheme('system', true)).toBe('dark')
    expect(resolveEffectiveTheme('system', false)).toBe('light')

    applyUiPrefsToDom({
      ...DEFAULT_UI_PREFS,
      palette: 'terracotta',
      accent: 'brass',
      density: 'compact',
      chatWidth: 'wide',
      uiFontScale: 'lg',
      codeFontScale: 'sm',
    }, 'light')
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.palette).toBe('terracotta')
    expect(document.documentElement.dataset.accent).toBe('brass')
    expect(document.documentElement.dataset.density).toBe('compact')
    expect(document.documentElement.dataset.chatWidth).toBe('wide')
    expect(document.documentElement.dataset.uiSize).toBe('lg')
    expect(document.documentElement.dataset.codeSize).toBe('sm')

    applyUiPrefsToDom(DEFAULT_UI_PREFS, 'dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.palette).toBeUndefined()
    expect(document.documentElement.dataset.accent).toBeUndefined()
    expect(document.documentElement.dataset.density).toBe('comfortable')
    expect(document.documentElement.dataset.chatWidth).toBe('standard')
    expect(document.documentElement.dataset.uiSize).toBe('md')
    expect(document.documentElement.dataset.codeSize).toBe('md')
  })

  it('passes WCAG AA >= 4.5:1 across mist default + graphite/atelier/terracotta palettes and all 5 accents in light and dark modes', () => {
    const tokensCss = readFileSync(join(process.cwd(), 'app/src/styles/tokens.css'), 'utf8')
    const baseLight = parseBlockTokens(tokensCss, ':root')
    const baseDark = parseBlockTokens(tokensCss, '[data-theme="dark"]')

    for (const [mode, t] of [['light', baseLight], ['dark', baseDark]] as const) {
      const desk = parseHex(t['--bg-desk']!)
      const panel = parseHex(t['--bg-panel']!)
      const sheet = parseHex(t['--bg-sheet']!)
      const subtle = parseHex(t['--bg-subtle']!)
      const surfaces: ReadonlyArray<readonly [string, RGB]> = [
        ['desk', desk], ['panel', panel], ['sheet', sheet], ['subtle', subtle],
        ['wash@panel', compositeOver(t['--bg-wash']!, panel)],
        ['hover@panel', compositeOver(t['--bg-wash-hover']!, panel)],
        ['hover@subtle', compositeOver(t['--bg-wash-hover']!, subtle)],
      ]
      for (const inkKey of ['--ink', '--ink-secondary', '--ink-muted', '--hl-comment']) {
        const fg = parseHex(t[inkKey]!)
        for (const [sName, bg] of surfaces) {
          const ratio = contrastRatio(fg, bg)
          expect(ratio, `mist/${mode} ${inkKey}@${sName} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5)
        }
      }
      expect(contrastRatio(parseHex(t['--cta-ink']!), parseHex(t['--cta-bg']!)), `mist/${mode} CTA`).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(parseHex(t['--cta-ink']!), parseHex(t['--cta-hover']!)), `mist/${mode} CTA hover`).toBeGreaterThanOrEqual(4.5)
    }

    for (const palette of ['graphite', 'atelier', 'terracotta'] as const) {
      for (const [mode, base, sel] of [
        ['light', baseLight, `[data-palette="${palette}"]`],
        ['dark', baseDark, `[data-theme="dark"][data-palette="${palette}"]`],
      ] as const) {
        const t = { ...base, ...parseBlockTokens(tokensCss, sel) }
        const desk = parseHex(t['--bg-desk']!)
        const panel = parseHex(t['--bg-panel']!)
        const sheet = parseHex(t['--bg-sheet']!)
        const subtle = parseHex(t['--bg-subtle']!)
        const surfaces: ReadonlyArray<readonly [string, RGB]> = [
          ['desk', desk],
          ['panel', panel],
          ['sheet', sheet],
          ['subtle', subtle],
          ['wash@panel', compositeOver(t['--bg-wash']!, panel)],
          ['hover@panel', compositeOver(t['--bg-wash-hover']!, panel)],
          ['hover@subtle', compositeOver(t['--bg-wash-hover']!, subtle)],
        ]
        for (const inkKey of ['--ink', '--ink-secondary', '--ink-muted', '--hl-comment']) {
          const fg = parseHex(t[inkKey]!)
          for (const [sName, bg] of surfaces) {
            const ratio = contrastRatio(fg, bg)
            expect(ratio, `${palette}/${mode} ${inkKey}@${sName} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5)
          }
        }
        for (const [fgKey, washKey] of [['--sage', '--sage-wash'], ['--brass', '--brass-wash'], ['--rust', '--rust-wash'], ['--slate-blue', null]] as const) {
          const fg = parseHex(t[fgKey]!)
          const bgs: Array<readonly [string, RGB]> = [['desk', desk], ['panel', panel], ['subtle', subtle]]
          if (washKey) bgs.push([`${fgKey}-wash@panel`, compositeOver(t[washKey]!, panel)])
          for (const [sName, bg] of bgs) {
            const ratio = contrastRatio(fg, bg)
            expect(ratio, `${palette}/${mode} ${fgKey}@${sName} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5)
          }
        }
        expect(contrastRatio(parseHex(t['--cta-ink']!), parseHex(t['--cta-bg']!)), `${palette}/${mode} CTA`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(parseHex(t['--cta-ink']!), parseHex(t['--cta-hover']!)), `${palette}/${mode} CTA hover`).toBeGreaterThanOrEqual(4.5)
      }
    }

    for (const accent of ['ink', 'sage', 'slate', 'brass', 'rust'] as const) {
      for (const [mode, sel] of [
        ['light', `[data-accent="${accent}"]`],
        ['dark', `[data-theme="dark"][data-accent="${accent}"]`],
      ] as const) {
        const t = parseBlockTokens(tokensCss, sel)
        expect(contrastRatio(parseHex(t['--cta-ink']!), parseHex(t['--cta-bg']!)), `accent ${accent}/${mode} CTA`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(parseHex(t['--cta-ink']!), parseHex(t['--cta-hover']!)), `accent ${accent}/${mode} CTA hover`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('implements the full resolveComposerEnterDecision matrix and placeholder hints', () => {
    const base = { shiftKey: false, modKey: false, isMultiline: false, busy: false, canSteer: true }
    expect(resolveComposerEnterDecision({ ...base, shiftKey: true, sendKey: 'enter', busyFollowUp: 'steer' })).toBe('newline')
    expect(resolveComposerEnterDecision({ ...base, sendKey: 'enter', busyFollowUp: 'steer' })).toBe('auto')
    expect(resolveComposerEnterDecision({ ...base, busy: true, sendKey: 'enter', busyFollowUp: 'steer' })).toBe('steer')
    expect(resolveComposerEnterDecision({ ...base, busy: true, modKey: true, sendKey: 'enter', busyFollowUp: 'steer' })).toBe('queue')
    expect(resolveComposerEnterDecision({ ...base, busy: true, sendKey: 'enter', busyFollowUp: 'queue' })).toBe('queue')
    expect(resolveComposerEnterDecision({ ...base, busy: true, modKey: true, sendKey: 'enter', busyFollowUp: 'queue' })).toBe('steer')
    expect(resolveComposerEnterDecision({ ...base, busy: true, canSteer: false, sendKey: 'enter', busyFollowUp: 'steer' })).toBe('queue')

    expect(resolveComposerEnterDecision({ ...base, sendKey: 'mod-enter-multiline', busyFollowUp: 'steer' })).toBe('auto')
    expect(resolveComposerEnterDecision({ ...base, isMultiline: true, sendKey: 'mod-enter-multiline', busyFollowUp: 'steer' })).toBe('newline')
    expect(resolveComposerEnterDecision({ ...base, isMultiline: true, modKey: true, sendKey: 'mod-enter-multiline', busyFollowUp: 'steer' })).toBe('auto')
    expect(resolveComposerEnterDecision({ ...base, busy: true, isMultiline: true, modKey: true, sendKey: 'mod-enter-multiline', busyFollowUp: 'queue' })).toBe('queue')
    expect(resolveComposerEnterDecision({ ...base, busy: true, isMultiline: false, modKey: true, sendKey: 'mod-enter-multiline', busyFollowUp: 'steer' })).toBe('steer')

    expect(resolveComposerEnterDecision({ ...base, sendKey: 'mod-enter', busyFollowUp: 'steer' })).toBe('newline')
    expect(resolveComposerEnterDecision({ ...base, modKey: true, sendKey: 'mod-enter', busyFollowUp: 'steer' })).toBe('auto')
    expect(resolveComposerEnterDecision({ ...base, busy: true, modKey: true, sendKey: 'mod-enter', busyFollowUp: 'steer' })).toBe('steer')
    expect(resolveComposerEnterDecision({ ...base, busy: true, modKey: true, sendKey: 'mod-enter', busyFollowUp: 'queue' })).toBe('queue')
    expect(resolveComposerEnterDecision({ ...base, busy: true, canSteer: false, modKey: true, sendKey: 'mod-enter', busyFollowUp: 'steer' })).toBe('queue')

    expect(getComposerPlaceholder('thread', false, true, 'mod-enter', 'steer')).toContain('⌘Enter 发送')
    expect(getComposerPlaceholder('thread', true, true, 'enter', 'queue')).toContain('Enter 排到下轮')
    expect(getComposerPlaceholder('thread', true, false, 'mod-enter', 'steer')).toContain('排入下轮队列')
  })

  it('wires UiPrefs live into RichComposer telemetry/send keys and TurnCollapseGroup default expansion', async () => {
    const { RichComposer } = await loadMod<{ RichComposer: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RichComposer.tsx')
    const { TurnCollapseGroup } = await loadMod<{ TurnCollapseGroup: (p: Record<string, unknown>) => unknown }>('app/src/components/timeline/TurnCollapseGroup.tsx')
    const onSend = vi.fn(async () => undefined)

    function ComposerHarness() {
      const [draft, setDraft] = React.useState('hello')
      return React.createElement(RichComposer, {
        mode: 'thread', threadId: 'th-prefs', workspaceId: 'ws-1', harnessLabel: 'Pi', busy: true, canSteer: true,
        thread: { id: 'th-prefs', workspaceId: 'ws-1', title: 't', harness: 'pi', status: 'running', tokens: { input: 900, output: 300, total: 1200 } },
        queuedMessages: [], pendingRulings: [], draftValue: draft, onDraftChange: setDraft,
        onSend, onAbort: vi.fn(async () => undefined),
        onSlashAction: vi.fn(async () => false), onHashSwitch: vi.fn(async () => undefined), onResolveRuling: vi.fn(async () => undefined),
      })
    }

    const composer = await mountEl(React.createElement(ComposerHarness))
    const ta = composer.host.querySelector('textarea') as HTMLTextAreaElement
    expect(composer.host.querySelector('[data-testid="composer-telemetry-bar"]')).toBeTruthy()

    await React.act(async () => { patchUiPrefs({ showContextTelemetry: false, sendKey: 'mod-enter', busyFollowUp: 'queue' }) })
    expect(composer.host.querySelector('[data-testid="composer-telemetry-bar"]')).toBeNull()
    expect(ta.placeholder).toContain('⌘Enter')

    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    expect(onSend).not.toHaveBeenCalled()

    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })) })
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: 'hello', delivery: 'queue' }))

    const steps = [{ id: 's1', kind: 'reasoning', text: 'thinking step', streaming: false }]
    const group = await mountEl(React.createElement(TurnCollapseGroup, { items: steps }))
    const btn = group.host.querySelector('.turn-collapse-trigger') as HTMLButtonElement
    expect(btn.getAttribute('aria-expanded')).toBe('false')

    await React.act(async () => { patchUiPrefs({ expandToolsByDefault: true }) })
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    await React.act(async () => { patchUiPrefs({ expandToolsByDefault: false }) })
    expect(btn.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps scale/density/width tokens and App modal inert guard intact', () => {
    const tokensCss = readFileSync(join(process.cwd(), 'app/src/styles/tokens.css'), 'utf8')
    const timelineCss = readFileSync(join(process.cwd(), 'app/src/styles/timeline.css'), 'utf8')
    const appSrc = readFileSync(join(process.cwd(), 'app/src/App.tsx'), 'utf8')
    for (const sel of ['[data-ui-size="sm"]', '[data-ui-size="lg"]', '[data-code-size="sm"]', '[data-code-size="lg"]', '[data-density="compact"]', '[data-chat-width="wide"]']) {
      expect(tokensCss, sel).toContain(sel)
    }
    expect(timelineCss).toContain('var(--text-code')
    expect(appSrc).toContain('shellBgRef.current.inert = Boolean(govTab)')
    expect(appSrc).toContain("aria-hidden={govTab ? 'true' : undefined}")
  })
})
