/** Stage 6B Wave 1D: 像素沙盘离屏缓存与 12fps 限频、多待裁决队列 `< 1/N >`、Markdown 代码块与安全高亮测试。 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')
const WEB_DIR = join(ROOT, 'web')

type Listener = (ev: Record<string, unknown>) => void

function makeFake2dCtx() {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    globalCompositeOperation: 'source-over',
    setTransform: vi.fn(),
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
  }
}

class FakeNode {
  tagName: string
  className = ''
  private _textContent = ''
  value = ''
  type = ''
  title = ''
  placeholder = ''
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeNode[] = []
  parentElement: FakeNode | null = null
  listeners = new Map<string, Listener[]>()
  hidden = false
  disabled = false
  clientWidth = 360
  clientHeight = 220
  width = 0
  height = 0
  selectionStart = 0
  selectionEnd = 0
  private _ctx2d = makeFake2dCtx()

  classList = {
    toggle: (cls: string, force?: boolean) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      const on = force === undefined ? !set.has(cls) : Boolean(force)
      if (on) set.add(cls)
      else set.delete(cls)
      this.className = [...set].join(' ')
      return on
    },
    remove: (cls: string) => { this.classList.toggle(cls, false) },
    add: (cls: string) => { this.classList.toggle(cls, true) },
  }

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  append(...nodes: Array<FakeNode | string>) {
    for (const n of nodes) {
      const child = typeof n === 'string' ? FakeNode.text(n) : n
      child.parentElement = this
      this.children.push(child)
    }
  }

  replaceChildren(...nodes: Array<FakeNode | string>) {
    this.children = []
    this.append(...nodes)
  }

  setAttribute(k: string, v: string) { this.attrs.set(k, v) }
  addEventListener(type: string, fn: Listener) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }

  removeEventListener(type: string, fn: Listener) {
    const arr = this.listeners.get(type)
    if (!arr) return
    this.listeners.set(type, arr.filter(x => x !== fn))
  }

  dispatch(type: string, extra: Record<string, unknown> = {}) {
    const ev = { type, target: this, currentTarget: this, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...extra }
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
    return ev
  }

  contains(node: FakeNode | null): boolean {
    if (!node) return false
    if (node === this) return true
    return this.children.some(c => c.contains(node))
  }

  focus() {}
  setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end }
  getContext() { return this._ctx2d }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight } }

  findAll(pred: (n: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = []
    const walk = (node: FakeNode) => {
      for (const ch of node.children) {
        if (pred(ch)) out.push(ch)
        walk(ch)
      }
    }
    walk(this)
    return out
  }

  get textContent(): string {
    if (this.tagName === '#TEXT') return this._textContent
    return this.children.length > 0 ? this.children.map(c => c.textContent).join('') : this._textContent
  }

  set textContent(v: string) {
    this._textContent = v
    if (this.tagName !== '#TEXT') this.children = []
  }

  findFirst(pred: (n: FakeNode) => boolean): FakeNode {
    const found = this.findAll(pred)[0]
    if (!found) throw new Error('Expected matching FakeNode')
    return found
  }

  collectText(): string {
    return this.textContent
  }

  static text(str: string): FakeNode {
    const n = new FakeNode('#TEXT')
    n.textContent = str
    return n
  }
}

function installFakeDom() {
  const prevDoc = (globalThis as { document?: unknown }).document
  const prevWin = (globalThis as { window?: unknown }).window
  const doc = {
    hidden: false,
    activeElement: null as FakeNode | null,
    documentElement: { dataset: { theme: '' } },
    listeners: new Map<string, Listener[]>(),
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (str: string) => FakeNode.text(str),
    addEventListener(type: string, fn: Listener) {
      const arr = this.listeners.get(type) ?? []
      arr.push(fn)
      this.listeners.set(type, arr)
    },
    removeEventListener(type: string, fn: Listener) {
      const arr = this.listeners.get(type)
      if (!arr) return
      this.listeners.set(type, arr.filter(x => x !== fn))
    },
  }
  ;(globalThis as { document: unknown }).document = doc
  ;(globalThis as { window: unknown }).window = { devicePixelRatio: 1 }
  return {
    doc,
    restore: () => {
      ;(globalThis as { document?: unknown }).document = prevDoc
      ;(globalThis as { window?: unknown }).window = prevWin
    },
  }
}

async function importWeb<T>(file: string): Promise<T> {
  return await import(pathToFileURL(join(WEB_DIR, file)).href) as T
}

describe('Stage 6B Wave 1D frontend widgets', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    vi.useRealTimers()
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('markdown.js: renders language header, copies code with 1.5s feedback, and escapes unsafe highlighter output', async () => {
    vi.useFakeTimers()
    const env = installFakeDom()
    cleanups.push(env.restore)

    const { renderMarkdown } = await importWeb<{
      renderMarkdown: (src: string, opts?: Record<string, unknown>) => FakeNode
    }>('markdown.js')

    const copied: string[] = []
    const root = renderMarkdown('```ts\nconst x = 1\n```\n\n```\nplain\n```', {
      copyText: async (txt: string) => { copied.push(txt) },
      highlighter: (_code: string, lang: string) => (
        lang === 'ts'
          ? '<span class="hljs-keyword" onclick="alert(1)">const</span> x = 1<script>alert(1)</script>'
          : 'plain'
      ),
    })

    const blocks = root.findAll(n => n.className.includes('md-code-block'))
    expect(blocks).toHaveLength(2)
    const b0 = blocks[0]!, b1 = blocks[1]!
    expect(b0.findFirst(n => n.className.includes('md-code-lang')).collectText()).toBe('ts')
    expect(b1.findFirst(n => n.className.includes('md-code-lang')).collectText()).toBe('text')

    // Unsafe <script> is never created as a DOM element; onclick is stripped from <span>
    expect(b0.findAll(n => n.tagName === 'SCRIPT')).toHaveLength(0)
    const spans = b0.findAll(n => n.tagName === 'SPAN' && n.className === 'hljs-keyword')
    expect(spans).toHaveLength(1)
    expect(spans[0]!.attrs.has('onclick')).toBe(false)
    expect(b0.findFirst(n => n.tagName === 'CODE').collectText()).toContain('<script>alert(1)</script>')

    const copyBtn = b0.findFirst(n => n.dataset.action === 'copy-code')
    expect(copyBtn.collectText()).toBe('复制')
    copyBtn.dispatch('click')
    await Promise.resolve()
    expect(copied).toEqual(['const x = 1'])
    expect(copyBtn.collectText()).toBe('已复制')
    expect(copyBtn.dataset.copied).toBe('1')

    vi.advanceTimersByTime(1500)
    expect(copyBtn.collectText()).toBe('复制')
    expect(copyBtn.dataset.copied).toBeUndefined()

    // Backwards-compatible single-argument call
    const plainRoot = renderMarkdown('```js\nlet a = "<img src=x>"\n```')
    expect(plainRoot.findAll(n => n.tagName === 'IMG')).toHaveLength(0)
    expect(plainRoot.findFirst(n => n.tagName === 'CODE').collectText()).toContain('<img src=x>')
  })

  it('ruling-strip.js: supports < 1/N > pagination, preserves notes, shows context & onOpenTask, and approves on Cmd+Enter', async () => {
    const env = installFakeDom()
    cleanups.push(env.restore)

    const { renderRulingStrip } = await importWeb<{
      renderRulingStrip: (c: FakeNode, s: Record<string, unknown>, a: Record<string, unknown>, o?: Record<string, unknown>) => void
    }>('ruling-strip.js')

    const container = new FakeNode('div')
    const resolved: Array<{ id: string; payload: Record<string, unknown> }> = []
    const openedTasks: string[] = []
    const state = {
      rulings: [
        {
          id: 'r-1', status: 'pending', kind: 'tool_approval', taskId: 'tk-101',
          workspaceId: 'ws-main', toolName: 'bash', inputSummary: 'rm -rf ./dist && pnpm build',
          reason: '包含删除目录命令', question: '允许执行清理并构建？', rawScore: 0.72,
        },
        {
          id: 'r-2', status: 'pending', kind: 'tool_approval', taskId: 'tk-102',
          workspaceId: 'ws-docs', toolName: 'write_file', inputSummary: 'README.md',
          reason: '修改根目录文档', question: '允许写入 README.md？',
        },
      ],
    }
    const actions = {
      resolveRuling: async (id: string, payload: Record<string, unknown>) => {
        resolved.push({ id, payload })
        const item = state.rulings.find(r => r.id === id)
        if (item) item.status = 'approved'
      },
    }
    const opts = { onOpenTask: (taskId: string) => { openedTasks.push(taskId) } }

    // Cold-start regression: empty render first must not block Cmd+Enter binding when a ruling arrives later
    renderRulingStrip(container, { rulings: [] }, actions, opts)
    expect(container.hidden).toBe(true)

    renderRulingStrip(container, state, actions, opts)
    expect(container.hidden).toBe(false)
    expect(container.findFirst(n => n.className.includes('ruling-pager-count')).collectText()).toBe('1/2')
    // Context preview visible by default without expanding note
    expect(container.findFirst(n => n.className.includes('ruling-input')).collectText()).toBe('rm -rf ./dist && pnpm build')
    expect(container.findFirst(n => n.className.includes('ruling-meta-ws')).collectText()).toBe('ws-main')
    expect(container.findFirst(n => n.className.includes('ruling-why')).collectText()).toBe('包含删除目录命令')

    // Open task button
    container.findFirst(n => n.dataset.action === 'open-task').dispatch('click')
    expect(openedTasks).toEqual(['tk-101'])

    // Open note, type uncommitted text for r-1, flip to 2/2 and back to 1/2
    container.findFirst(n => n.dataset.action === 'toggle-note').dispatch('click')
    const note1 = container.findFirst(n => n.dataset.stripNote === 'r-1')
    note1.value = '只允许清 dist'
    note1.dispatch('input', { target: note1 })

    container.findFirst(n => n.dataset.action === 'next-ruling').dispatch('click')
    expect(container.findFirst(n => n.className.includes('ruling-pager-count')).collectText()).toBe('2/2')
    expect(container.findFirst(n => n.className.includes('ruling-input')).collectText()).toBe('README.md')

    container.findFirst(n => n.dataset.action === 'prev-ruling').dispatch('click')
    expect(container.findFirst(n => n.className.includes('ruling-pager-count')).collectText()).toBe('1/2')
    expect(container.findFirst(n => n.dataset.stripNote === 'r-1').value).toBe('只允许清 dist')

    // Cmd+Enter approves current ruling (r-1) with preserved note; duplicate Cmd+Enter while in-flight is ignored
    container.dispatch('keydown', { metaKey: true, key: 'Enter' })
    container.dispatch('keydown', { metaKey: true, key: 'Enter' })
    await Promise.resolve()
    expect(resolved).toEqual([{ id: 'r-1', payload: { decision: 'approve', selectedOptionId: 'approve', note: '只允许清 dist' } }])

    // Re-render automatically advances to r-2
    renderRulingStrip(container, state, actions, opts)
    expect(container.findFirst(n => n.className.includes('ruling-bar')).dataset.rulingId).toBe('r-2')
  })

  it('diorama-canvas.js & diorama-plans.js: caches static offscreen layer, throttles <=12.5fps, and wires dreaming', async () => {
    const env = installFakeDom()
    cleanups.push(env.restore)

    const { DIORAMA_FRAME_INTERVAL_MS, StudioDioramaEngine } = await importWeb<{
      DIORAMA_FRAME_INTERVAL_MS: number
      StudioDioramaEngine: new (c: unknown, o?: Record<string, unknown>) => {
        render: (ms: number) => void
        setZoom: (z: number) => void
        setPaused: (f: boolean) => void
        destroy: () => void
        staticRedrawCount: number
      }
    }>('diorama-canvas.js')
    const { projectLiveStudioState } = await importWeb<{
      projectLiveStudioState: (s: Record<string, unknown>) => { dreamer: boolean }
    }>('diorama-plans.js')

    expect(DIORAMA_FRAME_INTERVAL_MS).toBeGreaterThanOrEqual(80)
    expect(projectLiveStudioState({ memoryData: { dreamer: { running: true } } }).dreamer).toBe(true)
    expect(projectLiveStudioState({ dreaming: true }).dreamer).toBe(true)
    expect(projectLiveStudioState({}).dreamer).toBe(false)

    const canvas = new FakeNode('canvas')
    const engine = new StudioDioramaEngine(canvas, {
      doc: env.doc, win: { devicePixelRatio: 1 }, assetsReady: true, autoLoadAssets: false,
    })
    cleanups.push(() => engine.destroy())

    expect(engine.staticRedrawCount).toBe(1)
    engine.render(100)
    engine.render(200)
    expect(engine.staticRedrawCount).toBe(1)

    engine.setZoom(2)
    expect(engine.staticRedrawCount).toBe(2)

    env.doc.documentElement.dataset.theme = 'dark'
    engine.render(300)
    expect(engine.staticRedrawCount).toBe(3)
  })

  it('hygiene guard: zero inline style/alert/confirm/transition-all and line limits enforced', () => {
    const targets = [
      { file: 'diorama-plans.js', maxLines: 300 },
      { file: 'ruling-strip.js', maxLines: 240 },
      { file: 'markdown.js', maxLines: 240 },
      { file: 'diorama-canvas.js', maxLines: null },
    ]
    for (const t of targets) {
      const src = readFileSync(join(WEB_DIR, t.file), 'utf8')
      expect(src).not.toMatch(/style\s*=|cssText|window\.alert|window\.confirm|\balert\s*\(|\bconfirm\s*\(|transition:\s*all/)
      if (t.maxLines !== null) {
        const nonEmpty = src.split('\n').filter(l => l.trim().length > 0).length
        expect(nonEmpty).toBeLessThanOrEqual(t.maxLines)
      }
    }
  })
})
