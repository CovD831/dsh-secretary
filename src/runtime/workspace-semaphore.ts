/** 按工作区隔离的编码并发信号量，及支持原子多键获取、三档优先级与无竞态挂起/恢复的槽位协调器。 */
export interface QueuedSlotWaiter {
  readonly taskId: string
  readonly start: () => void
  readonly cancel: () => void
}

export interface SlotRequirement {
  readonly key: string
  readonly getLimit: () => number
  readonly exclusive?: boolean
}

export interface CoordinatorEnqueueOptions {
  readonly priority?: 0 | 1 | 2
  readonly depth?: number
  readonly start: () => void
  readonly cancel: () => void
}

interface CoordinatorWaiter {
  readonly taskId: string
  readonly reqs: readonly SlotRequirement[]
  readonly priority: 0 | 1 | 2
  readonly depth: number
  readonly seq: number
  readonly start: () => void
  readonly cancel: () => void
}

function normalizeLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit < 1) return 1
  return Math.min(32, Math.floor(limit))
}

function dedupeRequirements(reqs: readonly SlotRequirement[]): SlotRequirement[] {
  const map = new Map<string, SlotRequirement>()
  for (const req of reqs) {
    const prev = map.get(req.key)
    if (!prev) map.set(req.key, req)
    else if (req.exclusive && !prev.exclusive) map.set(req.key, { ...prev, exclusive: true })
  }
  return [...map.values()]
}

function compareWaiters(a: CoordinatorWaiter, b: CoordinatorWaiter): number {
  if (a.priority !== b.priority) return a.priority - b.priority
  if (a.priority === 1 && a.depth !== b.depth) return b.depth - a.depth
  return a.seq - b.seq
}

export class WorkspaceSlotCoordinator {
  private readonly running = new Map<string, Set<string>>()
  private readonly held = new Map<string, Map<string, SlotRequirement>>()
  private readonly waiters: CoordinatorWaiter[] = []
  private nextSeq = 0
  private closed = false

  private isKeyHeldExclusivelyByOther(key: string, taskId: string): boolean {
    const active = this.running.get(key)
    if (!active) return false
    for (const holder of active) {
      if (holder !== taskId && this.held.get(holder)?.get(key)?.exclusive) return true
    }
    return false
  }

  private canAcquireAll(taskId: string, reqs: readonly SlotRequirement[]): boolean {
    for (const req of reqs) {
      if (this.isKeyHeldExclusivelyByOther(req.key, taskId)) return false
      const active = this.running.get(req.key)
      if (req.exclusive) {
        if (active) {
          for (const holder of active) {
            if (holder !== taskId) return false
          }
        }
      } else if (active && !active.has(taskId) && active.size >= normalizeLimit(req.getLimit())) {
        return false
      }
    }
    return true
  }

  private occupyAll(taskId: string, reqs: readonly SlotRequirement[]): void {
    let taskHeld = this.held.get(taskId)
    if (!taskHeld) { taskHeld = new Map(); this.held.set(taskId, taskHeld) }
    for (const req of reqs) {
      let active = this.running.get(req.key)
      if (!active) { active = new Set(); this.running.set(req.key, active) }
      active.add(taskId)
      const prev = taskHeld.get(req.key)
      if (!prev) taskHeld.set(req.key, req)
      else if (req.exclusive && !prev.exclusive) taskHeld.set(req.key, { ...prev, exclusive: true })
    }
  }

  private insertWaiter(waiter: CoordinatorWaiter): void {
    this.waiters.push(waiter)
    this.waiters.sort(compareWaiters)
  }

  private removeWaiterRef(waiter: CoordinatorWaiter): boolean {
    const idx = this.waiters.indexOf(waiter)
    if (idx < 0) return false
    this.waiters.splice(idx, 1)
    return true
  }

  tryAcquireOrEnqueue(taskId: string, reqs: readonly SlotRequirement[], opts: CoordinatorEnqueueOptions): boolean {
    const deduped = dedupeRequirements(reqs)
    if (this.canAcquireAll(taskId, deduped)) {
      this.occupyAll(taskId, deduped)
      return true
    }
    this.insertWaiter({
      taskId,
      reqs: deduped,
      priority: opts.priority ?? 2,
      depth: opts.depth ?? 1,
      seq: this.nextSeq++,
      start: opts.start,
      cancel: opts.cancel,
    })
    return false
  }

  suspend(taskId: string, opts?: { readonly retainExclusive?: boolean }): (signal?: AbortSignal) => Promise<void> {
    const taskHeld = this.held.get(taskId)
    if (!taskHeld) return () => Promise.resolve()
    const released: SlotRequirement[] = []
    for (const [key, req] of taskHeld) {
      if (opts?.retainExclusive && req.exclusive) continue
      released.push(req)
      const active = this.running.get(key)
      if (active) {
        active.delete(taskId)
        if (active.size === 0) this.running.delete(key)
      }
      taskHeld.delete(key)
    }
    if (taskHeld.size === 0) this.held.delete(taskId)
    if (released.length === 0) return () => Promise.resolve()
    this.drain()
    let resumed = false
    return (signal?: AbortSignal) => {
      if (resumed) return Promise.resolve()
      resumed = true
      if (this.closed || signal?.aborted) return Promise.resolve()
      if (this.canAcquireAll(taskId, released)) {
        this.occupyAll(taskId, released)
        return Promise.resolve()
      }
      return new Promise<void>(resolve => {
        let settled = false
        const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort) }
        const finish = () => {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        }
        const waiter: CoordinatorWaiter = {
          taskId,
          reqs: released,
          priority: 0,
          depth: 0,
          seq: this.nextSeq++,
          start: finish,
          cancel: finish,
        }
        const onAbort = () => {
          this.removeWaiterRef(waiter)
          finish()
        }
        this.insertWaiter(waiter)
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true })
          if (signal.aborted) onAbort()
        }
      })
    }
  }

  releaseAll(taskId: string): void {
    const taskHeld = this.held.get(taskId)
    if (!taskHeld) return
    for (const key of taskHeld.keys()) {
      const active = this.running.get(key)
      if (active) {
        active.delete(taskId)
        if (active.size === 0) this.running.delete(key)
      }
    }
    this.held.delete(taskId)
    this.drain()
  }

  private drain(): void {
    while (!this.closed) {
      let pickedIdx = -1
      for (let i = 0; i < this.waiters.length; i++) {
        const w = this.waiters[i]!
        if (this.canAcquireAll(w.taskId, w.reqs)) { pickedIdx = i; break }
      }
      if (pickedIdx < 0) break
      const [next] = this.waiters.splice(pickedIdx, 1)
      this.occupyAll(next!.taskId, next!.reqs)
      next!.start()
    }
  }

  isQueued(taskId: string): boolean {
    return this.waiters.some(w => w.taskId === taskId)
  }

  queuedCount(key?: string): number {
    if (key === undefined) return this.waiters.length
    return this.waiters.filter(w => w.reqs.some(r => r.key === key)).length
  }

  runningCount(key: string): number {
    return this.running.get(key)?.size ?? 0
  }

  cancelQueued(taskId: string): boolean {
    const removed: CoordinatorWaiter[] = []
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      if (this.waiters[i]!.taskId === taskId) removed.push(...this.waiters.splice(i, 1))
    }
    for (const w of removed) w.cancel()
    return removed.length > 0
  }

  cancelAllQueued(): void {
    const all = this.waiters.splice(0, this.waiters.length)
    for (const w of all) w.cancel()
  }

  close(): void {
    this.closed = true
    this.cancelAllQueued()
  }
}

export class WorkspaceCodingSemaphore {
  private readonly running = new Map<string, Set<string>>()
  private readonly waiters = new Map<string, QueuedSlotWaiter[]>()
  private readonly keyByTask = new Map<string, string>()

  tryAcquireOrEnqueue(key: string, taskId: string, rawLimit: number, waiter: Omit<QueuedSlotWaiter, 'taskId'>): boolean {
    const limit = normalizeLimit(rawLimit)
    let active = this.running.get(key)
    if (!active) { active = new Set(); this.running.set(key, active) }
    if (active.has(taskId)) return true
    if (active.size < limit) {
      active.add(taskId)
      this.keyByTask.set(taskId, key)
      return true
    }
    let queue = this.waiters.get(key)
    if (!queue) { queue = []; this.waiters.set(key, queue) }
    queue.push({ taskId, ...waiter })
    this.keyByTask.set(taskId, key)
    return false
  }

  isQueued(taskId: string): boolean {
    const key = this.keyByTask.get(taskId)
    return Boolean(key && this.waiters.get(key)?.some(w => w.taskId === taskId))
  }

  queuedCount(key?: string): number {
    if (key !== undefined) return this.waiters.get(key)?.length ?? 0
    let n = 0
    for (const q of this.waiters.values()) n += q.length
    return n
  }

  release(key: string, taskId: string, rawLimit: number): void {
    const limit = normalizeLimit(rawLimit)
    const active = this.running.get(key)
    if (active) {
      active.delete(taskId)
      if (this.keyByTask.get(taskId) === key) this.keyByTask.delete(taskId)
      if (active.size === 0) this.running.delete(key)
    }
    const queue = this.waiters.get(key)
    if (!queue || queue.length === 0) return
    let nextActive = this.running.get(key)
    if (!nextActive) { nextActive = new Set(); this.running.set(key, nextActive) }
    while (nextActive.size < limit && queue.length > 0) {
      const next = queue.shift()!
      nextActive.add(next.taskId)
      this.keyByTask.set(next.taskId, key)
      next.start()
    }
    if (queue.length === 0) this.waiters.delete(key)
  }

  cancelQueued(taskId: string): boolean {
    const key = this.keyByTask.get(taskId)
    const queue = key ? this.waiters.get(key) : undefined
    const idx = queue ? queue.findIndex(w => w.taskId === taskId) : -1
    if (!key || !queue || idx < 0) return false
    const [removed] = queue.splice(idx, 1)
    if (queue.length === 0) this.waiters.delete(key)
    this.keyByTask.delete(taskId)
    removed?.cancel()
    return true
  }

  cancelAllQueued(): void {
    const all: QueuedSlotWaiter[] = []
    for (const q of this.waiters.values()) all.push(...q)
    this.waiters.clear()
    for (const w of all) {
      this.keyByTask.delete(w.taskId)
      w.cancel()
    }
  }
}
