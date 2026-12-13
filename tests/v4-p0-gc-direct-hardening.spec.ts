import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { DirectThreadManager } from '../src/runtime/direct-threads/manager.ts'
import { PiDirectDriver } from '../src/runtime/direct-threads/pi-driver.ts'
import { executeDirectTurn } from '../src/runtime/direct-threads/turn-executor.ts'
import type { DirectSessionDriver, DirectTurnCallbacks, DirectTurnInput, DirectTurnResult, ThreadRecord } from '../src/runtime/direct-threads/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { runWorkspacesGc } from '../src/server/workspace-extras.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { TaskStore } from '../src/storage/task-store.ts'
import { ThreadStore } from '../src/storage/thread-store.ts'
import { provisionWorktree } from '../src/workspaces/index.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function initTempGitRepo(): string {
  const repo = makeTempDir('p0-gc-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), 'init\n')
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo })
  return repo
}

describe('P0 GC & Direct Thread hardening', () => {
  it('runWorkspacesGc preserves live Direct Thread worktrees and waiting_quota tasks while pruning ended worktrees', async () => {
    const repo = initTempGitRepo()
    const stateDir = makeTempDir('p0-gc-state-')
    const ws = { id: 'demo', repository: repo, baseBranch: 'main', branchPrefix: 'feat', isolation: 'I3' as const, editMode: 'worktree' as const }
    const host = await SecretaryHost.create({ stateDir, initialSettings: { workspaces: [ws] } })

    const liveDir = join(stateDir, 'worktrees', 'th-live')
    const quotaDir = join(stateDir, 'worktrees', 'task-quota')
    const staleDir = join(stateDir, 'worktrees', 'task-stale')
    await provisionWorktree({ ticketId: 'th-live', workspace: ws, executionName: 'th-live', targetDir: liveDir, appender: host.appender })
    await provisionWorktree({ ticketId: 'task-quota', workspace: ws, executionName: 'task-quota', targetDir: quotaDir, appender: host.appender })
    await provisionWorktree({ ticketId: 'task-stale', workspace: ws, executionName: 'task-stale', targetDir: staleDir, appender: host.appender })

    host.tasks.upsert({
      id: 'task-quota', mode: 'coding', title: 'quota task', prompt: 'p', workspaceId: 'demo',
      workDir: quotaDir, editMode: 'worktree', status: 'waiting_quota', createdAt: new Date().toISOString(),
    })
    host.tasks.upsert({
      id: 'task-stale', mode: 'coding', title: 'stale task', prompt: 'p', workspaceId: 'demo',
      workDir: staleDir, editMode: 'worktree', status: 'completed', createdAt: new Date().toISOString(), endedAt: new Date().toISOString(),
    })

    const gc = await runWorkspacesGc(host, { activeWorkDirs: [liveDir] })
    expect(gc.checked).toBe(3)
    expect(existsSync(liveDir)).toBe(true)
    expect(existsSync(quotaDir)).toBe(true)
    expect(existsSync(staleDir)).toBe(false)
    await host.close()
  })

  it('PiDirectDriver dynamic signal proxy handles Turn-1 abort then Turn-2 approval and Turn-2 abort without deadlock', async () => {
    const dir = makeTempDir('p0-pi-sig-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const rulings = new RulingManager(store, appender, bus)
    const providers = await ProviderManager.create(dir)

    const thread: ThreadRecord = {
      id: 'th-sig', title: 'sig', harness: 'pi', editMode: 'in-place',
      workDir: dir, status: 'idle', canSteer: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }
    const driver = new PiDirectDriver({
      thread, stateDir: dir, sessionsDir: join(dir, 'sessions'),
      providers, bus, appender, rulings, getSettings: () => SettingsSchema.parse({}),
    })

    const internal = driver as unknown as {
      currentSignal?: AbortSignal
      currentCallbacks?: DirectTurnCallbacks
      createDynamicSignal: () => AbortSignal
    }
    const proxySignal = internal.createDynamicSignal()

    const c1 = new AbortController()
    internal.currentSignal = c1.signal
    c1.abort()
    expect(proxySignal.aborted).toBe(true)

    const c2 = new AbortController()
    internal.currentSignal = c2.signal
    expect(proxySignal.aborted).toBe(false)

    const p2 = rulings.requestApproval({ question: 'Allow bash?', taskId: thread.id, toolName: 'bash', signal: proxySignal })
    const pending2 = rulings.list({ status: 'pending' })
    expect(pending2).toHaveLength(1)
    rulings.resolve(pending2[0]!.id, { decision: 'approve' })
    expect((await p2).decision).toBe('approve')

    const c3 = new AbortController()
    internal.currentSignal = c3.signal
    const p3 = rulings.requestApproval({ question: 'Allow write?', taskId: thread.id, toolName: 'write', signal: proxySignal })
    c3.abort()
    const r3 = await p3
    expect(r3.cancelled).toBe(true)
    expect(r3.decision).toBe('reject')
  })

  it('DirectThreadManager interrupt awaits Turn A before starting Turn B so Turn A never clobbers Turn B running status', async () => {
    const dir = makeTempDir('p0-mgr-int-')
    const wsDir = makeTempDir('p0-mgr-ws-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const providers = await ProviderManager.create(dir)
    const rulings = new RulingManager(store, appender, bus)
    const attachments = new AttachmentStore(dir)
    const settings = SettingsSchema.parse({ workspaces: [{ id: 'demo', repository: wsDir, baseBranch: 'main', editMode: 'in-place' }] })

    const order: string[] = []
    let releaseTurnA!: () => void
    let releaseTurnB!: () => void
    let callCount = 0

    const driver: DirectSessionDriver = {
      harness: 'pi', canSteer: false,
      isBusy: () => callCount === 1,
      sendTurn: async () => {
        callCount += 1
        if (callCount === 1) {
          order.push('A-start')
          await new Promise<void>(r => { releaseTurnA = r })
          order.push('A-end')
          return { assistantText: '', aborted: true }
        }
        order.push('B-start')
        await new Promise<void>(r => { releaseTurnB = r })
        order.push('B-end')
        return { assistantText: 'B done' }
      },
      abort: async () => {
        order.push('abort')
        setTimeout(() => releaseTurnA(), 30)
        return true
      },
      dispose: async () => undefined,
    }

    const mgr = new DirectThreadManager({
      stateDir: dir, sessionsDir: join(dir, 'sessions'), store, appender, bus, providers, rulings, attachments,
      getSettings: () => settings, createDriverOverride: () => driver,
    })
    const th = await mgr.create({ title: 'int test', workspaceId: 'demo' })
    await mgr.sendMessage(th.id, { text: 'Turn A' })
    await new Promise(r => setTimeout(r, 10))

    const intPromise = mgr.sendMessage(th.id, { text: 'Turn B', delivery: 'interrupt' })
    await intPromise
    expect(order.indexOf('A-end')).toBeLessThan(order.indexOf('B-start'))
    expect(mgr.get(th.id)?.status).toBe('running')

    releaseTurnB()
    await new Promise(r => setTimeout(r, 20))
    expect(mgr.get(th.id)?.status).toBe('idle')
    await mgr.close()
  })

  it('turn-executor throttles SQLite updateItem during rapid streaming while emitting SSE deltas and M0 usage.recorded', async () => {
    const dir = makeTempDir('p0-exec-throt-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const threadStore = new ThreadStore(store)
    const rec: ThreadRecord = {
      id: 'th-throt', title: 'throt', harness: 'pi', editMode: 'in-place',
      workDir: dir, status: 'running', canSteer: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }
    threadStore.upsertThread(rec)

    const updateSpy = vi.spyOn(threadStore, 'updateItem')
    const listSpy = vi.spyOn(threadStore, 'listItems')
    const deltas: string[] = []
    bus.subscribe(ev => { if (ev.type === 'thread.delta') deltas.push((ev.data as { delta: string }).delta) })

    const driver: DirectSessionDriver = {
      harness: 'pi', canSteer: true, isBusy: () => false,
      sendTurn: async (_inp: DirectTurnInput, cb: DirectTurnCallbacks): Promise<DirectTurnResult> => {
        for (let i = 0; i < 6; i += 1) {
          cb.onAssistantDelta(`chunk-${i} `)
          await new Promise(r => setTimeout(r, 45))
        }
        cb.onUsage({ input: 100, output: 50, cacheRead: 20, cacheWrite: 0, total: 170, billable: 152 }, 0.002)
        return { assistantText: 'chunk-0 chunk-1 chunk-2 chunk-3 chunk-4 chunk-5 ' }
      },
      abort: async () => false, dispose: async () => undefined,
    }

    await executeDirectTurn({
      rec, driver, input: { prompt: 'hi' }, threadStore, bus, appender,
      now: () => new Date(), isClosed: () => false,
      getThread: id => threadStore.getThread(id),
      emitUpdated: r => threadStore.upsertThread(r),
      appendAndEmit: (tid, item) => { threadStore.appendItem(tid, item); return item },
      onDrainNext: () => undefined,
    })

    expect(deltas.length).toBeGreaterThanOrEqual(4)
    expect(updateSpy.mock.calls.length).toBeLessThanOrEqual(2)
    expect(listSpy).not.toHaveBeenCalled()

    const usageRows = store.db.prepare("SELECT value FROM event_spine WHERE json_extract(value, '$.type') = 'usage.recorded'").all() as Array<{ value: string }>
    expect(usageRows).toHaveLength(1)
    const ev = JSON.parse(usageRows[0]!.value) as { payload: Record<string, unknown> }
    expect(ev.payload.role).toBe('direct_thread')
    expect(ev.payload.threadId).toBe('th-throt')
  })

  it('TaskStore.prune preserves running, queued, waiting_approval, waiting_quota and unmerged worktree tasks', () => {
    const dir = makeTempDir('p0-task-prune-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    const tasks = new TaskStore(store)
    const base = { mode: 'coding' as const, title: 't', prompt: 'p', workDir: dir }

    tasks.upsert({ ...base, id: 't-run', editMode: 'in-place', status: 'running', createdAt: '2026-01-01T00:00:01Z' })
    tasks.upsert({ ...base, id: 't-q', editMode: 'in-place', status: 'queued', createdAt: '2026-01-01T00:00:02Z' })
    tasks.upsert({ ...base, id: 't-app', editMode: 'in-place', status: 'waiting_approval', createdAt: '2026-01-01T00:00:03Z' })
    tasks.upsert({ ...base, id: 't-quota', editMode: 'in-place', status: 'waiting_quota', createdAt: '2026-01-01T00:00:04Z' })
    tasks.upsert({ ...base, id: 't-unmerged', editMode: 'worktree', branch: 'feat/unmerged', status: 'completed', createdAt: '2026-01-01T00:00:05Z' })
    tasks.upsert({ ...base, id: 't-done-old', editMode: 'worktree', branch: 'feat/done', status: 'completed', worktreeCleanedAt: '2026-01-01T00:01:00Z', createdAt: '2026-01-01T00:00:06Z' })
    tasks.upsert({ ...base, id: 't-done-new', editMode: 'in-place', status: 'completed', createdAt: '2026-01-01T00:00:07Z' })

    const deleted = tasks.prune(1)
    expect(deleted).toBe(1)
    expect(tasks.get('t-done-old')).toBeUndefined()
    expect(tasks.get('t-run')).toBeDefined()
    expect(tasks.get('t-q')).toBeDefined()
    expect(tasks.get('t-app')).toBeDefined()
    expect(tasks.get('t-quota')).toBeDefined()
    expect(tasks.get('t-unmerged')).toBeDefined()
    expect(tasks.get('t-done-new')).toBeDefined()
  })
})
