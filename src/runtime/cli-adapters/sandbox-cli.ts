import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { buildSandboxChildEnv, isOsSandboxAvailable } from '../sandbox.ts'
import type { ExternalHarnessId } from './types.ts'

const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec'
const SIGKILL_GRACE_MS = 2000
const MAX_STDERR_CHARS = 8192

function canonicalPath(p: string): string {
  const abs = resolve(p)
  try { return realpathSync(abs) } catch { /* fall through */ }
  const tail: string[] = []
  let cur = abs
  while (true) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    tail.unshift(basename(cur))
    cur = parent
    try { return join(realpathSync(cur), ...tail) } catch { /* walk up */ }
  }
}

function escapeSbpl(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function harnessStateDirs(harness: ExternalHarnessId, home: string): readonly string[] {
  switch (harness) {
    case 'claude': return [join(home, '.claude')]
    case 'codex': return [join(home, '.codex')]
    case 'opencode': return [join(home, '.local/share/opencode'), join(home, '.cache/opencode')]
    case 'agy':
    case 'gemini': return [join(home, '.gemini')]
    case 'dsh': return []
  }
}

/** 构造异构 CLI 专属 macOS Seatbelt 策略：按客户端最小化放行状态目录，对非 dsh 硬禁读 ~/.dsh。 */
export function buildCliSandboxProfile(
  harness: ExternalHarnessId,
  workDir: string,
  extraWriteDirs: readonly string[] = [],
): string {
  const home = canonicalPath(homedir())
  const denyDirs = ['.ssh', '.aws']
  if (harness !== 'dsh') denyDirs.push('.dsh')
  const denyLines = denyDirs
    .map(d => `(deny file-read* (subpath "${escapeSbpl(join(home, d))}"))`)
    .join('\n')

  const writeDirs = new Set<string>([
    canonicalPath(workDir),
    ...harnessStateDirs(harness, home).map(canonicalPath),
    ...extraWriteDirs.filter(Boolean).map(canonicalPath),
  ])
  const writeRules = [...writeDirs].map(p => `(subpath "${escapeSbpl(p)}")`).join(' ')

  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${writeRules} (literal "/dev/null") (literal "/dev/tty"))`,
    denyLines,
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
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly stdin?: 'pipe' | 'ignore'
  readonly onStdoutLine?: (line: string) => void
  readonly onStderrLine?: (line: string) => void
}

export interface SandboxedCliWaitResult {
  readonly exitCode: number
  readonly timedOut: boolean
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

function attachLineReader(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void): () => void {
  if (!stream) return () => {}
  let buf = ''
  stream.on('data', (chunk: Buffer | string) => {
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

/** 在 macOS Seatbelt 或受控本地回退环境中启动异构 CLI，支持超时与中止的 SIGTERM→SIGKILL 兜底。 */
export function spawnSandboxedCli(opts: SpawnSandboxedCliOptions): SandboxedCliHandle {
  const useSandbox = isOsSandboxAvailable()
  const sandboxMode: 'macos-seatbelt' | 'local-fallback' = useSandbox ? 'macos-seatbelt' : 'local-fallback'

  if (opts.signal?.aborted) {
    return {
      sandboxMode,
      wait: async () => ({ exitCode: 130, timedOut: false, aborted: true, stderr: 'aborted' }),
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

  const env = buildSandboxChildEnv(opts.env ?? process.env, realTmp)
  if (opts.harness === 'dsh' && opts.isolatedHome) {
    mkdirSync(opts.isolatedHome, { recursive: true, mode: 0o700 })
    const realIso = canonicalPath(opts.isolatedHome)
    extraDirs.push(realIso)
    env.DSH_HOME = realIso
  }

  const spawnCmd = useSandbox ? SANDBOX_EXEC_BIN : opts.command
  const spawnArgs = useSandbox
    ? ['-p', buildCliSandboxProfile(opts.harness, opts.workDir, extraDirs), opts.command, ...opts.args]
    : [...opts.args]

  const child = spawn(spawnCmd, spawnArgs, {
    cwd: opts.workDir,
    env,
    stdio: [opts.stdin ?? 'ignore', 'pipe', 'pipe'],
  })

  let stderrBuf = ''
  let timedOut = false
  let aborted = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined

  const terminate = () => {
    if (child.killed || child.exitCode !== null) return
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, SIGKILL_GRACE_MS)
      killTimer.unref?.()
    }
  }

  const flushStdout = attachLineReader(child.stdout, line => opts.onStdoutLine?.(line))
  const flushStderr = attachLineReader(child.stderr, line => {
    if (stderrBuf.length < MAX_STDERR_CHARS) stderrBuf += (stderrBuf ? '\n' : '') + line
    opts.onStderrLine?.(line)
  })

  const waitPromise = new Promise<SandboxedCliWaitResult>(resolveWait => {
    let settled = false
    const finish = (exitCode: number) => {
      if (settled) return
      settled = true
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      opts.signal?.removeEventListener('abort', onAbort)
      flushStdout()
      flushStderr()
      resolveWait({ exitCode, timedOut, aborted, stderr: stderrBuf.slice(0, MAX_STDERR_CHARS) })
    }

    const onAbort = () => {
      aborted = true
      terminate()
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        terminate()
      }, opts.timeoutMs)
      timeoutTimer.unref?.()
    }

    child.once('error', err => {
      if (!stderrBuf) stderrBuf = err.message
      finish(127)
    })
    child.once('close', (code, sig) => {
      if (aborted) finish(130)
      else if (timedOut) finish(124)
      else if (code !== null) finish(code)
      else finish(sig ? 143 : 1)
    })
  })

  return {
    child,
    sandboxMode,
    wait: () => waitPromise,
    writeStdin: (data: string) => {
      if (child.stdin && !child.stdin.destroyed) child.stdin.write(data)
    },
    closeStdin: () => {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end()
    },
    terminate,
  }
}
