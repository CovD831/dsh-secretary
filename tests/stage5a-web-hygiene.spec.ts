/** Stage 5A P0-6 前端防误触、Diff 展开持久、单气泡 rAF 流式、实时耗时与闲置沙盘红绿验收。 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')
const WEB_DIR = join(ROOT, 'web')

type Listener = (ev: Record<string, unknown>) => void

class FakeNode {
  tagName: string
  className = ''
  textContent = ''
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeNode[] = []
  parentElement: FakeNode | null = null
  listeners = new Map<string, Listener[]>()
  open = false
  hidden = false
  disabled = false
  scrollTop = 0
  scrollHeight = 400
  clientHeight = 200
  clientWidth = 360
  offsetHeight = 40
  width = 0
  height = 0
  focused = false
  isConnected = true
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
    for (const old of this.children) old.isConnected = false
    this.children = []
    this.append(...nodes)
  }

  setAttribute(k: string, v: string) { this.attrs.set(k, v) }
  getAttribute(k: string): string | null {
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
      if (camel in this.dataset) return this.dataset[camel] ?? null
    }
    return this.attrs.get(k) ?? null
  }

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
    const ev = { type, target: this, currentTarget: this, stopPropagation: () => {}, ...extra }
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
  }

  focus() { this.focused = true }

  getContext() { return {} }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight } }

  matches(sel: string): boolean {
    if (sel === '[data-streaming="true"]') return this.dataset.streaming === 'true'
    if (sel === '[data-streaming-bubble="true"]') return this.dataset.streamingBubble === 'true'
    if (sel === '.msg-bubble') return this.className.split(/\s+/).includes('msg-bubble')
    if (sel === '.msg-author') return this.className.split(/\s+/).includes('msg-author')
    if (sel === '.trace-list') return this.className.split(/\s+/).includes('trace-list')
    if (sel === '[data-elapsed-since]') return Boolean(this.dataset.elapsedSince)
    if (sel === '[data-report-brief-slot]') return Boolean(this.dataset.reportBriefSlot)
    if (sel === 'details[data-details-key]') return this.tagName === 'DETAILS' && Boolean(this.dataset.detailsKey)
    if (sel === 'details[data-diff-details]') return this.tagName === 'DETAILS' && Boolean(this.dataset.diffDetails)
    if (sel === '[data-cleanup-task]') return Boolean(this.dataset.cleanupTask)
    return false
  }

  querySelectorAll(sel: string): FakeNode[] {
    const out: FakeNode[] = []
    const walk = (node: FakeNode) => {
      for (const ch of node.children) {
        if (ch.matches(sel)) out.push(ch)
        walk(ch)
      }
    }
    walk(this)
    return out
  }

  querySelector(sel: string): FakeNode | null {
    return this.querySelectorAll(sel)[0] ?? null
  }

  collectText(): string {
    if (this.tagName === '#TEXT') return this.textContent
    if (this.children.length === 0) return this.textContent
    return this.children.map(c => c.collectText()).join('')
  }

  static text(str: string): FakeNode {
    const n = new FakeNode('#TEXT')
    n.textContent = str
    return n
  }
}

function installFakeDocument() {
  const prevDoc = (globalThis as { document?: unknown }).document
  const doc = {
    hidden: false,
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
    dispatch(type: string) {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ type })
    },
  }
  ;(globalThis as { document?: unknown }).document = doc
  return {
    doc,
    restore: () => {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document
      else (globalThis as { document?: unknown }).document = prevDoc
    },
  }
}

async function importWeb<T>(file: string): Promise<T> {
  return await import(pathToFileURL(join(WEB_DIR, file)).href) as T
}

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

describe('Stage 5A P0-6: Frontend Hygiene & Performance', () => {
  it('enforces CSP/DESIGN.md hygiene across all web/*.js, index.html, and styles.css', async () => {
    const jsFiles = readdirSync(WEB_DIR).filter(f => f.endsWith('.js'))
    expect(jsFiles.length).toBeGreaterThanOrEqual(8)

    for (const file of jsFiles) {
      const src = readFileSync(join(WEB_DIR, file), 'utf8')
      expect(src, `${file} must not contain inline style=`).not.toMatch(/style\s*=/)
      expect(src, `${file} must not set style attribute`).not.toMatch(/setAttribute\s*\(\s*['"]style['"]/)
      expect(src, `${file} must not call window.alert/confirm/prompt`).not.toMatch(/\bwindow\.(alert|confirm|prompt)\b/)
      expect(src, `${file} must not call bare alert/confirm/prompt`).not.toMatch(/(?<![.\w$])(alert|confirm|prompt)\s*\(/)
    }

    const html = readFileSync(join(WEB_DIR, 'index.html'), 'utf8')
    expect(html).not.toMatch(/\sstyle=/)
    const css = readFileSync(join(WEB_DIR, 'styles.css'), 'utf8')
    expect(css).not.toMatch(/transition\s*:\s*all\b/i)

    const apiMod = await importWeb<{ SSE_EVENT_TYPES: string[] }>('api.js')
    expect(apiMod.SSE_EVENT_TYPES).toContain('chat.retry')

    const appSrc = readFileSync(join(WEB_DIR, 'app.js'), 'utf8')
    expect(appSrc).toContain("type === 'chat.retry'")
    expect(appSrc).toContain('updateStreamingBubble')
    expect(appSrc).toContain('确认归档？')
    expect(appSrc).toContain('bindTwoStepConfirm(dom.btnResetChat')
  })

  it('2-step inline confirmation arms on click 1, auto-resets after 4s or blur/Escape, and executes on click 2', async () => {
    const env = installFakeDocument()
    cleanups.push(env.restore)

    const apiMod = await importWeb<{
      CONFIRM_TIMEOUT_MS: number
      createConfirmController: (opts?: Record<string, unknown>) => {
        isArmed: (k: string) => boolean
        disarm: (k: string) => boolean
      }
      bindTwoStepConfirm: (btn: unknown, ctrl: unknown, key: string, opts: Record<string, unknown>) => unknown
    }>('api.js')

    expect(apiMod.CONFIRM_TIMEOUT_MS).toBe(4000)

    let nextTimerId = 1
    const timers = new Map<number, { fn: () => void; ms: number }>()
    const ctrl = apiMod.createConfirmController({
      setTimer: (fn: () => void, ms: number) => {
        const id = nextTimerId++
        timers.set(id, { fn, ms })
        return id
      },
      clearTimer: (id: number) => { timers.delete(id) },
    })

    let executed = 0
    const btn = new FakeNode('button')
    apiMod.bindTwoStepConfirm(btn, ctrl, 'discard:tk-1', {
      idleLabel: '丢弃',
      armedLabel: '确认丢弃？',
      idleClass: 'btn btn-ghost btn-xs',
      armedClass: 'btn btn-danger btn-xs',
      onConfirm: () => { executed += 1 },
    })

    expect(btn.textContent).toBe('丢弃')
    expect(btn.dataset.armed).toBeUndefined()

    // Click 1 -> armed for 4000ms, does NOT execute
    btn.dispatch('click')
    expect(executed).toBe(0)
    expect(btn.dataset.armed).toBe('1')
    expect(btn.textContent).toBe('确认丢弃？')
    expect(btn.className).toContain('btn-danger')
    expect(ctrl.isArmed('discard:tk-1')).toBe(true)
    expect([...timers.values()][0]?.ms).toBe(4000)

    // Timeout expires -> resets to idle without executing
    for (const [id, t] of [...timers.entries()]) { timers.delete(id); t.fn() }
    expect(executed).toBe(0)
    expect(btn.dataset.armed).toBeUndefined()
    expect(btn.textContent).toBe('丢弃')
    expect(ctrl.isArmed('discard:tk-1')).toBe(false)

    // Click 1 again -> blur cancels arming
    btn.dispatch('click')
    expect(btn.dataset.armed).toBe('1')
    btn.dispatch('blur')
    expect(btn.dataset.armed).toBeUndefined()
    expect(btn.textContent).toBe('丢弃')
    expect(timers.size).toBe(0)

    // Click 1 -> Escape cancels arming
    btn.dispatch('click')
    expect(btn.dataset.armed).toBe('1')
    btn.dispatch('keydown', { key: 'Escape' })
    expect(btn.dataset.armed).toBeUndefined()

    // Click 1 then Click 2 within 4s -> executes once & resets button
    btn.dispatch('click')
    expect(btn.dataset.armed).toBe('1')
    btn.dispatch('click')
    expect(executed).toBe(1)
    expect(btn.dataset.armed).toBeUndefined()
    expect(btn.textContent).toBe('丢弃')
    expect(timers.size).toBe(0)

    // Re-rendering a fresh button while armed preserves armed state & transfers timer reset
    btn.dispatch('click')
    expect(btn.dataset.armed).toBe('1')
    btn.isConnected = false
    const btn2 = new FakeNode('button')
    apiMod.bindTwoStepConfirm(btn2, ctrl, 'discard:tk-1', {
      idleLabel: '丢弃',
      armedLabel: '确认丢弃？',
      idleClass: 'btn btn-ghost btn-xs',
      armedClass: 'btn btn-danger btn-xs',
      onConfirm: () => { executed += 1 },
    })
    expect(btn2.dataset.armed).toBe('1')
    expect(btn2.textContent).toBe('确认丢弃？')
    btn.dispatch('blur') // stale blur on detached node must NOT disarm live button
    expect(ctrl.isArmed('discard:tk-1')).toBe(true)
    for (const [id, t] of [...timers.entries()]) { timers.delete(id); t.fn() }
    expect(btn2.dataset.armed).toBeUndefined()
    expect(btn2.textContent).toBe('丢弃')
  })

  it('chat-feed: 2-step discard on receipt and rAF-batched single-bubble streaming without rebuilding prior messages', async () => {
    const env = installFakeDocument()
    cleanups.push(env.restore)

    const chatMod = await importWeb<{
      renderChatFeed: (c: unknown, s: unknown, a: unknown, o?: unknown) => { scrolledToBottom: boolean }
      updateStreamingBubble: (c: unknown, text: string, o?: Record<string, unknown>) => boolean
      cancelStreamingBubbleUpdate: (c: unknown) => void
    }>('chat-feed.js')

    const scrollParent = new FakeNode('section')
    scrollParent.scrollHeight = 500
    scrollParent.scrollTop = 300
    scrollParent.clientHeight = 200
    const feedContainer = new FakeNode('div')
    scrollParent.append(feedContainer)

    let cleanupCalls = 0
    const actions = {
      openTaskTrace: () => {},
      briefTask: async () => {},
      mergeWorktree: async () => ({ branch: 'b', baseBranch: 'main' }),
      cleanupWorktree: async () => { cleanupCalls += 1 },
      rerender: () => {},
    }

    const state = {
      feed: [
        { id: 'm1', at: '2026-01-01T00:00:01Z', role: 'boss', kind: 'message', text: '旧消息一' },
        { id: 'm2', at: '2026-01-01T00:00:02Z', role: 'secretary', kind: 'message', text: '旧回复二' },
        {
          id: 'd1', at: '2026-01-01T00:00:03Z', role: 'secretary', kind: 'delivery', taskId: 'tk-wt', text: '完成',
          meta: { title: '编码任务', mode: 'coding' },
        },
      ],
      tasks: [{ id: 'tk-wt', title: '编码任务', mode: 'coding', status: 'completed', editMode: 'worktree', branch: 'wt/1' }],
      rulings: [],
      streaming: { attemptId: 'att-1', text: '', source: 'boss' },
    }

    chatMod.renderChatFeed(feedContainer, state, actions, { scrollPolicy: 'auto' })
    const initialChildren = [...feedContainer.children]
    expect(initialChildren).toHaveLength(4)

    // Verify 2-step confirmation on chat-feed receipt discard button
    const discardBtn = feedContainer.querySelector('[data-cleanup-task]')!
    expect(discardBtn).not.toBeNull()
    expect(discardBtn.textContent).toBe('丢弃')
    discardBtn.dispatch('click')
    expect(cleanupCalls).toBe(0)
    expect(discardBtn.dataset.armed).toBe('1')
    expect(discardBtn.textContent).toBe('确认丢弃？')
    discardBtn.dispatch('click')
    expect(cleanupCalls).toBe(1)

    // Verify rAF batching: 3 rapid delta updates schedule only 1 rAF and mutate ONLY the streaming bubble
    const rafQueue: Array<() => void> = []
    let cancelCount = 0
    const fakeRaf = (cb: () => void) => { rafQueue.push(cb); return rafQueue.length }
    const fakeCancel = () => { cancelCount += 1 }

    chatMod.updateStreamingBubble(feedContainer, '你好', { raf: fakeRaf, cancelRaf: fakeCancel, source: 'boss' })
    chatMod.updateStreamingBubble(feedContainer, '你好，世界', { raf: fakeRaf, cancelRaf: fakeCancel, source: 'boss' })
    chatMod.updateStreamingBubble(feedContainer, '你好，**最终**内容', { raf: fakeRaf, cancelRaf: fakeCancel, source: 'boss' })
    expect(rafQueue).toHaveLength(1)

    rafQueue.shift()!()
    // Prior 3 messages keep exact DOM node identity (zero full-list rebuild!)
    expect(feedContainer.children[0]).toBe(initialChildren[0])
    expect(feedContainer.children[1]).toBe(initialChildren[1])
    expect(feedContainer.children[2]).toBe(initialChildren[2])
    expect(feedContainer.children[3]).toBe(initialChildren[3])
    expect(feedContainer.children[3]!.collectText()).toContain('最终')

    // Pending rAF is cancelled on explicit cancel or full render
    chatMod.updateStreamingBubble(feedContainer, '会被取消的帧', { raf: fakeRaf, cancelRaf: fakeCancel })
    expect(rafQueue).toHaveLength(1)
    chatMod.cancelStreamingBubbleUpdate(feedContainer)
    expect(cancelCount).toBe(1)

    // Missing streaming row triggers fallback
    let fallbackFired = 0
    const emptyFeed = new FakeNode('div')
    chatMod.updateStreamingBubble(emptyFeed, 'orphan', {
      raf: fakeRaf,
      cancelRaf: fakeCancel,
      onFallback: () => { fallbackFired += 1 },
    })
    rafQueue.pop()!()
    expect(fallbackFired).toBe(1)
  })

  it('drawer-tasks: persists expanded Diff details and scrollTop across task.updated brief refresh and full rebuild', async () => {
    const env = installFakeDocument()
    cleanups.push(env.restore)

    const tasksMod = await importWeb<{
      clearDetailsOpenState: () => void
      getDiffDetailsKey: (taskId: string, section?: string) => string
      isDetailsOpenState: (key: string) => boolean
      renderTaskReportSheet: (c: unknown, task: unknown, state: unknown, actions: unknown, opts?: unknown) => { mode: string }
    }>('drawer-tasks.js')

    tasksMod.clearDetailsOpenState()
    const container = new FakeNode('div')
    const baseTask = {
      id: 'tk-diff-1',
      title: '修复 Diff 塌陷',
      mode: 'coding',
      editMode: 'worktree',
      branch: 'wt/diff-1',
      status: 'completed',
      workDir: '/tmp/wt',
      delivery: {
        summary: '完整输出正文',
        briefStatus: 'pending',
        patches: [{ path: 'src/a.ts', patch: '@@ -1,1 +1,1 @@\n-old\n+new' }],
      },
    }
    const state = { tasks: [baseTask], settings: { workspaces: [] }, harnesses: [], workItems: [], unreadTaskIds: new Set() }
    const actions = { refreshAll: async () => {} }

    const first = tasksMod.renderTaskReportSheet(container, baseTask, state, actions)
    expect(first.mode).toBe('full')

    const diffDet1 = container.querySelector('details[data-diff-details]')!
    expect(diffDet1).not.toBeNull()
    expect(diffDet1.open).toBe(false)

    // User expands Diff and scrolls down
    diffDet1.open = true
    diffDet1.dispatch('toggle')
    expect(tasksMod.isDetailsOpenState(tasksMod.getDiffDetailsKey('tk-diff-1', 'diff'))).toBe(true)
    container.scrollTop = 320

    // SSE task.updated arrives with distilled brief -> patches ONLY brief slot, zero Diff teardown!
    const withBrief = {
      ...baseTask,
      delivery: { ...baseTask.delivery, briefStatus: 'ready', brief: '精炼结论：修复完成' },
    }
    const briefPatch = tasksMod.renderTaskReportSheet(container, withBrief, { ...state, tasks: [withBrief] }, actions)
    expect(briefPatch.mode).toBe('brief-patch')
    expect(container.querySelector('details[data-diff-details]')).toBe(diffDet1)
    expect(diffDet1.open).toBe(true)
    expect(container.scrollTop).toBe(320)

    // Duplicate task.updated with identical payload is a no-op
    const noop = tasksMod.renderTaskReportSheet(container, withBrief, { ...state, tasks: [withBrief] }, actions)
    expect(noop.mode).toBe('noop')

    // Body-changing task.updated (e.g. worktree merged) rebuilds modal yet preserves open Diff + scrollTop
    const merged = { ...withBrief, worktreeMergedAt: '2026-01-01T00:05:00Z' }
    const rebuilt = tasksMod.renderTaskReportSheet(container, merged, { ...state, tasks: [merged] }, actions)
    expect(rebuilt.mode).toBe('full')
    const diffDet2 = container.querySelector('details[data-diff-details]')!
    expect(diffDet2).not.toBe(diffDet1)
    expect(diffDet2.open).toBe(true)
    expect(container.scrollTop).toBe(320)

    // User collapses Diff -> stays collapsed on subsequent refresh
    diffDet2.open = false
    diffDet2.dispatch('toggle')
    expect(tasksMod.isDetailsOpenState(tasksMod.getDiffDetailsKey('tk-diff-1', 'diff'))).toBe(false)
    tasksMod.renderTaskReportSheet(container, merged, { ...state, tasks: [merged] }, actions, { force: true })
    expect(container.querySelector('details[data-diff-details]')!.open).toBe(false)

    // Both drawer-tasks discard buttons (report sheet L289 & unread card L496) require 2-step arming
    const unmergedTask = { ...baseTask, id: 'tk-discard-check' }
    const reportBox = new FakeNode('div')
    tasksMod.renderTaskReportSheet(reportBox, unmergedTask, { ...state, tasks: [unmergedTask] }, actions)
    const reportDiscard = reportBox.querySelector('[data-cleanup-task]')!
    expect(reportDiscard.textContent).toBe('丢弃并清理')
    reportDiscard.dispatch('click')
    expect(reportDiscard.dataset.armed).toBe('1')
    expect(reportDiscard.textContent).toBe('确认丢弃？')
    expect(reportDiscard.className).toContain('btn-danger')
    reportDiscard.dispatch('blur')
    expect(reportDiscard.dataset.armed).toBeUndefined()
    expect(reportDiscard.textContent).toBe('丢弃并清理')
  })

  it('drawer-tasks: live 1s elapsed ticker updates text in-place only while running and visible', async () => {
    const env = installFakeDocument()
    cleanups.push(env.restore)

    const tasksMod = await importWeb<{
      formatElapsed: (ms: number) => string
      createElapsedTicker: (opts: Record<string, unknown>) => {
        sync: (hasRunning: boolean, root?: unknown) => void
        tick: () => number
        isRunning: () => boolean
        destroy: () => void
      }
      renderTasksDrawer: (c: unknown, s: unknown, a: unknown) => void
      stopTasksElapsedTicker: () => void
    }>('drawer-tasks.js')

    expect(tasksMod.formatElapsed(5_200)).toBe('5s')
    expect(tasksMod.formatElapsed(65_000)).toBe('1m 05s')

    const startIso = '2026-01-01T00:00:00.000Z'
    const drawer = new FakeNode('div')
    const runningTask = { id: 'tk-run', title: '运行任务', mode: 'coding', status: 'running', createdAt: startIso }
    tasksMod.renderTasksDrawer(drawer, {
      tasks: [runningTask],
      workItems: [],
      harnesses: [],
      taskTools: new Map(),
      unreadTaskIds: new Set(),
      settings: { workspaces: [] },
    }, { refreshAll: async () => {}, openTaskReport: () => {} })
    tasksMod.stopTasksElapsedTicker()

    const badges = drawer.querySelectorAll('[data-elapsed-since]')
    expect(badges.length).toBeGreaterThanOrEqual(1)
    expect(badges[0]!.dataset.elapsedSince).toBe(startIso)

    // Unread report card discard button (drawer-tasks L496) also requires 2-step inline arming
    const unreadDrawer = new FakeNode('div')
    const unreadTask = {
      id: 'tk-card-discard', title: '未合并任务', mode: 'coding', status: 'completed',
      editMode: 'worktree', branch: 'wt/card', delivery: { briefStatus: 'ready', brief: '摘要' },
    }
    tasksMod.renderTasksDrawer(unreadDrawer, {
      tasks: [unreadTask],
      workItems: [],
      harnesses: [],
      taskTools: new Map(),
      unreadTaskIds: new Set(['tk-card-discard']),
      settings: { workspaces: [] },
    }, { refreshAll: async () => {}, openTaskReport: () => {} })
    const cardDiscard = unreadDrawer.querySelector('[data-cleanup-task]')!
    expect(cardDiscard.textContent).toBe('丢弃清理')
    cardDiscard.dispatch('click')
    expect(cardDiscard.dataset.armed).toBe('1')
    expect(cardDiscard.textContent).toBe('确认丢弃？')
    expect(cardDiscard.className).toContain('btn-danger')
    cardDiscard.dispatch('blur')
    expect(cardDiscard.dataset.armed).toBeUndefined()
    expect(cardDiscard.textContent).toBe('丢弃清理')

    // Test ticker lifecycle with fake interval & clock
    let clockMs = Date.parse(startIso) + 3_000
    let intervalCb: (() => void) | null = null
    let setCalls = 0
    let clearCalls = 0
    const ticker = tasksMod.createElapsedTicker({
      doc: env.doc,
      now: () => clockMs,
      setIntervalFn: (fn: () => void, ms: number) => {
        expect(ms).toBe(1000)
        setCalls += 1
        intervalCb = fn
        return setCalls
      },
      clearIntervalFn: () => {
        clearCalls += 1
        intervalCb = null
      },
    })
    cleanups.push(() => ticker.destroy())

    // 0 running tasks -> no timer
    ticker.sync(false, drawer)
    expect(ticker.isRunning()).toBe(false)
    expect(setCalls).toBe(0)

    // >=1 running task -> starts single 1s interval and updates badge text in place
    ticker.sync(true, drawer)
    expect(ticker.isRunning()).toBe(true)
    expect(setCalls).toBe(1)
    intervalCb!()
    expect(badges[0]!.textContent).toBe('3s')

    clockMs += 62_000
    intervalCb!()
    expect(badges[0]!.textContent).toBe('1m 05s')

    // Page hidden -> clears interval immediately
    env.doc.hidden = true
    env.doc.dispatch('visibilitychange')
    expect(ticker.isRunning()).toBe(false)
    expect(clearCalls).toBe(1)

    // Page visible again -> ticks immediately and restarts interval
    clockMs += 5_000
    env.doc.hidden = false
    env.doc.dispatch('visibilitychange')
    expect(badges[0]!.textContent).toBe('1m 10s')
    expect(ticker.isRunning()).toBe(true)
    expect(setCalls).toBe(2)

    // Running count drops to 0 -> clears interval immediately
    ticker.sync(false, drawer)
    expect(ticker.isRunning()).toBe(false)
    expect(clearCalls).toBe(2)
  })

  it('diorama-canvas: idle-stops RAF, throttles active motion to ~12-15fps, and pauses on visibilitychange', async () => {
    const env = installFakeDocument()
    cleanups.push(env.restore)

    const dioMod = await importWeb<{
      DIORAMA_FRAME_INTERVAL_MS: number
      hasActiveDioramaMotion: (snap: unknown) => boolean
      StudioDioramaEngine: new (canvas: unknown, opts?: Record<string, unknown>) => {
        render(elapsedMs: number): void
        setSnapshot(snap: unknown): void
        setZoom(z: number): void
        setPaused(flag: boolean): void
        destroy(): void
        rafId: number
      }
    }>('diorama-canvas.js')

    expect(dioMod.DIORAMA_FRAME_INTERVAL_MS).toBeGreaterThanOrEqual(66)
    expect(dioMod.DIORAMA_FRAME_INTERVAL_MS).toBeLessThanOrEqual(84)

    expect(dioMod.hasActiveDioramaMotion({ secretary: 'idle', dreamer: false, workers: [] })).toBe(false)
    expect(dioMod.hasActiveDioramaMotion({ secretary: 'idle', dreamer: false, workers: [{ id: 'w1', status: 'done' }] })).toBe(false)
    expect(dioMod.hasActiveDioramaMotion({ secretary: 'working', dreamer: false, workers: [] })).toBe(true)
    expect(dioMod.hasActiveDioramaMotion({ secretary: 'idle', dreamer: true, workers: [] })).toBe(true)
    expect(dioMod.hasActiveDioramaMotion({ secretary: 'idle', dreamer: false, workers: [{ id: 'w1', status: 'working' }] })).toBe(true)

    const canvas = new FakeNode('canvas')
    let nowMs = 100
    let rafIdSeq = 0
    const pendingRafs = new Map<number, (ts: number) => void>()
    let cancelCount = 0

    let renderCalls = 0
    class CountingDiorama extends dioMod.StudioDioramaEngine {
      override render() { renderCalls += 1 }
    }

    const engine = new CountingDiorama(canvas, {
      doc: env.doc,
      win: null,
      assetsReady: true,
      autoLoadAssets: false,
      now: () => nowMs,
      raf: (cb: (ts: number) => void) => {
        const id = ++rafIdSeq
        pendingRafs.set(id, cb)
        return id
      },
      cancelRaf: (id: number) => {
        if (pendingRafs.delete(id)) cancelCount += 1
      },
    })
    cleanups.push(() => engine.destroy())

    // Idle state: rendered ONCE on init, no RAF scheduled; zoom change redraws once without starting RAF
    expect(renderCalls).toBe(1)
    expect(pendingRafs.size).toBe(0)
    engine.setZoom(2)
    expect(renderCalls).toBe(2)
    expect(pendingRafs.size).toBe(0)

    // Active worker starts throttled RAF loop
    engine.setSnapshot({ secretary: 'idle', dreamer: false, workers: [{ id: 'tk-1', status: 'working' }] })
    expect(renderCalls).toBe(3)
    expect(pendingRafs.size).toBe(1)

    const flushFrame = (ts: number) => {
      nowMs = ts
      const entries = [...pendingRafs.entries()]
      pendingRafs.clear()
      for (const [, cb] of entries) cb(ts)
    }

    // 60fps ticks within frameIntervalMs (116, 132, 148, 164) are skipped; 180 draws!
    flushFrame(116)
    flushFrame(132)
    flushFrame(148)
    flushFrame(164)
    expect(renderCalls).toBe(3)
    flushFrame(180)
    expect(renderCalls).toBe(4)
    expect(pendingRafs.size).toBe(1)

    // Tab hidden cancels RAF immediately
    env.doc.hidden = true
    env.doc.dispatch('visibilitychange')
    expect(pendingRafs.size).toBe(0)
    expect(cancelCount).toBeGreaterThanOrEqual(1)

    // Tab visible resumes RAF when animating
    env.doc.hidden = false
    env.doc.dispatch('visibilitychange')
    expect(pendingRafs.size).toBe(1)

    // Transition back to idle cancels RAF and renders idle frame once
    const prevCancel = cancelCount
    engine.setSnapshot({ secretary: 'idle', dreamer: false, workers: [] })
    expect(pendingRafs.size).toBe(0)
    expect(cancelCount).toBe(prevCancel + 1)
    const rendersAtIdle = renderCalls

    // Tab hidden -> visible while idle redraws ONCE without restarting RAF loop
    env.doc.hidden = true
    env.doc.dispatch('visibilitychange')
    env.doc.hidden = false
    env.doc.dispatch('visibilitychange')
    expect(renderCalls).toBe(rendersAtIdle + 1)
    expect(pendingRafs.size).toBe(0)
  })
})
