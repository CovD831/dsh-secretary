/** Stage 7 Wave 2B 前端 UI、沉淀飞轮、校准与 SOP 草案、记忆回滚、联网与巡检面板红绿验收。 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')
const WEB_DIR = join(ROOT, 'web')
type Listener = (ev: Record<string, unknown>) => void

class FakeNode {
  tagName: string
  id = ''
  className = ''
  _text = ''
  _value = ''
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
  listeners = new Map<string, Listener[]>()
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

  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); if (k === 'id') this.id = v }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  addEventListener(t: string, fn: Listener) { const a = this.listeners.get(t) ?? []; a.push(fn); this.listeners.set(t, a) }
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
    this.children = []; this.append(...nodes)
  }
  insertBefore(node: FakeNode, ref: FakeNode | null) {
    if (node.parentElement) node.parentElement.children = node.parentElement.children.filter(c => c !== node)
    node.parentElement = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx < 0) this.children.push(node); else this.children.splice(idx, 0, node)
    return node
  }
  remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter(c => c !== this); this.parentElement = null } }
  contains(other: FakeNode | null): boolean { return other ? (other === this || this.children.some(c => c.contains(other))) : false }
  focus() {}
  get value(): string {
    if (this._value) return this._value
    if (this.tagName === 'SELECT') {
      const sel = this.children.find(c => c.tagName === 'OPTION' && c.selected) ?? this.children.find(c => c.tagName === 'OPTION')
      return sel?.value ?? ''
    }
    return this._value
  }
  set value(v: string) { this._value = String(v) }
  get textContent(): string {
    if (this.tagName === '#TEXT') return this._text
    return this.children.length > 0 ? this.children.map(c => c.textContent).join('') : this._text
  }
  set textContent(v: string) { this._text = String(v); if (this.tagName !== '#TEXT') this.children = [] }
  findAll(pred: (n: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = []
    const walk = (n: FakeNode) => { for (const ch of n.children) { if (pred(ch)) out.push(ch); walk(ch) } }
    walk(this)
    return out
  }
  findFirst(pred: (n: FakeNode) => boolean): FakeNode {
    const hit = this.findAll(pred)[0]
    if (!hit) throw new Error('Expected matching FakeNode')
    return hit
  }
  static text(str: string) { const n = new FakeNode('#TEXT'); n._text = str; return n }
}

function setupFakeEnv() {
  const winListeners = new Map<string, Listener[]>()
  const mem = new Map<string, string>()
  const doc = {
    activeElement: null as FakeNode | null,
    hidden: false,
    documentElement: new FakeNode('html'),
    createElement: (t: string) => new FakeNode(t),
    createTextNode: (s: string) => FakeNode.text(s),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const win = {
    devicePixelRatio: 1,
    addEventListener: (t: string, fn: Listener) => { const a = winListeners.get(t) ?? []; a.push(fn); winListeners.set(t, a) },
    removeEventListener: (t: string, fn: Listener) => { winListeners.set(t, (winListeners.get(t) ?? []).filter(x => x !== fn)) },
    dispatchEvent: (ev: { type: string; detail?: unknown }) => {
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev as unknown as Record<string, unknown>)
      return true
    },
  }
  class FakeCustomEvent {
    type: string
    detail: unknown
    constructor(type: string, init?: { detail?: unknown }) { this.type = type; this.detail = init?.detail }
  }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', win)
  vi.stubGlobal('CustomEvent', FakeCustomEvent)
  vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) } })
  return { doc, win }
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const importWeb = async <T = Record<string, any>>(file: string): Promise<T> =>
  import(pathToFileURL(join(WEB_DIR, file)).href) as Promise<T>

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Stage 7 Wave 2B Frontend', () => {
  it('api.js exposes all Stage 7 endpoints with exact methods, URLs, and payloads', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    vi.stubGlobal('fetch', (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch)

    const { api } = await importWeb('api.js')
    await api.webSearch()
    await api.saveWebSearch({ enabled: true, provider: 'searxng', baseUrl: 'https://sx.local' })
    await api.testWebSearch({ query: 'vitest' })
    await api.draftGuardFromProposal({ key: 'k1', summary: 's1' })
    await api.draftGuardFromComment('tk/1', 'c/1')
    await api.resolveRuling('r/1', { decision: 'approve', falseBlock: true })
    await api.rejectModuleOverride('mod/1', { reason: '误拦' })
    await api.evalCalibration()
    await api.fitCalibration({ minSamples: 10 })
    await api.evalSopDrafts()
    await api.memoryMetrics()
    await api.memoryHistory(15)
    await api.revertMemoryCommit('abc1234', 'undo')
    await api.patrolStatus()
    await api.runPatrol({ force: true })
    await api.savePatrolJob({ name: 'check', workspaceId: 'ws1', precheckCommand: 'git status' })
    await api.deletePatrolJob('p/1')

    expect(calls).toEqual([
      { url: '/api/web-search', method: 'GET', body: undefined },
      { url: '/api/web-search', method: 'PUT', body: { enabled: true, provider: 'searxng', baseUrl: 'https://sx.local' } },
      { url: '/api/web-search/test', method: 'POST', body: { query: 'vitest' } },
      { url: '/api/eval/proposals/draft-guard', method: 'POST', body: { key: 'k1', summary: 's1' } },
      { url: '/api/tasks/tk%2F1/comments/c%2F1/draft-guard', method: 'POST', body: undefined },
      { url: '/api/rulings/r%2F1', method: 'POST', body: { decision: 'approve', falseBlock: true } },
      { url: '/api/eval/modules/mod%2F1/reject', method: 'POST', body: { reason: '误拦' } },
      { url: '/api/eval/calibration', method: 'GET', body: undefined },
      { url: '/api/eval/calibration/fit', method: 'POST', body: { minSamples: 10 } },
      { url: '/api/eval/sop-drafts', method: 'GET', body: undefined },
      { url: '/api/memory/metrics', method: 'GET', body: undefined },
      { url: '/api/memory/history?limit=15', method: 'GET', body: undefined },
      { url: '/api/memory/revert', method: 'POST', body: { commitHash: 'abc1234', reason: 'undo' } },
      { url: '/api/patrol', method: 'GET', body: undefined },
      { url: '/api/patrol/run', method: 'POST', body: { force: true } },
      { url: '/api/patrol/jobs', method: 'POST', body: { name: 'check', workspaceId: 'ws1', precheckCommand: 'git status' } },
      { url: '/api/patrol/jobs/p%2F1', method: 'DELETE', body: undefined },
    ])
  })

  it('drawer-eval.js & drawer-modules.js: flywheel prefill (never auto-install), reject-module, calibration & SOP drafts', async () => {
    setupFakeEnv()
    const createdGuards: unknown[] = []
    const fetchCalls: string[] = []
    vi.stubGlobal('fetch', (async (url: string | URL, init?: RequestInit) => {
      const u = String(url)
      fetchCalls.push(`${init?.method ?? 'GET'} ${u}`)
      if (u.startsWith('/api/eval/ledger')) {
        return new Response(JSON.stringify({
          totalEventsScanned: 12,
          items: [{ moduleId: 'g-path', triggers: 4, denyCount: 2, wouldBlockCount: 2, bossRejectCount: 0, unmeasuredCount: 0, avgDurationMs: 3, recommendation: 'keep' }],
        }), { status: 200 })
      }
      if (u.startsWith('/api/eval/cases')) return new Response(JSON.stringify({ items: [{ expected: 'clean' }] }), { status: 200 })
      if (u.startsWith('/api/eval/proposals/draft-guard')) {
        return new Response(JSON.stringify({
          draft: {
            id: 'rsi-secret-1', name: 'RSI 凭据守卫', intent: '拦截 .env 修改',
            stage: 'observe', ruleType: 'path_rules', forbiddenGlobs: ['.env*'], allowedPrefixes: ['src/'],
            mustAllowSamples: ['src/app.ts'], mustBlockSamples: ['.env'], repairHint: '请改用环境变量',
          },
        }), { status: 200 })
      }
      if (u.startsWith('/api/eval/proposals')) {
        return new Response(JSON.stringify({
          totalM0Events: 12,
          proposals: [{ kind: 'deposit_candidate', key: 'secret:env', rootKind: 'policy', tier: 'Rung 1', sharedLoci: ['.env'], summary: '高频触碰 .env' }],
        }), { status: 200 })
      }
      if (u === '/api/eval/calibration') {
        return new Response(JSON.stringify({
          currentScaler: { temperature: 1.42, bias: -0.1, fitted: true, sampleCount: 24 },
          eceReport: { state: 'measured', ece: 0.041, rawEce: 0.112, totalLabeled: 24 },
          labeledCount: 24, cleanCount: 16, defectCount: 8, minSamples: 20, readyToFit: true,
        }), { status: 200 })
      }
      if (u === '/api/eval/calibration/fit') {
        return new Response(JSON.stringify({ ok: true, state: 'fitted', scaler: { temperature: 1.35, fitted: true }, eceAfter: { state: 'measured', ece: 0.0421 } }), { status: 200 })
      }
      if (u === '/api/eval/sop-drafts') {
        return new Response(JSON.stringify({
          scannedEvents: 12, scannedSessions: 3,
          drafts: [{ id: 'sop.pnpm-test', name: '验证 SOP', intent: '必跑 pnpm test', rubricBody: '1. pnpm test', rule: { kind: 'command_check', requiredCommands: ['pnpm test'] } }],
        }), { status: 200 })
      }
      if (u === '/api/eval/modules/g-path/reject') return new Response(JSON.stringify({ ok: true, moduleId: 'g-path' }), { status: 200 })
      if (u === '/api/modules/guard') {
        const body = JSON.parse(String(init?.body))
        createdGuards.push(body)
        return new Response(JSON.stringify({ ok: true, module: { id: body.id }, selfTest: { passed: 3, total: 3 }, items: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch)

    const { renderModulesDrawer } = await importWeb('drawer-modules.js')
    const state: Record<string, unknown> = { modules: [], evalDirty: true }
    const container = new FakeNode('div')
    renderModulesDrawer(container, state, { renderAll: vi.fn() })
    await flush()

    // Calibration & SOP drafts rendered
    expect(container.textContent).toContain('已拟合 T=1.42')
    expect(container.textContent).toContain('ECE 0.041')
    expect(container.textContent).toContain('验证 SOP')

    // Click prefill Guard on deposit_candidate proposal -> fills form, NEVER auto-installs
    container.findFirst(n => n.dataset.prefillProposal === 'secret:env').dispatch('click')
    await flush()
    expect(createdGuards).toHaveLength(0)
    expect(container.textContent).toContain('已从来源预填 Guard 草案（observe 观察态），请审阅后点击创建')
    expect(container.findFirst(n => n.id === 'guard-id').value).toBe('rsi-secret-1')
    expect(container.findFirst(n => n.id === 'guard-stage').value).toBe('observe')
    expect(container.findFirst(n => n.id === 'guard-allowed-prefixes').value).toBe('src/')

    // Boss clicks Create -> sends allowedPrefixes & prefilled samples/repairHint
    container.findFirst(n => n.id === 'btn-create-guard').dispatch('click')
    await flush()
    expect(createdGuards).toHaveLength(1)
    expect(createdGuards[0]).toMatchObject({
      id: 'rsi-secret-1', stage: 'observe', allowedPrefixes: ['src/'],
      mustAllowSamples: ['src/app.ts'], mustBlockSamples: ['.env'], repairHint: '请改用环境变量',
    })

    // Editing pattern input clears stale prefilled mustAllowSamples/mustBlockSamples
    container.findFirst(n => n.dataset.prefillProposal === 'secret:env').dispatch('click')
    await flush()
    const forbidIn = container.findFirst(n => n.id === 'guard-forbidden')
    forbidIn.value = '.env, *.pem'
    forbidIn.dispatch('input')
    container.findFirst(n => n.id === 'btn-create-guard').dispatch('click')
    await flush()
    expect(createdGuards).toHaveLength(2)
    expect(createdGuards[1]).not.toHaveProperty('mustAllowSamples')
    expect(createdGuards[1]).not.toHaveProperty('mustBlockSamples')

    // SOP draft quick actions: Playbook prefill
    container.findFirst(n => n.dataset.prefillSopPlaybook === 'sop.pnpm-test').dispatch('click')
    expect(container.findFirst(n => n.id === 'pb-id').value).toBe('sop.pnpm-test')
    expect(container.findFirst(n => n.id === 'pb-content').value).toBe('1. pnpm test')

    // Calibration fit button
    container.findFirst(n => n.id === 'btn-fit-calibration').dispatch('click')
    await flush()
    expect(fetchCalls).toContain('POST /api/eval/calibration/fit')
    expect(container.textContent).toContain('温度校准完成')
    expect(container.textContent).toContain('ECE 0.0421')

    // Reject module override two-step confirm
    const rejBtn = container.findFirst(n => n.dataset.rejectModule === 'g-path')
    rejBtn.dispatch('click')
    expect(fetchCalls.filter(c => c.includes('/reject'))).toHaveLength(0)
    container.findFirst(n => n.dataset.confirmRejectModule === 'g-path').dispatch('click')
    await flush()
    expect(fetchCalls).toContain('POST /api/eval/modules/g-path/reject')
  })

  it('diff-viewer.js dispatches prefill-guard event when clicking 沉淀为规则 on persisted comment', async () => {
    const { win } = setupFakeEnv()
    const { renderDiffViewer } = await importWeb('diff-viewer.js')
    const events: unknown[] = []
    win.addEventListener('prefill-guard', (ev) => { events.push(ev.detail) })

    const task = {
      id: 'tk-cmt-1', status: 'completed',
      comments: [{ id: 'c-99', path: 'src/a.ts', line: 2, side: 'new', comment: '不要使用 || true', resolved: false }],
    }
    const api = {
      taskDiff: vi.fn(async () => ({
        totalAdditions: 1, totalDeletions: 1,
        files: [{ path: 'src/a.ts', status: 'M', additions: 1, deletions: 1, patch: '@@ -1,2 +1,2 @@\n const x = 1\n+const y = 2', truncated: false }],
      })),
      draftGuardFromComment: vi.fn(async () => ({
        draft: { id: 'diff-a-1', name: '命令守卫', intent: '禁吞退出码', stage: 'observe', ruleType: 'command_check', forbidPatterns: ['\\|\\|\\s*true'] },
      })),
    }

    const root = new FakeNode('div')
    renderDiffViewer(root, { task, state: {}, api })
    await flush()

    const depBtn = root.findFirst(n => n.dataset.depositComment === 'c-99')
    expect(depBtn.textContent).toBe('沉淀为规则')
    depBtn.dispatch('click')
    await flush()

    expect(api.draftGuardFromComment).toHaveBeenCalledWith('tk-cmt-1', 'c-99')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      sourceLabel: '批注 src/a.ts:2',
      draft: { id: 'diff-a-1', stage: 'observe' },
    })
  })

  it('ruling-strip.js renders falseBlock toggle only for tool_approval and forwards falseBlock: true only on approve', async () => {
    setupFakeEnv()
    const { renderRulingStrip } = await importWeb('ruling-strip.js')
    const resolved: Array<{ id: string; payload: Record<string, unknown> }> = []
    const state = {
      rulings: [
        { id: 'r-reject', status: 'pending', kind: 'tool_approval', toolName: 'bash', question: '允许删除？' },
        { id: 'r-tool', status: 'pending', kind: 'tool_approval', toolName: 'bash', question: '允许执行测试？' },
        { id: 'r-ask', status: 'pending', kind: 'secretary_ask', question: '选方案？', options: [{ id: 'a', label: '方案A', recommended: true }] },
      ],
    }
    const actions = { resolveRuling: async (id: string, payload: Record<string, unknown>) => { resolved.push({ id, payload }); state.rulings.find(r => r.id === id)!.status = 'approved' } }
    const box = new FakeNode('div')

    renderRulingStrip(box, state, actions)
    expect(box.textContent).toContain('允许并标记为误拦')
    const chk0 = box.findFirst(n => n.id === 'ruling-false-block')
    chk0.checked = true
    chk0.dispatch('change', { target: chk0 })
    box.findFirst(n => n.dataset.action === 'reject').dispatch('click')
    await flush()
    expect(resolved[0]).toEqual({ id: 'r-reject', payload: { decision: 'reject', selectedOptionId: 'reject' } })

    renderRulingStrip(box, state, actions)
    const chk = box.findFirst(n => n.id === 'ruling-false-block')
    chk.checked = true
    chk.dispatch('change', { target: chk })
    box.findFirst(n => n.dataset.action === 'approve').dispatch('click')
    await flush()
    expect(resolved[1]).toEqual({ id: 'r-tool', payload: { decision: 'approve', selectedOptionId: 'approve', falseBlock: true } })

    renderRulingStrip(box, state, actions)
    expect(box.findAll(n => n.id === 'ruling-false-block')).toHaveLength(0)
  })

  it('drawer-memory.js renders believability metrics and git revert two-step confirmation flow', async () => {
    setupFakeEnv()
    const reverted: unknown[] = []
    vi.stubGlobal('fetch', (async (url: string | URL, init?: RequestInit) => {
      const u = String(url)
      if (u.startsWith('/api/memory/metrics')) {
        return new Response(JSON.stringify({ repeatQuestionRate: 0.125, falseRecallCount: 2, weeklyCorrectedMemories: 3, totalQuestions: 16, repeatQuestions: 2, windowDays: 7 }), { status: 200 })
      }
      if (u.startsWith('/api/memory/history')) {
        return new Response(JSON.stringify({
          items: [
            { hash: '1111111aaaaaaa', shortHash: '1111111', at: '2026-12-09T10:00:00Z', subject: 'dreamer: update m2', files: ['m2/profile.md'], revertable: true },
            { hash: '2222222bbbbbbb', shortHash: '2222222', at: '2026-12-09T09:00:00Z', subject: 'spine: append m0', files: ['m0/2026-12.jsonl'], revertable: false },
          ],
        }), { status: 200 })
      }
      if (u === '/api/memory/revert') {
        reverted.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ ok: true, revertedHash: '1111111aaaaaaa', revertCommit: '3333333', files: ['m2/profile.md'] }), { status: 200 })
      }
      return new Response(JSON.stringify({ entries: [], attention: [], dreamer: { running: false } }), { status: 200 })
    }) as typeof fetch)

    const { renderMemoryDrawer } = await importWeb('drawer-memory.js')
    const box = new FakeNode('div')
    const state: Record<string, unknown> = {}
    renderMemoryDrawer(box, state, {})
    await flush()

    expect(box.textContent).toContain('12.5%')
    expect(box.textContent).toContain('假回忆数')
    expect(box.textContent).toContain('近 7 天纠正')
    expect(box.textContent).toContain('含 M0 不可回滚')

    const revBtn = box.findFirst(n => n.dataset.revertCommit === '1111111aaaaaaa')
    revBtn.dispatch('click')
    expect(reverted).toHaveLength(0)

    box.findFirst(n => n.dataset.confirmRevertCommit === '1111111aaaaaaa').dispatch('click')
    await flush()
    expect(reverted).toEqual([{ commitHash: '1111111aaaaaaa', reason: '老板在记忆治理面板回滚' }])
  })

  it('BUG-9: drawer-memory.js automatically refreshes active recall result after git revert and tombstone', async () => {
    vi.resetModules()
    setupFakeEnv()
    let recallCount = 0
    vi.stubGlobal('fetch', (async (url: string | URL) => {
      const u = String(url)
      if (u.startsWith('/api/memory/recall')) {
        recallCount++
        const entries = recallCount === 1 ? [{ id: 'm-1', statement: '旧偏好：使用 spaces' }] : []
        return new Response(JSON.stringify({ entries, transcriptHits: [], text: '' }), { status: 200 })
      }
      if (u.startsWith('/api/memory/history')) {
        return new Response(JSON.stringify({ items: [{ hash: 'aaaa111', shortHash: 'aaaa111', subject: 'add m-1', revertable: true }] }), { status: 200 })
      }
      if (u === '/api/memory/revert' || u === '/api/memory/tombstone') return new Response(JSON.stringify({ ok: true }), { status: 200 })
      if (u.startsWith('/api/memory/metrics')) return new Response(JSON.stringify({}), { status: 200 })
      return new Response(JSON.stringify({ entries: [{ id: 'm-2', layer: 'm2', statement: '条目二' }], attention: [], dreamer: { running: false } }), { status: 200 })
    }) as typeof fetch)

    const { renderMemoryDrawer } = await importWeb('drawer-memory.js')
    const box = new FakeNode('div')
    renderMemoryDrawer(box, {}, {})
    await flush()

    const qIn = box.findFirst(n => n.id === 'memory-recall-input')
    qIn.value = 'spaces'; qIn.dispatch('input')
    box.findFirst(n => n.id === 'btn-memory-recall').dispatch('click')
    await flush()
    expect(recallCount).toBe(1)
    expect(box.textContent).toContain('旧偏好：使用 spaces')

    box.findFirst(n => n.dataset.revertCommit === 'aaaa111').dispatch('click')
    box.findFirst(n => n.dataset.confirmRevertCommit === 'aaaa111').dispatch('click')
    await flush()
    expect(recallCount).toBe(2)
    expect(box.textContent).not.toContain('旧偏好：使用 spaces')

    box.findFirst(n => n.dataset.tombstone === 'm-2').dispatch('click')
    box.findFirst(n => n.dataset.confirmTombstone === 'm-2').dispatch('click')
    await flush()
    expect(recallCount).toBe(3)
  })

  it('drawer-settings-p3.js & drawer-settings.js render Web Search & Patrol controls and run actions', async () => {
    setupFakeEnv()
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    vi.stubGlobal('fetch', (async (url: string | URL, init?: RequestInit) => {
      const u = String(url), m = init?.method ?? 'GET', b = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url: u, method: m, body: b })
      if (u === '/api/web-search' && m === 'GET') return new Response(JSON.stringify({ enabled: true, provider: 'bing-rss', keyConfigured: true, keyMasked: 'tvly***9999' }), { status: 200 })
      if (u === '/api/web-search' && m === 'PUT') return new Response(JSON.stringify({ enabled: b.enabled, provider: b.provider, baseUrl: b.baseUrl, keyConfigured: true, keyMasked: 'tvly***9999' }), { status: 200 })
      if (u === '/api/web-search/test') return new Response(JSON.stringify({ ok: true, provider: 'tavily', count: 3, durationMs: 45 }), { status: 200 })
      if (u === '/api/patrol' && m === 'GET') {
        const paused = Boolean((state.settings as { paused?: boolean }).paused)
        return new Response(JSON.stringify({
          running: true, paused, tickIntervalMs: 60000,
          jobs: [
            { jobId: 'stale-ticket-patrol', kind: 'builtin', name: 'Stale Ticket Patrol', lastPrecheckResult: 'idle', runCount: 2, triggerCount: 0 },
            { jobId: 'patrol-1', kind: 'custom', name: '未推送检查', lastPrecheckResult: 'triggered', lastSummary: '1 commit', runCount: 1, triggerCount: 1 },
          ],
          customJobs: [{ id: 'patrol-1', name: '未推送检查', workspaceId: 'ws1', precheckCommand: 'git status -s', action: 'notify' }],
        }), { status: 200 })
      }
      if (u === '/api/patrol/run') return new Response(JSON.stringify({ paused: false, ran: [{ jobId: 'stale-ticket-patrol', outcome: 'idle' }] }), { status: 200 })
      if (u === '/api/patrol/jobs' && m === 'POST') return new Response(JSON.stringify({
        job: { id: 'patrol-2', name: b.name },
        status: {
          running: true, paused: false,
          jobs: [
            { jobId: 'patrol-1', kind: 'custom', name: '未推送检查', lastPrecheckResult: 'triggered', runCount: 1, triggerCount: 1 },
            { jobId: 'patrol-2', kind: 'custom', name: b.name, lastPrecheckResult: 'idle', runCount: 0, triggerCount: 0 },
          ],
          customJobs: [
            { id: 'patrol-1', name: '未推送检查', workspaceId: 'ws1', precheckCommand: 'git status -s', action: 'notify' },
            { id: 'patrol-2', name: b.name, workspaceId: 'ws1', precheckCommand: b.precheckCommand, action: b.action },
          ],
        },
      }), { status: 200 })
      if (u === '/api/patrol/jobs/patrol-1' && m === 'DELETE') return new Response(JSON.stringify({ ok: true, removed: true, status: { running: true, paused: false, jobs: [], customJobs: [] } }), { status: 200 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch)

    const { renderSettingsDrawer } = await importWeb('drawer-settings.js')
    const state: Record<string, unknown> = { providers: [], harnesses: [], settings: { models: {}, workspaces: [{ id: 'ws1' }] } }
    const box = new FakeNode('div')
    renderSettingsDrawer(box, state, { refreshAll: async () => {} })
    await flush()

    // Web Search save & test
    expect(box.findFirst(n => n.id === 'ws-web-key').placeholder).toContain('tvly***9999')
    const provSel = box.findFirst(n => n.id === 'ws-web-provider')
    provSel.value = 'searxng'; provSel.dispatch('change')
    const urlIn = box.findFirst(n => n.id === 'ws-web-url')
    urlIn.value = 'https://sx.example.com'; urlIn.dispatch('input')
    box.findFirst(n => n.id === 'btn-save-web-search').dispatch('click')
    await flush()
    expect(calls.find(c => c.url === '/api/web-search' && c.method === 'PUT')?.body).toMatchObject({ provider: 'searxng', baseUrl: 'https://sx.example.com' })

    box.findFirst(n => n.id === 'btn-test-web-search').dispatch('click')
    await flush()
    expect(box.textContent).toContain('联网测试成功 · tavily 返回 3 条')

    // Patrol status, run, create & two-step delete
    expect(box.textContent).toContain('总闸状态：运行中')
    box.findFirst(n => n.id === 'btn-patrol-run').dispatch('click')
    await flush()
    expect(calls.some(c => c.url === '/api/patrol/run' && c.method === 'POST')).toBe(true)

    const pName = box.findFirst(n => n.id === 'patrol-name')
    pName.value = '分支检查'; pName.dispatch('input')
    const pCmd = box.findFirst(n => n.id === 'patrol-cmd')
    pCmd.value = 'git status --porcelain'; pCmd.dispatch('input')
    box.findFirst(n => n.id === 'btn-patrol-add').dispatch('click')
    await flush()
    expect(calls.find(c => c.url === '/api/patrol/jobs' && c.method === 'POST')?.body).toMatchObject({ name: '分支检查', workspaceId: 'ws1', precheckCommand: 'git status --porcelain' })

    // Patrol custom job two-step delete
    const delBtn = box.findFirst(n => n.dataset.deletePatrol === 'patrol-1')
    delBtn.dispatch('click')
    expect(calls.some(c => c.method === 'DELETE')).toBe(false)
    box.findFirst(n => n.dataset.confirmDeletePatrol === 'patrol-1').dispatch('click')
    await flush()
    expect(calls.some(c => c.url === '/api/patrol/jobs/patrol-1' && c.method === 'DELETE')).toBe(true)

    // M6: flipping state.settings.paused triggers patrol re-fetch immediately
    const patrolGetsBefore = calls.filter(c => c.url === '/api/patrol' && c.method === 'GET').length
    ;(state.settings as { paused?: boolean }).paused = true
    renderSettingsDrawer(box, state, { refreshAll: async () => {} })
    await flush()
    expect(calls.filter(c => c.url === '/api/patrol' && c.method === 'GET').length).toBeGreaterThan(patrolGetsBefore)
    expect(box.textContent).toContain('总闸状态：暂停中')
  })

  it('BUG-8: pre-hydration web-search disable, patrol pause toggle, idle error suppression, and role save banner', async () => {
    vi.resetModules()
    setupFakeEnv()
    let resolveWs!: (res: Response) => void
    let serverPaused = false
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    vi.stubGlobal('fetch', ((url: string | URL, init?: RequestInit) => {
      const u = String(url), m = init?.method ?? 'GET', b = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url: u, method: m, body: b })
      if (u === '/api/web-search' && m === 'GET') return new Promise<Response>(r => { resolveWs = r })
      if (u === '/api/patrol' && m === 'GET') {
        return Promise.resolve(new Response(JSON.stringify({
          running: true, paused: serverPaused,
          jobs: [
            { jobId: 'j-idle', kind: 'builtin', name: 'Idle Job', lastPrecheckResult: 'idle', lastError: 'stale error should hide', runCount: 1, triggerCount: 0 },
            { jobId: 'j-skip', kind: 'builtin', name: 'Skip Job', lastPrecheckResult: 'skipped_paused', lastError: 'stale paused error', runCount: 1, triggerCount: 0 },
            { jobId: 'j-err', kind: 'builtin', name: 'Err Job', lastPrecheckResult: 'error', lastError: 'real error shown', runCount: 1, triggerCount: 0 },
          ],
          customJobs: [],
        }), { status: 200 }))
      }
      if (u === '/api/settings' && m === 'PATCH') {
        if (typeof b?.paused === 'boolean') serverPaused = b.paused
        return Promise.resolve(new Response(JSON.stringify({ approvalMode: 'smart-auto', briefingMode: 'receipt', models: {}, workspaces: [], paused: serverPaused, ...b }), { status: 200 }))
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    }) as typeof fetch)

    const { renderSettingsDrawer } = await importWeb('drawer-settings.js')
    const state: Record<string, unknown> = { providers: [], harnesses: [], settings: { approvalMode: 'smart-auto', briefingMode: 'receipt', models: {}, workspaces: [] } }
    const box = new FakeNode('div')
    renderSettingsDrawer(box, state, { refreshAll: async () => {} })

    // Pre-hydration: #ws-web-enabled must be disabled & unchecked (no checked:true flash)
    const wsChkPre = box.findFirst(n => n.id === 'ws-web-enabled')
    expect(wsChkPre.disabled).toBe(true)
    expect(wsChkPre.checked).toBe(false)
    expect(box.textContent).toContain('读取中…')

    resolveWs(new Response(JSON.stringify({ enabled: false, provider: 'auto' }), { status: 200 }))
    await flush()
    const wsChkPost = box.findFirst(n => n.id === 'ws-web-enabled')
    expect(wsChkPost.disabled).toBe(false)
    expect(wsChkPost.checked).toBe(false)

    // Patrol stale lastError hidden on idle/skipped_paused, shown on error
    expect(box.textContent).not.toContain('stale error should hide')
    expect(box.textContent).not.toContain('stale paused error')
    expect(box.textContent).toContain('real error shown')

    // Patrol pause toggle button
    const pauseBtn = box.findFirst(n => n.id === 'btn-patrol-pause-toggle')
    expect(pauseBtn.textContent).toBe('暂停总闸')
    pauseBtn.dispatch('click')
    await flush()
    expect(calls.find(c => c.url === '/api/settings' && c.method === 'PATCH')?.body).toEqual({ paused: true })
    expect(box.findFirst(n => n.id === 'btn-patrol-pause-toggle').textContent).toBe('恢复运行')
    expect(box.textContent).toContain('已暂停巡检总闸')

    // Role save banner renders inline green banner-ok right next to save button
    box.findFirst(n => n.id === 'btn-save-roles').dispatch('click')
    await flush()
    expect(box.findAll(n => n.classList.contains('banner-ok')).some(b => b.textContent.includes('已保存角色模型路由'))).toBe(true)
  })

  it('enforces Stage 7 DESIGN.md hygiene and strict <= 300 non-blank line budgets', () => {
    const limits: Record<string, number> = {
      'api.js': 290,
      'drawer-eval.js': 295,
      'drawer-modules.js': 300,
      'drawer-memory.js': 295,
      'drawer-settings-p3.js': 260,
      'diff-viewer.js': 295,
      'ruling-strip.js': 220,
      'app.js': 300,
    }
    for (const file of readdirSync(WEB_DIR).filter(f => f.endsWith('.js'))) {
      const src = readFileSync(join(WEB_DIR, file), 'utf8')
      expect(src, file).not.toMatch(/style\s*=|setAttribute\s*\(\s*['"]style['"]|\.cssText\s*=/)
      expect(src, file).not.toMatch(/\bwindow\.(alert|confirm|prompt)\b|(?<![.\w$])(alert|confirm|prompt)\s*\(/)
      expect(src, file).not.toMatch(/\.innerHTML\b/)
      if (limits[file] !== undefined) {
        const nonEmpty = src.split('\n').filter(l => l.trim().length > 0).length
        expect(nonEmpty, `${file} non-empty lines`).toBeLessThanOrEqual(limits[file]!)
      }
    }
    const appSrc = readFileSync(join(WEB_DIR, 'app.js'), 'utf8')
    expect(appSrc).toContain("'prefill-guard'")
    const css = readFileSync(join(WEB_DIR, 'styles.css'), 'utf8')
    expect(css).not.toMatch(/transition\s*:\s*all\b/i)
    const afterDark = css.split('[data-theme="dark"]')[1] ?? ''
    const afterTokens = afterDark.slice(afterDark.indexOf('}') + 1)
    expect(afterTokens).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })
})
