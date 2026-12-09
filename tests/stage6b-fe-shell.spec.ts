/** Stage 6B Wave 2C：Muse 插队输入台、增量聊天流、Stage 6B API 路由、v3.2 令牌与静态体量守卫。 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')
const WEB_DIR = join(ROOT, 'web')
type Listener = (ev: Record<string, unknown>) => void

class MiniNode {
  tagName: string
  className = ''
  textContent = ''
  value = ''
  disabled = false
  hidden = false
  scrollHeight = 40
  scrollTop = 0
  clientHeight = 200
  isConnected = true
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: MiniNode[] = []
  parentElement: MiniNode | null = null
  listeners = new Map<string, Listener[]>()
  classList = {
    toggle: (cls: string, force?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean))
      const on = force === undefined ? !s.has(cls) : Boolean(force)
      if (on) s.add(cls); else s.delete(cls)
      this.className = [...s].join(' ')
      return on
    },
    add: (cls: string) => { this.classList.toggle(cls, true) },
    remove: (cls: string) => { this.classList.toggle(cls, false) },
  }
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  append(...nodes: Array<MiniNode | string>) {
    for (const n of nodes) {
      const ch = typeof n === 'string' ? MiniNode.text(n) : n
      ch.parentElement = this
      this.children.push(ch)
    }
  }
  insertBefore(node: MiniNode, ref: MiniNode | null) {
    const idx = this.children.indexOf(node)
    if (idx >= 0) this.children.splice(idx, 1)
    node.parentElement = this
    const refIdx = ref ? this.children.indexOf(ref) : -1
    if (refIdx >= 0) this.children.splice(refIdx, 0, node)
    else this.children.push(node)
    return node
  }
  remove() {
    if (!this.parentElement) return
    this.parentElement.children = this.parentElement.children.filter(c => c !== this)
    this.parentElement = null
  }
  replaceChildren(...nodes: Array<MiniNode | string>) { this.children = []; this.append(...nodes) }
  setAttribute(k: string, v: string) { this.attrs.set(k, v) }
  addEventListener(type: string, fn: Listener) { const a = this.listeners.get(type) ?? []; a.push(fn); this.listeners.set(type, a) }
  dispatch(type: string, extra: Record<string, unknown> = {}) {
    const ev = { type, target: this, currentTarget: this, preventDefault: () => {}, stopPropagation: () => {}, ...extra }
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
  }
  focus() {}
  matches(sel: string): boolean {
    if (sel === '[data-streaming="true"]') return this.dataset.streaming === 'true'
    if (sel === '[data-streaming-bubble="true"]') return this.dataset.streamingBubble === 'true'
    if (sel === '[data-chat-tools="true"]') return this.dataset.chatTools === 'true'
    if (sel === '.msg-bubble') return this.className.split(/\s+/).includes('msg-bubble')
    if (sel === '.msg-author') return this.className.split(/\s+/).includes('msg-author')
    if (sel === '.hljs-keyword') return this.className.split(/\s+/).includes('hljs-keyword')
    return false
  }
  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = []
    for (const ch of this.children) { if (ch.matches(sel)) out.push(ch); out.push(...ch.querySelectorAll(sel)) }
    return out
  }
  querySelector(sel: string): MiniNode | null { return this.querySelectorAll(sel)[0] ?? null }
  collectText(): string { return this.children.length ? this.children.map(c => c.collectText()).join('') : this.textContent }
  static text(str: string) { const n = new MiniNode('#TEXT'); n.textContent = str; return n }
}

function installFakeDom() {
  const prevDoc = (globalThis as { document?: unknown }).document
  const prevStorage = (globalThis as { localStorage?: unknown }).localStorage
  const cssVars = new Map<string, string>()
  const cssVarLog: Array<[string, string]> = []
  const storeMap = new Map<string, string>()
  const doc = {
    documentElement: { style: { setProperty: (k: string, v: string) => { cssVars.set(k, v); cssVarLog.push([k, v]) } } },
    createElement: (tag: string) => new MiniNode(tag),
    createTextNode: (s: string) => MiniNode.text(s),
  }
  const storage = {
    getItem: (k: string) => storeMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storeMap.set(k, String(v)) },
  }
  ;(globalThis as { document?: unknown }).document = doc
  ;(globalThis as { localStorage?: unknown }).localStorage = storage
  return {
    cssVars,
    cssVarLog,
    storeMap,
    restore: () => {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document
      else (globalThis as { document?: unknown }).document = prevDoc
      if (prevStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
      else (globalThis as { localStorage?: unknown }).localStorage = prevStorage
    },
  }
}

const importWeb = async <T>(file: string): Promise<T> => await import(pathToFileURL(join(WEB_DIR, file)).href) as T
const cleanups: Array<() => void> = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

describe('Stage 6B Wave 2C: Shell, Muse Composer, Memoized Chat & Design v3.2', () => {
  it('api.js exposes all Stage 6B endpoints and SSE_EVENT_TYPES', async () => {
    const prevFetch = globalThis.fetch
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch
    cleanups.push(() => { globalThis.fetch = prevFetch })

    const apiMod = await importWeb<{
      SSE_EVENT_TYPES: string[]
      api: {
        steerChat: (t: string, m?: string) => Promise<unknown>
        taskDiff: (id: string) => Promise<unknown>
        batchCommentTask: (id: string, c: unknown[]) => Promise<unknown>
        resolveTaskComment: (id: string, cid: string, r: boolean) => Promise<unknown>
        revertTaskFile: (id: string, p: string) => Promise<unknown>
        mergeCheckTask: (id: string) => Promise<unknown>
        rebaseResolveTask: (id: string) => Promise<unknown>
        createTaskPr: (id: string, b?: unknown) => Promise<unknown>
        rollbackTaskCheckpoint: (id: string, r: string) => Promise<unknown>
        retryTask: (id: string, o?: unknown) => Promise<unknown>
        governanceBadges: () => Promise<unknown>
      }
    }>('api.js')
    expect(apiMod.SSE_EVENT_TYPES).toEqual(expect.arrayContaining(['chat.steered', 'chat.tool', 'task.text', 'task.phase', 'task.usage']))

    await apiMod.api.steerChat('补充单测', 'steer')
    await apiMod.api.taskDiff('tk/1')
    await apiMod.api.batchCommentTask('tk/1', [{ path: 'a.ts', line: 3, comment: 'fix' }])
    await apiMod.api.resolveTaskComment('tk/1', 'c1', true)
    await apiMod.api.revertTaskFile('tk/1', 'a.ts')
    await apiMod.api.mergeCheckTask('tk/1')
    await apiMod.api.rebaseResolveTask('tk/1')
    await apiMod.api.createTaskPr('tk/1', { title: 'PR' })
    await apiMod.api.rollbackTaskCheckpoint('tk/1', 'refs/dsh-checkpoints/tk/1/r1')
    await apiMod.api.retryTask('tk/1', { harness: 'codex' })
    await apiMod.api.governanceBadges()

    expect(calls).toEqual([
      { url: '/api/chat/steer', method: 'POST', body: { text: '补充单测', mode: 'steer' } },
      { url: '/api/tasks/tk%2F1/diff', method: 'GET', body: undefined },
      { url: '/api/tasks/tk%2F1/comments', method: 'POST', body: { comments: [{ path: 'a.ts', line: 3, comment: 'fix' }] } },
      { url: '/api/tasks/tk%2F1/comments/c1', method: 'PATCH', body: { resolved: true } },
      { url: '/api/tasks/tk%2F1/revert-file', method: 'POST', body: { path: 'a.ts' } },
      { url: '/api/tasks/tk%2F1/merge-check', method: 'GET', body: undefined },
      { url: '/api/tasks/tk%2F1/rebase-resolve', method: 'POST', body: undefined },
      { url: '/api/tasks/tk%2F1/pr', method: 'POST', body: { title: 'PR' } },
      { url: '/api/tasks/tk%2F1/rollback', method: 'POST', body: { ref: 'refs/dsh-checkpoints/tk/1/r1' } },
      { url: '/api/tasks/tk%2F1/retry', method: 'POST', body: { harness: 'codex' } },
      { url: '/api/governance/badges', method: 'GET', body: undefined },
    ])
  })

  it('composer.js supports Muse live steer, ⌘Enter followUp, 409 fallback, draft history, auto-grow & popovers', async () => {
    const env = installFakeDom()
    cleanups.push(env.restore)
    const mod = await importWeb<{
      resolveComposerAction: (inFlight: boolean, e: Record<string, unknown>) => string
      mountComposer: (opts: Record<string, unknown>) => { sync: (s: unknown) => void; closePopover: () => boolean }
    }>('composer.js')

    expect(mod.resolveComposerAction(false, { key: 'Enter', shiftKey: false })).toBe('chat')
    expect(mod.resolveComposerAction(true, { key: 'Enter', shiftKey: false })).toBe('steer')
    expect(mod.resolveComposerAction(true, { key: 'Enter', metaKey: true })).toBe('followUp')
    expect(mod.resolveComposerAction(true, { key: 'Enter', shiftKey: true })).toBe('newline')
    expect(mod.resolveComposerAction(true, { key: 'Enter', isComposing: true })).toBe('ignore')

    const input = new MiniNode('textarea')
    const submitBtn = new MiniNode('button')
    const followUpBtn = new MiniNode('button')
    const abortBtn = new MiniNode('button')
    const popoverEl = new MiniNode('div')
    const routeWsBtn = new MiniNode('button')
    const routeHarnessBtn = new MiniNode('button')
    const routeModelBtn = new MiniNode('button')
    const routeEffortBtn = new MiniNode('button')
    const metaWs = new MiniNode('strong'), metaHarness = new MiniNode('strong'), metaModel = new MiniNode('strong'), metaEffort = new MiniNode('strong')

    const sent: Array<unknown[]> = []
    let throw409Next = false
    const state: Record<string, unknown> = {
      chatInFlight: true,
      activeWorkspaceId: '',
      providers: [{ id: 'p1', name: 'DeepSeek', models: [{ id: 'ds-chat' }, { id: 'ds-r1' }] }],
      harnesses: [{ id: 'claude', available: true, version: '2.1' }],
      settings: {
        workspaces: [{ id: 'app-a', editMode: 'worktree' }],
        models: { secretary: { provider: 'p1', model: 'ds-chat', thinkingLevel: 'low' } },
        harnesses: { defaults: { coding: 'pi' } },
      },
    }

    const composer = mod.mountComposer({
      input, submitBtn, followUpBtn, abortBtn, popoverEl,
      routeWsBtn, routeHarnessBtn, routeModelBtn, routeEffortBtn,
      metaWs, metaHarness, metaModel, metaEffort,
      getState: () => state,
      api: {
        chat: async (text: string) => { sent.push(['chat', text]) },
        steerChat: async (text: string, mode: string) => {
          if (throw409Next) { throw409Next = false; throw Object.assign(new Error('idle'), { status: 409 }) }
          sent.push(['steerChat', text, mode])
          return { ok: true, mode, bossEntry: { id: `b-${sent.length}`, role: 'boss', kind: 'message', text, meta: { delivery: mode } } }
        },
        abortChat: async () => {},
        patchSettings: async (patch: Record<string, unknown>) => {
          sent.push(['patchSettings', patch])
          state.settings = { ...(state.settings as Record<string, unknown>), ...patch }
          return state.settings
        },
      },
      onWorkspaceChange: (wsId: string) => { state.activeWorkspaceId = wsId },
      onAfterPatch: (s: unknown) => { state.settings = s },
    })

    composer.sync(state)
    expect(input.disabled).toBe(false)
    expect(submitBtn.textContent).toBe('插队')
    expect(followUpBtn.hidden).toBe(false)
    expect(abortBtn.hidden).toBe(false)

    // Auto-grow & shrink reset (--composer-h resets to 36px before reading scrollHeight)
    input.value = '第一条插队想法'
    input.scrollHeight = 220
    env.cssVarLog.length = 0
    input.dispatch('input')
    expect(env.cssVarLog).toEqual([['--composer-h', '36px'], ['--composer-h', '180px']])
    expect(env.cssVars.get('--composer-h')).toBe('180px')
    expect(env.storeMap.get('dsh-secretary.composerDraft')).toBe('第一条插队想法')

    // Enter during chatInFlight -> live steer + optimistic clear
    input.dispatch('keydown', { key: 'Enter' })
    await Promise.resolve()
    expect(input.value).toBe('')
    expect(sent[0]).toEqual(['steerChat', '第一条插队想法', 'steer'])

    // ⌘Enter during chatInFlight -> followUp
    input.value = '顺便补测试'
    input.dispatch('keydown', { key: 'Enter', metaKey: true })
    await Promise.resolve()
    expect(sent[1]).toEqual(['steerChat', '顺便补测试', 'followUp'])

    // ArrowUp on empty input recalls previous sent prompts
    input.dispatch('keydown', { key: 'ArrowUp' })
    expect(input.value).toBe('顺便补测试')
    input.dispatch('keydown', { key: 'ArrowUp' })
    expect(input.value).toBe('第一条插队想法')
    input.dispatch('keydown', { key: 'ArrowDown' })
    expect(input.value).toBe('顺便补测试')
    input.dispatch('keydown', { key: 'ArrowDown' })
    expect(input.value).toBe('')

    // 409 race fallback seamlessly falls back to api.chat()
    throw409Next = true
    input.value = '竞态消息'
    input.dispatch('keydown', { key: 'Enter' })
    await Promise.resolve()
    await Promise.resolve()
    expect(sent[2]).toEqual(['chat', '竞态消息'])

    // Effort popover hot-patches thinkingLevel
    routeEffortBtn.dispatch('click')
    expect(popoverEl.hidden).toBe(false)
    const highBtn = popoverEl.children[1]!.children.find(b => b.collectText().includes('high'))!
    highBtn.dispatch('click')
    await Promise.resolve()
    expect(sent[3]).toEqual(['patchSettings', { models: { secretary: { provider: 'p1', model: 'ds-chat', thinkingLevel: 'high' } } }])

    // Minor 6: sync() refreshes bottom bar meta text without rebuilding open Popover DOM
    routeWsBtn.dispatch('click')
    expect(popoverEl.hidden).toBe(false)
    const popListBefore = popoverEl.children[1]
    state.activeWorkspaceId = 'app-a'
    composer.sync(state)
    expect(metaWs.textContent).toBe('app-a')
    expect(popoverEl.children[1]).toBe(popListBefore)
    composer.closePopover()
  })

  it('Minor 7: steer 409 fallback -> chat 409 does NOT trigger onChatRollback or clear chatInFlight', async () => {
    const env = installFakeDom()
    cleanups.push(env.restore)
    const mod = await importWeb<{
      mountComposer: (opts: Record<string, unknown>) => { sync: (s: unknown) => void }
    }>('composer.js')

    const input = new MiniNode('textarea')
    const state: Record<string, unknown> = { chatInFlight: true, streaming: { attemptId: 'real-1', text: '正在回复' } }
    const rollbacks: number[] = []
    const errors: string[] = []
    const startOpts: unknown[] = []
    let chatErr: Error = Object.assign(new Error('busy'), { status: 409 })

    mod.mountComposer({
      input,
      getState: () => state,
      api: {
        steerChat: async () => { throw Object.assign(new Error('idle?'), { status: 409 }) },
        chat: async () => { throw chatErr },
      },
      onChatStart: (o: unknown) => { startOpts.push(o) },
      onChatRollback: () => { rollbacks.push(1); state.chatInFlight = false; state.streaming = null },
      onError: (msg: string) => { if (msg) errors.push(msg) },
    })

    input.value = '继续补充'
    input.dispatch('keydown', { key: 'Enter' })
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()

    expect(startOpts).toEqual([{ preserveStreaming: true }])
    expect(rollbacks).toEqual([])
    expect(state.chatInFlight).toBe(true)
    expect(state.streaming).toEqual({ attemptId: 'real-1', text: '正在回复' })
    expect(input.value).toBe('继续补充')
    expect(errors).toEqual([])

    // Non-409 failure DOES trigger rollback and error display
    chatErr = Object.assign(new Error('server error'), { status: 500 })
    input.dispatch('keydown', { key: 'Enter' })
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    expect(rollbacks).toEqual([1])
    expect(state.chatInFlight).toBe(false)
    expect(errors).toEqual(['server error'])
  })

  it('chat-feed.js appends memoized <article data-entry-id>, renders steer badges, chat.tool pills & hljs code', async () => {
    const env = installFakeDom()
    cleanups.push(env.restore)
    const chatMod = await importWeb<{
      renderChatFeed: (c: unknown, s: unknown, a: unknown, o?: unknown) => unknown
    }>('chat-feed.js')

    const parent = new MiniNode('section')
    const feed = new MiniNode('div')
    parent.append(feed)
    const actions = { openTaskTrace: () => {}, briefTask: async () => {}, mergeWorktree: async () => ({}), cleanupWorktree: async () => ({}), rerender: () => {} }
    const baseState = {
      feed: [
        { id: 'e1', at: '2026-01-01T00:00:01Z', role: 'boss', kind: 'message', text: '先看文件', meta: { delivery: 'steer' } },
        { id: 'e2', at: '2026-01-01T00:00:02Z', role: 'secretary', kind: 'message', text: '```ts\nconst x = 1\n```' },
      ],
      tasks: [],
      rulings: [],
      streaming: { attemptId: 'a1', text: '', source: 'boss', tools: [{ toolName: 'memory_recall', phase: 'start', toolCallId: 'tc1' }] },
    }
    chatMod.renderChatFeed(feed, baseState, actions, { scrollPolicy: 'auto' })
    const firstNode0 = feed.children[0]
    const firstNode1 = feed.children[1]
    expect(firstNode0?.dataset.entryId).toBe('e1')
    expect(firstNode0?.collectText()).toContain('插队补充')
    expect(firstNode1?.querySelectorAll('.hljs-keyword').length).toBeGreaterThanOrEqual(1)
    expect(feed.querySelector('[data-chat-tools="true"]')?.collectText()).toContain('检索记忆中…')

    // Appending a new followUp message preserves exact DOM nodes of e1 & e2 without re-parsing
    baseState.feed.push({ id: 'e3', at: '2026-01-01T00:00:03Z', role: 'boss', kind: 'message', text: '排队问一句', meta: { delivery: 'followUp' } })
    chatMod.renderChatFeed(feed, baseState, actions, { scrollPolicy: 'auto' })
    expect(feed.children[0]).toBe(firstNode0)
    expect(feed.children[1]).toBe(firstNode1)
    expect(feed.children[2]?.dataset.entryId).toBe('e3')
    expect(feed.children[2]?.collectText()).toContain('排队下轮')
  })

  it('enforces line budgets, Wave 2B import contracts, DESIGN.md v3.2 tokens & zero anti-patterns', () => {
    const countNonEmpty = (file: string) =>
      readFileSync(join(WEB_DIR, file), 'utf8').split(/\r?\n/).filter(l => l.trim().length > 0).length

    expect(countNonEmpty('composer.js')).toBeLessThanOrEqual(270)
    expect(countNonEmpty('api.js')).toBeLessThanOrEqual(290)
    expect(countNonEmpty('chat-feed.js')).toBeLessThanOrEqual(270)
    expect(countNonEmpty('app.js')).toBeLessThanOrEqual(300)

    const appSrc = readFileSync(join(WEB_DIR, 'app.js'), 'utf8')
    expect(appSrc).toContain("import { renderTriageRail } from './rail-triage.js'")
    expect(appSrc).toContain("import { renderTaskInspector, updateInspectorLive, resetInspectorState } from './task-inspector.js'")
    expect(appSrc).toContain("import { jumpDiffHunk } from './diff-viewer.js'")
    expect(appSrc).toContain('taskStreamText')
    expect(appSrc).toContain('taskToolHistory')
    expect(appSrc).toContain('governanceBadges')
    expect(appSrc).toContain("typeof rulingOrId === 'string' ? rulingOrId : rulingOrId?.id")
    expect(appSrc).toContain('else void appActions.refreshAll()')
    expect(appSrc).toContain('isEditingInside(dom.drawerBody)')
    expect(appSrc).not.toContain('dom.drawerBody.contains(document.activeElement)')
    expect(appSrc).not.toContain("if (type !== 'task.started') state.taskTools.delete(data.id)")

    const html = readFileSync(join(WEB_DIR, 'index.html'), 'utf8')
    expect(html).not.toMatch(/\sstyle=/)
    for (const id of ['rail-resizer', 'dio-collapse', 'btn-notif', 'chat-followup', 'composer-popover', 'badge-nav-modules', 'badge-nav-memory', 'sheet-frame']) {
      expect(html).toContain(`id="${id}"`)
    }

    const css = readFileSync(join(WEB_DIR, 'styles.css'), 'utf8')
    expect(css).not.toMatch(/transition\s*:\s*all\b/i)
    for (const tok of [
      '--maquette-bg', '--maquette-head', '--maquette-border', '--maquette-ink', '--maquette-muted',
      '--maquette-active-bg', '--maquette-active-ink', '--maquette-tip-bg',
      '--diff-add-bg', '--diff-add-word', '--diff-del-bg', '--diff-del-word', '--diff-hunk-bg',
      '--hl-keyword', '--hl-string', '--hl-number', '--hl-title', '--hl-comment', '--hl-attr',
      '--rail-w', '--sheet-w-gov', '--sheet-w-review', '--diff-tree-w', '--composer-h',
    ]) {
      expect(css).toContain(tok)
    }
    for (const cls of [
      '.diff-workbench', '.diff-pane', '.diff-code-body', '.diff-draft-bar', '.diff-hunk-head',
      '.diff-line-btn', '.diff-split-cell', '.diff-comment-card', '.phase-bar', '.usage-bar',
      '.stream-log', '.triage-title-btn', '.triage-arch-row', '.working-group', '.wi-blocker-row',
      '.msg-delivery-tag', '.ruling-meta-row', '.ruling-meta-badge', '.ruling-meta-summary',
      '.live-worker-card', '.is-static', '.triage-inline-err',
    ]) {
      expect(css).toContain(cls)
    }
    const afterDarkTheme = css.split('[data-theme="dark"]')[1] ?? ''
    const afterTokenDefs = afterDarkTheme.slice(afterDarkTheme.indexOf('}') + 1)
    expect(afterTokenDefs).not.toContain('#201a18')

    for (const file of readdirSync(WEB_DIR).filter(f => f.endsWith('.js'))) {
      const src = readFileSync(join(WEB_DIR, file), 'utf8')
      expect(src, file).not.toMatch(/style\s*=/)
      expect(src, file).not.toMatch(/\.cssText\s*=/)
      expect(src, file).not.toMatch(/(?<![.\w$])(alert|confirm|prompt)\s*\(/)
    }
  })
})
