/** 长程抗失控原语：限流退避调度、SQLite PGID 孤儿进程组收割与 Seatbelt 沙箱内 workspace.prepare 执行器。 */
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { TaskStore } from '../storage/task-store.ts'
import { canonicalPath, createProcLeaseId, IS_POSIX, killProcessGroup } from './process-control.ts'
import { buildMacOsSandboxProfile, buildSandboxChildEnv, isOsSandboxAvailable } from './sandbox.ts'

const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec'
const QUOTA_RATE_LIMIT_RE = /\b429\b|rate[\s_-]?limit|too many requests|quota\s*(?:exceeded|exhausted|limit)|resource_exhausted|overloaded|retry[- ]after|tokens per minute|requests per minute/i
const MAX_PREPARE_OUTPUT_CHARS = 16_384

export function isQuotaRateLimitError(msg: string): boolean {
  return Boolean(msg && QUOTA_RATE_LIMIT_RE.test(msg))
}

export function computeQuotaBackoffMs(
  attempt: number,
  retryAfterMs?: number,
  opts?: { readonly baseMs?: number; readonly maxMs?: number },
): number {
  const baseMs = opts?.baseMs ?? 5_000
  const maxMs = opts?.maxMs ?? 300_000
  const safeAttempt = Math.max(0, Math.floor(attempt))
  const exp = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt))
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(maxMs, Math.max(exp, Math.ceil(retryAfterMs)))
  }
  return exp
}

/** 可取消延迟：使用 unref() 避免阻塞进程退出；若 signal 中止则立即清理定时器并返 false。 */
export function scheduleCancellableDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve(true)
  return new Promise(resolve => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface PgidIdentity {
  readonly pgid: number
  readonly lstart: string
  readonly comm: string
}

const PS_LSTART_COMM_RE = /^([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/

/** 通过 ps 采集进程组组长（pid=pgid）的启动时间与命令名，用于启动收割时防 PID 复用误杀。 */
export function capturePgidIdentity(pgid: number): PgidIdentity | undefined {
  if (!IS_POSIX || !Number.isInteger(pgid) || pgid <= 1) return undefined
  try {
    const out = execFileSync('ps', ['-o', 'lstart=,comm=', '-p', String(pgid)], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const line = out.split(/\r?\n/).map(l => l.trim()).find(Boolean)
    const m = line ? PS_LSTART_COMM_RE.exec(line) : null
    return m ? { pgid, lstart: m[1]!.trim(), comm: m[2]!.trim() } : undefined
  } catch {
    return undefined
  }
}

export interface ReapOrphanOptions {
  readonly graceMs?: number
  readonly selfPid?: number
  readonly selfPpid?: number
  readonly killFn?: (pid: number, signal: NodeJS.Signals | 0) => void
  readonly inspectProcessFn?: (pgid: number) => PgidIdentity | undefined
}

export interface ReapOrphanResult {
  readonly scanned: number
  readonly reaped: readonly string[]
  readonly alreadyDead: readonly string[]
  readonly skipped: readonly string[]
  readonly skippedMismatched: readonly string[]
}

function isProcessAlive(killFn: (pid: number, signal: NodeJS.Signals | 0) => void, targetPid: number): boolean {
  try {
    killFn(targetPid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** 启动时扫描 SQLite 中残留的 active_pgid，核对 lstart 身份匹配后才向孤儿进程组发信号（execve 会改 comm 但不改 lstart）。 */
export async function reapOrphanProcessGroups(
  taskStore: Pick<TaskStore, 'listActivePgidEntries' | 'setActivePgid'>,
  opts: ReapOrphanOptions = {},
): Promise<ReapOrphanResult> {
  const graceMs = opts.graceMs ?? 500
  const selfPid = opts.selfPid ?? process.pid
  const selfPpid = opts.selfPpid ?? process.ppid
  const killFn = opts.killFn ?? ((pid, sig) => process.kill(pid, sig))
  const inspectFn = opts.inspectProcessFn ?? capturePgidIdentity
  const entries = taskStore.listActivePgidEntries()
  const reaped: string[] = []
  const alreadyDead: string[] = []
  const skipped: string[] = []
  const skippedMismatched: string[] = []
  const pendingKill: Array<{ readonly id: string; readonly pgid: number }> = []

  for (const { id, pgid, lstart } of entries) {
    if (!Number.isInteger(pgid) || pgid <= 1 || pgid === selfPid || pgid === selfPpid) {
      taskStore.setActivePgid(id, null)
      skipped.push(id)
      continue
    }
    const target = IS_POSIX ? -pgid : pgid
    if (!isProcessAlive(killFn, target)) {
      taskStore.setActivePgid(id, null)
      alreadyDead.push(id)
      continue
    }
    const live = lstart ? inspectFn(pgid) : undefined
    if (!lstart || !live || live.lstart !== lstart) {
      taskStore.setActivePgid(id, null)
      skippedMismatched.push(id)
      continue
    }
    try { killFn(target, 'SIGTERM') } catch { /* ignore ESRCH race */ }
    pendingKill.push({ id, pgid })
  }

  if (pendingKill.length > 0 && graceMs > 0) {
    await scheduleCancellableDelay(graceMs)
  }

  for (const { id, pgid } of pendingKill) {
    const target = IS_POSIX ? -pgid : pgid
    if (isProcessAlive(killFn, target)) {
      try { killFn(target, 'SIGKILL') } catch { /* ignore ESRCH race */ }
    }
    taskStore.setActivePgid(id, null)
    reaped.push(id)
  }

  return { scanned: entries.length, reaped, alreadyDead, skipped, skippedMismatched }
}

export interface RunWorkspacePrepareOptions {
  readonly prepare?: string
  readonly workDir: string
  readonly stateDir: string
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface RunWorkspacePrepareResult {
  readonly ok: boolean
  readonly skipped?: boolean
  readonly output: string
  readonly sandboxMode: 'macos-seatbelt' | 'unmeasured-no-sandbox'
  readonly durationMs: number
  readonly error?: string
}

/** 在 macOS Seatbelt 沙箱内执行 workspace.prepare：写目录锁死 workDir + 临时目录，内核禁读写 .env*。 */
export async function runWorkspacePrepare(opts: RunWorkspacePrepareOptions): Promise<RunWorkspacePrepareResult> {
  const hasSandbox = isOsSandboxAvailable()
  const sandboxMode: 'macos-seatbelt' | 'unmeasured-no-sandbox' = hasSandbox ? 'macos-seatbelt' : 'unmeasured-no-sandbox'
  if (!opts.prepare?.trim()) {
    return { ok: true, skipped: true, output: '', sandboxMode, durationMs: 0 }
  }
  if (!hasSandbox) {
    return {
      ok: false,
      output: '[unmeasured:no-sandbox] 当前平台缺少 OS 沙箱，拒绝在宿主裸跑 workspace.prepare',
      sandboxMode,
      durationMs: 0,
      error: 'OS sandbox unavailable',
    }
  }
  if (opts.signal?.aborted) {
    return { ok: false, output: '', sandboxMode, durationMs: 0, error: 'aborted' }
  }

  const startedAt = Date.now()
  const tempDir = join(opts.stateDir, 'prepare-tmp', randomUUID())
  mkdirSync(tempDir, { recursive: true, mode: 0o700 })
  const realTmp = canonicalPath(tempDir)
  const profile = buildMacOsSandboxProfile(opts.workDir, [realTmp], [join(opts.stateDir, 'connectors'), join(opts.stateDir, 'models')])
  const mergedBaseEnv = opts.env ? { ...process.env, ...opts.env } : process.env
  const leaseId = createProcLeaseId()
  const childEnv = buildSandboxChildEnv(mergedBaseEnv, realTmp, { leaseId })
  const timeoutMs = opts.timeoutMs ?? 120_000

  return new Promise<RunWorkspacePrepareResult>(resolve => {
    const child = spawn(SANDBOX_EXEC_BIN, ['-p', profile, '/bin/bash', '-c', opts.prepare!], {
      cwd: opts.workDir,
      env: childEnv,
      detached: IS_POSIX,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let output = ''
    let settled = false
    let killed = false
    let timedOut = false
    let aborted = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const appendOutput = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.length > MAX_PREPARE_OUTPUT_CHARS) output = output.slice(-MAX_PREPARE_OUTPUT_CHARS)
    }
    const terminate = () => {
      if (killed) return
      killed = true
      killProcessGroup(child.pid, undefined, { leaseId })
    }
    const finish = (ok: boolean, error?: string) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
      resolve({ ok, output, sandboxMode, durationMs: Date.now() - startedAt, ...(error ? { error } : {}) })
    }
    const onAbort = () => {
      aborted = true
      terminate()
      finish(false, 'aborted')
    }

    opts.signal?.addEventListener('abort', onAbort, { once: true })
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        terminate()
        finish(false, `prepare timed out after ${timeoutMs}ms`)
      }, timeoutMs)
      timer.unref?.()
    }

    child.stdout?.on('data', appendOutput)
    child.stderr?.on('data', appendOutput)
    child.once('error', err => {
      terminate()
      finish(false, err.message)
    })
    child.once('close', (code, sig) => {
      terminate()
      if (aborted || timedOut) return
      const ok = code === 0
      finish(ok, ok ? undefined : `prepare exited with ${code !== null ? `code ${code}` : `signal ${sig ?? 'unknown'}`}`)
    })
  })
}
