/** Stage 6B Wave 2B: Orca Diff 审查器、1380px 四页签任务大窗与右侧注意力分诊台红绿单测。 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')
const webMod = async <T = Record<string, any>>(rel: string): Promise<T> =>
  import(pathToFileURL(join(ROOT, rel)).href) as Promise<T>

class FakeNode {
  tagName: string
  className = ''
  _text = ''
  value = ''
  type = ''
  title = ''
  placeholder = ''
  disabled = false
  checked = false
  open = false
  hidden = false
  selected = false
  scrollTop = 0
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeNode[] = []
  parentElement: FakeNode | null = null
  listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  ownerDocument: { activeElement: FakeNode | null; hidden: boolean } | null = null
  isConnected = true
  classList = {
    toggle: (cls: string, force?: boolean) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      const on = force === undefined ? !set.has(cls) : Boolean(force)
      if (on) set.add(cls); else set.delete(cls)
      this.className = [...set].join(' ')
      return on
    },
    add: (cls: string) => { this.classList.toggle(cls, true) },
    remove: (cls: string) => { this.classList.toggle(cls, false) },
    contains: (cls: string) => this.className.split(/\s+/).filter(Boolean).includes(cls),
  }

  constructor(tag: string, doc: { activeElement: FakeNode | null; hidden: boolean } | null = null) {
    this.tagName = tag.toUpperCase()
    this.ownerDocument = doc
  }

  setAttribute(k: string, v: string) { this.attrs.set(k, v) }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  addEventListener(t: string, fn: (ev: Record<string, unknown>) => void) {
    const arr = this.listeners.get(t) ?? []; arr.push(fn); this.listeners.set(t, arr)
  }
  dispatch(t: string, extra: Record<string, unknown> = {}) {
    const ev = { type: t, target: this, currentTarget: this, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...extra }
    for (const fn of [...(this.listeners.get(t) ?? [])]) fn(ev)
    return ev
  }
  append(...nodes: Array<FakeNode | string>) {
    for (const n of nodes) {
      const ch = typeof n === 'string' ? FakeNode.text(n) : n
      ch.parentElement = this; this.children.push(ch)
    }
  }
  replaceChildren(...nodes: Array<FakeNode | string>) {
    for (const old of this.children) old.parentElement = null
    this.children = []
    this.append(...nodes)
  }
  insertBefore(node: FakeNode, ref: FakeNode | null) {
    if (node.parentElement) {
      const idx = node.parentElement.children.indexOf(node)
      if (idx >= 0) node.parentElement.children.splice(idx, 1)
    }
    node.parentElement = this
    const refIdx = ref ? this.children.indexOf(ref) : -1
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
  contains(other: FakeNode | null): boolean { return other ? (other === this || this.children.some(c => c.contains(other))) : false }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this }
  scrollIntoView() {}
  get textContent(): string {
    if (this.tagName === '#TEXT') return this._text
    return this.children.length > 0 ? this.children.map(c => c.textContent).join('') : this._text
  }
  set textContent(v: string) { this._text = String(v); if (this.tagName !== '#TEXT') this.children = [] }
  matches(sel: string): boolean {
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    const m = /^\[data-([a-zA-Z0-9-]+)(?:="([^"]*)")?\]$/.exec(sel)
    if (m?.[1]) {
      const camel = m[1].replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
      return m[2] !== undefined ? this.dataset[camel] === m[2] : camel in this.dataset
    }
    return false
  }
  querySelectorAll(sel: string): FakeNode[] {
    const parts = sel.split(',').map(s => s.trim()).filter(Boolean)
    const out: FakeNode[] = []
    const walk = (n: FakeNode) => {
      for (const ch of n.children) {
        if (parts.some(p => ch.matches(p))) out.push(ch)
        walk(ch)
      }
    }
    walk(this)
    return out
  }
  querySelector(sel: string): FakeNode | null { return this.querySelectorAll(sel)[0] ?? null }
  findAll(pred: (n: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = []
    const walk = (n: FakeNode) => { for (const ch of n.children) { if (pred(ch)) out.push(ch); walk(ch) } }
    walk(this)
    return out
  }
  findFirst(pred: (n: FakeNode) => boolean): FakeNode {
    const hit = this.findAll(pred)[0]
    if (!hit) throw new Error('Expected matching node')
    return hit
  }
  static text(str: string) { const n = new FakeNode('#TEXT'); n._text = str; return n }
}

function setupDom() {
  const doc = { activeElement: null as FakeNode | null, hidden: false, documentElement: null as unknown as FakeNode, createElement: (t: string) => new FakeNode(t, doc), createTextNode: (s: string) => FakeNode.text(s) }
  doc.documentElement = new FakeNode('html', doc)
  const mem = new Map<string, string>()
  vi.stubGlobal('document', doc)
  vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) } })
  return { doc, mem }
}

const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('Stage 6B Wave 2B: web/diff-viewer.js', () => {
  it('renders file tree, Unified/Split dual line numbers, word diffs, hunk jumps, batch comments and preflight actions', async () => {
    setupDom()
    const { renderDiffViewer, jumpDiffHunk } = await webMod('web/diff-viewer.js')
    const patchA = [
      'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@', ' const a = 1', '-const timeout = 100', '+const timeout = 300', ' return a',
      '@@ -10,2 +10,2 @@', '-oldLine', '+newLine',
    ].join('\n')
    const patchB = ['diff --git a/src/b.ts b/src/b.ts', '--- a/src/b.ts', '+++ b/src/b.ts', '@@ -1,1 +1,1 @@', '-x', '+y'].join('\n')

    const calls: { batch: unknown[]; resolve: unknown[]; revert: unknown[]; rebase: unknown[]; pr: unknown[]; rollback: unknown[]; cleanup: unknown[] } = { batch: [], resolve: [], revert: [], rebase: [], pr: [], rollback: [], cleanup: [] }
    const task = {
      id: 'tk-diff-1', editMode: 'worktree', branch: 'dsh/tk-1', status: 'completed',
      checkpoints: [{ ref: 'refs/dsh-checkpoints/tk-diff-1/r1', label: 'r1' }],
      comments: [{ id: 'c1', path: 'src/a.ts', line: 2, side: 'new', comment: '历史批注', resolved: false }],
    }
    const api = {
      taskDiff: vi.fn(async () => ({
        totalAdditions: 3, totalDeletions: 3,
        files: [
          { path: 'src/a.ts', status: 'M', additions: 2, deletions: 2, patch: patchA, truncated: false },
          { path: 'src/b.ts', status: 'A', additions: 1, deletions: 1, patch: patchB, truncated: false },
        ],
      })),
      mergeCheckTask: vi.fn(async () => ({ ok: true, canMerge: false, curBranch: 'main', baseBranch: 'main', ahead: 1, behind: 2, conflicts: ['src/a.ts'], blockers: ['存在冲突'] })),
      batchCommentTask: vi.fn(async (_id: string, comments: unknown[]) => { calls.batch.push(comments); return task }),
      resolveTaskComment: vi.fn(async (_id: string, cid: string, res: boolean) => {
        calls.resolve.push([cid, res])
        return { ...task, comments: task.comments.map(c => (c.id === cid ? { ...c, resolved: res } : c)) }
      }),
      revertTaskFile: vi.fn(async (_id: string, path: string) => { calls.revert.push(path); return { ok: true } }),
      rebaseResolveTask: vi.fn(async (id: string) => { calls.rebase.push(id); return task }),
      createTaskPr: vi.fn(async (_id: string, body: unknown) => { calls.pr.push(body); return { prUrl: 'https://github.com/o/r/pull/1' } }),
      rollbackTaskCheckpoint: vi.fn(async (_id: string, ref: string) => { calls.rollback.push(ref); return { ok: true } }),
      cleanupTask: vi.fn(async (_id: string, opts: unknown) => { calls.cleanup.push(opts); return { ok: true } }),
    }
    const state: Record<string, unknown> = {}
    const root = new FakeNode('div')
    renderDiffViewer(root, { task, state, api, onTaskUpdated: vi.fn() })
    await flush()

    // Preflight bar shows worker branch (task.branch), not main curBranch
    expect(root.querySelector('[data-diff-preflight]')?.textContent).toContain('dsh/tk-1→ main')
    expect(root.findFirst(n => n.dataset.diffAction === 'merge').disabled).toBe(true)
    expect(root.textContent).toContain('冲突文件：src/a.ts')
    expect(root.querySelectorAll('[data-file-path]')).toHaveLength(2)

    // Jump hunks F7 / Shift+F7
    expect(jumpDiffHunk(root, 1)).toBe(0)
    expect(jumpDiffHunk(root, 1)).toBe(1)
    expect(jumpDiffHunk(root, -1)).toBe(0)
    expect(jumpDiffHunk(root, -1)).toBe(1)

    // Inline comment draft + batch send
    const lineBtn = root.querySelectorAll('[data-diff-line="2"]')[0]!
    lineBtn.dispatch('click')
    const editor = root.querySelector('[data-comment-editor]')!
    const ta = editor.findFirst(n => n.tagName === 'TEXTAREA')
    ta.value = '改成 500'; ta.dispatch('input')
    editor.findFirst(n => n.dataset.addDraftComment === '1').dispatch('click')
    expect(root.textContent).toContain('发送 1 条批注返工')

    root.findFirst(n => n.dataset.sendBatchComments === 'tk-diff-1').dispatch('click')
    await flush()
    expect(calls.batch).toHaveLength(1)
    expect((calls.batch[0] as Array<{ path: string; line: number; comment: string }>)[0]).toMatchObject({ path: 'src/a.ts', line: 2, comment: '改成 500' })

    // Resolve persisted comment updates UI immediately from returned task & Split view toggle
    root.findFirst(n => n.tagName === 'BUTTON' && n.textContent === '标为已解决').dispatch('click')
    await flush()
    expect(calls.resolve).toEqual([['c1', true]])
    expect(root.findFirst(n => n.dataset.commentId === 'c1').textContent).toContain('标为未解决')

    root.findFirst(n => n.dataset.diffMode === 'split').dispatch('click')
    expect(root.querySelectorAll('.diff-split-row').length).toBeGreaterThan(0)
    expect(root.querySelectorAll('.diff-word-add').length).toBeGreaterThan(0)
    // Regression: Split right cell with same line number (line 2) shows side:'new' comment & allows inline commenting
    expect(root.querySelectorAll('[data-comment-id="c1"]')).toHaveLength(1)
    const rightLine2 = root.findFirst(n => n.dataset.splitSide === 'new' && n.dataset.diffLine === '2')
    rightLine2.dispatch('click')
    expect(root.querySelector('[data-comment-editor="s:src/a.ts:new:2"]')).not.toBeNull()

    // Two-step revert file & preflight rebase/PR/rollback/discard
    const revertBtn = root.findAll(n => n.tagName === 'BUTTON' && n.textContent === '回滚')[0]!
    revertBtn.dispatch('click'); expect(revertBtn.textContent).toBe('确认？'); revertBtn.dispatch('click')
    await flush()
    expect(calls.revert).toEqual(['src/a.ts'])

    root.findFirst(n => n.dataset.diffAction === 'rebase').dispatch('click'); await flush()
    root.findFirst(n => n.dataset.diffAction === 'create-pr').dispatch('click'); await flush()
    const rbBtn = root.findFirst(n => n.tagName === 'BUTTON' && n.textContent === '检查点回退')
    rbBtn.dispatch('click'); rbBtn.dispatch('click'); await flush()
    const discBtn = root.findFirst(n => n.tagName === 'BUTTON' && n.textContent === '丢弃')
    discBtn.dispatch('click'); discBtn.dispatch('click'); await flush()
    expect(calls.rebase).toEqual(['tk-diff-1'])
    expect(calls.pr).toEqual([{ push: false }])
    expect(calls.rollback).toEqual(['refs/dsh-checkpoints/tk-diff-1/r1'])
    expect(calls.cleanup).toEqual([{ discardUnmerged: true }])
  })

  it('B2/B3: disables action buttons while in-flight and validates prUrl protocol', async () => {
    setupDom()
    const { renderDiffViewer } = await webMod('web/diff-viewer.js')
    let releaseRebase!: () => void
    let releaseBatch!: () => void
    let releaseMerge!: () => void
    let releasePr!: () => void
    const rebaseSpy = vi.fn(() => new Promise(r => { releaseRebase = () => r({ ok: true }) }))
    const batchSpy = vi.fn(() => new Promise(r => { releaseBatch = () => r(task) }))
    const mergeSpy = vi.fn(() => new Promise(r => { releaseMerge = () => r({ ok: true }) }))
    const prSpy = vi.fn(() => new Promise(r => { releasePr = () => r({ prUrl: 'https://github.com/o/r/pull/2' }) }))
    const task = { id: 'tk-lock-1', editMode: 'worktree', branch: 'dsh/tk-lock', status: 'completed', prUrl: 'javascript:alert(1)' }
    const api = {
      taskDiff: async () => ({ totalAdditions: 1, totalDeletions: 0, files: [{ path: 'a.ts', status: 'M', additions: 1, deletions: 0, patch: '@@ -1,1 +1,1 @@\n-a\n+b', truncated: false }] }),
      mergeCheckTask: async () => ({ ok: true, canMerge: true, baseBranch: 'main', ahead: 1, behind: 1, conflicts: [] }),
      rebaseResolveTask: rebaseSpy,
      batchCommentTask: batchSpy,
      mergeTask: mergeSpy,
      createTaskPr: prSpy,
    }
    const state = { commentDraftsByTask: { 'tk-lock-1': [{ path: 'a.ts', line: 1, side: 'new', comment: 'fix' }] } }
    const root = new FakeNode('div')
    renderDiffViewer(root, { task, state, api })
    await flush()

    // Unsafe prUrl degrades to plain text instead of <a>
    expect(root.querySelectorAll('a').filter(a => a.attrs.get('href') === 'javascript:alert(1)')).toHaveLength(0)
    expect(root.querySelector('[data-pr-text="tk-lock-1"]')?.textContent).toBe('javascript:alert(1)')

    // Rebase button locks immediately on click and ignores double-click while pending
    const rebaseBtn = root.findFirst(n => n.dataset.diffAction === 'rebase')
    rebaseBtn.dispatch('click')
    expect(rebaseBtn.disabled).toBe(true)
    rebaseBtn.dispatch('click')
    expect(rebaseSpy).toHaveBeenCalledTimes(1)
    releaseRebase()
    await flush()
    expect(rebaseBtn.disabled).toBe(false)

    // Batch comment button locks immediately on click and ignores double-click while pending
    const batchBtn = root.findFirst(n => n.dataset.sendBatchComments === 'tk-lock-1')
    batchBtn.dispatch('click')
    expect(batchBtn.disabled).toBe(true)
    batchBtn.dispatch('click')
    expect(batchSpy).toHaveBeenCalledTimes(1)
    releaseBatch()
    await flush()

    // Merge button locks immediately on click and ignores double-click while pending
    const mergeBtn = root.findFirst(n => n.dataset.diffAction === 'merge')
    mergeBtn.dispatch('click')
    expect(mergeBtn.disabled).toBe(true)
    mergeBtn.dispatch('click')
    expect(mergeSpy).toHaveBeenCalledTimes(1)
    releaseMerge()
    await flush()
    expect(mergeBtn.disabled).toBe(false)

    // Create-PR button locks immediately on click and ignores double-click while pending
    const taskNoPr = { id: 'tk-lock-2', editMode: 'worktree', branch: 'dsh/tk-lock-2', status: 'completed' }
    const root2 = new FakeNode('div')
    renderDiffViewer(root2, { task: taskNoPr, state: {}, api })
    await flush()
    const prBtn = root2.findFirst(n => n.dataset.diffAction === 'create-pr')
    prBtn.dispatch('click')
    expect(prBtn.disabled).toBe(true)
    prBtn.dispatch('click')
    expect(prSpy).toHaveBeenCalledTimes(1)
    releasePr()
    await flush()
    expect(prBtn.disabled).toBe(false)
  })
})

describe('Stage 6B Wave 2B: web/task-inspector.js', () => {
  it('builds CLI resume commands cleanly and preserves Diff tab on updateInspectorLive', async () => {
    setupDom()
    const { renderTaskInspector, updateInspectorLive, resetInspectorState, buildCliResumeCommand } = await webMod('web/task-inspector.js')

    expect(buildCliResumeCommand({ workDir: '/tmp/my wt', externalSessionId: 'sess-1', harness: 'claude' })).toBe("cd '/tmp/my wt' && claude --resume sess-1")
    expect(buildCliResumeCommand({ workDir: '/tmp/wt', externalSessionId: 'sess-2', harness: 'codex' })).toBe('cd /tmp/wt && codex resume sess-2')
    expect(buildCliResumeCommand({ workDir: '/tmp/wt' })).toBe('')

    const traceFn = vi.fn(async () => ({ events: [] }))
    const steerFn = vi.fn(async () => ({ ok: true }))
    const retryFn = vi.fn(async () => ({ id: 'tk-new' }))
    const task = {
      id: 'tk-insp-1', title: '审查任务', status: 'running', phase: 'running', harness: 'claude',
      workDir: '/tmp/wt', externalSessionId: 'ext-1', editMode: 'worktree', branch: 'dsh/tk-insp-1',
      delivery: { patches: [{ path: 'a.ts', patch: '@@ -1,1 +1,1 @@\n-a\n+b' }], diffReview: { kind: 'unmeasured', cause: 'observe-async', harness: 'claude', mode: 'observe', tier: 't1' }, verifyResults: [{ command: 'pnpm test', exitCode: 0, outputTail: 'ok' }], summary: '# Done' },
      tokens: { input: 1200, output: 300, cacheRead: 800, total: 2300 },
    }
    const state = { taskStreamText: new Map([['tk-insp-1', 'step 1']]), taskToolHistory: new Map<string, Array<Record<string, string>>>(), harnesses: [{ id: 'codex', available: true }] }
    const api = { taskDiff: async () => ({ totalAdditions: 1, totalDeletions: 1, files: [{ path: 'a.ts', status: 'M', additions: 1, deletions: 1, patch: '@@ -1,1 +1,1 @@\n-a\n+b', truncated: false }] }), trace: traceFn, steerTask: steerFn, retryTask: retryFn }

    const root = new FakeNode('div')
    renderTaskInspector(root, { task, state, api, initialTab: 'diff' })
    await flush()
    const diffBodyRef = root.querySelector('[data-inspector-body]')!

    // updateInspectorLive while viewing diff tab MUST NOT destroy diffBodyRef
    state.taskStreamText.set('tk-insp-1', 'step 2')
    updateInspectorLive(root, { task: { ...task, status: 'running' }, state, eventType: 'task.text', payload: {} })
    expect(root.querySelector('[data-inspector-body]')).toBe(diffBodyRef)

    // Switch to stream tab (initially empty tools) and verify live incremental updates including new tool events + steer
    root.findFirst(n => n.dataset.tab === 'stream').dispatch('click')
    expect(root.querySelector('[data-stream-tools="tk-insp-1"]')?.hidden).toBe(true)
    state.taskStreamText.set('tk-insp-1', 'step 3')
    state.taskToolHistory.set('tk-insp-1', [{ toolName: 'read', phase: 'end', summary: 'a.ts' }])
    updateInspectorLive(root, { task, state, eventType: 'task.tool', payload: {} })
    expect(root.querySelector('[data-stream-log]')?.textContent).toBe('step 3')
    expect(root.querySelector('[data-stream-tools="tk-insp-1"]')?.hidden).toBe(false)
    expect(root.querySelector('[data-stream-tools="tk-insp-1"]')?.textContent).toContain('read')

    const steerIn = root.findFirst(n => n.tagName === 'INPUT')
    steerIn.value = '先修测试'; steerIn.dispatch('input')
    root.findFirst(n => n.dataset.steerSubmit === 'tk-insp-1').dispatch('click')
    await flush()
    expect(steerFn).toHaveBeenCalledWith('tk-insp-1', '先修测试', 'steer')

    // Report tab renders tri-state unmeasured honestly
    root.findFirst(n => n.dataset.tab === 'report').dispatch('click')
    expect(root.querySelector('[data-diff-review-tri-state="unmeasured"]')?.textContent).toContain('unmeasured')

    // Trace tab while running does not permanently cache empty array
    root.findFirst(n => n.dataset.tab === 'trace').dispatch('click')
    await flush()
    expect(traceFn).toHaveBeenCalledTimes(1)
    root.findFirst(n => n.dataset.tab === 'report').dispatch('click')
    root.findFirst(n => n.dataset.tab === 'trace').dispatch('click')
    await flush()
    expect(traceFn).toHaveBeenCalledTimes(2)

    // Failed/quota state shows retry & CLI resume button
    resetInspectorState('tk-insp-1')
    renderTaskInspector(root, { task: { ...task, status: 'waiting_quota', nextRetryAt: '2026-12-09T10:00:00Z' }, state, api, initialTab: 'stream' })
    expect(root.findFirst(n => n.dataset.copyCliResume === 'tk-insp-1').title).toBe('cd /tmp/wt && claude --resume ext-1')
    root.findFirst(n => n.dataset.retryHarnessBtn === 'tk-insp-1').dispatch('click')
    await flush()
    expect(retryFn).toHaveBeenCalledWith('tk-insp-1', { harness: 'codex' })
  })

  it('B3 regression: keeps new inspectorTaskId after retry without old closure rerender overwrite, and validates prUrl', async () => {
    setupDom()
    const { renderTaskInspector, updateInspectorLive, resetInspectorState } = await webMod('web/task-inspector.js')
    resetInspectorState()
    const oldTask = { id: 'tk-old', title: '旧失败任务', status: 'failed', harness: 'claude', error: 'boom', prUrl: 'javascript:alert(1)' }
    const newTask = { id: 'tk-new', title: '新重试任务', status: 'running', phase: 'running', harness: 'claude', retryOf: 'tk-old', prUrl: 'https://github.com/o/r/pull/9' }
    const state = { tasks: [oldTask] as Array<Record<string, unknown>>, taskStreamText: new Map([['tk-new', 'new output']]), taskToolHistory: new Map(), harnesses: [] }
    const api = {
      retryTask: vi.fn(async () => newTask),
      taskDiff: async () => ({ totalAdditions: 0, totalDeletions: 0, files: [] }),
    }
    const root = new FakeNode('div')
    const onOpenTask = (id: string, tab: string) => {
      const target = state.tasks.find(t => t.id === id) || newTask
      renderTaskInspector(root, { task: target, state, api, initialTab: tab, onOpenTask })
    }
    renderTaskInspector(root, {
      task: oldTask, state, api, initialTab: 'stream',
      onTaskUpdated: (t: typeof newTask) => { if (t?.id) state.tasks.push(t) },
      onOpenTask,
    })

    root.findFirst(n => n.dataset.retryTask === 'tk-old').dispatch('click')
    await flush()

    expect(root.dataset.inspectorTaskId).toBe('tk-new')
    expect(root.querySelector('[data-inspector-head="tk-new"]')).not.toBeNull()
    expect(root.querySelector('[data-inspector-head="tk-old"]')).toBeNull()
    updateInspectorLive(root, { task: newTask, state, eventType: 'task.text', payload: {} })
    expect(root.querySelector('[data-stream-log="tk-new"]')?.textContent).toBe('new output')

    // Report tab prUrl protocol check
    root.findFirst(n => n.dataset.tab === 'report').dispatch('click')
    expect(root.querySelector('[data-inspector-pr="tk-new"]')?.findAll(n => n.tagName === 'A')).toHaveLength(1)
    renderTaskInspector(root, { task: oldTask, state, api, initialTab: 'report' })
    expect(root.querySelector('[data-inspector-pr="tk-old"]')?.findAll(n => n.tagName === 'A')).toHaveLength(0)
  })

  it('BUG-6: open Inspector refreshes header metadata and re-runs ensureDiffLoaded when reworkCount or status updates', async () => {
    setupDom()
    const { renderTaskInspector, updateInspectorLive, resetInspectorState } = await webMod('web/task-inspector.js')
    resetInspectorState()
    const taskDiff = vi.fn(async (id: string) => ({
      totalAdditions: taskState.reworkCount + 1, totalDeletions: 0,
      files: [{ path: 'src/x.ts', status: 'M', additions: taskState.reworkCount + 1, deletions: 0, patch: `@@ -1,1 +1,1 @@\n-old\n+new_${id}_${taskState.reworkCount}`, truncated: false }],
    }))
    const taskState = { id: 'tk-rework-1', title: '返工任务', status: 'running', harness: 'codex', editMode: 'worktree', branch: 'dsh/rk', reworkCount: 0, delivery: { durationMs: 1200, changedFiles: ['src/x.ts'] } }
    const state = { tasks: [taskState], taskStreamText: new Map(), taskToolHistory: new Map() }
    const api = { taskDiff, mergeCheckTask: vi.fn(async () => ({ ok: true, canMerge: true, ahead: 1, behind: 0, conflicts: [] })) }

    const root = new FakeNode('div')
    renderTaskInspector(root, { task: taskState, state, api, initialTab: 'diff' })
    await flush()
    expect(taskDiff).toHaveBeenCalledTimes(1)
    const bodyRef = root.querySelector('[data-inspector-body="tk-rework-1"]')!

    // While user is editing inline comment, updateInspectorLive refreshes header rework/status without clobbering bodyRef
    const updated1 = { ...taskState, reworkCount: 1, delivery: { ...taskState.delivery, durationMs: 2500 } }
    updateInspectorLive(root, { task: updated1, state, eventType: 'task.updated', payload: updated1 })
    expect(root.querySelector('[data-inspector-body="tk-rework-1"]')).toBe(bodyRef)
    expect(root.querySelector('[data-inspector-rework="tk-rework-1"]')?.textContent).toBe('返工 ×1')
    expect(root.querySelector('[data-live-elapsed="tk-rework-1"]')?.textContent).toBe('2.5s')

    // Re-rendering Inspector on task.updated / task.completed preserves active diff tab and re-runs ensureDiffLoaded
    taskState.reworkCount = 1
    const updated2 = { ...updated1, status: 'completed' }
    renderTaskInspector(root, { task: updated2, state: { ...state, tasks: [updated2] }, api, initialTab: 'diff' })
    await flush()
    expect(taskDiff).toHaveBeenCalledTimes(2)
    expect(root.querySelector('[data-inspector-status="tk-rework-1"]')?.textContent).toBe('已完成')
    expect(root.textContent).toContain('new_tk-rework-1_1')

    // app.js triggers renderSheet on task terminal/updated events for open reportTaskId
    const appSrc = readFileSync(join(ROOT, 'web/app.js'), 'utf8')
    expect(appSrc).toContain("if (state.reportTaskId === data.id) renderSheet({ onlyTab: 'report', preserveFocus: true })")
  })
})

describe('Stage 6B Wave 2B: web/rail-triage.js', () => {
  it('classifies tasks into 4 mutually exclusive zones and parses WorkItem 409 blockers', async () => {
    setupDom()
    vi.useFakeTimers()
    const { classifyTriage, parseWorkItemBlockers, renderTriageRail } = await webMod('web/rail-triage.js')

    const state = {
      rulings: [{ id: 'rl-1', taskId: 'tk-wait', status: 'pending', question: '允许写入？', workspaceId: 'ws1' }],
      tasks: [
        { id: 'tk-wait', status: 'waiting_approval', title: '审批中' },
        { id: 'tk-fail', status: 'failed', title: '失败任务', error: 'exit 1' },
        { id: 'tk-quota', status: 'waiting_quota', title: '限流中', nextRetryAt: new Date(Date.now() + 15000).toISOString() },
        { id: 'tk-run', status: 'running', phase: 'running', title: '运行中', workItemId: 'wi-1', createdAt: new Date(Date.now() - 5000).toISOString() },
        { id: 'tk-rev', status: 'completed', title: '待审合并', workspaceId: 'ws1', editMode: 'worktree', branch: 'dsh/tk-rev', delivery: { brief: '完整简报零截断展示', totalAdditions: 12, totalDeletions: 3 } },
        { id: 'tk-arch', status: 'completed', title: '已归档', workspaceId: 'ws1' },
      ],
      unreadTaskIds: new Set(['tk-fail', 'tk-rev']),
      workItems: [{ id: 'wi-1', number: 7, status: 'working', title: '核心事项', workspaceId: 'ws1', doneMeans: '测试全绿', taskIds: ['tk-rev', 'tk-run'], rulingIds: ['rl-1'] }],
      settings: { workspaces: [{ id: 'ws1' }] },
      harnesses: [{ id: 'codex', available: true }],
    }

    const tri = classifyTriage(state)
    expect(tri.rulings.map((r: { id: string }) => r.id)).toEqual(['rl-1'])
    expect(tri.needsYouTasks.map((t: { id: string }) => t.id)).toEqual(['tk-fail', 'tk-quota'])
    expect(tri.working.map((t: { id: string }) => t.id)).toEqual(['tk-run'])
    expect(tri.review.map((t: { id: string }) => t.id)).toEqual(['tk-rev'])
    expect(tri.archive.map((t: { id: string }) => t.id)).toEqual(['tk-arch'])

    const parsed = parseWorkItemBlockers([
      '关联 worktree 任务 tk-rev (分支 dsh/tk-rev) 尚未合并或清理',
      '关联任务 tk-run (运行中) 仍处于 running',
      '关联裁决 rl-1 仍处于 pending',
    ], state.workItems[0], state)
    expect(parsed.map((p: { actions: string[] }) => p.actions)).toEqual([
      ['去合并', '去审 Diff'],
      ['去审 Diff', '取消任务'],
      ['去拍板'],
    ])

    const opened: unknown[] = []
    const root = new FakeNode('div')
    const api = {
      closeWorkItem: vi.fn(async () => { throw Object.assign(new Error('409'), { status: 409, body: { blockers: ['关联 worktree 任务 tk-rev (分支 dsh/tk-rev) 尚未合并或清理'] } }) }),
      mergeTask: vi.fn(async () => ({ ok: true })),
    }
    renderTriageRail(root, { state, api, onOpenInspector: (id: string, tab: string) => opened.push([id, tab]), onOpenRuling: (r: { id: string }) => opened.push(['ruling', r.id]), onRefresh: vi.fn() })

    // Archive details open state preserved across updates
    const archDet = root.querySelector('[data-triage-zone="archive"]')!
    archDet.open = true
    vi.advanceTimersByTime(2000)
    expect(root.querySelector('[data-live-elapsed="tk-run"]')?.textContent).toBe('7s')

    // Regression: switching archive filter after new state reference must NOT revert to stale frame-1 state
    const state2 = {
      ...state,
      tasks: [...state.tasks, { id: 'tk-arch-2', status: 'completed', title: '新归档任务', workspaceId: 'ws2' }],
      settings: { workspaces: [{ id: 'ws1' }, { id: 'ws2' }] },
    }
    renderTriageRail(root, { state: state2, api, onOpenInspector: (id: string, tab: string) => opened.push([id, tab]), onOpenRuling: (r: { id: string }) => opened.push(['ruling', r.id]), onRefresh: vi.fn() })
    expect(root.querySelector('[data-triage-zone="archive"]')?.open).toBe(true)
    const wsFilter = root.findFirst(n => n.dataset.archiveWsFilter === '1')
    wsFilter.value = 'ws2'; wsFilter.dispatch('change')
    expect(root.querySelectorAll('[data-archive-task]')).toHaveLength(1)
    expect(root.querySelector('[data-archive-task="tk-arch-2"]')).not.toBeNull()
    expect(root.querySelector('[data-triage-zone="working"]')?.textContent).toContain('运行中')

    // WorkItem 409 renders direct blocker action buttons
    root.findFirst(n => n.dataset.closeWorkItem === 'wi-1').dispatch('click')
    await flush()
    root.findFirst(n => n.dataset.blockerAction === '去合并').dispatch('click')
    await flush()
    expect(api.mergeTask).toHaveBeenCalledWith('tk-rev')
    root.findFirst(n => n.dataset.blockerAction === '去审 Diff').dispatch('click')
    expect(opened).toContainEqual(['tk-rev', 'diff'])
  })

  it('Minor 5: archives retried failed tasks, surfaces async card errors inline, and preserves armed confirm buttons', async () => {
    setupDom()
    const { classifyTriage, renderTriageRail } = await webMod('web/rail-triage.js')

    // Retried failed/interrupted tasks move out of needsYouTasks into archive
    const tri = classifyTriage({
      tasks: [
        { id: 'tk-fail-old', status: 'failed', title: '旧失败' },
        { id: 'tk-int-old', status: 'interrupted', title: '旧中断' },
        { id: 'tk-retry-1', status: 'running', retryOf: 'tk-fail-old', title: '重试中' },
        { id: 'tk-retry-2', status: 'completed', retryOf: 'tk-int-old', title: '重试完成' },
      ],
      unreadTaskIds: new Set(['tk-fail-old']),
      rulings: [],
    })
    expect(tri.needsYouTasks).toEqual([])
    expect(tri.review).toEqual([])
    expect(tri.working.map((t: { id: string }) => t.id)).toEqual(['tk-retry-1'])
    expect(tri.archive.map((t: { id: string }) => t.id)).toEqual(['tk-fail-old', 'tk-int-old', 'tk-retry-2'])

    const root = new FakeNode('div')
    const state = {
      rulings: [],
      tasks: [
        { id: 'tk-wt', status: 'completed', title: '待合并', editMode: 'worktree', branch: 'dsh/tk-wt', delivery: { brief: 'ok' } },
        { id: 'tk-live', status: 'running', phase: 'running', title: '进行中' },
      ],
      unreadTaskIds: new Set(['tk-wt']),
      workItems: [],
      settings: { workspaces: [] },
      taskTools: new Map(),
      taskToolHistory: new Map(),
    }
    const api = {
      mergeTask: vi.fn(async () => { throw new Error('合并冲突 409') }),
      cleanupTask: vi.fn(async () => ({ ok: true })),
      cancelTask: vi.fn(async () => { throw new Error('中止失败') }),
    }
    renderTriageRail(root, { state, api })

    // Async errors render inline inside the card instead of failing silently
    root.findFirst(n => n.dataset.mergeTask === 'tk-wt').dispatch('click')
    await flush()
    expect(root.querySelector('[data-task-error="tk-wt"]')?.textContent).toContain('合并冲突 409')

    root.findFirst(n => n.dataset.cancelTask === 'tk-live').dispatch('click')
    await flush()
    expect(root.querySelector('[data-task-error="tk-live"]')?.textContent).toContain('中止失败')

    // Armed confirm button is preserved across low-priority task.tool/phase/usage rail refreshes
    const discardBtn = root.findFirst(n => n.tagName === 'BUTTON' && n.textContent === '丢弃')
    discardBtn.dispatch('click')
    expect(discardBtn.dataset.armed).toBe('true')
    expect(discardBtn.textContent).toBe('确认丢弃？')

    state.taskTools.set('tk-live', { toolName: 'read', summary: 'x.ts' })
    renderTriageRail(root, { state, api })
    const discardAfter = root.findFirst(n => n.tagName === 'BUTTON' && n.textContent === '确认丢弃？')
    expect(discardAfter).toBe(discardBtn)
  })

  it('BUG-7: shows 查看详情 for readonly/0-change cards, moves merged worktrees to archive with 已合并 badge, and closes truncated backticks', async () => {
    setupDom()
    const { classifyTriage, clipSummaryText, renderTriageRail } = await webMod('web/rail-triage.js')

    const clipped = clipSummaryText(`${'a'.repeat(252)} \`multiply(0, 5)\` done`, 260)
    expect((clipped.match(/`/g) || []).length % 2).toBe(0)
    expect(clipped).not.toContain('`multiply(0,')
    expect(clipSummaryText('修复了 `multiply(0, …')).toBe('修复了…')

    const tasks = [
      { id: 'tk-ro', mode: 'readonly', status: 'completed', title: '只读分析', delivery: { brief: '只读结论', changedFiles: [] } },
      { id: 'tk-zero', mode: 'coding', status: 'completed', title: '零改动编码', delivery: { brief: '无需修改', changedFiles: [] } },
      { id: 'tk-code', mode: 'coding', status: 'completed', title: '有改动编码', editMode: 'worktree', branch: 'dsh/c', delivery: { brief: '已改', changedFiles: ['a.ts'] } },
      { id: 'tk-merged', mode: 'coding', status: 'completed', title: '已合并任务', workspaceId: 'ws1', editMode: 'worktree', branch: 'dsh/m', worktreeMergedAt: '2026-12-09T10:00:00Z', delivery: { changedFiles: ['b.ts'] } },
    ]
    const tri = classifyTriage({ tasks, unreadTaskIds: new Set(['tk-ro', 'tk-zero', 'tk-code', 'tk-merged']), rulings: [] })
    expect(tri.review.map((t: { id: string }) => t.id)).toEqual(['tk-ro', 'tk-zero', 'tk-code'])
    expect(tri.archive.map((t: { id: string }) => t.id)).toEqual(['tk-merged'])

    const opened: unknown[] = []
    const root = new FakeNode('div')
    renderTriageRail(root, {
      state: { tasks, unreadTaskIds: new Set(['tk-ro', 'tk-zero', 'tk-code', 'tk-merged']), rulings: [], workItems: [], settings: { workspaces: [{ id: 'ws1' }] } },
      api: {},
      onOpenInspector: (id: string, tab: string) => opened.push([id, tab]),
    })

    const roCard = root.querySelector('[data-task-id="tk-ro"]')!
    const zeroCard = root.querySelector('[data-task-id="tk-zero"]')!
    const codeCard = root.querySelector('[data-task-id="tk-code"]')!
    expect(roCard.textContent).toContain('查看详情')
    expect(roCard.textContent).not.toContain('审 Diff')
    expect(zeroCard.textContent).toContain('查看详情')
    expect(zeroCard.textContent).not.toContain('审 Diff')
    expect(codeCard.textContent).toContain('审 Diff')
    roCard.findFirst(n => n.dataset.viewDetail === 'tk-ro').dispatch('click')
    expect(opened).toContainEqual(['tk-ro', 'report'])

    expect(root.querySelector('[data-archive-task="tk-merged"]')?.textContent).toContain('已合并')
  })
})

describe('Stage 6B Wave 2B static hygiene', () => {
  it('enforces <= 295 non-empty lines and zero forbidden patterns across all 3 modules', () => {
    for (const rel of ['web/diff-viewer.js', 'web/task-inspector.js', 'web/rail-triage.js']) {
      const src = readFileSync(join(ROOT, rel), 'utf8')
      const nonEmpty = src.split('\n').filter(l => l.trim().length > 0).length
      expect(nonEmpty, `${rel} non-empty lines`).toBeLessThanOrEqual(295)
      expect(src).not.toMatch(/\bwindow\.(alert|confirm)\b/)
      expect(src).not.toMatch(/transition\s*:\s*all\b/)
      expect(src).not.toMatch(/\.cssText\b/)
      expect(src).not.toMatch(/style\s*=/)
      expect(src).not.toMatch(/\.innerHTML\b/)
    }
  })
})
