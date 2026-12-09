import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeQuotaBackoffMs,
  isQuotaRateLimitError,
  reapOrphanProcessGroups,
  runWorkspacePrepare,
  scheduleCancellableDelay,
} from '../src/runtime/long-run-control.ts'
import { isOsSandboxAvailable } from '../src/runtime/sandbox.ts'
import {
  buildUsageRecordedPayload,
  DEFAULT_TASK_TOKEN_BUDGET,
  type TaskPhase,
  type TaskRecord,
  type TaskStatus,
} from '../src/runtime/worker-guard.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { TaskStore } from '../src/storage/task-store.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeTask(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    mode: 'coding',
    title: `Task ${id}`,
    prompt: 'do work',
    workDir: '/tmp/work',
    editMode: 'worktree',
    status: 'queued',
    createdAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('Stage 5B P1-5: StateStore & normalized TaskStore', () => {
  it('configures WAL + synchronous=NORMAL + 0600 permissions', () => {
    const dir = makeTempDir('s5b-state-')
    const dbPath = join(dir, 'state.sqlite')
    const store = new StateStore(dbPath)
    try {
      const syncMode = store.db.prepare('PRAGMA synchronous').get() as { synchronous: number }
      const journal = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
      // SQLite PRAGMA synchronous: 0=OFF, 1=NORMAL, 2=FULL
      expect(syncMode.synchronous).toBe(1)
      expect(journal.journal_mode).toBe('wal')
      expect(statSync(dbPath).mode & 0o777).toBe(0o600)
    } finally {
      store.close()
    }
  })

  it('migrates legacy kv v3-tasks idempotently and supports O(1) operations + prune', () => {
    const dir = makeTempDir('s5b-tasks-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      const legacy: TaskRecord[] = [
        makeTask('t1', { status: 'completed', createdAt: '2026-12-09T00:00:01.000Z', endedAt: '2026-12-09T00:01:00.000Z' }),
        makeTask('t2', { status: 'running', createdAt: '2026-12-09T00:00:02.000Z', activePgid: 42424 }),
      ]
      store.setRaw('v3-tasks', legacy)

      const tasks = new TaskStore(store)
      expect(store.getRaw('v3-tasks')).toBeUndefined()
      expect(tasks.get('t1')?.status).toBe('completed')
      expect(tasks.get('t2')?.activePgid).toBe(42424)
      expect(tasks.listActivePgids()).toEqual([{ id: 't2', pgid: 42424 }])

      // Re-init must be idempotent and keep subsequent upserts
      tasks.upsert(makeTask('t3', { status: 'waiting_quota', phase: 'waiting_quota', createdAt: '2026-12-09T00:00:03.000Z' }))
      const tasksReopened = new TaskStore(store)
      expect(tasksReopened.list().map(t => t.id)).toEqual(['t1', 't2', 't3'])

      expect(tasksReopened.setActivePgid('t2', null)).toBe(true)
      expect(tasksReopened.get('t2')?.activePgid).toBeUndefined()
      expect(tasksReopened.listActivePgids()).toEqual([])

      expect(tasksReopened.prune(2)).toBe(1)
      expect(tasksReopened.list().map(t => t.id)).toEqual(['t2', 't3'])
    } finally {
      store.close()
    }
  })
})

describe('Stage 5B P1-5: PGID reaper, quota backoff & cancellable delay', () => {
  it('reaps live orphan PGIDs with SIGTERM -> SIGKILL and protects self/ppid', async () => {
    const dir = makeTempDir('s5b-reap-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      const tasks = new TaskStore(store)
      tasks.upsert(makeTask('self', { status: 'running', activePgid: 1001 }))
      tasks.upsert(makeTask('parent', { status: 'running', activePgid: 1000 }))
      tasks.upsert(makeTask('invalid', { status: 'running', activePgid: 1 }))
      tasks.upsert(makeTask('dead', { status: 'running' }))
      tasks.upsert(makeTask('stubborn', { status: 'running' }))
      tasks.setActivePgid('dead', 2002, { lstart: 'Wed Dec  9 10:00:00 2026', comm: 'sandbox-exec' })
      tasks.setActivePgid('stubborn', 3003, { lstart: 'Wed Dec  9 10:00:00 2026', comm: 'sandbox-exec' })

      const calls: Array<{ pid: number; sig: NodeJS.Signals | 0 }> = []
      const fakeKill = (pid: number, sig: NodeJS.Signals | 0) => {
        calls.push({ pid, sig })
        if (pid === -2002) {
          const err = new Error('ESRCH') as NodeJS.ErrnoException
          err.code = 'ESRCH'
          throw err
        }
        // -3003 stays alive across SIGTERM so SIGKILL is triggered
      }

      const res = await reapOrphanProcessGroups(tasks, {
        graceMs: 10,
        selfPid: 1001,
        selfPpid: 1000,
        killFn: fakeKill,
        inspectProcessFn: pgid => ({ pgid, lstart: 'Wed Dec  9 10:00:00 2026', comm: 'sandbox-exec' }),
      })

      expect(res.scanned).toBe(5)
      expect(res.skipped).toEqual(['self', 'parent', 'invalid'])
      expect(res.alreadyDead).toEqual(['dead'])
      expect(res.reaped).toEqual(['stubborn'])
      expect(res.skippedMismatched).toEqual([])
      expect(tasks.listActivePgids()).toEqual([])
      expect(calls).toContainEqual({ pid: -3003, sig: 'SIGTERM' })
      expect(calls).toContainEqual({ pid: -3003, sig: 'SIGKILL' })
      expect(calls.some(c => Math.abs(c.pid) === 1001 || Math.abs(c.pid) === 1000)).toBe(false)
    } finally {
      store.close()
    }
  })

  it('B4: skips PID-reused (lstart mismatch) and legacy records without lstart, never sending kill signals', async () => {
    const dir = makeTempDir('s5b-b4-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      const tasks = new TaskStore(store)
      tasks.upsert(makeTask('legacy-no-meta', { status: 'running', activePgid: 4001 }))
      tasks.upsert(makeTask('reused-lstart', { status: 'running' }))
      tasks.upsert(makeTask('matched', { status: 'running' }))
      tasks.setActivePgid('reused-lstart', 4002, { lstart: 'Wed Dec  9 09:00:00 2026', comm: 'sandbox-exec' })
      tasks.setActivePgid('matched', 4004, { lstart: 'Wed Dec  9 09:00:00 2026', comm: 'sandbox-exec' })

      const calls: Array<{ pid: number; sig: NodeJS.Signals | 0 }> = []
      const res = await reapOrphanProcessGroups(tasks, {
        graceMs: 5,
        selfPid: 1001,
        selfPpid: 1000,
        killFn: (pid, sig) => { calls.push({ pid, sig }) },
        inspectProcessFn: pgid => {
          if (pgid === 4002) return { pgid, lstart: 'Wed Dec  9 14:00:00 2026', comm: 'sandbox-exec' }
          return { pgid, lstart: 'Wed Dec  9 09:00:00 2026', comm: 'sandbox-exec' }
        },
      })

      expect(res.skippedMismatched).toEqual(['legacy-no-meta', 'reused-lstart'])
      expect(res.reaped).toEqual(['matched'])
      expect(tasks.listActivePgidEntries()).toEqual([])
      expect(calls.some(c => c.sig !== 0 && (Math.abs(c.pid) === 4001 || Math.abs(c.pid) === 4002))).toBe(false)
      expect(calls).toContainEqual({ pid: -4004, sig: 'SIGTERM' })

      // 2-arg setActivePgid on a live PID auto-captures lstart + comm
      tasks.upsert(makeTask('live-self', { status: 'running' }))
      expect(tasks.setActivePgid('live-self', process.pid)).toBe(true)
      const entries = tasks.listActivePgidEntries()
      expect(entries[0]?.lstart).toBeTruthy()
      expect(entries[0]?.comm).toBeTruthy()
    } finally {
      store.close()
    }
  })

  it('N1: reaps orphan PGID when lstart matches even if comm changed after sandbox-exec execve', async () => {
    const dir = makeTempDir('s5b-n1-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      const tasks = new TaskStore(store)
      tasks.upsert(makeTask('execve-cli', { status: 'running' }))
      tasks.setActivePgid('execve-cli', 5001, {
        lstart: 'Wed Dec 9 14:00:00 2026',
        comm: '/usr/bin/sandbox-exec',
      })

      const calls: Array<{ pid: number; sig: NodeJS.Signals | 0 }> = []
      const res = await reapOrphanProcessGroups(tasks, {
        graceMs: 5,
        selfPid: 1001,
        selfPpid: 1000,
        killFn: (pid, sig) => { calls.push({ pid, sig }) },
        inspectProcessFn: pgid => ({
          pgid,
          lstart: 'Wed Dec 9 14:00:00 2026',
          comm: 'node',
        }),
      })

      expect(res.reaped).toHaveLength(1)
      expect(res.reaped).toEqual(['execve-cli'])
      expect(res.skippedMismatched).toEqual([])
      expect(calls).toContainEqual({ pid: -5001, sig: 'SIGTERM' })
    } finally {
      store.close()
    }
  })

  it('detects quota rate limit errors and computes bounded Retry-After backoff', () => {
    expect(isQuotaRateLimitError('HTTP 429 Too Many Requests')).toBe(true)
    expect(isQuotaRateLimitError('rate_limit_exceeded: try again in 30s')).toBe(true)
    expect(isQuotaRateLimitError('RESOURCE_EXHAUSTED: quota exceeded')).toBe(true)
    expect(isQuotaRateLimitError('ENOENT: no such file or directory')).toBe(false)

    expect(computeQuotaBackoffMs(0)).toBe(5_000)
    expect(computeQuotaBackoffMs(1)).toBe(10_000)
    expect(computeQuotaBackoffMs(0, 45_000)).toBe(45_000)
    expect(computeQuotaBackoffMs(10, 999_999)).toBe(300_000)
  })

  it('cancels scheduled delay immediately on AbortSignal', async () => {
    expect(await scheduleCancellableDelay(10)).toBe(true)
    const ctrl = new AbortController()
    const t0 = Date.now()
    setTimeout(() => ctrl.abort(), 15)
    const completed = await scheduleCancellableDelay(10_000, ctrl.signal)
    expect(completed).toBe(false)
    expect(Date.now() - t0).toBeLessThan(1_000)
  })
})

describe('Stage 5B P1-5: sandboxed workspace.prepare & worker-guard contract', () => {
  it('skips when prepare is empty', async () => {
    const dir = makeTempDir('s5b-prep-skip-')
    const res = await runWorkspacePrepare({ prepare: '   ', workDir: dir, stateDir: dir })
    expect(res.ok).toBe(true)
    expect(res.skipped).toBe(true)
  })

  it.skipIf(!isOsSandboxAvailable())('runs workspace.prepare inside macOS Seatbelt and blocks reading .env', async () => {
    const base = makeTempDir('s5b-prep-sb-')
    const workDir = join(base, 'work')
    const stateDir = join(base, 'state')
    const outsideTarget = join(base, 'outside.txt')
    // Ensure workDir exists and contains a .env fixture
    const workMarker = join(workDir, 'prepared.ok')
    const envFile = join(workDir, '.env')
    const envLocalFile = join(workDir, '.env.local')
    const state = new StateStore(join(stateDir, 'state.sqlite'))
    state.close()
    await import('node:fs').then(fs => {
      fs.mkdirSync(workDir, { recursive: true })
      fs.writeFileSync(envFile, 'SECRET_KEY=top-secret-123\n', 'utf8')
      chmodSync(envFile, 0o600)
      fs.writeFileSync(envLocalFile, 'LOCAL_TOKEN=abc\n', 'utf8')
    })

    const okRes = await runWorkspacePrepare({
      prepare: 'echo "ready" > prepared.ok',
      workDir,
      stateDir,
    })
    expect(okRes.sandboxMode).toBe('macos-seatbelt')
    expect(okRes.ok).toBe(true)
    expect(existsSync(workMarker)).toBe(true)
    expect(readFileSync(workMarker, 'utf8').trim()).toBe('ready')

    // Kernel Seatbelt must block reading .env and .env.local
    const envReadRes = await runWorkspacePrepare({
      prepare: 'cat .env',
      workDir,
      stateDir,
    })
    expect(envReadRes.ok).toBe(false)
    expect(envReadRes.output).not.toContain('top-secret-123')

    // Kernel Seatbelt must block writing outside workDir
    const outsideWriteRes = await runWorkspacePrepare({
      prepare: `touch "${outsideTarget}"`,
      workDir,
      stateDir,
    })
    expect(outsideWriteRes.ok).toBe(false)
    expect(existsSync(outsideTarget)).toBe(false)
  })

  it('aborts running prepare cleanly via AbortSignal', async () => {
    const base = makeTempDir('s5b-prep-abort-')
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 50)
    const res = await runWorkspacePrepare({
      prepare: 'sleep 10',
      workDir: base,
      stateDir: base,
      signal: ctrl.signal,
    })
    expect(res.ok).toBe(false)
    expect(res.error).toBe('aborted')
    expect(res.durationMs).toBeLessThan(2_000)
  })

  it('exports extended worker-guard types, token budget and usage.recorded builder', () => {
    const status: TaskStatus = 'waiting_quota'
    const phase: TaskPhase = 'preparing'
    expect(status).toBe('waiting_quota')
    expect(phase).toBe('preparing')
    expect(DEFAULT_TASK_TOKEN_BUDGET).toEqual({ readonly: 80_000, coding: 400_000 })

    const payload = buildUsageRecordedPayload({
      taskId: 't-1',
      mode: 'coding',
      harness: 'pi',
      tokens: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 100, total: 6300 },
      costTotal: 0.05,
    })
    expect(payload.billableTokens).toBe(1300)
    expect(payload.taskId).toBe('t-1')
  })
})
