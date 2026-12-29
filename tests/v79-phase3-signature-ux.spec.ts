// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createSecretaryMemoryPolicy, MemoryFtsIndex, MemoryWriter, readMemoryPage, type FactPage,
} from '../src/memory/index.ts'
import { runDeepConsolidation } from '../src/memory/dreamer-deep.ts'
import type { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { createMemoryRoutes } from '../src/server/memory-routes.ts'
import { createGitShardSink, createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import type {
  FeedEntry, MemoryAttentionView, RulingItem, StructuredDiff, SwarmPostView, SwarmSummaryView, ThreadRecord,
} from '../app/src/types.ts'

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
const tmpDirs: string[] = []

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

function jsonResp(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  })
}

function makeThread(over: Partial<ThreadRecord> & { id: string }): ThreadRecord {
  return {
    title: over.id,
    harness: 'pi',
    editMode: 'worktree',
    workDir: '/tmp/repo',
    status: 'idle',
    canSteer: true,
    createdAt: '2026-12-21T00:00:00Z',
    updatedAt: '2026-12-21T01:00:00Z',
    ...over,
  }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  installStorageStub()
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.scrollTo = vi.fn()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  while (tmpDirs.length) {
    try { rmSync(tmpDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('v7.9.8 Phase 3: Memory Pin + M6 Conflict + StatusWall Quick Actions + Swarm Wide + Verify Presets + Diff Viewed', () => {
  it('MemoryWriter.pinResident & POST /api/memory/pin 加锁常驻且受预算约束，dreamer-deep 不降级已加锁条目', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-v79-p3-mem-'))
    tmpDirs.push(dir)
    const now = new Date('2026-12-21T12:00:00.000Z')
    const memDir = join(dir, 'memory')
    const store = new StateStore(join(dir, 'orch.sqlite'))
    ensureSpineSchema(store.db)
    const sink = createGitShardSink({ dir: memDir })
    const appender = createSpineAppender(store, { kick: () => {} })
    const writer = new MemoryWriter({ dir: memDir, lock: sink.lock, now: () => now, residentMaxChars: 600 })
    const ftsIndex = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(dir, 'fts.sqlite'), now: () => now })
    await writer.init()
    await ftsIndex.open()

    try {
      const ref1 = appender.append({
        id: 'ev-pin-1', stream: 'memory:m1', type: 'trigger.received',
        source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {},
      })
      const a1 = await writer.propose({
        layer: 'm1', slug: 'prefs', scope: 'global', sourceType: 'user_direct',
        sourceRef: ref1, author: 'user', statement: 'Pinned rule: run pnpm typecheck always', resident: false,
      })
      const a2 = await writer.propose({
        layer: 'm1', slug: 'prefs', scope: 'global', sourceType: 'user_direct',
        sourceRef: ref1, author: 'user', statement: 'Unpinned disposable habit note alpha', resident: true,
      })
      const a3 = await writer.propose({
        layer: 'm1', slug: 'prefs', scope: 'global', sourceType: 'user_direct',
        sourceRef: ref1, author: 'user', statement: 'Route pinned memory entry beta', resident: false,
      })
      const dead = await writer.propose({
        layer: 'm1', slug: 'prefs', scope: 'global', sourceType: 'user_direct',
        sourceRef: ref1, author: 'user', statement: 'Already invalidated entry gamma', resident: false,
      })
      if (a1.kind !== 'accepted' || a2.kind !== 'accepted' || a3.kind !== 'accepted' || dead.kind !== 'accepted') {
        throw new Error('expected all setup proposals accepted')
      }

      const pinnedDirect = await writer.pinResident({
        target: { layer: 'm1', slug: 'prefs' }, entryId: a1.entry.id,
        sourceRef: ref1, author: 'user', reason: 'test pin',
      })
      expect(pinnedDirect.entry.resident).toBe(true)
      expect(pinnedDirect.entry.sourceType).toBe('user_ruling')
      expect(pinnedDirect.commit).toMatch(/^[0-9a-f]{40}$/)

      await writer.tombstone({
        target: { layer: 'm1', slug: 'prefs' }, entryId: dead.entry.id,
        sourceRef: ref1, author: 'user', reason: 'tombstoned before pin',
      })
      await expect(writer.pinResident({
        target: { layer: 'm1', slug: 'prefs' }, entryId: dead.entry.id,
        sourceRef: ref1, author: 'user', reason: 'should fail',
      })).rejects.toThrow(/已撤销/)

      const events: Array<{ event: string; payload: unknown }> = []
      let dirtyCount = 0
      const route = createMemoryRoutes({
        memoryDir: memDir,
        memory: writer,
        appender,
        ftsIndex,
        epochInjector: { markResidentDirty: () => { dirtyCount += 1 }, invalidateEntry: () => {} },
        bus: { emit: (event: string, payload: unknown) => { events.push({ event, payload }) } },
        dreamer: { status: () => ({ running: false, cursors: {} }) },
      } as unknown as SecretaryHost)

      let pinStatus = 0
      let pinBody: Record<string, unknown> = {}
      const handled = await route(
        { method: 'POST' } as never, {} as never,
        new URL('http://127.0.0.1/api/memory/pin'),
        async () => ({ entryId: a3.entry.id, reason: '老板点击加锁' }) as never,
        (status, body) => { pinStatus = status; pinBody = body as Record<string, unknown> },
      )
      expect(handled).toBe(true)
      expect(pinStatus).toBe(200)
      expect(pinBody.ok).toBe(true)
      expect(dirtyCount).toBe(1)
      expect(events.some(e => e.event === 'memory.updated' && (e.payload as { source?: string }).source === 'pin')).toBe(true)

      const tightPolicy = { ...createSecretaryMemoryPolicy('secretary-main'), residentMaxChars: 130 }
      const deepReport = await runDeepConsolidation({
        memoryDir: memDir, writer, policy: tightPolicy, batchRef: ref1, now: () => now,
      })
      expect(deepReport.demotedResident).toBeGreaterThanOrEqual(1)

      const pageAfter = await readMemoryPage(memDir, 'm1/prefs.md') as FactPage
      const mapById = new Map(pageAfter.entries.map(e => [e.id, e]))
      expect(mapById.get(a1.entry.id)?.resident).toBe(true)
      expect(mapById.get(a1.entry.id)?.sourceType).toBe('user_ruling')
      expect(mapById.get(a3.entry.id)?.resident).toBe(true)
      expect(mapById.get(a3.entry.id)?.sourceType).toBe('user_ruling')
      expect(mapById.get(a2.entry.id)?.resident).toBe(false)

      // 超过 residentMaxChars 上限时，POST /api/memory/pin 必须返回 400 + resident-budget-exceeded
      const dirTight = mkdtempSync(join(tmpdir(), 'dsh-v79-p3-budget-'))
      tmpDirs.push(dirTight)
      const memTightDir = join(dirTight, 'memory')
      const sinkTight = createGitShardSink({ dir: memTightDir })
      const writerTight = new MemoryWriter({ dir: memTightDir, lock: sinkTight.lock, now: () => now, residentMaxChars: 130 })
      await writerTight.init()
      const b1 = await writerTight.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_direct',
        sourceRef: ref1, author: 'user', statement: 'Resident rule filling budget cleanly', resident: true,
      })
      const b2 = await writerTight.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_direct',
        sourceRef: ref1, author: 'user', statement: 'Second rule overflowing 130 char limit once pinned resident now', resident: false,
      })
      if (b1.kind !== 'accepted' || b2.kind !== 'accepted') throw new Error('expected tight setup accepted')

      const tightRoute = createMemoryRoutes({
        memoryDir: memTightDir,
        memory: writerTight,
        appender,
        ftsIndex: { rebuild: async () => {} },
        epochInjector: { markResidentDirty: () => {}, invalidateEntry: () => {} },
        bus: { emit: () => {} },
        dreamer: { status: () => ({ running: false, cursors: {} }) },
      } as unknown as SecretaryHost)

      let errStatus = 0
      let errBody: Record<string, unknown> = {}
      await tightRoute(
        { method: 'POST' } as never, {} as never,
        new URL('http://127.0.0.1/api/memory/pin'),
        async () => ({ entryId: b2.entry.id }) as never,
        (status, body) => { errStatus = status; errBody = body as Record<string, unknown> },
      )
      expect(errStatus).toBe(400)
      expect(errBody.code).toBe('resident-budget-exceeded')
    } finally {
      ftsIndex.close()
      store.close()
    }
  })

  it('MemoryWhisper 加锁钮与 MemoryConflictBanner 对话流内 M6 冲突卡（空闲显露/忙碌隐藏/选边回调）', async () => {
    const { SecretaryFeed } = await loadMod<{ SecretaryFeed: unknown }>('app/src/components/timeline/SecretaryFeed.tsx')
    const { MemoryConflictBanner } = await loadMod<{ MemoryConflictBanner: unknown }>('app/src/components/timeline/MemoryConflictBanner.tsx')

    const onPinMemory = vi.fn().mockResolvedValue(undefined)
    const feed: FeedEntry[] = [{
      id: 'sec-msg-1', at: '2026-12-21T01:00:00Z', role: 'secretary', kind: 'message', text: '已按记忆规范检查。',
      meta: { recalledMemories: [{ id: 'mem-p1', layer: 'm1', statement: '发布前必须跑 pnpm check:guards', source: 'triggered' }] },
    }]
    const { host } = await mountComp(SecretaryFeed, {
      feed, secretaryStreamText: '', secretaryTools: [], onPinMemory,
    })

    const trigger = host.querySelector('.memory-whisper-trigger') as HTMLButtonElement
    expect(trigger.textContent).toContain('参考了 1 条记忆')
    await React.act(async () => { trigger.click() })

    const pinBtn = host.querySelector('[data-testid="memory-pin-mem-p1"]') as HTMLButtonElement
    expect(pinBtn).toBeTruthy()
    await React.act(async () => { pinBtn.click() })
    expect(onPinMemory).toHaveBeenCalledWith('mem-p1')
    expect(host.querySelector('[data-testid="memory-pin-mem-p1"]')).toBeNull()
    expect(host.textContent).toContain('已加锁')

    const onResolve = vi.fn().mockResolvedValue(undefined)
    const conflict: MemoryAttentionView = {
      id: 'att-c1', kind: 'conflict', status: 'pending',
      question: '同主题冲突：现行「用 npm」vs 新提议「用 pnpm」',
    }
    const { host: ch, renderWith } = await mountComp(MemoryConflictBanner, {
      items: [conflict], secBusy: true, onResolve,
    })
    expect(ch.querySelector('[data-testid="memory-conflict-banner"]')).toBeNull()

    await renderWith({ items: [conflict], secBusy: false, onResolve })
    const banner = ch.querySelector('[data-testid="memory-conflict-banner"]')
    expect(banner).toBeTruthy()
    expect(banner?.textContent).toContain('现行「用 npm」vs 新提议「用 pnpm」')

    const approveBtn = ch.querySelector('[data-testid="conflict-approve-att-c1"]') as HTMLButtonElement
    const dismissBtn = ch.querySelector('[data-testid="conflict-dismiss-att-c1"]') as HTMLButtonElement
    await React.act(async () => { approveBtn.click() })
    await React.act(async () => { dismissBtn.click() })
    expect(onResolve).toHaveBeenNthCalledWith(1, 'att-c1', 'approve')
    expect(onResolve).toHaveBeenNthCalledWith(2, 'att-c1', 'dismiss')
  })

  it('StatusWall projectToStatusWall + StatusWallBoard 支持 @成员徽标、原地审批与两步快合', async () => {
    const { projectToStatusWall } = await loadMod<{
      projectToStatusWall: (input: {
        threads: readonly ThreadRecord[]
        rulings: readonly RulingItem[]
        secBusy: boolean
      }) => {
        columns: Record<'needs_you' | 'running' | 'waiting_dormant' | 'completed', readonly unknown[]>
        feed: readonly { id: string; swarmMember?: string; canQuickMerge?: boolean; ruling?: { id: string } }[]
      }
    }>('app/src/components/observability/status-wall-model.ts')
    const { StatusWallBoard } = await loadMod<{ StatusWallBoard: unknown }>('app/src/components/observability/StatusWallBoard.tsx')

    const threads: ThreadRecord[] = [
      makeThread({
        id: 'th-swarm', title: '前端样式工位', status: 'idle', editMode: 'worktree', branch: 'sec/th-swarm',
        diffStat: { additions: 8, deletions: 2, files: 1 },
        swarm: { swarmId: 'sw-1', memberName: 'frontend', role: 'author' },
      }),
      makeThread({
        id: 'th-wait', title: '审批测试工位', status: 'waiting_approval', editMode: 'worktree', branch: 'sec/th-wait',
        diffStat: { additions: 1, deletions: 0, files: 1 },
      }),
      makeThread({ id: 'th-ask', title: '多选追问工位', status: 'waiting_approval' }),
    ]
    const rulings: RulingItem[] = [
      { id: 'rl-tool', kind: 'tool_approval', status: 'pending', taskId: 'th-wait', question: '允许运行 pnpm test?', createdAt: '2026-12-21T01:00:00Z' },
      { id: 'rl-ask', kind: 'secretary_ask', status: 'pending', taskId: 'th-ask', question: '选方案 A 还是 B?', createdAt: '2026-12-21T01:00:00Z' },
    ]
    const proj = projectToStatusWall({ threads, rulings, secBusy: false })
    const byId = new Map(proj.feed.map(item => [item.id, item]))
    expect(byId.get('th-swarm')?.swarmMember).toBe('@frontend')
    expect(byId.get('th-swarm')?.canQuickMerge).toBe(true)
    expect(byId.get('th-wait')?.ruling?.id).toBe('rl-tool')
    expect(byId.get('th-ask')?.ruling).toBeUndefined()

    const fetchMock = vi.fn().mockImplementation(() => jsonResp({ ok: true, branch: 'sec/th-swarm', baseBranch: 'main', mergedCommit: 'abc123' }))
    vi.stubGlobal('fetch', fetchMock)

    const onResolveRuling = vi.fn().mockResolvedValue(undefined)
    const onThreadUpdated = vi.fn()
    const onToast = vi.fn()
    const { host } = await mountComp(StatusWallBoard, {
      columns: proj.columns,
      onOpenThread: vi.fn(),
      onOpenFocus: vi.fn(),
      onResolveRuling,
      onThreadUpdated,
      onToast,
    })

    expect(host.textContent).toContain('@frontend')
    const approveBtn = host.querySelector('[data-testid="wall-approve-rl-tool"]') as HTMLButtonElement
    const rejectBtn = host.querySelector('[data-testid="wall-reject-rl-tool"]') as HTMLButtonElement
    await React.act(async () => { approveBtn.click() })
    await React.act(async () => { rejectBtn.click() })
    expect(onResolveRuling).toHaveBeenNthCalledWith(1, 'rl-tool', 'approve', false, 'once')
    expect(onResolveRuling).toHaveBeenNthCalledWith(2, 'rl-tool', 'reject', false, 'once')

    const mergeBtn = host.querySelector('[data-testid="wall-merge-th-swarm"]') as HTMLButtonElement
    expect(mergeBtn.textContent).toContain('合入')
    await React.act(async () => { mergeBtn.click() })
    expect(mergeBtn.textContent).toContain('确认合入?')
    expect(fetchMock).not.toHaveBeenCalled()

    await React.act(async () => { mergeBtn.click() })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/threads/th-swarm/merge')
    expect(onThreadUpdated).toHaveBeenCalledTimes(1)
  })

  it('SwarmBoardPanel 打开蜂群全宽大屏总览浮层（展示 diffStat 与 #seq 消息流，Esc 关闭）', async () => {
    const { SwarmBoardPanel } = await loadMod<{ SwarmBoardPanel: unknown }>('app/src/components/dock/SwarmBoardPanel.tsx')
    const swarm: SwarmSummaryView = {
      id: 'sw-1', title: 'UI 攻坚蜂群', workspaceId: 'ws-1', goal: '完成 Phase 3', status: 'active',
      headSeq: 1, autoTurnsSinceHuman: 0, maxAutoTurns: 6,
      createdAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T01:00:00Z',
      workingCount: 0, waitingCount: 1,
      members: [{
        swarmId: 'sw-1', name: 'ui', role: 'author', threadId: 'th-ui', harness: 'pi',
        editMode: 'worktree', branch: 'sec/th-ui', state: 'waiting', lastReadSeq: 1, brief: '打磨宽屏面板',
        createdAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T01:00:00Z',
      }],
    }
    const posts: SwarmPostView[] = [{
      seq: 1, swarmId: 'sw-1', channel: 'main', sender: 'ui', text: '宽屏总览已就绪',
      mentions: [], createdAt: '2026-12-21T01:00:00Z',
    }]
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/swarms/sw-1')) return jsonResp({ swarm, posts })
      return jsonResp({})
    }))

    const { host } = await mountComp(SwarmBoardPanel, {
      swarms: [swarm],
      recentPosts: posts,
      selectedSwarmId: 'sw-1',
      threads: [makeThread({ id: 'th-ui', diffStat: { additions: 12, deletions: 3, files: 2 }, editMode: 'worktree', branch: 'sec/th-ui' })],
      harnesses: [],
      providers: [],
      onSelectSwarm: vi.fn(),
      onSwarmUpdated: vi.fn(),
      onOpenThread: vi.fn(),
      onToast: vi.fn(),
    })

    const wideBtn = host.querySelector('[data-testid="swarm-wide-btn"]') as HTMLButtonElement
    expect(wideBtn).toBeTruthy()
    await React.act(async () => { wideBtn.click() })

    const dlg = host.querySelector('[role="dialog"][aria-label="蜂群大屏总览"]')
    expect(dlg).toBeTruthy()
    expect(dlg?.textContent).toContain('@ui')
    expect(dlg?.textContent).toContain('+12')
    expect(dlg?.textContent).toContain('-3')
    expect(dlg?.textContent).toContain('宽屏总览已就绪')

    await React.act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(host.querySelector('[role="dialog"][aria-label="蜂群大屏总览"]')).toBeNull()
  })

  it('PersistentScriptChips 正确探测 package.json 验证脚本并支持开关切换', async () => {
    const { extractVerifyScriptPresets, PersistentScriptChips } = await loadMod<{
      extractVerifyScriptPresets: (raw: string) => readonly { name: string; command: string }[]
      PersistentScriptChips: unknown
    }>('app/src/components/dock/PersistentScriptChips.tsx')

    expect(extractVerifyScriptPresets('not-json')).toEqual([])
    expect(extractVerifyScriptPresets(JSON.stringify({
      packageManager: 'pnpm@11.0.0',
      scripts: { build: 'tsc', test: 'vitest', typecheck: 'tsc --noEmit', dev: 'vite' },
    }))).toEqual([
      { name: 'typecheck', command: 'pnpm typecheck' },
      { name: 'test', command: 'pnpm test' },
      { name: 'build', command: 'pnpm build' },
    ])
    expect(extractVerifyScriptPresets(JSON.stringify({ scripts: { lint: 'eslint .' } }))).toEqual([
      { name: 'lint', command: 'npm run lint' },
    ])
    expect(extractVerifyScriptPresets(JSON.stringify({ packageManager: 'bun@1.2.0', scripts: { check: 'tsc' } }))).toEqual([
      { name: 'check', command: 'bun run check' },
    ])

    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/workspaces/ws-1/file')) {
        return jsonResp({
          path: 'package.json', name: 'package.json', size: 120, kind: 'text',
          content: JSON.stringify({ packageManager: 'pnpm@11.0.0', scripts: { typecheck: 'tsc --noEmit', lint: 'eslint .', dev: 'vite' } }),
        })
      }
      return jsonResp({})
    }))

    const onToggleCommand = vi.fn()
    const { host } = await mountComp(PersistentScriptChips, {
      workspaceId: 'ws-1', threadId: 'th-1', commandsText: 'pnpm lint', onToggleCommand,
    })

    const bar = host.querySelector('[data-testid="persist-script-chips"]')
    expect(bar).toBeTruthy()
    const tcBtn = host.querySelector('[data-testid="persist-script-chip-typecheck"]') as HTMLButtonElement
    const lintBtn = host.querySelector('[data-testid="persist-script-chip-lint"]') as HTMLButtonElement
    expect(tcBtn.getAttribute('aria-pressed')).toBe('false')
    expect(lintBtn.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('[data-testid="persist-script-chip-dev"]')).toBeNull()

    await React.act(async () => { tcBtn.click() })
    expect(onToggleCommand).toHaveBeenCalledWith('pnpm typecheck')
  })

  it('DiffTableView 支持单文件已阅标记、统计进度并在文件改动后自动复位', async () => {
    const { DiffTableView } = await loadMod<{ DiffTableView: unknown }>('app/src/components/dock/DiffTableView.tsx')
    const makeDiff = (aAdd: number): StructuredDiff => ({
      forkPoint: 'abc', baseBranch: 'main', totalAdditions: aAdd + 1, totalDeletions: 1,
      files: [
        { path: 'src/a.ts', status: 'M', additions: aAdd, deletions: 1, patch: '@@ -1,1 +1,2 @@\n-old\n+new', truncated: false },
        { path: 'src/b.ts', status: 'A', additions: 1, deletions: 0, patch: '@@ -0,0 +1,1 @@\n+hello', truncated: false },
      ],
    })

    const { host, renderWith } = await mountComp(DiffTableView, {
      diff: makeDiff(2),
      loading: false,
      viewMode: 'unified',
      onViewModeChange: vi.fn(),
      selectedPath: 'src/a.ts',
      onSelectPath: vi.fn(),
    })

    const progress = () => host.querySelector('[data-testid="diff-viewed-progress"]')?.textContent?.trim()
    expect(progress()).toBe('已阅 0/2')

    const btnA = host.querySelector('[data-testid="diff-file-viewed-src/a.ts"]') as HTMLButtonElement
    const btnB = host.querySelector('[data-testid="diff-file-viewed-src/b.ts"]') as HTMLButtonElement
    await React.act(async () => { btnA.click() })
    expect(btnA.getAttribute('aria-pressed')).toBe('true')
    expect(progress()).toBe('已阅 1/2')

    await React.act(async () => { btnB.click() })
    expect(btnB.getAttribute('aria-pressed')).toBe('true')
    expect(progress()).toBe('已阅 2/2')

    await renderWith({
      diff: makeDiff(4),
      loading: false,
      viewMode: 'unified',
      onViewModeChange: vi.fn(),
      selectedPath: 'src/a.ts',
      onSelectPath: vi.fn(),
    })
    expect((host.querySelector('[data-testid="diff-file-viewed-src/a.ts"]') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false')
    expect((host.querySelector('[data-testid="diff-file-viewed-src/b.ts"]') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
    expect(progress()).toBe('已阅 1/2')
  })
})
