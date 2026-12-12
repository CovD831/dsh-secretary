/** 按工作区隔离的编码并发信号量：支持同 taskId 返工重入、FIFO 排队、排队期取消与停机全量排空。 */
export interface QueuedSlotWaiter {
  readonly taskId: string
  readonly start: () => void
  readonly cancel: () => void
}

export class WorkspaceCodingSemaphore {
  private readonly running = new Map<string, Set<string>>()
  private readonly waiters = new Map<string, QueuedSlotWaiter[]>()
  private readonly keyByTask = new Map<string, string>()

  private normalizeLimit(limit: number): number {
    if (!Number.isFinite(limit) || limit < 1) return 1
    return Math.min(4, Math.floor(limit))
  }

  /** 尝试获取执行槽位：同 taskId 重入或未满则立刻占槽返回 true；已满则入 FIFO 队返回 false。 */
  tryAcquireOrEnqueue(key: string, taskId: string, rawLimit: number, waiter: Omit<QueuedSlotWaiter, 'taskId'>): boolean {
    const limit = this.normalizeLimit(rawLimit)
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
    if (!key) return false
    return Boolean(this.waiters.get(key)?.some(w => w.taskId === taskId))
  }

  queuedCount(key?: string): number {
    if (key !== undefined) return this.waiters.get(key)?.length ?? 0
    let n = 0
    for (const q of this.waiters.values()) n += q.length
    return n
  }

  /** 释放槽位并按 FIFO 唤醒同工作区下一项排队任务。 */
  release(key: string, taskId: string, rawLimit: number): void {
    const limit = this.normalizeLimit(rawLimit)
    const active = this.running.get(key)
    if (active) {
      active.delete(taskId)
      if (this.keyByTask.get(taskId) === key) this.keyByTask.delete(taskId)
      if (active.size === 0) this.running.delete(key)
    }
    this.drain(key, limit)
  }

  private drain(key: string, limit: number): void {
    const queue = this.waiters.get(key)
    if (!queue || queue.length === 0) return
    let active = this.running.get(key)
    if (!active) { active = new Set(); this.running.set(key, active) }
    while (active.size < limit && queue.length > 0) {
      const next = queue.shift()!
      active.add(next.taskId)
      this.keyByTask.set(next.taskId, key)
      next.start()
    }
    if (queue.length === 0) this.waiters.delete(key)
  }

  /** 取消仍在排队中的任务；若不在队列则返回 false。 */
  cancelQueued(taskId: string): boolean {
    const key = this.keyByTask.get(taskId)
    if (!key) return false
    const queue = this.waiters.get(key)
    if (!queue) return false
    const idx = queue.findIndex(w => w.taskId === taskId)
    if (idx < 0) return false
    const [removed] = queue.splice(idx, 1)
    if (queue.length === 0) this.waiters.delete(key)
    this.keyByTask.delete(taskId)
    removed?.cancel()
    return true
  }

  /** 服务停机时取消所有排队等待项。 */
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
