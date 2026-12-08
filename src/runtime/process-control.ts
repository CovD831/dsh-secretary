/** 共享进程组控制、不活跃看门狗与 macOS Seatbelt `.env*` 核级阻断原语。 */
import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export const IS_POSIX = process.platform !== 'win32'
export const DEFAULT_BASH_TIMEOUT_SECONDS = 180
export const DEFAULT_IDLE_TIMEOUT_MS = { readonly: 90_000, coding: 180_000 } as const

export const SEATBELT_DENY_ENV_RULES = [
  '(deny file-read* (regex #"(^|/)\\.env(\\.[^/]+|rc)?$"))',
  '(deny file-write* (regex #"(^|/)\\.env(\\.[^/]+|rc)?$"))',
].join('\n')

export function canonicalPath(p: string): string {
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

export function escapeSbpl(p: string): string {
  if (/[\r\n\0]/.test(p)) throw new Error('SBPL path contains forbidden control characters')
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function signalGroupOrPid(pid: number, signal: NodeJS.Signals): boolean {
  if (IS_POSIX) {
    try { process.kill(-pid, signal); return true } catch { /* fallback to single pid */ }
  }
  try { process.kill(pid, signal); return true } catch { return false }
}

/** 向独立进程组 (-pid) 先发 SIGTERM，宽限期后若仍存活补发 SIGKILL；定时器 unref 避免阻塞退出。 */
export function killProcessGroup(pid: number | undefined, graceMs = 1500): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return
  if (!signalGroupOrPid(pid, 'SIGTERM')) return
  const timer = setTimeout(() => { signalGroupOrPid(pid, 'SIGKILL') }, Math.max(0, graceMs))
  timer.unref?.()
}

export interface InactivityWatchdog {
  readonly touch: () => void
  readonly pause: () => void
  readonly stop: () => void
}

/** 创建不活跃看门狗：每次 touch() 重置计时，pause() 挂起计时直至下次 touch()，持续静默达到 idleMs 时单次触发 onTimeout。 */
export function createInactivityWatchdog(opts: {
  readonly idleMs: number
  readonly onTimeout: () => void
}): InactivityWatchdog {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let fired = false

  const clear = () => {
    if (timer) { clearTimeout(timer); timer = undefined }
  }

  const arm = () => {
    clear()
    if (stopped || fired || !Number.isFinite(opts.idleMs) || opts.idleMs <= 0) return
    timer = setTimeout(() => {
      timer = undefined
      if (stopped || fired) return
      fired = true
      opts.onTimeout()
    }, opts.idleMs)
    timer.unref?.()
  }

  arm()
  return {
    touch: () => { if (!stopped && !fired) arm() },
    pause: () => { if (!stopped) clear() },
    stop: () => { stopped = true; clear() },
  }
}
