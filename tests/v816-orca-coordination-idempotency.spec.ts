import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Settings } from '../src/policy.ts'
import { BriefingExecutor } from '../src/runtime/briefing-executor.ts'
import { isSilentNoReply } from '../src/runtime/briefing-prompts.ts'
import { ConnectorVault } from '../src/runtime/connectors/vault.ts'
import {
  DirectThreadManager, ThreadSupervisorBridge, type DirectSessionDriver, type DirectTurnCallbacks,
  type DirectTurnInput, type DirectTurnResult, type ThreadRecord,
} from '../src/runtime/direct-threads/index.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { NotificationDispatcher } from '../src/runtime/notifications.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { evaluateStallCandidate } from '../src/runtime/swarms/helpers.ts'
import { SwarmOrchestrator, type SwarmFeedInput } from '../src/runtime/swarms/index.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'
import { OperationIdempotencyGate, REPLAY_HEADER } from '../src/server/idempotency.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), 'init\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error('waitFor timed out')
}

class SimpleDriver implements DirectSessionDriver {
  readonly canSteer = true
  busy = false
  turns: DirectTurnInput[] = []
  constructor(
    readonly harness: ThreadRecord['harness'],
    private readonly fn: (input: DirectTurnInput, idx: number) => Promise<DirectTurnResult> | DirectTurnResult,
  ) {}
  isBusy(): boolean { return this.busy }
  async sendTurn(input: DirectTurnInput, cb: DirectTurnCallbacks): Promise<DirectTurnResult> {
    this.busy = true
    this.turns.push(input)
    try {
      const res = await this.fn(input, this.turns.length - 1)
      if (res.assistantText) cb.onAssistantDelta(res.assistantText)
      return res
    } finally {
      this.busy = false
    }
  }
  async abort(): Promise<boolean> { this.busy = false; return true }
  async dispose(): Promise<void> { this.busy = false }
}

const makeFakeSession = (replyText: string) => {
  let listener: ((ev: unknown) => void) | undefined
  return {
    subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
    prompt: async () => {
      listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: replyText } })
      listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } })
    },
  } as never
}

describe('v8.16 [MECH-050] Orca Coordinator Hold, Silent NO_REPLY & Mutation Idempotency', () => {
  it('1. Swarm Coordinator Hold, thread waiting_approval hold, and [status] non-waking posts', async () => {
    const repo = makeTemp('v816-sw-repo-')
    initGitRepo(repo)
    const stateDir = makeTemp('v816-sw-state-')
    const store = new StateStore(join(stateDir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(stateDir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const bus = new RuntimeEventBus()
    let nowMs = Date.parse('2026-12-27T08:00:00.000Z')
    const now = () => new Date(nowMs)
    const settings: Settings = {
      approvalMode: 'smart-auto', briefingMode: 'auto', paused: false, models: {},
      workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'dsh/', isolation: 'I2', editMode: 'worktree', cowPaths: [], verifyCommands: [] }],
    }
    const providers = await ProviderManager.create(stateDir)
    const rulings = new RulingManager(store, appender, bus, now)
    const attachments = new AttachmentStore(stateDir)
    const feed: SwarmFeedInput[] = []
    let swarms!: SwarmOrchestrator
    const threads: DirectThreadManager = new DirectThreadManager({
      stateDir, sessionsDir: join(stateDir, 'sessions'), store, appender, bus, providers, rulings, attachments,
      getSettings: () => settings, now,
      createDriverOverride: rec => new SimpleDriver(rec.harness, () => ({ assistantText: '' })),
      onPrepareTurn: (rec, text, origin) => swarms.prepareTurn(rec, text, origin),
      onTurnEnded: (rec, outcome) => { void swarms.onThreadTurnEnded(rec, outcome) },
    })
    swarms = new SwarmOrchestrator({
      store, appender, bus, getSettings: () => settings, threads,
      appendFeed: e => { feed.push(e); return e },
      stallThresholdMs: 5_000, now,
    })
    cleanups.push(async () => { swarms.close(); await threads.close(); store.close() })

    const { swarm } = await swarms.createSwarm({
      title: 'Coordinator Hold 测试',
      workspaceId: 'ws1',
      members: [
        { name: 'author', role: 'author', harness: 'pi', brief: '实现修复' },
        { name: 'reviewer', role: 'reviewer', harness: 'pi', editMode: 'in-place', brief: '审查代码', wakeOnStart: false },
      ],
    })
    await waitFor(() => swarms.getSwarm(swarm.id).swarm.members.every(m => m.state === 'waiting'))

    // 1a) Member asks @coordinator without [done]: swarm holds without nudging or pausing.
    await swarms.postToBoard(swarm.id, { sender: 'author', text: '@coordinator 数据库迁移选方案 A 还是 B？' })
    nowMs += 60_000
    await swarms.tickStallMonitor(now())
    const afterAsk = swarms.getSwarm(swarm.id)
    expect(afterAsk.swarm.status).toBe('active')
    expect(afterAsk.posts.some(p => p.isStall)).toBe(false)

    // 1b) Direct unit check for hasPendingHumanHold (member thread waiting_approval)
    expect(evaluateStallCandidate({
      swarm: afterAsk.swarm,
      members: afterAsk.swarm.members,
      posts: [{ seq: 99, swarmId: swarm.id, channel: 'general', sender: 'author', text: '@reviewer 请看', mentions: ['reviewer'], createdAt: new Date(nowMs - 60_000).toISOString() }],
      nowMs,
      stallThresholdMs: 5_000,
      hasPendingHumanHold: true,
    })).toBeNull()

    // 1c) [status] post via postToBoard & postFromWorkerTool never wakes @reviewer, never increments autoTurnsSinceHuman, never pauses silent post
    const authorMember = afterAsk.swarm.members.find(m => m.name === 'author')!
    const toolRes = await swarms.postFromWorkerTool(authorMember.threadId, '@reviewer 正在跑前半段编译', 'general', true)
    expect(toolRes.ok).toBe(true)
    await swarms.postToBoard(swarm.id, { sender: 'author', text: '[status] 本阶段指标采集完成' })
    const afterStatus = swarms.getSwarm(swarm.id)
    const reviewer = afterStatus.swarm.members.find(m => m.name === 'reviewer')!
    expect(reviewer.state).toBe('waiting')
    expect(afterStatus.swarm.autoTurnsSinceHuman).toBe(0)
    expect(afterStatus.posts.slice(-2).every(p => p.isStatus === true)).toBe(true)
    expect(feed.some(f => f.text.includes('正在跑前半段编译') || f.text.includes('本阶段指标采集完成'))).toBe(false)

    nowMs += 60_000
    await swarms.tickStallMonitor(now())
    const afterTick = swarms.getSwarm(swarm.id)
    expect(afterTick.swarm.status).toBe('active')
    expect(afterTick.posts.some(p => p.isStall)).toBe(false)
  })

  it('1b. complete and killMember persist terminal state before threads.abort so unread mentions never re-wake', async () => {
    const repo = makeTemp('v816-abort-repo-')
    initGitRepo(repo)
    const stateDir = makeTemp('v816-abort-state-')
    const store = new StateStore(join(stateDir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(stateDir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const bus = new RuntimeEventBus()
    const settings: Settings = {
      approvalMode: 'smart-auto', briefingMode: 'auto', paused: false, models: {},
      workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'dsh/', isolation: 'I2', editMode: 'worktree', cowPaths: [], verifyCommands: [] }],
    }
    const providers = await ProviderManager.create(stateDir)
    const rulings = new RulingManager(store, appender, bus)
    const attachments = new AttachmentStore(stateDir)
    const resolvers = new Map<string, () => void>()
    const turnCounts = new Map<string, number>()
    let swarms!: SwarmOrchestrator
    const threads: DirectThreadManager = new DirectThreadManager({
      stateDir, sessionsDir: join(stateDir, 'sessions'), store, appender, bus, providers, rulings, attachments,
      getSettings: () => settings,
      createDriverOverride: rec => ({
        harness: rec.harness, canSteer: true,
        isBusy: () => resolvers.has(rec.id),
        sendTurn: () => {
          turnCounts.set(rec.id, (turnCounts.get(rec.id) ?? 0) + 1)
          return new Promise<DirectTurnResult>(r => {
            resolvers.set(rec.id, () => { resolvers.delete(rec.id); r({ assistantText: '', aborted: true }) })
          })
        },
        abort: async () => { resolvers.get(rec.id)?.(); return true },
        dispose: async () => { resolvers.get(rec.id)?.() },
      }),
      onPrepareTurn: (rec, text, origin) => swarms.prepareTurn(rec, text, origin),
      onTurnEnded: (rec, outcome) => { void swarms.onThreadTurnEnded(rec, outcome) },
    })
    swarms = new SwarmOrchestrator({
      store, appender, bus, getSettings: () => settings, threads, appendFeed: e => e, stallThresholdMs: 5_000,
    })
    cleanups.push(async () => { for (const fn of [...resolvers.values()]) fn(); swarms.close(); await threads.close(); store.close() })

    const { swarm } = await swarms.createSwarm({
      title: 'Abort Unwind 防重醒测试',
      workspaceId: 'ws1',
      members: [
        { name: 'alpha', role: 'worker', harness: 'pi', editMode: 'in-place', brief: '持续工作中' },
        { name: 'beta', role: 'worker', harness: 'pi', editMode: 'in-place', brief: '持续工作中' },
      ],
    })
    const alpha = swarm.members.find(m => m.name === 'alpha')!
    const beta = swarm.members.find(m => m.name === 'beta')!
    await waitFor(() => resolvers.has(alpha.threadId) && resolvers.has(beta.threadId))

    // Queue unread mentions to both working members while their turns are still in-flight
    await swarms.postToBoard(swarm.id, { sender: 'boss', text: '@alpha @beta 新的未读指令' })
    await swarms.killMember(swarm.id, 'beta', false)
    await swarms.updateStatus(swarm.id, { action: 'complete', cleanupWorktrees: false })
    await new Promise(r => setTimeout(r, 60))

    expect(turnCounts.get(alpha.threadId)).toBe(1)
    expect(turnCounts.get(beta.threadId)).toBe(1)
    const ended = swarms.getSwarm(swarm.id).swarm
    expect(ended.status).toBe('completed')
    expect(ended.members.find(m => m.name === 'beta')?.state).toBe('killed')
  })

  it('2. NO_REPLY sentinel silences followups, preserves needsBoss on empty wake turns, and persists NotificationDispatcher dedup', async () => {
    expect(isSilentNoReply('NO_REPLY')).toBe(true)
    expect(isSilentNoReply('[NO_REPLY]')).toBe(true)
    expect(isSilentNoReply('  no_reply \n')).toBe(true)
    expect(isSilentNoReply('已完成处理')).toBe(false)

    const stateDir = makeTemp('v816-silent-')
    const store = new StateStore(join(stateDir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(stateDir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const bus = new RuntimeEventBus()
    cleanups.push(() => { store.close() })

    const feed: Array<Record<string, unknown>> = []
    let replyValue = 'NO_REPLY'
    const busEvents: string[] = []
    bus.subscribe(ev => busEvents.push(ev.type))

    const exec = new BriefingExecutor({
      bus,
      now: () => new Date('2026-12-27T09:00:00.000Z'),
      hasSecretaryModel: () => true,
      ensureSession: async () => makeFakeSession(replyValue),
      getLeafId: () => 'leaf-1',
      rollbackPreempted: async () => undefined,
      abortSession: async () => undefined,
      appendFeed: e => { feed.push(e as unknown as Record<string, unknown>); return e },
      isClosed: () => false,
    })

    await exec.runRulingFollowup({ id: 'rl-1', kind: 'secretary_ask', status: 'resolved', question: '继续？', decision: 'approve', createdAt: '2026-12-27T08:59:00.000Z' })
    expect(feed).toHaveLength(0)
    expect(busEvents).toContain('chat.silent_done')

    await exec.run([{ id: 'tk-1', mode: 'readonly', title: '查日志', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'completed', createdAt: '2026-12-27T08:58:00.000Z' }])
    expect(feed).toHaveLength(1)
    expect(String(feed[0]?.text)).not.toContain('NO_REPLY')
    expect(String(feed[0]?.text)).toContain('后台任务已完成')

    // ThreadSupervisorBridge: empty / NO_REPLY persistent wake turn skips upsertPending and preserves existing needsBoss report
    const existingReport = { turnId: 'turn-prev', at: '2026-12-27T08:50:00.000Z', origin: 'boss' as const, status: 'completed' as const, brief: '待老板拍板：选方案A', needsBoss: true }
    let rec: ThreadRecord = {
      id: 'th-1', title: '长会话', harness: 'pi', editMode: 'in-place', workDir: stateDir,
      status: 'idle', canSteer: true, lastReport: existingReport, createdAt: '2026-12-27T08:00:00.000Z', updatedAt: '2026-12-27T08:50:00.000Z',
    }
    const bridge = new ThreadSupervisorBridge({
      store, appender, bus,
      patchReport: (_id, report) => { rec = { ...rec, lastReport: report }; return rec },
      appendFeed: e => { feed.push(e as unknown as Record<string, unknown>); return e },
    })
    cleanups.push(() => bridge.dispose())

    await bridge.recordTurnEnded(rec, {
      turnId: 'turn-wake', origin: 'persistent', prompt: 'cron', assistantText: '[NO_REPLY]', toolSummaries: [], endedAt: '2026-12-27T09:01:00.000Z',
    })
    expect(bridge.peekPending()).toHaveLength(0)
    expect(rec.lastReport?.needsBoss).toBe(true)
    expect(rec.lastReport?.turnId).toBe('turn-prev')

    // NotificationDispatcher: persistent dedup across restart & NO_REPLY suppression
    const vault = new ConnectorVault(stateDir)
    const sentBodies: string[] = []
    const fetchMock: typeof fetch = (async (_url, init) => {
      sentBodies.push(String(init?.body ?? ''))
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const notif1 = new NotificationDispatcher({ store, vault, fetchImpl: fetchMock })
    notif1.upsert('wh1', { name: '测试群', kind: 'generic', webhookUrl: 'https://example.com/hook', events: ['thread_needs_boss'] })
    const unsub1 = notif1.attachBus(bus)

    await notif1.dispatch({ event: 'thread_needs_boss', severity: 'warn', title: '静默', summary: 'NO_REPLY', dedupKey: 'k-silent' })
    expect(sentBodies).toHaveLength(0)

    bus.emit('thread.updated', { id: 'th-1', title: '长会话', lastReport: { needsBoss: true, turnId: 'turn-prev', brief: '待老板拍板' } })
    await waitFor(() => sentBodies.length === 1)
    unsub1()

    const notif2 = new NotificationDispatcher({ store, vault, fetchImpl: fetchMock })
    const unsub2 = notif2.attachBus(bus)
    bus.emit('thread.updated', { id: 'th-1', title: '长会话', lastReport: { needsBoss: true, turnId: 'turn-prev', brief: '待老板拍板' } })
    await new Promise(r => setTimeout(r, 40))
    expect(sentBodies).toHaveLength(1)
    unsub2()
  })

  it('3. HTTP mutation idempotency (sequential, concurrent coalescing, invalid/failed bypass, principal isolation) + workItem close HTTP watch/force guard', async () => {
    const stateDir = makeTemp('v816-http-')
    const app: BackendApp = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    cleanups.push(async () => { await app.close() })
    await app.start(0)
    const baseUrl = app.server.baseUrl()

    // 3a) Sequential duplicate POST /api/work-items with X-DSH-Operation-Id creates only 1 item
    const opId = 'op-create-wi-001'
    const r1 = await fetch(`${baseUrl}/api/work-items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-operation-id': opId },
      body: JSON.stringify({ title: '弱网幂等测试事项', kind: 'matter' }),
    })
    expect(r1.status).toBe(201)
    expect(r1.headers.get(REPLAY_HEADER)).toBeNull()
    const j1 = await r1.json() as { id: string; title: string }

    const r2 = await fetch(`${baseUrl}/api/work-items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-operation-id': opId },
      body: JSON.stringify({ title: '弱网幂等测试事项', kind: 'matter' }),
    })
    expect(r2.status).toBe(201)
    expect(r2.headers.get(REPLAY_HEADER)).toBe('1')
    const j2 = await r2.json() as { id: string; title: string }
    expect(j2).toEqual(j1)
    expect(app.host.workItems.list().filter(i => i.title === '弱网幂等测试事项')).toHaveLength(1)

    // 3b) Concurrent duplicate POST coalesces onto 1 execution
    const [c1, c2] = await Promise.all([
      fetch(`${baseUrl}/api/work-items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'op-conc-001' },
        body: JSON.stringify({ title: '并发去重事项', kind: 'matter' }),
      }),
      fetch(`${baseUrl}/api/work-items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'op-conc-001' },
        body: JSON.stringify({ title: '并发去重事项', kind: 'matter' }),
      }),
    ])
    expect(c1.status).toBe(201)
    expect(c2.status).toBe(201)
    const cj1 = await c1.json() as { id: string }
    const cj2 = await c2.json() as { id: string }
    expect(cj1.id).toBe(cj2.id)
    expect([c1.headers.get(REPLAY_HEADER), c2.headers.get(REPLAY_HEADER)].filter(v => v === '1')).toHaveLength(1)
    expect(app.host.workItems.list().filter(i => i.title === '并发去重事项')).toHaveLength(1)

    // 3c) Invalid header -> 400; 4xx failure is NOT cached so retry with valid body succeeds
    const badHdr = await fetch(`${baseUrl}/api/work-items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-operation-id': 'bad id with spaces' },
      body: JSON.stringify({ title: '不应创建' }),
    })
    expect(badHdr.status).toBe(400)

    const failFirst = await fetch(`${baseUrl}/api/work-items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-operation-id': 'op-retry-after-400' },
      body: JSON.stringify({ title: '   ' }),
    })
    expect(failFirst.status).toBe(400)
    const passRetry = await fetch(`${baseUrl}/api/work-items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-operation-id': 'op-retry-after-400' },
      body: JSON.stringify({ title: '修正后重试创建' }),
    })
    expect(passRetry.status).toBe(201)
    expect(passRetry.headers.get(REPLAY_HEADER)).toBeNull()

    // 3d) Principal isolation unit check via OperationIdempotencyGate
    const gate = new OperationIdempotencyGate()
    let execCount = 0
    const invokeGate = async (principal: string) => {
      const headers: Record<string, string> = {}
      let outStatus = 0
      await gate.execute({
        req: { headers: { 'x-dsh-operation-id': 'same-op' } } as unknown as IncomingMessage,
        res: { headersSent: false, setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v } } as unknown as ServerResponse,
        principal, method: 'POST', pathname: '/api/work-items',
        send: s => { outStatus = s },
        runHandler: async send => { execCount += 1; send(201, { count: execCount }) },
      })
      return { outStatus, replay: headers[REPLAY_HEADER] }
    }
    expect(await invokeGate('loopback')).toEqual({ outStatus: 201, replay: undefined })
    expect(await invokeGate('dev:mob1')).toEqual({ outStatus: 201, replay: undefined })
    expect(execCount).toBe(2)

    // 3e) WorkItem HTTP close guard with WatchManager active probe watch & force+note (cascade-closes on forced close)
    const watch = app.watches.create({ title: '等测试流水线', kind: 'thread', urgency: 'now', workItemId: j1.id, threadId: 'th-ci-1' })
    expect(watch.status).toBe('active')

    const closeBlocked = await fetch(`${baseUrl}/api/work-items/${j1.id}/close`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    })
    expect(closeBlocked.status).toBe(409)
    const blockedBody = await closeBlocked.json() as { blockers: string[] }
    expect(blockedBody.blockers.some(b => b.includes(watch.id))).toBe(true)

    const forceNoNote = await fetch(`${baseUrl}/api/work-items/${j1.id}/close`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force: true }),
    })
    expect(forceNoNote.status).toBe(400)

    const forceWithNote = await fetch(`${baseUrl}/api/work-items/${j1.id}/close`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force: true, note: '已知悉强制结项' }),
    })
    expect(forceWithNote.status).toBe(200)
    const closedWi = await forceWithNote.json() as { status: string; closeNote: string }
    expect(closedWi.status).toBe('done')
    expect(closedWi.closeNote).toBe('已知悉强制结项')
    expect(app.watches.get(watch.id)?.status).toBe('done')
  })
})
