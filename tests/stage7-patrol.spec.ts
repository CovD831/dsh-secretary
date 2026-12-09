import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { buildPrecheckSandboxProfile, PatrolScheduler, type PatrolSchedulerDeps } from '../src/runtime/patrol-scheduler.ts'
import type { RulingRecord } from '../src/runtime/rulings.ts'
import type { FeedEntry } from '../src/runtime/secretary-host.ts'
import type { TaskRecord } from '../src/runtime/worker-guard.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'patrol-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeTask(overrides: Partial<TaskRecord> & { id: string }): TaskRecord {
  return {
    mode: 'coding',
    title: `Task ${overrides.id}`,
    prompt: 'work',
    workDir: '/tmp/repo',
    editMode: 'in-place',
    status: 'running',
    createdAt: '2026-12-09T10:00:00.000Z',
    ...overrides,
  }
}

function makeRuling(overrides: Partial<RulingRecord> & { id: string }): RulingRecord {
  return {
    kind: 'secretary_ask',
    status: 'pending',
    question: 'Approve action?',
    createdAt: '2026-12-09T10:00:00.000Z',
    ...overrides,
  }
}

function createHarness(opts: {
  initialNowMs?: number
  paused?: boolean
  stateDir?: string
  repoDir?: string
  tasks?: TaskRecord[]
  rulings?: RulingRecord[]
  hasDreamerModel?: boolean
  activeSessionId?: string
  dreamDue?: boolean
  dreamStatus?: 'completed' | 'skipped' | 'failed'
  hasWorktreeCandidates?: boolean
  gcRemoved?: number
  runPrecheckCommand?: PatrolSchedulerDeps['runPrecheckCommand']
} = {}) {
  const stateDir = opts.stateDir ?? makeTempDir('patrol-state-')
  const repoDir = opts.repoDir ?? makeTempDir('patrol-repo-')
  let nowMs = opts.initialNowMs ?? Date.parse('2026-12-09T10:00:00.000Z')
  let settings: Settings = SettingsSchema.parse({
    paused: opts.paused ?? false,
    workspaces: [{ id: 'ws-main', repository: repoDir }],
  })
  const store = new StateStore(':memory:')
  ensureSpineSchema(store.db)
  const appender = createSpineAppender(store)
  const bus = new RuntimeEventBus()
  const busEvents: Array<{ type: string; data: unknown }> = []
  bus.subscribe(ev => { busEvents.push({ type: ev.type, data: ev.data }) })
  const feed: FeedEntry[] = []
  const tasks = opts.tasks ?? []
  const rulings = opts.rulings ?? []
  const dispatched: Array<{ title: string; prompt: string; workspaceId: string }> = []
  const counters = { dreamCalls: 0, gcCalls: 0, precheckCalls: 0 }

  let hasDreamerModel = opts.hasDreamerModel ?? false
  let activeSessionId: string | undefined = opts.activeSessionId
  let dreamDue = opts.dreamDue ?? true
  let dreamStatus = opts.dreamStatus ?? 'completed'
  let hasWorktreeCandidates = opts.hasWorktreeCandidates
  let gcRemoved = opts.gcRemoved ?? 0

  const deps: PatrolSchedulerDeps = {
    stateDir,
    store,
    appender,
    bus,
    getSettings: () => settings,
    appendFeed: e => { feed.push(e); return e },
    listTasks: () => tasks,
    listPendingRulings: () => rulings,
    hasDreamerModel: () => hasDreamerModel,
    getActiveSessionId: () => activeSessionId,
    isDreamDue: () => dreamDue,
    runScheduledDream: async () => { counters.dreamCalls += 1; return { status: dreamStatus } },
    ...(hasWorktreeCandidates !== undefined ? { hasWorktreeGcCandidates: () => hasWorktreeCandidates! } : {}),
    runWorktreeGc: async () => { counters.gcCalls += 1; return { removed: gcRemoved, checked: gcRemoved } },
    dispatchReadonlyTask: input => { dispatched.push(input) },
    runPrecheckCommand: 'runPrecheckCommand' in opts
      ? opts.runPrecheckCommand
      : async () => {
          counters.precheckCalls += 1
          return { exitCode: 0, stdout: 'ok', stderr: '' }
        },
    now: () => new Date(nowMs),
  }

  const readM0Events = () => store.db.prepare('SELECT seq, id, value FROM event_spine ORDER BY seq ASC').all()
    .map(r => JSON.parse((r as { value: string }).value) as { type: string; stream: string; payload: Record<string, unknown> })

  return {
    stateDir,
    repoDir,
    store,
    deps,
    busEvents,
    feed,
    dispatched,
    counters,
    readM0Events,
    advanceMs: (ms: number) => { nowMs += ms },
    setPaused: (v: boolean) => { settings = { ...settings, paused: v } },
    setDreamer: (v: { hasModel?: boolean; sessionId?: string; due?: boolean; status?: 'completed' | 'skipped' | 'failed' }) => {
      if (v.hasModel !== undefined) hasDreamerModel = v.hasModel
      if ('sessionId' in v) activeSessionId = v.sessionId
      if (v.due !== undefined) dreamDue = v.due
      if (v.status !== undefined) dreamStatus = v.status
    },
    setGc: (v: { hasCandidates?: boolean; removed?: number }) => {
      if (v.hasCandidates !== undefined) hasWorktreeCandidates = v.hasCandidates
      if (v.removed !== undefined) gcRemoved = v.removed
    },
  }
}

describe('PatrolScheduler', () => {
  it('Master Pause Gate: settings.paused === true blocks all built-in & custom jobs with 0 side effects', async () => {
    const h = createHarness({
      paused: true,
      tasks: [makeTask({ id: 't-old', createdAt: '2026-12-09T08:00:00.000Z' })],
      hasDreamerModel: true,
      activeSessionId: 'sess-1',
      dreamDue: true,
      hasWorktreeCandidates: true,
      gcRemoved: 2,
    })
    const scheduler = new PatrolScheduler(h.deps)
    scheduler.upsertCustomJob({
      id: 'custom-1',
      name: 'check-dirty',
      workspaceId: 'ws-main',
      precheckCommand: 'exit 1',
      action: 'readonly_task',
    })

    const res = await scheduler.tick()
    expect(res).toEqual({ paused: true, ran: [] })
    const forced = await scheduler.runJobNow('stale-ticket-patrol')
    expect(forced).toEqual({ paused: true, ran: [] })

    expect(h.counters.dreamCalls).toBe(0)
    expect(h.counters.gcCalls).toBe(0)
    expect(h.counters.precheckCalls).toBe(0)
    expect(h.dispatched).toHaveLength(0)
    expect(h.feed).toHaveLength(0)
    expect(h.busEvents).toHaveLength(0)
    expect(h.readM0Events()).toHaveLength(0)
    expect(scheduler.status().paused).toBe(true)
    expect(scheduler.status().jobs.every(j => j.lastPrecheckResult === 'skipped_paused')).toBe(true)
    h.store.close()
  })

  it('stale-ticket-patrol: stays idle when fresh, triggers M0 ticket.stale + feed when >30m stale, and respects cooldown', async () => {
    const t0 = Date.parse('2026-12-09T10:00:00.000Z')
    const h = createHarness({
      initialNowMs: t0,
      tasks: [makeTask({ id: 't-fresh', status: 'running', createdAt: '2026-12-09T09:45:00.000Z' })],
      rulings: [makeRuling({ id: 'r-fresh', status: 'pending', createdAt: '2026-12-09T09:40:00.000Z' })],
    })
    const scheduler = new PatrolScheduler(h.deps)

    const freshTick = await scheduler.tick()
    expect(freshTick.ran.find(r => r.jobId === 'stale-ticket-patrol')?.outcome).toBe('idle')
    expect(h.readM0Events()).toHaveLength(0)
    expect(h.feed).toHaveLength(0)
    expect(h.busEvents).toHaveLength(0)

    // Advance 25m: task age = 40m (>30m), ruling age = 45m (>30m)
    h.advanceMs(25 * 60_000)
    const staleTick = await scheduler.tick()
    expect(staleTick.ran.find(r => r.jobId === 'stale-ticket-patrol')?.outcome).toBe('triggered')

    const m0 = h.readM0Events().filter(e => e.type === 'ticket.stale')
    expect(m0).toHaveLength(2)
    expect(h.feed).toHaveLength(2)
    expect(h.feed[0]?.role).toBe('system')
    expect(h.busEvents.filter(e => e.type === 'patrol.alert')).toHaveLength(2)

    // Immediate re-tick (10s later) and explicit runJobNow within 5m SOP cooldown must NOT spam
    h.advanceMs(10_000)
    const immediateTick = await scheduler.tick()
    expect(immediateTick.ran.find(r => r.jobId === 'stale-ticket-patrol')).toBeUndefined()
    const forcedWithinCooldown = await scheduler.runJobNow('stale-ticket-patrol')
    expect(forcedWithinCooldown.ran.find(r => r.jobId === 'stale-ticket-patrol')?.outcome).toBe('idle')
    expect(h.readM0Events().filter(e => e.type === 'ticket.stale')).toHaveLength(2)
    expect(h.feed).toHaveLength(2)

    // After 6 minutes (> 5m cooldown), re-tick triggers again
    h.advanceMs(6 * 60_000)
    const afterCooldown = await scheduler.tick()
    expect(afterCooldown.ran.find(r => r.jobId === 'stale-ticket-patrol')?.outcome).toBe('triggered')
    expect(h.readM0Events().filter(e => e.type === 'ticket.stale')).toHaveLength(4)
    h.store.close()
  })

  it('dreamer-scheduled: skips with 0 calls when no dreamer model or not due, triggers when due', async () => {
    const h = createHarness({ hasDreamerModel: false, activeSessionId: 'sess-1', dreamDue: true })
    const scheduler = new PatrolScheduler(h.deps)

    let res = await scheduler.runJobNow('dreamer-scheduled')
    expect(res.ran[0]).toEqual({ jobId: 'dreamer-scheduled', outcome: 'idle', detail: 'no-dreamer-model' })
    expect(h.counters.dreamCalls).toBe(0)

    h.setDreamer({ hasModel: true, sessionId: 'sess-1', due: false })
    res = await scheduler.runJobNow('dreamer-scheduled')
    expect(res.ran[0]).toEqual({ jobId: 'dreamer-scheduled', outcome: 'idle', detail: 'not-due' })
    expect(h.counters.dreamCalls).toBe(0)

    h.setDreamer({ due: true, status: 'completed' })
    res = await scheduler.runJobNow('dreamer-scheduled')
    expect(res.ran[0]).toEqual({ jobId: 'dreamer-scheduled', outcome: 'triggered', detail: 'sess-1' })
    expect(h.counters.dreamCalls).toBe(1)
    h.store.close()
  })

  it('worktree-gc: skips runWorktreeGc when only active/no worktree dirs exist, calls runWorktreeGc when orphan/ended dir exists', async () => {
    const stateDir = makeTempDir('patrol-wt-state-')
    const wtRoot = join(stateDir, 'worktrees')
    mkdirSync(join(wtRoot, 't-active'), { recursive: true })
    const tasks: TaskRecord[] = [makeTask({ id: 't-active', status: 'running', workDir: join(wtRoot, 't-active') })]
    const h = createHarness({ stateDir, tasks, gcRemoved: 1 })
    const scheduler = new PatrolScheduler(h.deps)

    const idleRes = await scheduler.runJobNow('worktree-gc')
    expect(idleRes.ran[0]).toEqual({ jobId: 'worktree-gc', outcome: 'idle', detail: 'no-candidates' })
    expect(h.counters.gcCalls).toBe(0)

    // Add an orphan/ended worktree dir not owned by any active task
    mkdirSync(join(wtRoot, 't-ended'), { recursive: true })
    const trigRes = await scheduler.runJobNow('worktree-gc')
    expect(trigRes.ran[0]).toEqual({ jobId: 'worktree-gc', outcome: 'triggered', detail: 'removed=1' })
    expect(h.counters.gcCalls).toBe(1)
    expect(h.busEvents.some(e => e.type === 'patrol.alert')).toBe(true)
    h.store.close()
  })

  it('custom --precheck: rejects redline/unsafe commands, handles exit 0 vs exit 1 + cooldown + SQLite persistence', async () => {
    let nextExit = 0
    let nextStdout = 'all clean'
    let nextStderr = ''
    const h = createHarness({
      runPrecheckCommand: async () => {
        h.counters.precheckCalls += 1
        return { exitCode: nextExit, stdout: nextStdout, stderr: nextStderr }
      },
    })
    const scheduler = new PatrolScheduler(h.deps)

    for (const badCmd of ['cat .env', 'rm -rf /tmp/x', 'sandbox-exec -p "(version 1)" sh', 'cat ~/.dsh/cfg.json']) {
      let err: unknown
      try {
        scheduler.upsertCustomJob({ name: 'bad', workspaceId: 'ws-main', precheckCommand: badCmd })
      } catch (e) { err = e }
      expect((err as { statusCode?: number })?.statusCode).toBe(403)
    }
    expect(() => scheduler.upsertCustomJob({ name: 'too-fast', workspaceId: 'ws-main', precheckCommand: 'true', intervalMs: 1000 })).toThrow()
    expect(() => scheduler.upsertCustomJob({ name: 'bad-ws', workspaceId: 'nope', precheckCommand: 'true' })).toThrow()

    const job = scheduler.upsertCustomJob({
      id: 'lint-watch',
      name: 'Typecheck Watch',
      workspaceId: 'ws-main',
      precheckCommand: 'pnpm typecheck',
      intervalMs: 60_000,
      cooldownMs: 10 * 60_000,
      action: 'readonly_task',
      taskPrompt: 'Analyze failure',
    })
    expect(job.id).toBe('lint-watch')

    // Persistence check in a fresh scheduler sharing the same StateStore
    const reloaded = new PatrolScheduler(h.deps)
    expect(reloaded.status().customJobs.map(j => j.id)).toEqual(['lint-watch'])

    // Exit 0 -> idle (0 alerts, 0 tasks, 0 M0)
    const rIdle = await reloaded.tick()
    expect(rIdle.ran.find(r => r.jobId === 'lint-watch')?.outcome).toBe('idle')
    expect(h.dispatched).toHaveLength(0)
    expect(h.readM0Events().filter(e => e.type === 'patrol.precheck_triggered')).toHaveLength(0)

    // Advance 2m -> exit 1 with secret in stderr -> triggers redacted M0, alert, feed, and 1 readonly task
    h.advanceMs(2 * 60_000)
    nextExit = 1
    nextStdout = ''
    nextStderr = 'Authorization: Bearer secret-token-123456 failed check'
    const rTrig = await reloaded.tick()
    expect(rTrig.ran.find(r => r.jobId === 'lint-watch')?.outcome).toBe('triggered')
    expect(h.dispatched).toHaveLength(1)
    expect(h.dispatched[0]?.prompt).not.toContain('secret-token-123456')
    expect(h.dispatched[0]?.prompt).toContain('[REDACTED]')
    expect(h.readM0Events().filter(e => e.type === 'patrol.precheck_triggered')).toHaveLength(1)

    // Advance another 2m (< 10m cooldown) -> precheck runs, exit 1 still blocked by cooldown (no 2nd task)
    h.advanceMs(2 * 60_000)
    await reloaded.tick()
    expect(h.dispatched).toHaveLength(1)
    expect(h.readM0Events().filter(e => e.type === 'patrol.precheck_triggered')).toHaveLength(1)

    // Remove persists
    expect(reloaded.removeCustomJob('lint-watch')).toBe(true)
    expect(reloaded.removeCustomJob('lint-watch')).toBe(false)
    expect(new PatrolScheduler(h.deps).status().customJobs).toHaveLength(0)
    h.store.close()
  })

  it('single-flight guard prevents overlapping ticks and start/stop are safe & idempotent', async () => {
    let releasePrecheck!: () => void
    const h = createHarness({
      runPrecheckCommand: () => new Promise(resolve => {
        h.counters.precheckCalls += 1
        releasePrecheck = () => resolve({ exitCode: 0, stdout: '', stderr: '' })
      }),
    })
    const scheduler = new PatrolScheduler({ ...h.deps, tickIntervalMs: 60_000 })
    scheduler.upsertCustomJob({ id: 'slow-job', name: 'Slow', workspaceId: 'ws-main', precheckCommand: 'echo hi' })

    scheduler.start()
    scheduler.start()
    expect(scheduler.status().running).toBe(true)

    const p1 = scheduler.tick()
    const p2 = scheduler.tick()
    // Let microtasks reach runPrecheckCommand
    await new Promise(r => setTimeout(r, 15))
    expect(h.counters.precheckCalls).toBe(1)
    releasePrecheck()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual(r2)

    await scheduler.stop()
    await scheduler.stop()
    expect(scheduler.status().running).toBe(false)

    // M2: dispatchReadonlyTask failure records error outcome instead of throwing unhandledRejection
    const hErr = createHarness({
      runPrecheckCommand: async () => ({ exitCode: 1, stdout: '', stderr: 'bad' }),
    })
    const sErr = new PatrolScheduler({
      ...hErr.deps,
      dispatchReadonlyTask: async () => { throw new Error('dispatch boom') },
    })
    sErr.upsertCustomJob({ id: 'err-job', name: 'ErrJob', workspaceId: 'ws-main', precheckCommand: 'exit 1', action: 'readonly_task' })
    const errRes = await sErr.tick()
    expect(errRes.ran.find(r => r.jobId === 'err-job')).toEqual({ jobId: 'err-job', outcome: 'error', detail: 'dispatch boom' })
    const errState = sErr.status().jobs.find(j => j.jobId === 'err-job')
    expect(errState?.lastPrecheckResult).toBe('error')
    expect(errState?.lastTriggeredAt).toBeTruthy()
    // R2-M3: cooldown prevents repeat alert/M0/feed spam after dispatch error
    hErr.advanceMs(6 * 60_000)
    const feedBefore = hErr.feed.length
    const errRes2 = await sErr.tick()
    expect(errRes2.ran.find(r => r.jobId === 'err-job')?.detail).toContain('cooldown')
    expect(hErr.feed.length).toBe(feedBefore)
    hErr.store.close()
    h.store.close()
  })

  it('default sandboxed precheck runner enforces exit 0 idle, exit >0 redacted trigger, and timeout error', async () => {
    const h = createHarness({ runPrecheckCommand: undefined })
    const scheduler = new PatrolScheduler(h.deps)
    scheduler.upsertCustomJob({ id: 'real-ok', name: 'RealOK', workspaceId: 'ws-main', precheckCommand: 'true' })
    scheduler.upsertCustomJob({
      id: 'real-fail',
      name: 'RealFail',
      workspaceId: 'ws-main',
      precheckCommand: 'echo "sk-ant-api03-secretvalue1234567890" >&2; exit 2',
      action: 'readonly_task',
    })

    const res = await scheduler.tick()
    expect(res.ran.find(r => r.jobId === 'real-ok')?.outcome).toBe('idle')
    expect(res.ran.find(r => r.jobId === 'real-fail')?.outcome).toBe('triggered')
    expect(h.dispatched).toHaveLength(1)
    expect(h.dispatched[0]?.prompt).not.toContain('sk-ant-api03-secretvalue1234567890')
    expect(h.dispatched[0]?.prompt).toContain('[REDACTED]')

    // Timeout outcome should be 'error' without triggering alert or dispatching task
    const hTimeout = createHarness({
      runPrecheckCommand: async () => ({ exitCode: 124, stdout: '', stderr: '', timedOut: true }),
    })
    const sTimeout = new PatrolScheduler(hTimeout.deps)
    sTimeout.upsertCustomJob({ id: 'slow-timeout', name: 'SlowTimeout', workspaceId: 'ws-main', precheckCommand: 'sleep 20', action: 'readonly_task' })
    const rTimeout = await sTimeout.tick()
    expect(rTimeout.ran.find(r => r.jobId === 'slow-timeout')).toEqual({ jobId: 'slow-timeout', outcome: 'error', detail: 'precheck-timeout' })
    expect(hTimeout.dispatched).toHaveLength(0)
    expect(hTimeout.busEvents).toHaveLength(0)
    hTimeout.store.close()
    h.store.close()
  })

  it('regression: fail-closed when no OS sandbox, Seatbelt denies network/write/models & strips host env', async () => {
    const hNoSb = createHarness({ runPrecheckCommand: undefined })
    const sNoSb = new PatrolScheduler({ ...hNoSb.deps, isSandboxAvailable: () => false })
    sNoSb.upsertCustomJob({ id: 'nosb', name: 'NoSandbox', workspaceId: 'ws-main', precheckCommand: 'true', action: 'readonly_task' })
    const rNoSb = await sNoSb.tick()
    expect(rNoSb.ran.find(r => r.jobId === 'nosb')).toEqual({ jobId: 'nosb', outcome: 'error', detail: 'no-os-sandbox' })
    expect(hNoSb.dispatched).toHaveLength(0)
    hNoSb.store.close()

    const h = createHarness({ runPrecheckCommand: undefined })
    mkdirSync(join(h.stateDir, 'models'), { recursive: true })
    writeFileSync(join(h.stateDir, 'models', 'providers.json'), '{"secret":"s"}', 'utf8')
    const profile = buildPrecheckSandboxProfile(h.repoDir, h.stateDir)
    expect(profile).toContain('(deny network*)')
    expect(profile).toContain(join(h.stateDir, 'models'))

    const prevKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk-host-secret-must-not-leak'
    try {
      const s = new PatrolScheduler(h.deps)
      s.upsertCustomJob({ id: 'ro-write', name: 'ReadOnlyWrite', workspaceId: 'ws-main', precheckCommand: 'touch pwned.txt' })
      s.upsertCustomJob({ id: 'ro-models', name: 'DenyModels', workspaceId: 'ws-main', precheckCommand: `cat "${join(h.stateDir, 'models', 'providers.json')}"` })
      s.upsertCustomJob({ id: 'ro-env', name: 'StripEnv', workspaceId: 'ws-main', precheckCommand: 'test -z "$OPENAI_API_KEY"' })
      const res = await s.tick()
      expect(res.ran.find(r => r.jobId === 'ro-write')?.outcome).toBe('triggered')
      expect(existsSync(join(h.repoDir, 'pwned.txt'))).toBe(false)
      expect(res.ran.find(r => r.jobId === 'ro-models')?.outcome).toBe('triggered')
      expect(res.ran.find(r => r.jobId === 'ro-env')?.outcome).toBe('idle')
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevKey
      h.store.close()
    }
  })

  it('regression: chains forced runJobNow after inflight, preserves concurrent upsert/remove, and re-checks paused mid-tick', async () => {
    let releaseFirst!: () => void
    const ranIds: string[] = []
    const h = createHarness({
      runPrecheckCommand: ({ command }) => new Promise(resolve => {
        ranIds.push(command)
        if (command === 'first-cmd') {
          releaseFirst = () => resolve({ exitCode: 0, stdout: '', stderr: '' })
        } else {
          resolve({ exitCode: 0, stdout: '', stderr: '' })
        }
      }),
    })
    const scheduler = new PatrolScheduler(h.deps)
    scheduler.upsertCustomJob({ id: 'j1', name: 'J1', workspaceId: 'ws-main', precheckCommand: 'first-cmd' })

    const p1 = scheduler.tick()
    await new Promise(r => setTimeout(r, 15))
    // Concurrent upsert + forced runJobNow while tick() is in-flight
    scheduler.upsertCustomJob({ id: 'j2', name: 'J2', workspaceId: 'ws-main', precheckCommand: 'second-cmd' })
    const p2 = scheduler.runJobNow('j2')
    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.paused).toBe(false)
    expect(r2.ran.map(r => r.jobId)).toEqual(['j2'])
    expect(ranIds).toEqual(['first-cmd', 'second-cmd'])
    expect(scheduler.status().customJobs.map(j => j.id)).toEqual(['j1', 'j2'])

    // Mid-tick pause stops remaining jobs
    let pauseFlip!: () => void
    const hPause = createHarness({
      runPrecheckCommand: () => new Promise(resolve => {
        hPause.setPaused(true)
        pauseFlip = () => resolve({ exitCode: 0, stdout: '', stderr: '' })
      }),
    })
    const sPause = new PatrolScheduler(hPause.deps)
    sPause.upsertCustomJob({ id: 'p-a', name: 'PA', workspaceId: 'ws-main', precheckCommand: 'cmd-a' })
    sPause.upsertCustomJob({ id: 'p-b', name: 'PB', workspaceId: 'ws-main', precheckCommand: 'cmd-b' })
    const tp = sPause.tick()
    await new Promise(r => setTimeout(r, 15))
    pauseFlip()
    const rp = await tp
    expect(rp.paused).toBe(true)
    expect(rp.ran.some(r => r.jobId === 'p-b')).toBe(false)
    h.store.close()
    hPause.store.close()
  })

  it('regression: stale-ticket-patrol uses sessionFile mtime, dedupes waiting_approval+ruling, and worktree-gc canonicalizes symlinks', async () => {
    const t0 = Date.parse('2026-12-09T10:00:00.000Z')
    const dir = makeTempDir('patrol-reg-')
    const activeTrace = join(dir, 'active-session.jsonl')
    writeFileSync(activeTrace, '{"type":"msg"}\n', 'utf8')
    const recentDate = new Date(t0 - 5 * 60_000)
    utimesSync(activeTrace, recentDate, recentDate)

    const h = createHarness({
      initialNowMs: t0,
      tasks: [
        makeTask({ id: 't-active-stream', status: 'running', createdAt: '2026-12-09T08:00:00.000Z', sessionFile: activeTrace }),
        makeTask({ id: 't-waiting', status: 'waiting_approval', createdAt: '2026-12-09T08:00:00.000Z' }),
      ],
      rulings: [makeRuling({ id: 'r-wait', taskId: 't-waiting', status: 'pending', createdAt: '2026-12-09T08:30:00.000Z' })],
    })
    const scheduler = new PatrolScheduler(h.deps)
    const res = await scheduler.runJobNow('stale-ticket-patrol')
    expect(res.ran[0]).toEqual({ jobId: 'stale-ticket-patrol', outcome: 'triggered', detail: 'alerted=1' })
    expect(h.readM0Events().filter(e => e.type === 'ticket.stale')).toHaveLength(1)
    expect(h.feed).toHaveLength(1)
    expect(h.feed[0]?.rulingId).toBe('r-wait')
    h.store.close()

    // Symlinked worktree path should match active task via canonicalPath and NOT trigger GC
    const realState = makeTempDir('patrol-wt-real-')
    const linkState = join(dir, 'state-link')
    symlinkSync(realState, linkState)
    mkdirSync(join(realState, 'worktrees', 't-sym'), { recursive: true })
    const hSym = createHarness({
      stateDir: linkState,
      tasks: [makeTask({ id: 't-sym', status: 'running', workDir: join(realState, 'worktrees', 't-sym') })],
      gcRemoved: 1,
    })
    const sSym = new PatrolScheduler(hSym.deps)
    const gcRes = await sSym.runJobNow('worktree-gc')
    expect(gcRes.ran[0]).toEqual({ jobId: 'worktree-gc', outcome: 'idle', detail: 'no-candidates' })
    expect(hSym.counters.gcCalls).toBe(0)
    hSym.store.close()
  })

  it('regression: two rapid tick({ force: true }) calls respect cooldownMs unless ignoreCooldown=true, and recovery clears lastError', async () => {
    let nextExit = 1
    let throwDispatch = true
    const h = createHarness({
      runPrecheckCommand: async () => {
        h.counters.precheckCalls += 1
        return { exitCode: nextExit, stdout: 'hit', stderr: '' }
      },
    })
    const scheduler = new PatrolScheduler({
      ...h.deps,
      dispatchReadonlyTask: async input => {
        if (throwDispatch) throw new Error('temporary dispatch failure')
        h.dispatched.push(input)
      },
    })
    scheduler.upsertCustomJob({
      id: 'rapid-force',
      name: 'RapidForce',
      workspaceId: 'ws-main',
      precheckCommand: 'exit 1',
      cooldownMs: 10 * 60_000,
      action: 'readonly_task',
    })

    // 1) First forced tick hits dispatch error -> records lastError and lastTriggeredAt
    const r1 = await scheduler.tick({ force: true })
    expect(r1.ran.find(r => r.jobId === 'rapid-force')?.outcome).toBe('error')
    expect(scheduler.status().jobs.find(j => j.jobId === 'rapid-force')?.lastError).toBe('temporary dispatch failure')
    expect(h.feed).toHaveLength(1)

    // 2) Rapid second forced tick (within cooldownMs) runs precheck & clears lastError, but MUST NOT emit duplicate feed alert
    throwDispatch = false
    nextExit = 1
    h.advanceMs(2_000)
    const r2 = await scheduler.tick({ force: true })
    expect(r2.ran.find(r => r.jobId === 'rapid-force')?.detail).toContain('cooldown')
    expect(h.feed).toHaveLength(1)
    expect(h.dispatched).toHaveLength(0)
    expect(scheduler.status().jobs.find(j => j.jobId === 'rapid-force')?.triggerCount).toBe(1)
    expect(scheduler.status().jobs.find(j => j.jobId === 'rapid-force')?.lastError).toBeUndefined()

    // 3) Explicit ignoreCooldown: true bypasses cooldown and triggers second alert
    h.advanceMs(2_000)
    const r3 = await scheduler.tick({ force: true, ignoreCooldown: true })
    expect(r3.ran.find(r => r.jobId === 'rapid-force')?.outcome).toBe('triggered')
    expect(h.feed).toHaveLength(2)
    expect(h.dispatched).toHaveLength(1)
    expect(scheduler.status().jobs.find(j => j.jobId === 'rapid-force')?.triggerCount).toBe(2)

    // 4) Recovery to exit 0 keeps lastError undefined
    nextExit = 0
    const r4 = await scheduler.tick({ force: true })
    expect(r4.ran.find(r => r.jobId === 'rapid-force')?.outcome).toBe('idle')
    expect(scheduler.status().jobs.find(j => j.jobId === 'rapid-force')?.lastError).toBeUndefined()
    h.store.close()
  })
})
