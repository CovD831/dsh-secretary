/** v7.9 Packet 4 红绿验收：未合并 Worktree 续改、anti-spin task_status 阻断、提示词去黑话与 m2/m1 记忆主题防撞。 */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSecretaryMemoryPolicy, createTextDreamExtractor, EpochMemoryInjector,
  MemoryDreamer, MemoryFtsIndex, MemoryWriter, readMemoryPage,
} from '../src/memory/index.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { buildTaskBriefingPrompt, SECRETARY_SYSTEM } from '../src/runtime/briefing-prompts.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { createSecretaryMemoryExtension, runBossChatWithQueueDrain } from '../src/runtime/secretary-context.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import type { TaskRecord } from '../src/runtime/worker-guard.ts'
import { TaskRunner } from '../src/runtime/workers.ts'
import { createSpineAppender, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import type { TraceEvent, TracePersistenceLike } from '../src/trace/types.ts'

const temps: string[] = []
const stores: StateStore[] = []
const runners: TaskRunner[] = []

afterEach(async () => {
  while (runners.length) await runners.pop()!.shutdown()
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

const makeTask = (id: string, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id, mode: 'coding', title: `任务 ${id}`, prompt: 'p', workDir: '/tmp/wt', editMode: 'worktree',
  branch: `sec/${id}`, workspaceId: 'ws-a', status: 'completed', createdAt: '2026-12-19T10:00:00.000Z',
  ...overrides,
})

const mockCtx = (preambleText?: string) => preambleText === undefined
  ? undefined
  : ({ sessionManager: { getBranch: () => [{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: preambleText }] } }] } })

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

describe('v7.9 Packet 4: rework continuation, anti-spin & memory de-collision', () => {
  it('1. run_task always returns workItemId (falling back to rec.id) and reuses unmerged worktree via tk-id', async () => {
    const root = mkTmp('v79-p4-wt-')
    const repo = join(root, 'repo'), binDir = join(root, 'bin'), stateDir = join(root, 'state')
    mkdirSync(repo, { recursive: true }); mkdirSync(binDir, { recursive: true }); mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(repo, 'app.txt'), 'init\n', 'utf8')
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 't@local'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })

    const fakeCli = join(binDir, 'claude-mock')
    writeFileSync(fakeCli, `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = process.argv[process.argv.length - 1] || '';
const m = /WRITE:([^=\\s]+)=([^\\s]+)/.exec(prompt);
if (m) fs.writeFileSync(m[1], m[2] + '\\n', 'utf8');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: 'OK' }));
`, 'utf8')
    chmodSync(fakeCli, 0o755)

    const store = new StateStore(join(stateDir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus(), appender = createSpineAppender(store, { kick: () => {} })
    const providers = await ProviderManager.create(stateDir)
    const rulings = new RulingManager(store, appender, bus)
    const settings = SettingsSchema.parse({
      workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
      harnesses: { defaults: { coding: 'claude', readonly: 'claude' }, overrides: { claude: { command: fakeCli } } },
    } satisfies Partial<Settings>)
    const runner = new TaskRunner({
      stateDir, sessionsDir: join(stateDir, 'sessions'), memoryDir: join(stateDir, 'memory'),
      store, appender, bus, providers, rulings, getSettings: () => settings, getDiffReviewStage: () => 'disabled',
    })
    runners.push(runner)

    const tools = buildSecretaryTools({
      memoryDir: join(stateDir, 'memory'), tasks: runner, rulings, memory: {} as never,
      ftsIndex: {} as never, transcriptFts: {} as never, epochInjector: {} as never, appender,
      now: () => new Date(), getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
    })
    const runTask = tools.find(t => t.name === 'run_task')!
    const wiSchema = ((runTask.parameters as { properties?: Record<string, { description?: string }> }).properties?.workItemId)
    expect(wiSchema?.description).toContain('继续修改同一未合并改动时')

    const r1 = await runTask.execute('c1', { title: '初次修改', prompt: 'WRITE:first.txt=v1', workspace: 'ws1' }, undefined, undefined, undefined as never)
    const p1 = JSON.parse((r1.content[0] as { text: string }).text) as { taskId: string; workItemId?: string }
    expect(p1.workItemId).toBe(p1.taskId)
    const done1 = (await runner.waitFor(p1.taskId))!
    expect(done1.status).toBe('completed')

    const r2 = await runTask.execute('c2', { title: '继续微调', prompt: 'WRITE:second.txt=v2', workItemId: p1.workItemId }, undefined, undefined, undefined as never)
    const p2 = JSON.parse((r2.content[0] as { text: string }).text) as { taskId: string; workItemId?: string; branch?: string }
    expect(p2.taskId).toBe(p1.taskId)
    expect(p2.workItemId).toBe(p1.taskId)
    expect(p2.branch).toBe(done1.branch)
    const done2 = (await runner.waitFor(p2.taskId))!
    expect(readFileSync(join(done2.workDir, 'first.txt'), 'utf8')).toBe('v1\n')
    expect(readFileSync(join(done2.workDir, 'second.txt'), 'utf8')).toBe('v2\n')
  }, 20_000)

  it('2. before_agent_start injects latest 3 unmerged finished coding worktrees (latest first) and skips when empty; queue drain trims newlines', async () => {
    const store = new StateStore(':memory:'); stores.push(store)
    let taskList: TaskRecord[] = [
      makeTask('tk-ro', { mode: 'readonly', editMode: 'readonly' }),
      makeTask('tk-run', { status: 'running' }),
      makeTask('tk-merged', { worktreeMergedAt: '2026-12-19T10:05:00.000Z' }),
      makeTask('tk-clean', { worktreeCleanedAt: '2026-12-19T10:06:00.000Z' }),
      makeTask('tk-inplace', { editMode: 'in-place', branch: undefined }),
    ]
    const ext = createSecretaryMemoryExtension({
      epochInjector: { residentSection: () => '', prepareTurnDelta: async () => ({ text: '', includedIds: [], droppedIds: [], timedOut: false, latencyMs: 1 }), onCompactionEnded: async () => ({ residentText: '', anchorText: '', epoch: 1 }) },
      store, tasks: { get: id => taskList.find(t => t.id === id), list: () => taskList }, rulings: { list: () => [] },
      waitForPendingDistill: async () => undefined, getWorkspaces: () => [], getSessionId: () => 's1',
    })
    let beforeStart!: (ev: unknown) => Promise<{ message?: { content: string } } | undefined>
    ;(typeof ext === 'function' ? ext : ext.factory)({ on: (n: string, cb: typeof beforeStart) => { if (n === 'before_agent_start') beforeStart = cb } } as never)

    expect(await beforeStart({ type: 'before_agent_start', messageType: 'user', prompt: '你好' })).toBeUndefined()

    taskList = [
      ...taskList,
      makeTask('tk-1', { title: '最早未合并', workItemId: 'wi-1' }),
      makeTask('tk-2', { title: '第二条改动', status: 'failed' }),
      makeTask('tk-3', { title: '第三条改动', workItemId: 'wi-3', workspaceId: undefined }),
      makeTask('tk-4', { title: '最新未合并', workItemId: 'wi-4', workspaceId: 'ws-b' }),
    ]
    const out = await beforeStart({ type: 'before_agent_start', messageType: 'user', prompt: '再改一下' })
    const content = out?.message?.content ?? ''
    expect(content).toContain('[待审未合并改动（若老板要求继续调整/修改，调 run_task 务必传入对应 workItemId 复用原分支）]')
    expect(content).not.toContain('最早未合并')
    const idx4 = content.indexOf('- 最新未合并 | workItemId=wi-4 | ws=ws-b')
    const idx3 = content.indexOf('- 第三条改动 | workItemId=wi-3')
    const idx2 = content.indexOf('- 第二条改动 | workItemId=tk-2 | ws=ws-a')
    expect(idx4).toBeGreaterThan(-1)
    expect(idx3).toBeGreaterThan(idx4)
    expect(idx2).toBeGreaterThan(idx3)
    expect(content).not.toContain('workItemId=wi-3 | ws=')

    // runBossChatWithQueueDrain trims surrounding newlines so no quad-newline occurs
    const bus = new RuntimeEventBus()
    let listener: ((ev: unknown) => void) | undefined
    let queue = ['TAIL']
    const fakeSession = {
      subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
      get pendingMessageCount() { return queue.length },
      clearQueue: () => { const q = { steering: [...queue], followUp: [] }; queue = []; return q },
      prompt: async (text: string) => {
        listener?.({ type: 'message_start', message: { role: 'assistant' } })
        listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text === 'BASE' ? '第一段\n\n' : '\n\n第二段  ' } })
        listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } })
      },
    } as never
    const drained = await runBossChatWithQueueDrain(fakeSession, 'BASE', bus, 'att-1', () => false)
    expect(drained).toBe('第一段\n\n第二段')
    expect(drained).not.toContain('\n\n\n')
  })

  it('3. task_status isolates briefing turns and applies anti-spin stopPolling + conditional terminate', async () => {
    let briefing = true
    let spinState = { dispatchedInTurn: true, pollCount: 1 }
    const runningTask = makeTask('tk-run', { status: 'running' })
    const queuedTask = makeTask('tk-queued', { status: 'queued' })
    const doneTask = makeTask('tk-done', { status: 'completed' })
    let listTasks: TaskRecord[] = [runningTask]
    const pollSpy = vi.fn(() => spinState)

    const tools = buildSecretaryTools({
      memoryDir: '/tmp',
      tasks: { list: () => listTasks, get: (id: string) => listTasks.find(t => t.id === id) } as never,
      rulings: {} as never, memory: {} as never, ftsIndex: {} as never, transcriptFts: {} as never,
      epochInjector: {} as never, appender: {} as never, now: () => new Date(),
      getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
      isBriefingInFlight: () => briefing,
      checkActiveTurnStatusPoll: pollSpy,
    })
    const taskStatus = tools.find(t => t.name === 'task_status')!

    const brfRes = await taskStatus.execute('s0', {}, undefined, undefined, mockCtx('好，我去看看') as never)
    expect(JSON.parse((brfRes.content[0] as { text: string }).text)).toMatchObject({ skipped: true })
    expect(brfRes.details).toEqual({ skipped: true })
    expect(pollSpy).not.toHaveBeenCalled()

    briefing = false
    // Poll 1 (taskId mode + queued list mode): warns stopPolling without terminate
    const r1 = await taskStatus.execute('s1', { taskId: 'tk-run' }, undefined, undefined, mockCtx('好，我去看看') as never) as { content: Array<{ text: string }>; terminate?: boolean }
    const p1 = JSON.parse(r1.content[0]!.text) as Record<string, unknown>
    expect(p1.dispatchedInCurrentTurn).toBe(true)
    expect(p1.stopPolling).toBe(true)
    expect(String(p1.hint)).toContain('严禁在同轮循环调用 task_status 轮询等待')
    expect(r1.terminate).toBeUndefined()

    listTasks = [queuedTask]
    const r1List = await taskStatus.execute('s1b', {}, undefined, undefined, mockCtx('好，我去看看') as never) as { content: Array<{ text: string }>; terminate?: boolean }
    expect(JSON.parse(r1List.content[0]!.text)).toMatchObject({ dispatchedInCurrentTurn: true, stopPolling: true })
    expect(r1List.terminate).toBeUndefined()
    listTasks = [runningTask]

    // Poll 2 without preamble: still no terminate
    spinState = { dispatchedInTurn: true, pollCount: 2 }
    const r2NoPre = await taskStatus.execute('s2', {}, undefined, undefined, undefined as never) as { content: Array<{ text: string }>; terminate?: boolean }
    expect(JSON.parse(r2NoPre.content[0]!.text)).toMatchObject({ dispatchedInCurrentTurn: true, stopPolling: true })
    expect(r2NoPre.terminate).toBeUndefined()

    // Poll 2 WITH preamble (list & taskId): terminates turn
    const r2PreList = await taskStatus.execute('s3', {}, undefined, undefined, mockCtx('好，我这就去查') as never) as { content: Array<{ text: string }>; terminate?: boolean }
    expect(r2PreList.terminate).toBe(true)
    const r2PreId = await taskStatus.execute('s4', { taskId: 'tk-run' }, undefined, undefined, mockCtx('好，我这就去查') as never) as { content: Array<{ text: string }>; terminate?: boolean }
    expect(r2PreId.terminate).toBe(true)

    // Completed task does NOT trigger anti-spin
    listTasks = [doneTask]
    const rDone = await taskStatus.execute('s5', { taskId: 'tk-done' }, undefined, undefined, mockCtx('好，我这就去查') as never) as { content: Array<{ text: string }>; terminate?: boolean }
    expect(rDone.terminate).toBeUndefined()
    expect(rDone.content[0]!.text).not.toContain('dispatchedInCurrentTurn')
  })

  it('4. SECRETARY_SYSTEM & buildTaskBriefingPrompt enforce natural Chinese names, repo-relative paths, anti-spin, workItemId & m2 topicKey', () => {
    expect(SECRETARY_SYSTEM).toContain('自然中文项目名')
    expect(SECRETARY_SYSTEM).toContain('/var/folders/')
    expect(SECRETARY_SYSTEM).toContain('task_status')
    expect(SECRETARY_SYSTEM).toContain('workItemId')
    expect(SECRETARY_SYSTEM).toContain('topicKey')
    expect(SECRETARY_SYSTEM).toContain('run_readonly')
    const brf = buildTaskBriefingPrompt([makeTask('tk-1')])
    expect(brf).toContain('task_status')
    expect(brf).toContain('中文项目名')
  })

  it('5. memory_write rejects m2 without topicKey (listing activeM2Topics), supports superseding via topicKey & dreamer de-collides same-batch m1 topics', async () => {
    const dir = mkTmp('v79-p4-mem-')
    const store = new StateStore(join(dir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const lock = new GitRepoLock(), memDir = join(dir, 'memory')
    let now = new Date('2026-12-19T12:00:00.000Z')
    const appender = createSpineAppender(store, { kick: () => {} })
    const writer = new MemoryWriter({ dir: memDir, lock, now: () => now })
    const ftsIndex = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(dir, 'fts.sqlite'), now: () => now })
    await writer.init(); await ftsIndex.open()
    const epochInjector = new EpochMemoryInjector({ memoryDir: memDir, memoryRepoLock: lock, policy: createSecretaryMemoryPolicy('sec'), ftsIndex, memory: writer, appender, now: () => now })

    let lastBoss = '以后汇报用要点列表'
    const tools = buildSecretaryTools({
      memoryDir: memDir, tasks: { list: () => [], get: () => undefined } as never, rulings: {} as never,
      memory: writer, ftsIndex, transcriptFts: {} as never, epochInjector, appender, now: () => now,
      getSessionFile: () => undefined, getLastBossText: () => lastBoss, appendFeed: () => undefined,
    })
    const memWrite = tools.find(t => t.name === 'memory_write')!
    const tkProp = (memWrite.parameters as { properties?: Record<string, { description?: string }> }).properties?.topicKey
    expect(tkProp?.description).toContain('m2 个人偏好必填')

    const textOf = (res: { content: Array<{ type: string; text?: string }> }) => String((res.content[0] as { text: string }).text)

    // Missing topicKey on empty m2 -> rejected with activeM2Topics: []
    const miss0 = JSON.parse(textOf(await memWrite.execute('m0', { layer: 'm2', statement: '汇报用要点列表', verbatimQuote: '汇报用要点列表' }, undefined, undefined, undefined as never))) as { ok: boolean; reason: string; activeM2Topics: unknown[] }
    expect(miss0).toMatchObject({ ok: false, reason: 'missing-topic-key', activeM2Topics: [] })

    // Write m2 via slug -> forwarded as topicKey
    const acc1 = JSON.parse(textOf(await memWrite.execute('m1', { layer: 'm2', slug: 'reporting-style', statement: '汇报用要点列表', verbatimQuote: '汇报用要点列表' }, undefined, undefined, undefined as never))) as { kind: string; entry: { id: string; topicKey?: string } }
    expect(acc1.kind).toBe('accepted')
    expect(acc1.entry.topicKey).toBe('reporting-style')

    // Missing topicKey now returns activeM2Topics with reporting-style
    lastBoss = '以后汇报改成表格，不要要点列表了'
    const miss1 = JSON.parse(textOf(await memWrite.execute('m2', { layer: 'm2', statement: '汇报改成表格', verbatimQuote: '汇报改成表格' }, undefined, undefined, undefined as never))) as { ok: boolean; reason: string; activeM2Topics: Array<{ topicKey: string; statement: string }> }
    expect(miss1.ok).toBe(false)
    expect(miss1.reason).toBe('missing-topic-key')
    expect(miss1.activeM2Topics).toEqual([{ topicKey: 'reporting-style', statement: '汇报用要点列表' }])

    // Reuse topicKey -> supersedes old entry, and subsequent missing-topic-key excludes invalidated entry
    now = new Date('2026-12-19T12:01:00.000Z')
    const acc2 = JSON.parse(textOf(await memWrite.execute('m3', { layer: 'm2', topicKey: 'reporting-style', statement: '汇报改成表格', verbatimQuote: '汇报改成表格' }, undefined, undefined, undefined as never))) as { kind: string; supersededIds: string[] }
    expect(acc2.kind).toBe('accepted')
    expect(acc2.supersededIds).toEqual([acc1.entry.id])

    const miss2 = JSON.parse(textOf(await memWrite.execute('m4', { layer: 'm2', statement: '汇报改成表格', verbatimQuote: '汇报改成表格' }, undefined, undefined, undefined as never))) as { activeM2Topics: Array<{ topicKey: string; statement: string }> }
    expect(miss2.activeM2Topics).toEqual([{ topicKey: 'reporting-style', statement: '汇报改成表格' }])

    // Verify DREAM_SYSTEM rule text
    let capturedDreamSys = ''
    const extractor = createTextDreamExtractor(async inp => {
      capturedDreamSys = inp.system
      return { text: '{"candidates":[]}', model: 'mock' }
    })
    await extractor({ sessionId: 's', slice: { sessionId: 's', fromSeq: 1, throughSeq: 1, totalChars: 10, hasMore: false, lines: [{ seq: 1, at: now.toISOString(), role: 'user', taint: 'trusted', text: 'hello world' }] } })
    expect(capturedDreamSys).toContain('alert-threshold vs alert-ui')

    // Dreamer same-batch M1 de-collision + preserving cross-batch M1 conflict & same-batch M2 conflict
    const rawEvents = [
      { seq: 1, time: now.getTime(), type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '告警阈值设为90%，界面弹窗红色提示，声音同步播报。' }], source: { kind: 'user' } } },
      { seq: 2, time: now.getTime() + 1000, type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '周报只发PDF或者只发飞书文档都可以。' }], source: { kind: 'user' } } },
      { seq: 3, time: now.getTime() + 2000, type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u3', role: 'user', content: [{ type: 'text', text: '特性一先开灰度，特性二加开关，特性三补监控。' }], source: { kind: 'user' } } },
    ] as unknown as TraceEvent[]
    let batchMode: 'same-batch-m1' | 'cross-batch-m1' | 'same-batch-m2' | 'suffix-collision' = 'same-batch-m1'
    const dreamer = new MemoryDreamer({
      memoryDir: memDir, persistence: makeMockPersistence('s-dream', rawEvents), ftsIndex, memory: writer, appender,
      policy: createSecretaryMemoryPolicy('s-dream'),
      getCursors: () => store.get('dream-cursors' as never) ?? {},
      saveCursors: c => store.set('dream-cursors' as never, c),
      now: () => now,
      extractFn: async () => {
        if (batchMode === 'same-batch-m1') {
          return {
            ok: true, model: 'mock',
            candidates: [
              { layer: 'm1', topicKey: 'alert-rule', statement: '告警阈值设为 90%', sourceSeq: 1, verbatimQuote: '告警阈值设为90%' },
              { layer: 'm1', topicKey: 'Alert Rule', statement: '界面采用红色弹窗提示', sourceSeq: 1, verbatimQuote: '界面弹窗红色提示' },
              { layer: 'm1', topicKey: 'alert-rule', statement: '触发告警时声音同步播报', sourceSeq: 1, verbatimQuote: '声音同步播报' },
            ],
          }
        }
        if (batchMode === 'suffix-collision') {
          return {
            ok: true, model: 'mock',
            candidates: [
              { layer: 'm1', topicKey: 'feat', statement: '特性一先开灰度', sourceSeq: 3, verbatimQuote: '特性一先开灰度' },
              { layer: 'm1', topicKey: 'feat', statement: '特性二加开关', sourceSeq: 3, verbatimQuote: '特性二加开关' },
              { layer: 'm1', topicKey: 'feat-2', statement: '特性三补监控', sourceSeq: 3, verbatimQuote: '特性三补监控' },
            ],
          }
        }
        if (batchMode === 'cross-batch-m1') {
          return { ok: true, model: 'mock', candidates: [{ layer: 'm1', topicKey: 'alert-rule', statement: '告警阈值改为 95%', sourceSeq: 1, verbatimQuote: '告警阈值设为90%' }] }
        }
        return {
          ok: true, model: 'mock',
          candidates: [
            { layer: 'm2', m2Kind: 'preference', topicKey: 'weekly-medium', statement: '周报只发PDF', sourceSeq: 2, verbatimQuote: '周报只发PDF' },
            { layer: 'm2', m2Kind: 'preference', topicKey: 'weekly-medium', statement: '周报只发飞书文档', sourceSeq: 2, verbatimQuote: '只发飞书文档' },
          ],
        }
      },
    })
    const rep1 = await dreamer.runNow({ sessionId: 's-dream', force: true, runDeep: false })
    expect(rep1.accepted).toBe(3)
    expect(rep1.conflicted).toBe(0)

    batchMode = 'suffix-collision'
    store.set('dream-cursors' as never, {})
    const repSuffix = await dreamer.runNow({ sessionId: 's-dream', force: true, runDeep: false })
    expect(repSuffix.accepted).toBe(3)
    expect(repSuffix.conflicted).toBe(0)

    batchMode = 'cross-batch-m1'
    store.set('dream-cursors' as never, {})
    const rep2 = await dreamer.runNow({ sessionId: 's-dream', force: true, runDeep: false })
    expect(rep2.accepted).toBe(1)
    expect(rep2.conflicted).toBe(0)

    batchMode = 'same-batch-m2'
    store.set('dream-cursors' as never, {})
    const rep3 = await dreamer.runNow({ sessionId: 's-dream', force: true, runDeep: false })
    expect(rep3.accepted).toBe(1)
    expect(rep3.conflicted).toBe(1)
    const ledger = await readMemoryPage(memDir, 'm6/ledger.md')
    expect(ledger?.layer === 'm6' ? ledger.items.filter(i => i.kind === 'conflict') : []).toHaveLength(1)
    ftsIndex.close()
  })
})
