// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { digestSecretaryFeed } from '../app/src/lib/feed-digest.ts'
import {
  insertOptimisticBossEntry, mergeFeedEntry, removeOptimisticBossEntry,
  shouldClearSecBusyOnChatTerminal, shouldClearSecBusyOnFeed,
} from '../app/src/lib/feed-reducer.ts'
import type { FeedEntry, TaskRecord, ThreadRecord } from '../app/src/types.ts'

const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void }
}

const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const render = async (next: unknown) => {
    await React.act(async () => { root.render(next) })
  }
  await render(el)
  cleanups.push(async () => {
    await React.act(async () => { root.unmount() })
    host.remove()
  })
  return { host, render }
}

function makeTask(over: Partial<TaskRecord> & { id: string }): TaskRecord {
  return {
    title: over.id,
    mode: 'coding',
    status: 'completed',
    workDir: '/tmp/repo',
    createdAt: '2026-12-19T00:00:00.000Z',
    ...over,
  }
}

function makeThread(over: Partial<ThreadRecord> & { id: string }): ThreadRecord {
  return {
    title: over.id,
    harness: 'pi',
    editMode: 'worktree',
    workDir: '/tmp/repo',
    status: 'idle',
    canSteer: true,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...over,
  }
}

describe('v7.8 frontend feed, delivery bar & live activity pulse', () => {
  it('1. folds only exact foldsFeedIds entries across task rework, multi-turn threads, fallback/legacy brf, and aggregates remaining errors', () => {
    const dTask10: FeedEntry = { id: 'deliv-tk-1-10', at: '2026-12-19T01:00:00Z', role: 'system', kind: 'delivery', text: 'fail 1', taskId: 'tk-1', meta: { status: 'error', error: '503 error' } }
    const dTask20: FeedEntry = { id: 'deliv-tk-1-20', at: '2026-12-19T01:01:00Z', role: 'system', kind: 'delivery', text: 'pass 2', taskId: 'tk-1', meta: { status: 'completed', title: '修好登录' } }
    const dTh1: FeedEntry = { id: 'th-rep-th-1-t1', at: '2026-12-19T01:02:00Z', role: 'system', kind: 'delivery', text: 'turn 1', meta: { threadId: 'th-1', status: 'error', error: '503 error' } }
    const dTh2: FeedEntry = { id: 'th-rep-th-1-t2', at: '2026-12-19T01:03:00Z', role: 'system', kind: 'delivery', text: 'turn 2', meta: { threadId: 'th-1', status: 'completed' } }
    const dTh3: FeedEntry = { id: 'th-rep-th-1-t3', at: '2026-12-19T01:04:00Z', role: 'system', kind: 'delivery', text: 'turn 3', meta: { threadId: 'th-1', status: 'completed' } }

    const brfExact: FeedEntry = {
      id: 'brf-exact',
      at: '2026-12-19T01:05:00Z',
      role: 'secretary',
      kind: 'message',
      text: '已修复完成',
      meta: { briefing: true, foldsFeedIds: ['deliv-tk-1-20', 'th-rep-th-1-t2'] },
    }
    const brfFallback: FeedEntry = {
      id: 'brf-fb',
      at: '2026-12-19T01:06:00Z',
      role: 'secretary',
      kind: 'message',
      text: '降级汇报',
      meta: { briefing: true, fallback: true, foldsFeedIds: ['th-rep-th-1-t3'] },
    }
    const brfLegacy: FeedEntry = {
      id: 'brf-old',
      at: '2026-12-19T01:07:00Z',
      role: 'secretary',
      kind: 'message',
      text: '旧汇报',
      meta: { briefing: true, sourceTasks: [{ id: 'tk-1', title: '修好登录', mode: 'coding', status: 'completed' }] },
    }

    // dTask10 (err) and dTh1 (err) become adjacent after dTask20 is folded -> grouped!
    const segs = digestSecretaryFeed([dTask10, dTask20, dTh1, dTh2, dTh3, brfExact, brfFallback, brfLegacy])
    expect(segs.map(s => s.kind)).toEqual(['error_group', 'entry', 'entry', 'entry', 'entry'])
    const errGrp = segs[0]!
    expect(errGrp.kind).toBe('error_group')
    if (errGrp.kind === 'error_group') {
      expect(errGrp.entries.map(e => e.id)).toEqual(['deliv-tk-1-10', 'th-rep-th-1-t1'])
    }
    const segExact = segs[2]!
    expect(segExact.kind).toBe('entry')
    if (segExact.kind === 'entry') {
      expect(segExact.entry.id).toBe('brf-exact')
      expect(segExact.attachedDeliveries?.map(d => d.id)).toEqual(['deliv-tk-1-20', 'th-rep-th-1-t2'])
    }
    // dTh3 was NOT folded by brfFallback
    expect(segs[1]?.kind === 'entry' && segs[1].entry.id).toBe('th-rep-th-1-t3')
  })

  it('2. feed-reducer & useSecretarySend: clientMsgId dedupe, 409 rollback, network retention, ruling/attemptId secBusy guards', async () => {
    const opt: FeedEntry = { id: 'cmsg-abc123', at: '2026-12-19T00:00:00Z', role: 'boss', kind: 'message', text: 'hello', meta: { optimistic: true, clientMsgId: 'cmsg-abc123' } }
    const afterInsert = insertOptimisticBossEntry([], opt)
    expect(afterInsert).toHaveLength(1)
    const serverEntry: FeedEntry = { id: 'boss-srv-1', at: '2026-12-19T00:00:01Z', role: 'boss', kind: 'message', text: 'hello', meta: { clientMsgId: 'cmsg-abc123' } }
    const afterMerge = mergeFeedEntry(afterInsert, serverEntry)
    expect(afterMerge).toHaveLength(1)
    expect(afterMerge[0]?.id).toBe('boss-srv-1')
    expect(removeOptimisticBossEntry(afterInsert, 'cmsg-abc123')).toHaveLength(0)

    expect(shouldClearSecBusyOnFeed({ id: 'r1', at: 't', role: 'secretary', kind: 'ruling', text: 'ask' })).toBe(false)
    expect(shouldClearSecBusyOnFeed({ id: 'm1', at: 't', role: 'secretary', kind: 'message', text: 'done' })).toBe(true)
    expect(shouldClearSecBusyOnChatTerminal('att-new', { attemptId: 'brf-old' })).toBe(false)
    expect(shouldClearSecBusyOnChatTerminal('att-new', { attemptId: 'att-new' })).toBe(true)

    const { ApiHttpError, api } = await loadMod<{ ApiHttpError: new (s: number, m: string) => Error; api: { sendSecretaryChat: (t: string, o?: Record<string, unknown>) => Promise<unknown> } }>('app/src/lib/api.ts')
    const { useSecretarySend } = await loadMod<{ useSecretarySend: (d: Record<string, unknown>) => (p: Record<string, unknown>) => Promise<void> }>('app/src/hooks/useSecretarySend.ts')

    let feedState: FeedEntry[] = []
    const setFeed = vi.fn((updater: FeedEntry[] | ((p: FeedEntry[]) => FeedEntry[])) => {
      feedState = typeof updater === 'function' ? updater(feedState) : updater
    })
    const setSecBusy = vi.fn()
    const flashToast = vi.fn()
    const secBusyRef = { current: false }
    let sendFn!: (p: Record<string, unknown>) => Promise<void>

    function Harness() {
      sendFn = useSecretarySend({
        secBusyRef,
        setSecBusy,
        setSecStream: vi.fn(),
        setSecTools: vi.fn(),
        setFeed: setFeed as never,
        flashToast,
      })
      return null
    }
    await mountEl(React.createElement(Harness))

    // 409 explicit reject -> rollback optimistic entry & rethrow for draft restore
    vi.spyOn(api, 'sendSecretaryChat').mockRejectedValueOnce(new ApiHttpError(409, 'busy'))
    await expect(sendFn({ text: 'msg 409', delivery: 'auto', files: [], attachmentIds: [] })).rejects.toThrow('busy')
    expect(feedState).toHaveLength(0)
    expect(secBusyRef.current).toBe(false)

    // Network error -> keep optimistic entry, do NOT rethrow
    vi.spyOn(api, 'sendSecretaryChat').mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(sendFn({ text: 'msg net', delivery: 'auto', files: [], attachmentIds: [] })).resolves.toBeUndefined()
    expect(feedState).toHaveLength(1)
    expect(feedState[0]?.text).toBe('msg net')
    expect(flashToast).toHaveBeenCalled()

    // Passes clientMsgId to /api/chat
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, text: async () => '{}' })
    vi.stubGlobal('fetch', fetchSpy)
    await api.sendSecretaryChat('hi', { clientMsgId: 'cmsg-test99' })
    expect(JSON.parse(String((fetchSpy.mock.calls[0]![1] as RequestInit).body))).toMatchObject({ text: 'hi', clientMsgId: 'cmsg-test99' })
  })

  it('3. SecretaryDeliveryBar hides internal IDs, stays honest on verification/diffReview, and supports 2-step merge', async () => {
    const { api } = await loadMod<{ api: { mergeTask: (id: string) => Promise<unknown>; mergeThread: (id: string) => Promise<unknown> } }>('app/src/lib/api.ts')
    const { SecretaryDeliveryBar } = await loadMod<{ SecretaryDeliveryBar: unknown }>('app/src/components/timeline/SecretaryDeliveryBar.tsx')
    const { SecretaryFeed } = await loadMod<{ SecretaryFeed: unknown }>('app/src/components/timeline/SecretaryFeed.tsx')
    const mergeTaskSpy = vi.spyOn(api, 'mergeTask').mockResolvedValue({ ok: true })
    const mergeThreadSpy = vi.spyOn(api, 'mergeThread').mockResolvedValue({ ok: true, branch: 'sec/th', baseBranch: 'main', mergedCommit: 'abc' })
    const onOpenTask = vi.fn()
    const onOpenThread = vi.fn()
    const onTaskUpdated = vi.fn()
    const onThreadUpdated = vi.fn()
    const onToast = vi.fn()

    const tkUnverified = makeTask({
      id: 'tk-hide-111',
      title: 'tk-hide-111',
      mode: 'coding',
      editMode: 'worktree',
      branch: 'sec/fix-a',
      delivery: {
        durationMs: 4200,
        changedFiles: ['a.ts', 'b.ts'],
        diffReview: { kind: 'unmeasured', cause: 'observe', harness: 'pi' },
      },
    })
    const tkVerified = makeTask({
      id: 'tk-hide-222',
      title: '只读梳理项目',
      mode: 'readonly',
      delivery: {
        durationMs: 1500,
        verifyResults: [{ command: 'tsc', exitCode: 0 }],
        diffReview: { kind: 'allow', harness: 'codex' },
      },
    })
    const thWorktree = makeThread({
      id: 'th-hide-333',
      title: '重构路由模块',
      harness: 'claude',
      editMode: 'worktree',
      branch: 'sec/route-fix',
      status: 'idle',
      diffStat: { additions: 12, deletions: 4, files: 2 },
    })
    const entry: FeedEntry = {
      id: 'brf-bar-1',
      at: '2026-12-19T02:00:00Z',
      role: 'secretary',
      kind: 'message',
      text: '已完成处理',
      meta: {
        briefing: true,
        sourceTasks: [
          { id: 'tk-hide-111', title: 'tk-hide-111', mode: 'coding', status: 'completed' },
          { id: 'tk-hide-222', title: '只读梳理项目', mode: 'readonly', status: 'completed' },
        ],
        sourceThreads: [{ threadId: 'th-hide-333', title: '重构路由模块', harness: 'claude', status: 'idle' }],
      },
    }

    const { host } = await mountEl(React.createElement(SecretaryDeliveryBar, {
      entry,
      taskMap: new Map([[tkUnverified.id, tkUnverified], [tkVerified.id, tkVerified]]),
      threadMap: new Map([[thWorktree.id, thWorktree]]),
      onOpenTask,
      onOpenThread,
      onTaskUpdated,
      onThreadUpdated,
      onToast,
    }))

    const text = host.textContent ?? ''
    expect(text).not.toContain('tk-hide-111')
    expect(text).not.toContain('tk-hide-222')
    expect(text).not.toContain('th-hide-333')
    expect(host.innerHTML).not.toMatch(/\b(?:tk|th)-hide-\d+/i)
    expect(text).toContain('后台任务')
    expect(text).toContain('只读梳理项目')
    expect(text).toContain('重构路由模块')
    expect(text).toContain('改动 2 文件')
    expect(text).toContain('复核未测')
    expect(text).toContain('复核通过')
    expect(text).toContain('验证通过')
    // Unverified task must NOT emit false green
    expect(host.querySelectorAll('.sec-delivery-chip')[0]?.textContent).not.toContain('验证通过')

    const btns = [...host.querySelectorAll<HTMLButtonElement>('button')]
    await React.act(async () => { btns.find(b => b.textContent?.includes('审阅变更'))?.click() })
    expect(onOpenTask).toHaveBeenCalledWith('tk-hide-111', 'diff')
    await React.act(async () => { btns.find(b => b.textContent?.includes('查看详情'))?.click() })
    expect(onOpenTask).toHaveBeenCalledWith('tk-hide-222', 'brief')
    await React.act(async () => { btns.find(b => b.textContent?.includes('审阅 Diff'))?.click() })
    expect(onOpenThread).toHaveBeenCalledWith('th-hide-333', 'changes')

    // 2-step merge for task & thread
    const mergeTaskBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.textContent?.includes('合并回主干'))[0]!
    await React.act(async () => { mergeTaskBtn.click() })
    expect(mergeTaskBtn.textContent).toContain('确认合入?')
    expect(mergeTaskSpy).not.toHaveBeenCalled()
    await React.act(async () => { mergeTaskBtn.click() })
    expect(mergeTaskSpy).toHaveBeenCalledWith('tk-hide-111')
    expect(onTaskUpdated).toHaveBeenCalled()

    const mergeThreadBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.textContent?.includes('合并回主干'))[0]!
    await React.act(async () => { mergeThreadBtn.click() })
    expect(mergeThreadBtn.textContent).toContain('确认合入?')
    await React.act(async () => { mergeThreadBtn.click() })
    expect(mergeThreadSpy).toHaveBeenCalledWith('th-hide-333')
    expect(onThreadUpdated).toHaveBeenCalled()
    expect(host.textContent).toContain('已合入')

    // Also verify SecretaryFeed boss key stability (no remount on optimistic -> server replacement)
    const { host: feedHost, render: renderFeed } = await mountEl(React.createElement(SecretaryFeed, {
      feed: [{ id: 'cmsg-1', at: 't', role: 'boss', kind: 'message', text: '测试', meta: { optimistic: true, clientMsgId: 'cmsg-1' } }],
      secretaryStreamText: '',
      secretaryTools: [],
    }))
    const firstArticle = feedHost.querySelector('article.msg-user')
    await renderFeed(React.createElement(SecretaryFeed, {
      feed: [{ id: 'boss-srv', at: 't', role: 'boss', kind: 'message', text: '测试', meta: { clientMsgId: 'cmsg-1' } }],
      secretaryStreamText: '',
      secretaryTools: [],
    }))
    expect(feedHost.querySelector('article.msg-user')).toBe(firstArticle)
  })

  it('4. LiveActivityBar + useLiveActivityPulse: idle hidden, live tool/phase updates without task.text, zero inline style', async () => {
    const { useLiveActivityPulse } = await loadMod<{ useLiveActivityPulse: (t: TaskRecord[], th: ThreadRecord[]) => { items: unknown[]; onBusEvent: (ev: Record<string, unknown>) => void } }>('app/src/hooks/useLiveActivityPulse.ts')
    const { LiveActivityBar } = await loadMod<{ LiveActivityBar: unknown }>('app/src/components/timeline/LiveActivityBar.tsx')
    const onOpenTask = vi.fn()
    const onOpenThread = vi.fn()
    let pulseRef!: { items: unknown[]; onBusEvent: (ev: Record<string, unknown>) => void }

    function PulseHarness(p: { tasks: TaskRecord[]; threads: ThreadRecord[] }) {
      pulseRef = useLiveActivityPulse(p.tasks, p.threads)
      return React.createElement(LiveActivityBar, { items: pulseRef.items, onOpenTask, onOpenThread })
    }

    const { host, render } = await mountEl(React.createElement(PulseHarness, { tasks: [], threads: [] }))
    expect(host.innerHTML).toBe('')

    const nowIso = new Date().toISOString()
    const activeTask = makeTask({ id: 'tk-pulse-1', title: '排查构建', status: 'running', phase: 'running', createdAt: nowIso })
    const activeThread = makeThread({ id: 'th-pulse-2', title: '修样式', status: 'running', updatedAt: nowIso })
    await render(React.createElement(PulseHarness, { tasks: [activeTask], threads: [activeThread] }))

    expect(host.textContent).toContain('排查构建')
    expect(host.textContent).toContain('修样式')
    expect(host.textContent).not.toContain('tk-pulse-1')
    expect(host.textContent).not.toContain('th-pulse-2')
    expect(host.innerHTML).not.toMatch(/style\s*=/)

    await React.act(async () => {
      pulseRef.onBusEvent({ seq: 1, at: nowIso, type: 'task.text', data: { id: 'tk-pulse-1', text: 'SHOULD_NOT_APPEAR' } })
      pulseRef.onBusEvent({ seq: 2, at: nowIso, type: 'task.phase', data: { id: 'tk-pulse-1', phase: 'verifying' } })
    })
    expect(host.textContent).toContain('验证中')
    expect(host.textContent).not.toContain('SHOULD_NOT_APPEAR')

    await React.act(async () => {
      pulseRef.onBusEvent({ seq: 3, at: nowIso, type: 'task.tool', data: { id: 'tk-pulse-1', phase: 'start', toolName: 'bash', summary: 'pnpm typecheck' } })
      pulseRef.onBusEvent({ seq: 4, at: nowIso, type: 'thread.item', data: { threadId: 'th-pulse-2', item: { id: 'i1', createdAt: nowIso, kind: 'tool_call', name: 'read', category: 'read', status: 'running', summary: 'timeline.css' } } })
    })
    expect(host.textContent).toContain('bash · pnpm typecheck')
    expect(host.textContent).toContain('read · timeline.css')

    const buttons = [...host.querySelectorAll<HTMLButtonElement>('button.live-activity-item')]
    await React.act(async () => { buttons[0]?.click() })
    expect(onOpenTask).toHaveBeenCalledWith('tk-pulse-1')
    await React.act(async () => { buttons[1]?.click() })
    expect(onOpenThread).toHaveBeenCalledWith('th-pulse-2')
  })

  it('5. static hygiene: all touched/new files <= 300 non-empty lines, <= 15% comments, zero inline styles/hexes', () => {
    const rels = [
      'app/src/types.ts',
      'app/src/lib/api.ts',
      'app/src/lib/feed-reducer.ts',
      'app/src/lib/feed-digest.ts',
      'app/src/hooks/useSecretarySend.ts',
      'app/src/hooks/useWorkbenchData.ts',
      'app/src/hooks/useLiveActivityPulse.ts',
      'app/src/components/timeline/DeliveryReceiptCard.tsx',
      'app/src/components/timeline/SecretaryDeliveryBar.tsx',
      'app/src/components/timeline/SecretaryFeed.tsx',
      'app/src/components/timeline/LiveActivityBar.tsx',
      'app/src/components/timeline/TimelineList.tsx',
      'app/src/components/DesktopSessionStage.tsx',
      'app/src/components/mobile/MobileSessionScreen.tsx',
      'app/src/components/mobile/MobileWorkbenchShell.tsx',
      'app/src/components/governance/SettingsRoutingPanel.tsx',
      'app/src/App.tsx',
    ]
    for (const rel of rels) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8')
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0)
      expect(nonEmpty.length, `${rel} lines`).toBeLessThanOrEqual(300)
      const comments = nonEmpty.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l)).length
      expect(comments / nonEmpty.length, `${rel} comment ratio`).toBeLessThanOrEqual(0.15)
      const hexCheck = rel === 'app/src/App.tsx' ? src.replace(/.*meta\[name="theme-color"\].*/g, '') : src
      expect(src, `${rel} inline style`).not.toMatch(/style\s*=|style=\{\{|cssText/)
      expect(hexCheck, `${rel} hex color`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(src, `${rel} alert/confirm`).not.toMatch(/\bwindow\.(alert|confirm)\s*\(/)
    }
    expect(readFileSync(join(process.cwd(), 'app/src/styles/timeline.css'), 'utf8')).not.toMatch(/#[0-9a-fA-F]{3,8}\b|transition\s*:\s*all\b/i)
  })
})
