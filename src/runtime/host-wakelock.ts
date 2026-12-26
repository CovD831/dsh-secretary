/** 宿主机防休眠租约管理器：在活跃对话/任务/直连工位/旁路快问期间自动拉起 macOS caffeinate -i -w <pid>，空闲防抖释放。 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { RuntimeEventBus } from './event-bus.ts'

export interface HostWakeLockOptions {
  readonly platform?: NodeJS.Platform
  readonly binaryPath?: string
  readonly hostPid?: number
  readonly releaseDebounceMs?: number
  readonly enabled?: boolean
  readonly isHostBusy?: () => boolean
  readonly spawnImpl?: typeof spawn
  readonly existsImpl?: typeof existsSync
}

export interface HostWakeLockStatus {
  readonly supported: boolean
  readonly active: boolean
  readonly pid?: number
  readonly leaseCount: number
}

const DEFAULT_CAFFEINATE = '/usr/bin/caffeinate'
const DEFAULT_RELEASE_DEBOUNCE_MS = 1500
const WATCH_PREFIXES = ['chat.', 'task.', 'thread.updated', 'thread.deleted']

export class HostWakeLockManager {
  private readonly supported: boolean
  private readonly binaryPath: string
  private readonly hostPid: number
  private readonly releaseDebounceMs: number
  private readonly isHostBusy?: () => boolean
  private readonly spawnImpl: typeof spawn
  private readonly leases = new Set<string>()
  private child?: ChildProcess
  private releaseTimer?: ReturnType<typeof setTimeout>
  private closed = false

  constructor(opts: HostWakeLockOptions = {}) {
    const platform = opts.platform ?? process.platform
    const bin = opts.binaryPath ?? DEFAULT_CAFFEINATE
    const exists = opts.existsImpl ?? existsSync
    const enabled = opts.enabled ?? true
    this.binaryPath = bin
    this.hostPid = opts.hostPid ?? process.pid
    this.releaseDebounceMs = opts.releaseDebounceMs ?? DEFAULT_RELEASE_DEBOUNCE_MS
    this.isHostBusy = opts.isHostBusy
    this.spawnImpl = opts.spawnImpl ?? spawn
    this.supported = enabled && platform === 'darwin' && exists(bin)
  }

  getStatus(): HostWakeLockStatus {
    return {
      supported: this.supported,
      active: Boolean(this.child),
      ...(this.child?.pid ? { pid: this.child.pid } : {}),
      leaseCount: this.leases.size,
    }
  }

  acquireLease(key: string): () => void {
    if (this.closed) return () => {}
    const clean = key.trim() || `lease-${Date.now()}`
    this.leases.add(clean)
    this.sync()
    let released = false
    return () => {
      if (released) return
      released = true
      this.leases.delete(clean)
      this.sync()
    }
  }

  attachBus(bus: RuntimeEventBus): () => void {
    this.sync()
    return bus.subscribe(ev => {
      if (WATCH_PREFIXES.some(p => ev.type.startsWith(p))) this.sync()
    })
  }

  sync(): void {
    if (this.closed || !this.supported) return
    const busy = this.leases.size > 0 || Boolean(this.isHostBusy?.())
    if (busy) {
      if (this.releaseTimer) { clearTimeout(this.releaseTimer); this.releaseTimer = undefined }
      if (!this.child) this.spawnChild()
      return
    }
    if (!this.child || this.releaseTimer) return
    if (this.releaseDebounceMs <= 0) {
      this.stopChild()
      return
    }
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = undefined
      if (!this.closed && this.leases.size === 0 && !this.isHostBusy?.()) this.stopChild()
    }, this.releaseDebounceMs)
    this.releaseTimer.unref?.()
  }

  private spawnChild(): void {
    try {
      const proc = this.spawnImpl(this.binaryPath, ['-i', '-w', String(this.hostPid)], { stdio: 'ignore' })
      this.child = proc
      proc.unref?.()
      proc.once('exit', () => { if (this.child === proc) this.child = undefined })
      proc.once('error', () => { if (this.child === proc) this.child = undefined })
    } catch {
      this.child = undefined
    }
  }

  private stopChild(): void {
    if (this.releaseTimer) { clearTimeout(this.releaseTimer); this.releaseTimer = undefined }
    const proc = this.child
    this.child = undefined
    if (!proc) return
    try { proc.kill('SIGTERM') } catch { /* ignore */ }
  }

  async close(): Promise<void> {
    this.closed = true
    this.leases.clear()
    this.stopChild()
  }
}
