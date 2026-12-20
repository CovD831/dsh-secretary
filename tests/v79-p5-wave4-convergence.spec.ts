// @vitest-environment jsdom
/** v7.9.1 Wave 4 收敛修复单测：简报隐藏 task_status、m3 topicKey 覆盖、Dreamer 跨批 m1 防撞、ruling 去重、unmeasured 返工解冻与合入边界。 */
import { createRequire } from 'node:module'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { digestSecretaryFeed } from '../app/src/lib/feed-digest.ts'
import { canMergeTaskWorktree, isTaskUnmergedWorktree } from '../app/src/lib/summary-cleaner.ts'
import type { FeedEntry, TaskRecord } from '../app/src/types.ts'
import {
  createSecretaryMemoryPolicy, EpochMemoryInjector, MemoryDreamer, MemoryFtsIndex, MemoryWriter, readMemoryPage,
} from '../src/memory/index.ts'
import { BriefingExecutor } from '../src/runtime/briefing-executor.ts'
import { buildTaskBriefingPrompt } from '../src/runtime/briefing-prompts.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { WorkItemManager } from '../src/runtime/work-items.ts'
import type { TaskRecord as RuntimeTaskRecord } from '../src/runtime/worker-guard.ts'
import { createSpineAppender, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import type { TraceEvent, TracePersistenceLike } from '../src/trace/types.ts'

const temps: string[] = []
const stores: StateStore[] = []
const cleanups: Array<() => void | Promise<void>> = []

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  while (stores.length) stores.pop()!.close()
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

const mkTmp = (prefix: string): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(d)
  return d
}

const makeTask = (over: Partial<TaskRecord> & { id: string }): TaskRecord => ({
  title: over.id,
  mode: 'coding',
  status: 'completed',
  workDir: '/tmp/repo',
  editMode: 'worktree',
  branch: `sec/${over.id}`,
  createdAt: '2026-12-19T12:00:00.000Z',
  ...over,
})

function makeMockPersistence(sessionId: string, events: TraceEvent[]): TracePersistenceLike {
  return {
    flush: async () => undefined,
    open: async () => ({
      read: async (offset: number, limit: number) => ({ events: events.slice(offset, offset + limit), total: events.length }),
      [Symbol.asyncDispose]: async () => undefined,
    }) as never,
    listSessions: () => [sessionId],
  } as unknown as TracePersistenceLike
}

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => {
    await React.act(async () => { root.unmount() })
    host.remove()
  })
  return { host }
}

describe('v7.9.1 Wave 4 convergence fixes', () => {
  it('1. BriefingExecutor keeps active tool list stable for KV cache & resets inFlight on finish/error; task_status rejects during briefing', async () => {
    const activeTools = ['run_readonly', 'run_task', 'task_status', 'ask_boss']
    const seenDuringPrompt: string[][] = []
    const inFlightDuringPrompt: boolean[] = []
    let setCalls = 0
    let listener: ((ev: unknown) => void) | undefined
    let shouldThrow = false

    const session = {
      getActiveToolNames: () => [...activeTools],
      setActiveToolsByName: () => { setCalls += 1 },
      subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
      prompt: async () => {
        inFlightDuringPrompt.push(exec.isInFlight())
        seenDuringPrompt.push([...activeTools])
        if (shouldThrow) throw new Error('upstream boom')
        listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '简报结论' } })
        listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } })
      },
    } as never

    const feeds: unknown[] = []
    const exec = new BriefingExecutor({
      bus: new RuntimeEventBus(),
      now: () => new Date('2026-12-19T12:00:00.000Z'),
      hasSecretaryModel: () => true,
      ensureSession: async () => session,
      getLeafId: () => 'leaf-1',
      rollbackPreempted: async () => undefined,
      abortSession: async () => undefined,
      appendFeed: e => feeds.push(e),
      isClosed: () => false,
    })

    const doneTask: RuntimeTaskRecord = {
      id: 'tk-1', title: '查目录', mode: 'readonly', prompt: '查看仓库目录', editMode: 'readonly',
      status: 'failed', workDir: '/tmp/repo', error: '缺少 .venv', createdAt: '2026-12-19T11:59:00.000Z',
    }
    const res1 = await exec.run([doneTask])
    expect(res1).toBe('done')
    expect(seenDuringPrompt[0]).toContain('task_status')
    expect(setCalls).toBe(0)
    expect(inFlightDuringPrompt[0]).toBe(true)
    expect(exec.isInFlight()).toBe(false)
    expect(feeds.length).toBe(1)

    shouldThrow = true
    await exec.run([doneTask])
    expect(exec.isInFlight()).toBe(false)
    expect(setCalls).toBe(0)

    const tools = buildSecretaryTools({
      memoryDir: mkTmp('v79-brf-'), tasks: { list: () => [doneTask], get: () => doneTask } as never, rulings: {} as never,
      memory: {} as never, ftsIndex: {} as never, transcriptFts: {} as never, epochInjector: {} as never,
      appender: { append: () => ({ seq: 1 }) } as never, now: () => new Date(),
      getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
      isBriefingInFlight: () => true,
    })
    const tsTool = tools.find(t => t.name === 'task_status')!
    const textOfTs = (res: { content: Array<{ type: string; text?: string }> }) => String(res.content[0]?.text ?? '')
    const tsRes = JSON.parse(textOfTs(await tsTool.execute('t1', {}, undefined, undefined, undefined as never))) as { skipped?: boolean }
    expect(tsRes.skipped).toBe(true)

    const promptText = buildTaskBriefingPrompt([doneTask])
    expect(promptText).toContain('⚠️ 终态警告')
    expect(promptText).toContain('绝不能在本条消息里回答别的问题、汇报未列在下方的新任务或调 task_status 查其他任务')
  })

  it('2. memory_write requires topicKey for m3 workspace rules (with slug fallback) and supersedes on mind-change', async () => {
    const dir = mkTmp('v79-p5-m3-')
    const store = new StateStore(join(dir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const lock = new GitRepoLock(), memDir = join(dir, 'memory')
    let now = new Date('2026-12-19T12:00:00.000Z')
    const appender = createSpineAppender(store, { kick: () => {} })
    const writer = new MemoryWriter({ dir: memDir, lock, now: () => now })
    const ftsIndex = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(dir, 'fts.sqlite'), now: () => now })
    await writer.init(); await ftsIndex.open()
    const epochInjector = new EpochMemoryInjector({
      memoryDir: memDir, memoryRepoLock: lock, policy: createSecretaryMemoryPolicy('sec'),
      ftsIndex, memory: writer, appender, now: () => now,
    })

    let lastBoss = '记住秘书项目约定：前端状态放顶层单个钩子'
    const tools = buildSecretaryTools({
      memoryDir: memDir, tasks: { list: () => [], get: () => undefined } as never, rulings: {} as never,
      memory: writer, ftsIndex, transcriptFts: {} as never, epochInjector, appender, now: () => now,
      getSessionFile: () => undefined, getLastBossText: () => lastBoss, appendFeed: () => undefined,
    })
    const memWrite = tools.find(t => t.name === 'memory_write')!
    const textOf = (res: { content: Array<{ type: string; text?: string }> }) => String((res.content[0] as { text: string }).text)

    const miss = JSON.parse(textOf(await memWrite.execute('m0', {
      layer: 'm3', workspaceKey: 'dsh-secretary', statement: '前端状态放顶层单个钩子', verbatimQuote: '前端状态放顶层单个钩子',
    }, undefined, undefined, undefined as never))) as { ok: boolean; reason: string; activeTopics: unknown[] }
    expect(miss).toMatchObject({ ok: false, reason: 'missing-topic-key', activeTopics: [] })

    const acc1 = JSON.parse(textOf(await memWrite.execute('m1', {
      layer: 'm3', workspaceKey: 'dsh-secretary', slug: 'frontend-state-architecture',
      statement: '前端状态放顶层单个钩子', verbatimQuote: '前端状态放顶层单个钩子',
    }, undefined, undefined, undefined as never))) as { kind: string; entry: { id: string; topicKey?: string } }
    expect(acc1.kind).toBe('accepted')
    expect(acc1.entry.topicKey).toBe('frontend-state-architecture')

    lastBoss = '改主意了，按职责拆成多个独立小钩子'
    const miss2 = JSON.parse(textOf(await memWrite.execute('m2', {
      layer: 'm3', workspaceKey: 'dsh-secretary', statement: '按职责拆成多个独立小钩子', verbatimQuote: '按职责拆成多个独立小钩子',
    }, undefined, undefined, undefined as never))) as { activeTopics: Array<{ topicKey: string; statement: string }> }
    expect(miss2.activeTopics).toEqual([{ topicKey: 'frontend-state-architecture', statement: '前端状态放顶层单个钩子' }])

    now = new Date('2026-12-19T12:01:00.000Z')
    const acc2 = JSON.parse(textOf(await memWrite.execute('m3', {
      layer: 'm3', workspaceKey: 'dsh-secretary', topicKey: 'frontend-state-architecture',
      statement: '按职责拆成多个独立小钩子', verbatimQuote: '按职责拆成多个独立小钩子',
    }, undefined, undefined, undefined as never))) as { kind: string; supersededIds: string[] }
    expect(acc2.kind).toBe('accepted')
    expect(acc2.supersededIds).toEqual([acc1.entry.id])
    ftsIndex.close()
  })

  it('3. MemoryDreamer seeds M1 topic counts from persisted M1 pages across batches and skips duplicate M1 statements', async () => {
    const dir = mkTmp('v79-p5-dream-')
    const store = new StateStore(join(dir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const lock = new GitRepoLock(), memDir = join(dir, 'memory')
    const now = new Date('2026-12-19T12:00:00.000Z')
    const appender = createSpineAppender(store, { kick: () => {} })
    const writer = new MemoryWriter({ dir: memDir, lock, now: () => now })
    const ftsIndex = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(dir, 'fts.sqlite'), now: () => now })
    await writer.init(); await ftsIndex.open()

    const rawEvents = [
      { seq: 1, time: now.getTime(), type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '秘书项目最近五次提交主要改了像素工坊。最近提交分三波包含v7.8大同步。' }], source: { kind: 'user' } } },
    ] as unknown as TraceEvent[]
    let round = 1
    const dreamer = new MemoryDreamer({
      memoryDir: memDir, persistence: makeMockPersistence('s-m1', rawEvents), ftsIndex, memory: writer, appender,
      policy: createSecretaryMemoryPolicy('s-m1'),
      getCursors: () => store.get('dream-cursors' as never) ?? {},
      saveCursors: c => store.set('dream-cursors' as never, c),
      now: () => now,
      extractFn: async () => round === 1
        ? { ok: true, model: 'mock', candidates: [{ layer: 'm1', topicKey: 'secretary-recent-commits', statement: '秘书项目最近五次提交主要改了像素工坊。', sourceSeq: 1, verbatimQuote: '最近五次提交主要改了像素工坊' }] }
        : {
          ok: true, model: 'mock',
          candidates: [
            { layer: 'm1', topicKey: 'secretary-recent-commits', statement: '秘书项目最近五次提交主要改了像素工坊。', sourceSeq: 1, verbatimQuote: '最近五次提交主要改了像素工坊' },
            { layer: 'm1', topicKey: 'secretary-recent-commits', statement: '秘书项目近期提交主要分三波包含v7.8大同步。', sourceSeq: 1, verbatimQuote: '最近提交分三波包含v7.8大同步' },
          ],
        },
    })

    const r1 = await dreamer.runNow({ sessionId: 's-m1', force: true, runDeep: false })
    expect(r1.accepted).toBe(1)
    round = 2
    store.set('dream-cursors' as never, {})
    const r2 = await dreamer.runNow({ sessionId: 's-m1', force: true, runDeep: false })
    expect(r2.accepted).toBe(1)
    expect(r2.conflicted).toBe(0)
    const ledger = await readMemoryPage(memDir, 'm6/ledger.md')
    expect(ledger?.layer === 'm6' ? ledger.items.filter(i => i.kind === 'conflict') : []).toHaveLength(0)
    ftsIndex.close()
  })

  it('4. digestSecretaryFeed suppresses duplicate ruling bubble before secretary message while keeping standalone rulings', () => {
    const entries: FeedEntry[] = [
      { id: 'ask-rl-1', at: 't1', role: 'secretary', kind: 'ruling', text: '选哪个方案？', rulingId: 'rl-1' },
      { id: 'brf-1', at: 't2', role: 'secretary', kind: 'message', text: '已生成建议方案，决策卡在下方。', meta: { briefing: true } },
      { id: 'boss-1', at: 't3', role: 'boss', kind: 'message', text: '选 A' },
      { id: 'ask-rl-2', at: 't4', role: 'secretary', kind: 'ruling', text: '独立历史问题？', rulingId: 'rl-2' },
    ]
    const segs = digestSecretaryFeed(entries)
    const ids = segs.map(s => (s.kind === 'entry' ? s.entry.id : s.groupKey))
    expect(ids).toEqual(['brf-1', 'boss-1', 'ask-rl-2'])
  })

  it('5. run_task rework clears stale unpinned acceptance; SecretaryDeliveryBar handles failed/unmeasured badges & safe unmeasured merge', async () => {
    const root = mkTmp('v79-p5-wt-')
    const bus = new RuntimeEventBus(), store = new StateStore(join(root, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const appender = createSpineAppender(store, { kick: () => {} })
    const workItems = new WorkItemManager(store, bus, () => new Date())
    const wi = workItems.create({
      title: '改文档',
      workspaceId: 'ws1',
      acceptance: { items: [{ id: 'ac-1', criterion: '旧测试', command: 'missing-cmd-xyz' }], protectedPaths: [] },
    })
    const stubRunner = {
      list: () => [],
      get: () => undefined,
      start: async (inp: { workItemId?: string; title: string }) => ({
        id: 'tk-rework-2', mode: 'coding', title: inp.title, prompt: '改短', workDir: root,
        editMode: 'worktree', branch: 'sec/tk-1', workspaceId: 'ws1', status: 'queued',
        ...(inp.workItemId ? { workItemId: inp.workItemId } : {}),
        createdAt: '2026-12-19T12:00:00.000Z',
      }),
    } as never
    const lock = new GitRepoLock(), memDir = join(root, 'mem')
    const writer = new MemoryWriter({ dir: memDir, lock, now: () => new Date() })
    await writer.init()
    const fts = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(root, 'fts.sqlite'), now: () => new Date() })
    await fts.open()
    const tools = buildSecretaryTools({
      memoryDir: memDir, tasks: stubRunner, rulings: {} as never, workItems, memory: writer, ftsIndex: fts,
      transcriptFts: {} as never, epochInjector: {} as never, appender, now: () => new Date(),
      getSessionFile: () => undefined, getLastBossText: () => '改短一点', appendFeed: () => undefined,
    })
    const runTask = tools.find(t => t.name === 'run_task')!
    await runTask.execute('c1', { title: '返工改短', prompt: '改短', workspace: 'ws1', workItemId: wi.id }, undefined, undefined, undefined as never)
    expect(workItems.get(wi.id)?.acceptance).toBeUndefined()
    fts.close()

    const unmeasuredTask = makeTask({
      id: 'tk-unm-1',
      status: 'failed',
      error: '缺少 .venv',
      delivery: {
        summary: 'ok',
        changedFiles: ['README.md'],
        verifyResults: [],
        diffReview: { kind: 'allow', cause: 'safe', harness: 'pi' },
        acceptanceReport: {
          round: 1, maxRounds: 2, overall: 'unmeasured', haltedReason: 'unmeasured',
          deterministic: { passed: 0, failed: 0, unmeasured: 1, nonDiscriminative: 0, total: 1 },
          rubric: { passed: 1, failed: 0, unmeasured: 0, nonDiscriminative: 0, total: 1 },
          items: [], failureFingerprints: [], at: '2026-12-19T12:00:00.000Z',
        },
      },
    })
    const realFailTask = makeTask({
      id: 'tk-fail-1',
      status: 'failed',
      error: 'test failed',
      delivery: {
        summary: 'fail',
        changedFiles: ['src/a.ts'],
        verifyResults: [],
        acceptanceReport: {
          round: 1, maxRounds: 2, overall: 'fail', haltedReason: '2-strike',
          deterministic: { passed: 0, failed: 1, unmeasured: 0, nonDiscriminative: 0, total: 1 },
          rubric: { passed: 0, failed: 0, unmeasured: 0, nonDiscriminative: 0, total: 0 },
          items: [], failureFingerprints: ['deterministic:fail'], at: '2026-12-19T12:00:00.000Z',
        },
      },
    })
    const denyDiffTask = makeTask({
      ...unmeasuredTask,
      id: 'tk-deny-1',
      delivery: { ...unmeasuredTask.delivery!, diffReview: { kind: 'deny', cause: 'blocked', harness: 'pi' } },
    })

    expect(isTaskUnmergedWorktree(unmeasuredTask)).toBe(false)
    expect(canMergeTaskWorktree(unmeasuredTask)).toBe(true)
    expect(canMergeTaskWorktree(realFailTask)).toBe(false)
    expect(canMergeTaskWorktree(denyDiffTask)).toBe(false)

    const { SecretaryDeliveryBar } = await loadMod<{ SecretaryDeliveryBar: unknown }>('app/src/components/timeline/SecretaryDeliveryBar.tsx')
    const { host } = await mountEl(React.createElement(SecretaryDeliveryBar, {
      entry: {
        id: 'brf-unm', at: 't', role: 'secretary', kind: 'message', text: '存在未测项',
        meta: { briefing: true, sourceTasks: [{ id: unmeasuredTask.id, title: '改文档', mode: 'coding', status: 'failed' }, { id: realFailTask.id, title: '修逻辑', mode: 'coding', status: 'failed' }] },
      },
      taskMap: new Map([[unmeasuredTask.id, unmeasuredTask], [realFailTask.id, realFailTask]]),
      threadMap: new Map(),
    }))
    const chips = [...host.querySelectorAll('.sec-delivery-chip')]
    expect(chips[0]?.textContent).toContain('存在未测项')
    expect(chips[0]?.textContent).toContain('合并回主干')
    expect(chips[1]?.textContent).toContain('未完成验证')
    expect(chips[1]?.textContent).not.toContain('合并回主干')
  })
})
