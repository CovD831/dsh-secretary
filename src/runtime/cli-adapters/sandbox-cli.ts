import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildSeatbeltDenyEgoRules, canonicalPath, createInactivityWatchdog, createProcLeaseId, DEFAULT_IDLE_TIMEOUT_MS, escapeSbpl, IS_POSIX,
  killProcessGroup, resolveWorktreeGitWriteRules, SEATBELT_DENY_ENV_RULES,
} from '../process-control.ts'
import { buildSandboxChildEnv, isOsSandboxAvailable } from '../sandbox.ts'
import type { ExternalHarnessId, ExternalQuotaError, ExternalTokenUsage } from './types.ts'

/** 与 worker-guard.computeBillableTaskTokens 一致的非缓存计费 Token 口径（全 0 时回退 total）。 */
export function billableTokensOf(u: ExternalTokenUsage): number {
  const billable = (u.input ?? 0) + (u.output ?? 0) + (u.cacheWrite ?? 0)
  return billable > 0 ? billable : (u.total ?? 0)
}

const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec'
const MAX_STDERR_CHARS = 8192
const QUOTA_ERR_RE = /\b(?:429|529)\b|rate[_\s-]?limit|overloaded(?:_error)?|too many requests|quota[_\s-]?exceeded|insufficient[_\s-]?quota/i
const RETRY_MS_RE = /retry[-_\s]?after[-_\s]?ms\s*[:=]\s*(\d+(?:\.\d+)?)/i
const RETRY_SEC_RE = /retry[-_\s]?(?:after|in)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)?/i
const TRY_AGAIN_RE = /try again in\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)/i

/** 识别 429/529/rate_limit/overloaded 等限流错误并解析 retry-after 毫秒数。 */
export function detectQuotaError(text: string): ExternalQuotaError | undefined {
  if (!text || !QUOTA_ERR_RE.test(text)) return undefined
  let retryAfterMs: number | undefined
  const msMatch = RETRY_MS_RE.exec(text)
  if (msMatch?.[1]) {
    retryAfterMs = Math.round(Number(msMatch[1]))
  } else {
    const secMatch = RETRY_SEC_RE.exec(text) ?? TRY_AGAIN_RE.exec(text)
    if (secMatch?.[1]) {
      const val = Number(secMatch[1])
      const unit = secMatch[2]?.toLowerCase()
      retryAfterMs = unit === 'ms' ? Math.round(val) : Math.round(val * 1000)
    }
  }
  const reason = text.split(/\r?\n/).find(l => QUOTA_ERR_RE.test(l))?.trim().slice(0, 200) || text.trim().slice(0, 200)
  return { ...(retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}), reason }
}

function harnessStateDirs(harness: ExternalHarnessId, home: string): readonly string[] {
  switch (harness) {
    case 'claude': {
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
      return uid !== undefined ? [join(home, '.claude'), join('/tmp', `claude-${uid}`)] : [join(home, '.claude')]
    }
    case 'codex': return [join(home, '.codex')]
    case 'mcode': return [join(home, '.minimax'), join(home, '.mcode')]
    case 'omp': return [join(home, '.omp'), join(home, '.cache/omp')]
    case 'opencode': return [join(home, '.local/share/opencode'), join(home, '.cache/opencode')]
    case 'agy':
    case 'gemini': return [join(home, '.gemini')]
    case 'dsh': return []
  }
}

/** 构造异构 CLI 专属 macOS Seatbelt 策略：按客户端最小化放行状态目录，硬禁读写 ~/.ssh、~/.aws、~/.dsh。 */
export function buildCliSandboxProfile(
  harness: ExternalHarnessId,
  workDir: string,
  extraWriteDirs: readonly string[] = [],
  opts?: { readonly readonly?: boolean; readonly extraDenyReadDirs?: readonly string[] },
): string {
  const home = canonicalPath(homedir())
  const denyDirs = [
    '.ssh', '.aws', '.dsh',
    '.dsh-secretary-v3/connectors', '.dsh-secretary-v3/models',
  ].map(d => canonicalPath(join(home, d)))
  const denyLines = [
    ...denyDirs.flatMap(d => [
      `(deny file-read* (subpath "${escapeSbpl(d)}"))`,
      `(deny file-write* (subpath "${escapeSbpl(d)}"))`,
    ]),
    ...(opts?.extraDenyReadDirs ?? []).filter(Boolean).map(d => `(deny file-read* (subpath "${escapeSbpl(canonicalPath(d))}"))`),
    '(deny file-read* (regex #"/connectors/vault\\.(key|enc)$"))',
    '(deny file-read* (regex #"/models/(byok-providers|web-search|auth)\\.json$"))',
  ]

  const gitRules = opts?.readonly ? { subpaths: [], literals: [] } : resolveWorktreeGitWriteRules(workDir)
  const writeDirs = new Set<string>([
    ...(opts?.readonly ? [] : [canonicalPath(workDir)]),
    ...gitRules.subpaths,
    ...harnessStateDirs(harness, home).map(canonicalPath),
    ...extraWriteDirs.filter(Boolean).map(canonicalPath),
  ])
  const writeRules = [...writeDirs].map(p => `(subpath "${escapeSbpl(p)}")`).join(' ')
  const gitLitRules = gitRules.literals.map(p => ` (literal "${escapeSbpl(p)}")`).join('')
  const claudeCfgRule = harness === 'claude' ? ` (literal "${escapeSbpl(join(home, '.claude.json'))}")` : ''
  const roDeny = opts?.readonly ? [`(deny file-write* (subpath "${escapeSbpl(canonicalPath(workDir))}"))`] : []

  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${writeRules}${gitLitRules}${claudeCfgRule} (literal "/dev/null") (literal "/dev/tty"))`,
    ...denyLines,
    ...roDeny,
    buildSeatbeltDenyEgoRules(home),
    SEATBELT_DENY_ENV_RULES,
  ].join('\n')
}

export interface SpawnSandboxedCliOptions {
  readonly harness: ExternalHarnessId
  readonly command: string
  readonly args: readonly string[]
  readonly workDir: string
  readonly tempDir?: string
  readonly isolatedHome?: string
  readonly extraWriteDirs?: readonly string[]
  readonly extraDenyReadDirs?: readonly string[]
  readonly preserveXdgConfig?: boolean
  readonly readonly?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly stdin?: 'pipe' | 'ignore'
  readonly onStdoutLine?: (line: string) => void
  readonly onStderrLine?: (line: string) => void
  readonly onPgid?: (pgid: number) => void
}

export interface SandboxedCliWaitResult {
  readonly exitCode: number
  readonly timedOut: boolean
  readonly idleTimedOut: boolean
  readonly aborted: boolean
  readonly stderr: string
}

export interface SandboxedCliHandle {
  readonly child?: ChildProcess
  readonly sandboxMode: 'macos-seatbelt' | 'local-fallback'
  readonly wait: () => Promise<SandboxedCliWaitResult>
  readonly writeStdin: (data: string) => void
  readonly closeStdin: () => void
  readonly terminate: () => void
}

function attachLineReader(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void,
  onData?: () => void,
): () => void {
  if (!stream) return () => {}
  let buf = ''
  stream.on('data', (chunk: Buffer | string) => {
    onData?.()
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    const parts = buf.split(/\r?\n/)
    buf = parts.pop() ?? ''
    for (const line of parts) onLine(line)
  })
  return () => {
    if (buf.length > 0) {
      onLine(buf)
      buf = ''
    }
  }
}

/** 在 macOS Seatbelt 或受控本地回退环境中启动异构 CLI，支持独立进程组强杀、总超时与静默看门狗。 */
export function spawnSandboxedCli(opts: SpawnSandboxedCliOptions): SandboxedCliHandle {
  const useSandbox = isOsSandboxAvailable()
  const sandboxMode: 'macos-seatbelt' | 'local-fallback' = useSandbox ? 'macos-seatbelt' : 'local-fallback'

  if (opts.signal?.aborted) {
    return {
      sandboxMode,
      wait: async () => ({ exitCode: 130, timedOut: false, idleTimedOut: false, aborted: true, stderr: 'aborted' }),
      writeStdin: () => {},
      closeStdin: () => {},
      terminate: () => {},
    }
  }

  let realTmp: string | undefined
  if (opts.tempDir) {
    mkdirSync(opts.tempDir, { recursive: true, mode: 0o700 })
    realTmp = canonicalPath(opts.tempDir)
  }
  const extraDirs = [...(opts.extraWriteDirs ?? [])]
  if (realTmp) extraDirs.push(realTmp)

  const mergedBaseEnv = opts.env ? { ...process.env, ...opts.env } : process.env
  const leaseId = createProcLeaseId()
  const env = buildSandboxChildEnv(mergedBaseEnv, realTmp, { preserveXdgConfig: opts.preserveXdgConfig, leaseId })
  let autoCleanupDir: string | undefined
  if (opts.harness === 'claude') {
    if (realTmp) env.CLAUDE_CODE_TMPDIR = realTmp
    if (env.CLAUDE_CONFIG_DIR) {
      mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 })
      extraDirs.push(canonicalPath(env.CLAUDE_CONFIG_DIR))
    }
  }
  if (opts.harness === 'dsh') {
    const rawIso = opts.isolatedHome ?? (realTmp ? join(realTmp, 'dsh-home') : (autoCleanupDir = mkdtempSync(join(tmpdir(), 'dsh-iso-'))))
    const realIso = canonicalPath(rawIso)
    const prodDshHome = canonicalPath(join(homedir(), '.dsh'))
    if (realIso === prodDshHome || realIso.startsWith(`${prodDshHome}/`)) {
      throw new Error(`Refusing to use production ~/.dsh as isolatedHome: ${realIso}`)
    }
    mkdirSync(realIso, { recursive: true, mode: 0o700 })
    extraDirs.push(realIso)
    env.DSH_HOME = realIso
  }

  const spawnCmd = useSandbox ? SANDBOX_EXEC_BIN : opts.command
  const spawnArgs = useSandbox
    ? ['-p', buildCliSandboxProfile(opts.harness, opts.workDir, extraDirs, { readonly: opts.readonly, extraDenyReadDirs: opts.extraDenyReadDirs }), opts.command, ...opts.args]
    : [...opts.args]

  const child = spawn(spawnCmd, spawnArgs, {
    cwd: opts.workDir,
    env,
    detached: IS_POSIX,
    stdio: [opts.stdin ?? 'ignore', 'pipe', 'pipe'],
  })
  if (child.pid && child.pid > 0) opts.onPgid?.(child.pid)
  child.stdin?.on('error', () => {})

  let stderrBuf = ''
  let timedOut = false
  let idleTimedOut = false
  let idleReason: string | undefined
  let aborted = false
  let terminating = false
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined

  const terminate = () => {
    if (terminating) return
    terminating = true
    killProcessGroup(child.pid, undefined, { leaseId })
  }

  const defaultIdleMs = opts.readonly ? DEFAULT_IDLE_TIMEOUT_MS.readonly : DEFAULT_IDLE_TIMEOUT_MS.coding
  const requestedIdleMs = opts.idleTimeoutMs ?? defaultIdleMs
  const effectiveIdleMs = opts.timeoutMs && opts.timeoutMs > 0
    ? Math.min(requestedIdleMs, opts.timeoutMs)
    : requestedIdleMs

  const waitPromise = new Promise<SandboxedCliWaitResult>(resolveWait => {
    let settled = false
    const onAbort = () => {
      aborted = true
      terminate()
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (aborted || idleTimedOut) return
        timedOut = true
        terminate()
      }, opts.timeoutMs)
      timeoutTimer.unref?.()
    }

    const watchdog = createInactivityWatchdog({
      idleMs: effectiveIdleMs,
      onTimeout: () => {
        if (aborted || timedOut) return
        idleTimedOut = true
        idleReason = `[inactivity-timeout] ${opts.harness} produced no output for ${effectiveIdleMs}ms and was terminated`
        terminate()
      },
    })

    const flushStdout = attachLineReader(child.stdout, line => opts.onStdoutLine?.(line), () => watchdog.touch())
    const flushStderr = attachLineReader(child.stderr, line => {
      if (stderrBuf.length < MAX_STDERR_CHARS) stderrBuf += (stderrBuf ? '\n' : '') + line
      opts.onStderrLine?.(line)
    }, () => watchdog.touch())

    const finish = (exitCode: number) => {
      if (settled) return
      settled = true
      watchdog.stop()
      if (timeoutTimer) clearTimeout(timeoutTimer)
      opts.signal?.removeEventListener('abort', onAbort)
      flushStdout()
      flushStderr()
      if (autoCleanupDir) { try { rmSync(autoCleanupDir, { recursive: true, force: true }) } catch { /* ignore */ } }
      const rawStderr = idleTimedOut && idleReason
        ? (stderrBuf ? `${idleReason}\n${stderrBuf}` : idleReason)
        : stderrBuf
      resolveWait({ exitCode, timedOut, idleTimedOut, aborted, stderr: rawStderr.slice(0, MAX_STDERR_CHARS) })
    }

    child.once('error', err => {
      terminate()
      if (!stderrBuf) stderrBuf = err.message
      finish(127)
    })
    child.once('close', (code, sig) => {
      terminate()
      if (aborted) finish(130)
      else if (timedOut || idleTimedOut) finish(124)
      else if (code !== null) finish(code)
      else finish(sig ? 143 : 1)
    })
  })

  return {
    child,
    sandboxMode,
    wait: () => waitPromise,
    writeStdin: (data: string) => {
      try {
        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.write(data)
      } catch { /* ignore EPIPE */ }
    },
    closeStdin: () => {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end()
    },
    terminate,
  }
}
