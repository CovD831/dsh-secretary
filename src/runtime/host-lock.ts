/** 基于 proper-lockfile (stale: 30s) + owner.json PID/lstart 存活校验的状态目录互斥锁。 */
import { readFileSync, realpathSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { capturePgidIdentity } from './long-run-control.ts'

const LOCK_STALE_MS = 30_000
const OWNER_FILE = 'owner.json'

interface LockOwner {
  readonly pid?: unknown
  readonly lstart?: unknown
  readonly startedAtMs?: unknown
}

function resolveLockPath(stateDir: string): string {
  try { return `${realpathSync(stateDir)}.lock` } catch { return `${stateDir}.lock` }
}

function readOwner(ownerPath: string): LockOwner | undefined {
  try {
    const parsed = JSON.parse(readFileSync(ownerPath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed as LockOwner : undefined
  } catch { return undefined }
}

function isOwnerDefinitivelyDead(owner: LockOwner | undefined): boolean {
  if (!owner || typeof owner.pid !== 'number' || !Number.isInteger(owner.pid) || owner.pid <= 1) return false
  try {
    process.kill(owner.pid, 0)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ESRCH') return true
    if (code !== 'EPERM') return false
  }
  if (typeof owner.lstart === 'string' && owner.lstart.length > 0) {
    const live = capturePgidIdentity(owner.pid)
    if (live?.lstart && live.lstart !== owner.lstart) return true
  }
  return false
}

function writeOwnerPreservingMtime(lockPath: string, ownerPath: string): void {
  const before = statSync(lockPath)
  const payload: LockOwner = { pid: process.pid, lstart: capturePgidIdentity(process.pid)?.lstart ?? null, startedAtMs: Date.now() }
  writeFileSync(ownerPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
  // 恢复目录 mtime 以匹配 proper-lockfile 15s 心跳校验，避免误触发 ECOMPROMISED。
  utimesSync(lockPath, before.atime, before.mtime)
}

export function acquireStateDirLock(stateDir: string): () => void {
  const lockPath = resolveLockPath(stateDir)
  const ownerPath = join(lockPath, OWNER_FILE)
  let rawRelease: () => void
  try {
    rawRelease = lockSync(stateDir, { stale: LOCK_STALE_MS })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if ((code !== 'ELOCKED' && code !== 'ENOTEMPTY') || !isOwnerDefinitivelyDead(readOwner(ownerPath))) throw err
    rmSync(lockPath, { recursive: true, force: true })
    rawRelease = lockSync(stateDir, { stale: LOCK_STALE_MS })
  }
  try {
    writeOwnerPreservingMtime(lockPath, ownerPath)
  } catch (err) {
    try { unlinkSync(ownerPath) } catch { /* ignore */ }
    try { rawRelease() } catch { /* ignore */ }
    throw err
  }
  let released = false
  return () => {
    if (released) return
    released = true
    try { unlinkSync(ownerPath) } catch { /* ignore */ }
    rawRelease()
  }
}
