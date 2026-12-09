/** Stage 6B Wave 1C 前端零构建核心底座红绿单测。 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')
const webMod = async <T = Record<string, any>>(rel: string): Promise<T> =>
  import(pathToFileURL(join(ROOT, rel)).href) as Promise<T>

const { createStore, loadAllPrefs, loadPref, PREF_KEYS, savePref } = await webMod('web/store.js')
const { createConfirmButton, el, formatCost, formatDuration, formatTokens, keyedPatch, setRootCssVar } = await webMod('web/dom.js')
const { buildSplitRows, diffWords, parseUnifiedDiff } = await webMod('web/diff-parser.js')
const { buildCommandItems, createCmdkController, fuzzyScore, getAttentionTargets } = await webMod('web/cmdk.js')
const { detectLangFromPath, highlightCode } = await webMod('web/vendor/hljs.js')

class MockElement {
  tagName: string
  className = ''
  textContent = ''
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: MockElement[] = []
  parentElement: MockElement | null = null
  listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  disabled = false
  open = false
  type = ''
  ownerDocument: { activeElement: MockElement | null } | null = null
  style = {
    props: new Map<string, string>(),
    setProperty: (k: string, v: string) => { this.style.props.set(k, v) },
  }
  classList = {
    add: (cls: string) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      set.add(cls)
      this.className = [...set].join(' ')
    },
    remove: (cls: string) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      set.delete(cls)
      this.className = [...set].join(' ')
    },
    contains: (cls: string) => this.className.split(/\s+/).filter(Boolean).includes(cls),
  }

  constructor(tag: string, doc: { activeElement: MockElement | null } | null = null) {
    this.tagName = tag.toUpperCase()
    this.ownerDocument = doc
  }

  setAttribute(k: string, v: string) { this.attrs.set(k, v) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  dispatch(type: string, ev: Record<string, unknown> = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn({ target: this, currentTarget: this, ...ev })
  }
  append(...nodes: Array<MockElement | string>) {
    for (const n of nodes) {
      if (typeof n === 'string') {
        this.textContent += n
      } else {
        n.parentElement = this
        this.children.push(n)
      }
    }
  }
  insertBefore(node: MockElement, ref: MockElement | null) {
    if (node.parentElement) {
      const idx = node.parentElement.children.indexOf(node)
      if (idx >= 0) node.parentElement.children.splice(idx, 1)
    }
    node.parentElement = this
    if (!ref) {
      this.children.push(node)
      return node
    }
    const refIdx = this.children.indexOf(ref)
    if (refIdx < 0) this.children.push(node)
    else this.children.splice(refIdx, 0, node)
    return node
  }
  remove() {
    if (!this.parentElement) return
    const idx = this.parentElement.children.indexOf(this)
    if (idx >= 0) this.parentElement.children.splice(idx, 1)
    this.parentElement = null
  }
  contains(other: MockElement | null): boolean {
    if (!other) return false
    if (other === this) return true
    return this.children.some(c => c.contains(other))
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }
}

function installMockDom() {
  const doc = {
    activeElement: null as MockElement | null,
    documentElement: null as unknown as MockElement,
    createElement: (tag: string) => new MockElement(tag, doc),
    createTextNode: (text: string) => text,
  }
  doc.documentElement = new MockElement('html', doc)
  vi.stubGlobal('document', doc)
  return doc
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('web/store.js', () => {
  it('supports fine-grained topic subscriptions and unsubscribes cleanly', () => {
    const store = createStore({ count: 0, railOpen: true })
    const countEvents: number[] = []
    const railEvents: boolean[] = []
    const anyEvents: number[] = []

    const unsubCount = store.subscribe('count', (s: { count: number }) => countEvents.push(s.count))
    store.subscribe('railOpen', (s: { railOpen: boolean }) => railEvents.push(s.railOpen))
    store.subscribe('*', (s: { count: number }) => anyEvents.push(s.count))

    store.set({ count: 1 }, ['count'])
    expect(countEvents).toEqual([1])
    expect(railEvents).toEqual([])
    expect(anyEvents).toEqual([1])

    unsubCount()
    store.set((prev: { count: number }) => ({ count: prev.count + 1 }), ['count'])
    expect(countEvents).toEqual([1])
    expect(anyEvents).toEqual([1, 2])
  })

  it('safely reads and writes all 9 preference keys with localStorage', () => {
    const mem = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v) },
    })

    expect(Object.keys(PREF_KEYS)).toHaveLength(9)
    expect(savePref('railWidth', 440)).toBe(true)
    expect(savePref('dioramaCollapsed', true)).toBe(true)
    expect(savePref('composerDraft', 'fix bug')).toBe(true)
    expect(savePref('composerHistory', ['a', 'b'])).toBe(true)
    expect(savePref('activeWorkspaceId', 'ws-1')).toBe(true)
    expect(savePref('diffViewMode', 'split')).toBe(true)
    expect(savePref('notifEnabled', true)).toBe(true)
    expect(savePref('diffOpenByTask', { t1: true })).toBe(true)
    expect(savePref('commentDraftsByTask', { t1: [{ line: 3, text: 'nit' }] })).toBe(true)

    const all = loadAllPrefs()
    expect(all.railWidth).toBe(440)
    expect(all.dioramaCollapsed).toBe(true)
    expect(all.composerDraft).toBe('fix bug')
    expect(all.composerHistory).toEqual(['a', 'b'])
    expect(all.activeWorkspaceId).toBe('ws-1')
    expect(all.diffViewMode).toBe('split')
    expect(all.notifEnabled).toBe(true)
    expect(all.diffOpenByTask).toEqual({ t1: true })
    expect(loadPref('commentDraftsByTask')).toEqual({ t1: [{ line: 3, text: 'nit' }] })
  })

  it('does not throw when localStorage is unavailable or throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('quota') },
    })
    expect(loadPref('railWidth')).toBe(400)
    expect(savePref('railWidth', 500)).toBe(false)
  })
})

describe('web/dom.js', () => {
  it('strips inline style/cssText in el() and enforces whitelist in setRootCssVar()', () => {
    const doc = installMockDom()
    const btn = el('button', { className: 'btn', style: 'color:red', cssText: 'color:red', dataset: { id: '1' } }, 'Go')
    expect(btn.getAttribute('style')).toBeNull()
    expect(btn.dataset.id).toBe('1')

    setRootCssVar('--rail-w', '420px')
    setRootCssVar('--composer-h', '96px')
    expect(doc.documentElement.style.props.get('--rail-w')).toBe('420px')
    expect(doc.documentElement.style.props.get('--composer-h')).toBe('96px')
    expect(() => setRootCssVar('--bg-desk', '#000')).toThrow(/Disallowed/)
  })

  it('keyedPatch preserves existing DOM nodes, details.open, and focus', () => {
    const doc = installMockDom()
    const container = el('div', null)

    const createItem = (item: { id: string; label: string }) => {
      const d = el('details', { dataset: { id: item.id } }, el('summary', null, item.label))
      return d
    }
    const updateItem = (node: MockElement, item: { id: string; label: string }) => {
      node.children[0]!.textContent = item.label
    }

    keyedPatch(container, [{ id: 'a', label: 'A1' }, { id: 'b', label: 'B1' }], (x: { id: string }) => x.id, createItem, updateItem)
    const nodeA = container.children[0]!
    const nodeB = container.children[1]!
    nodeA.open = true
    nodeB.focus()
    expect(doc.activeElement).toBe(nodeB)

    keyedPatch(
      container,
      [{ id: 'b', label: 'B2' }, { id: 'c', label: 'C1' }, { id: 'a', label: 'A2' }],
      (x: { id: string }) => x.id,
      createItem,
      updateItem,
    )

    expect(container.children).toHaveLength(3)
    expect(container.children[0]).toBe(nodeB)
    expect(container.children[2]).toBe(nodeA)
    expect(nodeA.open).toBe(true)
    expect(nodeB.children[0]!.textContent).toBe('B2')
    expect(doc.activeElement).toBe(nodeB)
  })

  it('formats duration, tokens, cost and handles two-step confirm button', () => {
    installMockDom()
    vi.useFakeTimers()

    expect(formatDuration(450)).toBe('450ms')
    expect(formatDuration(2450)).toBe('2.5s')
    expect(formatDuration(65000)).toBe('1m 5s')
    expect(formatTokens(850)).toBe('850')
    expect(formatTokens(1500)).toBe('1.5k')
    expect(formatTokens(1250000)).toBe('1.25M')
    expect(formatCost(0)).toBe('$0.00')
    expect(formatCost(0.0042)).toBe('$0.0042')
    expect(formatCost(1.5)).toBe('$1.50')

    let confirmed = 0
    const btn = createConfirmButton({ label: '丢弃', confirmLabel: '确认丢弃？', onConfirm: () => { confirmed++ }, timeoutMs: 2000 })
    btn.dispatch('click')
    expect(btn.textContent).toBe('确认丢弃？')
    expect(confirmed).toBe(0)

    btn.dispatch('keydown', { key: 'Escape', stopPropagation: () => {} })
    expect(btn.textContent).toBe('丢弃')

    btn.dispatch('click')
    btn.dispatch('click')
    expect(confirmed).toBe(1)
    expect(btn.textContent).toBe('丢弃')

    btn.dispatch('click')
    vi.advanceTimersByTime(2100)
    expect(btn.textContent).toBe('丢弃')
  })
})

describe('web/diff-parser.js', () => {
  const samplePatch = [
    'diff --git a/src/foo.ts b/src/foo.ts',
    'index 111..222 100644',
    '--- a/src/foo.ts',
    '+++ b/src/foo.ts',
    '@@ -10,5 +10,6 @@ function demo() {',
    ' const a = 1',
    '-const b = 2',
    '-const c = 3',
    '+const b = 20',
    '+const c = 30',
    '+const d = 40',
    ' return a + b',
    '\\ No newline at end of file',
  ].join('\n')

  it('computes aligned dual line numbers including context lines', () => {
    const hunks = parseUnifiedDiff(samplePatch)
    expect(hunks).toHaveLength(1)
    const lines = hunks[0].lines
    expect(lines[0]).toEqual({ type: 'ctx', text: 'const a = 1', oldLine: 10, newLine: 10 })
    expect(lines[1]).toEqual({ type: 'del', text: 'const b = 2', oldLine: 11, newLine: null })
    expect(lines[2]).toEqual({ type: 'del', text: 'const c = 3', oldLine: 12, newLine: null })
    expect(lines[3]).toEqual({ type: 'add', text: 'const b = 20', oldLine: null, newLine: 11 })
    expect(lines[4]).toEqual({ type: 'add', text: 'const c = 30', oldLine: null, newLine: 12 })
    expect(lines[5]).toEqual({ type: 'add', text: 'const d = 40', oldLine: null, newLine: 13 })
    expect(lines[6]).toEqual({ type: 'ctx', text: 'return a + b', oldLine: 13, newLine: 14 })
  })

  it('builds paired split rows with null padding for uneven del/add blocks', () => {
    const hunks = parseUnifiedDiff(samplePatch)
    const rows = buildSplitRows(hunks)
    expect(rows).toHaveLength(5)
    expect(rows[0].left?.type).toBe('ctx')
    expect(rows[1].left?.text).toBe('const b = 2')
    expect(rows[1].right?.text).toBe('const b = 20')
    expect(rows[2].left?.text).toBe('const c = 3')
    expect(rows[2].right?.text).toBe('const c = 30')
    expect(rows[3].left).toBeNull()
    expect(rows[3].right?.text).toBe('const d = 40')
    expect(rows[4].left?.oldLine).toBe(13)
    expect(rows[4].right?.newLine).toBe(14)
  })

  it('does not truncate hunk when deleted/added lines start with --- or +++', () => {
    const patch = [
      'diff --git a/doc.sql b/doc.sql',
      '--- a/doc.sql',
      '+++ b/doc.sql',
      '@@ -1,3 +1,3 @@',
      ' SELECT 1;',
      '--- old comment',
      '+++ new line',
      ' SELECT 2;',
    ].join('\n')
    const hunks = parseUnifiedDiff(patch)
    expect(hunks).toHaveLength(1)
    expect(hunks[0].lines).toEqual([
      { type: 'ctx', text: 'SELECT 1;', oldLine: 1, newLine: 1 },
      { type: 'del', text: '-- old comment', oldLine: 2, newLine: null },
      { type: 'add', text: '++ new line', oldLine: null, newLine: 2 },
      { type: 'ctx', text: 'SELECT 2;', oldLine: 3, newLine: 3 },
    ])
  })

  it('computes word-level inline diffs and guards oversized lines', () => {
    const res = diffWords('const timeoutMs = 1000', 'const timeoutMs = 3000')
    expect(res.oldParts).toEqual([
      { text: 'const timeoutMs = ', changed: false },
      { text: '1000', changed: true },
    ])
    expect(res.newParts).toEqual([
      { text: 'const timeoutMs = ', changed: false },
      { text: '3000', changed: true },
    ])

    const huge = 'x'.repeat(600)
    const guarded = diffWords(huge, `${huge}y`)
    expect(guarded.oldParts).toEqual([{ text: huge, changed: true }])
    expect(guarded.newParts).toEqual([{ text: `${huge}y`, changed: true }])
  })
})

describe('web/cmdk.js', () => {
  const snapshot = {
    rulings: [{ id: 'r1', title: '允许 rm -rf tmp', status: 'pending', workspaceId: 'ws1' }],
    tasks: [
      { id: 't-done', title: '已完成任务', status: 'completed', updatedAt: '2026-12-09T08:00:00Z' },
      { id: 't-fail', title: '构建失败', status: 'failed', updatedAt: '2026-12-09T08:05:00Z' },
      { id: 't-run', title: '修复测试', status: 'running', harness: 'codex', updatedAt: '2026-12-09T08:10:00Z' },
    ],
    workItems: [{ id: 'wi-1', title: 'Stage 6B 前端', status: 'open' }],
    settings: { workspaces: [{ id: 'ws1', name: 'dsh-secretary', path: '/repo' }] },
    harnesses: [{ id: 'codex', available: true }],
  }

  it('ranks fuzzy matches and orders attention targets by urgency', () => {
    expect(fuzzyScore('xiufu', 'xiu fu ce shi')).toBeGreaterThan(0)
    expect(fuzzyScore('xyz', 'abc')).toBe(0)

    const targets = getAttentionTargets(snapshot)
    expect(targets.map((t: { id: string }) => t.id)).toEqual(['ruling:r1', 'task:t-fail', 'task:t-run', 'task:t-done'])
    expect(buildCommandItems(snapshot).some((i: { id: string }) => i.id === 'action:latest-diff')).toBe(true)
  })

  it('freezes item order while open and supports ArrowUp/ArrowDown/Enter/Escape', () => {
    const selected: string[] = []
    const ctrl = createCmdkController({ onSelect: (item: { id: string }) => selected.push(item.id) })

    ctrl.open(snapshot)
    const initialIds = ctrl.getState().items.map((i: { id: string }) => i.id)

    // Background SSE arrives while open: order must stay frozen!
    const mutated = {
      ...snapshot,
      rulings: [],
      tasks: [{ id: 't-new', title: '新插队高优任务', status: 'waiting_approval' }],
    }
    expect(ctrl.updateSnapshot(mutated)).toBe(false)
    expect(ctrl.getState().items.map((i: { id: string }) => i.id)).toEqual(initialIds)

    ctrl.handleKeyDown({ key: 'ArrowDown' })
    expect(ctrl.getState().activeIndex).toBe(1)
    ctrl.handleKeyDown({ key: 'ArrowUp' })
    expect(ctrl.getState().activeIndex).toBe(0)
    ctrl.handleKeyDown({ key: 'Enter' })
    expect(selected).toEqual(['ruling:r1'])
    expect(ctrl.getState().open).toBe(false)

    // After closing, updateSnapshot applies and new order takes effect on reopen
    expect(ctrl.updateSnapshot(mutated)).toBe(true)
    ctrl.open(mutated)
    expect(ctrl.getState().items[0].id).toBe('task:t-new')
    ctrl.handleKeyDown({ key: 'Escape' })
    expect(ctrl.getState().open).toBe(false)
  })
})

describe('web/vendor/hljs.js', () => {
  it('detects languages and highlights multiple languages using only allowed hljs-* classes', () => {
    expect(detectLangFromPath('src/server/app.ts')).toBe('ts')
    expect(detectLangFromPath('Makefile')).toBe('bash')

    const tsHtml = highlightCode('export const count = 42 // hi\nconst s = "ok"', 'src/a.ts')
    expect(tsHtml).toContain('<span class="hljs-keyword">export</span>')
    expect(tsHtml).toContain('<span class="hljs-number">42</span>')
    expect(tsHtml).toContain('<span class="hljs-comment">// hi</span>')
    expect(tsHtml).toContain('<span class="hljs-string">&quot;ok&quot;</span>')

    const pyHtml = highlightCode('def hello(x):\n  return "world" # note', 'py')
    expect(pyHtml).toContain('<span class="hljs-keyword">def</span>')
    expect(pyHtml).toContain('<span class="hljs-title">hello</span>')
    expect(pyHtml).toContain('<span class="hljs-comment"># note</span>')

    const jsonHtml = highlightCode('{"enabled": true, "port": 3000}', 'json')
    expect(jsonHtml).toContain('<span class="hljs-attr">&quot;enabled&quot;</span>')
    expect(jsonHtml).toContain('<span class="hljs-keyword">true</span>')
    expect(jsonHtml).toContain('<span class="hljs-number">3000</span>')

    const htmlOut = highlightCode('<div data-x="1"><!-- c --></div>', 'html')
    expect(htmlOut).toContain('<span class="hljs-title">div</span>')
    expect(htmlOut).toContain('<span class="hljs-attr">data-x</span>')
    expect(htmlOut).toContain('<span class="hljs-comment">&lt;!-- c --&gt;</span>')
  })

  it('escapes XSS payloads and emits zero inline styles', () => {
    const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script>'
    const out = highlightCode(payload, 'js')
    expect(out).not.toContain('<script>')
    expect(out).not.toContain('<img')
    expect(out).not.toContain('style=')
    expect(out).toContain('&lt;script&gt;')

    const classes = [...out.matchAll(/class="([^"]+)"/g)].map(m => m[1])
    const allowed = new Set(['hljs-keyword', 'hljs-string', 'hljs-number', 'hljs-title', 'hljs-comment', 'hljs-attr'])
    for (const c of classes) expect(allowed.has(c)).toBe(true)
  })

  it('avoids YAML ReDoS on long whitespace and avoids JS keywords in CSS', () => {
    const start = performance.now()
    const yamlOut = highlightCode(`${' '.repeat(30000)}!`, 'yaml')
    expect(performance.now() - start).toBeLessThan(100)
    expect(yamlOut).toContain('!')

    const cssOut = highlightCode('.box { color: var(--ink); }', 'css')
    expect(cssOut).toContain('<span class="hljs-attr">color</span>')
    expect(cssOut).not.toContain('<span class="hljs-keyword">var</span>')
  })
})

describe('Stage 6B Wave 1C static hygiene', () => {
  const limits: Record<string, number> = {
    'web/store.js': 220,
    'web/dom.js': 220,
    'web/diff-parser.js': 260,
    'web/cmdk.js': 240,
    'web/vendor/hljs.js': 300,
  }

  it('enforces non-empty line limits and forbids inline styles, alert/confirm, and transition: all', () => {
    for (const [rel, maxLines] of Object.entries(limits)) {
      const content = readFileSync(join(ROOT, rel), 'utf8')
      const nonEmpty = content.split('\n').filter(l => l.trim().length > 0).length
      expect(nonEmpty, `${rel} non-empty lines`).toBeLessThanOrEqual(maxLines)
      expect(content).not.toMatch(/\bwindow\.(alert|confirm)\b/)
      expect(content).not.toMatch(/transition\s*:\s*all\b/)
      expect(content).not.toMatch(/\.cssText\b/)
      expect(content).not.toMatch(/style\s*=/)
    }
  })
})
