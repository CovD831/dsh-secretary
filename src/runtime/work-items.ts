/** 老板视角工作事项管理器：聚合同源任务与裁决、推导三态进度并守卫关单硬闸。 */
import { randomUUID } from 'node:crypto'
import type { StateStore } from '../storage/state-store.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingRecord } from './rulings.ts'
import { normalizeAcceptanceInput, type AcceptanceContract, type AcceptanceInput, type AcceptanceReport } from './work-item-acceptance.ts'
import type { TaskRecord } from './worker-guard.ts'

export type WorkItemStatus = 'working' | 'needs_you' | 'ready_to_merge' | 'done' | 'cancelled'

export interface WorkItemRecord {
  readonly id: string
  readonly number: number
  readonly title: string
  readonly doneMeans?: string
  readonly status: WorkItemStatus
  readonly workspaceId?: string
  readonly taskIds: readonly string[]
  readonly rulingIds: readonly string[]
  readonly primaryWorktreeTaskId?: string
  readonly closeNote?: string
  readonly acceptance?: AcceptanceContract
  readonly latestAcceptanceReport?: AcceptanceReport
  readonly lastFailureFingerprints?: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly closedAt?: string
}

export interface WorkItemCloseBlockers {
  readonly ok: boolean
  readonly blockers: readonly string[]
}

const KV_WORK_ITEMS = 'v3-work-items'
const KV_WORK_ITEM_SEQ = 'v3-work-item-seq'
const ACTIVE_TASK_STATUSES = new Set<TaskRecord['status']>(['queued', 'running', 'waiting_approval'])

function isUnmergedWorktree(task: TaskRecord): boolean {
  return task.editMode === 'worktree' && Boolean(task.branch) && !task.worktreeMergedAt && !task.worktreeCleanedAt
}

function isSupersededFailed(t: TaskRecord, all: readonly TaskRecord[]): boolean {
  return (t.status === 'failed' || t.status === 'cancelled') && !(t.delivery?.changedFiles?.length) && all.some(o => o.retryOf === t.id)
}

function isZeroChangeCompleted(t: TaskRecord): boolean {
  return t.status === 'completed' && t.delivery !== undefined && t.delivery.changedFiles.length === 0
}

function blocksMerge(t: TaskRecord, all: readonly TaskRecord[]): boolean {
  return isUnmergedWorktree(t) && !isSupersededFailed(t, all) && !isZeroChangeCompleted(t)
}

function isTerminal(status: WorkItemStatus): boolean {
  return status === 'done' || status === 'cancelled'
}

export class WorkItemManager {
  constructor(
    private readonly store: StateStore,
    private readonly bus: RuntimeEventBus,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private load(): WorkItemRecord[] {
    return this.store.getRaw<WorkItemRecord[]>(KV_WORK_ITEMS) ?? []
  }

  private save(items: readonly WorkItemRecord[]): void {
    this.store.setRaw(KV_WORK_ITEMS, items)
  }

  list(): WorkItemRecord[] {
    return this.load()
  }

  get(id: string): WorkItemRecord | undefined {
    return this.load().find(i => i.id === id)
  }

  findByTask(taskId: string): WorkItemRecord | undefined {
    return this.load().find(i => i.taskIds.includes(taskId))
  }

  findByRuling(rulingId: string): WorkItemRecord | undefined {
    return this.load().find(i => i.rulingIds.includes(rulingId))
  }

  create(input: {
    readonly title: string
    readonly doneMeans?: string
    readonly workspaceId?: string
    readonly taskId?: string
    readonly acceptance?: AcceptanceInput | AcceptanceContract
  }): WorkItemRecord {
    const nowIso = this.now().toISOString()
    const item = this.store.atomic(() => {
      const nextNum = (this.store.getRaw<number>(KV_WORK_ITEM_SEQ) ?? 0) + 1
      this.store.setRaw(KV_WORK_ITEM_SEQ, nextNum)
      const created: WorkItemRecord = {
        id: `wi-${randomUUID().slice(0, 10)}`,
        number: nextNum,
        title: input.title.trim(),
        ...(input.doneMeans ? { doneMeans: input.doneMeans } : {}),
        ...(input.acceptance ? { acceptance: 'frozenHash' in input.acceptance ? input.acceptance : normalizeAcceptanceInput(input.acceptance) } : {}),
        status: 'working',
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        taskIds: input.taskId ? [input.taskId] : [],
        rulingIds: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      this.save([...this.load(), created])
      return created
    })
    this.bus.emit('workitem.updated', item, nowIso)
    return item
  }

  private patchItem(id: string, fn: (cur: WorkItemRecord) => Partial<WorkItemRecord>): WorkItemRecord | undefined {
    const items = this.load(), idx = items.findIndex(i => i.id === id)
    if (idx < 0) return undefined
    const nowIso = this.now().toISOString(), updated: WorkItemRecord = { ...items[idx]!, ...fn(items[idx]!), updatedAt: nowIso }
    const next = [...items]
    next[idx] = updated
    this.save(next)
    this.bus.emit('workitem.updated', updated, nowIso)
    return updated
  }

  /** 更新验收单：传入已冻结契约则原样落盘；传入输入补丁则与现有合并并回到「待冻结」。 */
  updateAcceptance(id: string, patch: AcceptanceInput | AcceptanceContract): WorkItemRecord | undefined {
    return this.patchItem(id, cur => {
      const acceptance = 'frozenHash' in patch ? patch : normalizeAcceptanceInput(patch, cur.acceptance)
      const doneMeans = 'doneMeans' in patch ? patch.doneMeans?.trim() : undefined
      return { acceptance, ...(doneMeans ? { doneMeans } : {}) }
    })
  }

  /** 返工且未重设验收项时清除无受保护路径的旧验收单，防止陈旧标准或环境 unmeasured 死锁延续。 */
  clearAcceptance(id: string): WorkItemRecord | undefined {
    return this.patchItem(id, () => ({ acceptance: undefined, latestAcceptanceReport: undefined, lastFailureFingerprints: undefined }))
  }

  recordAcceptanceReport(id: string, report: AcceptanceReport): WorkItemRecord | undefined {
    return this.patchItem(id, () => ({ latestAcceptanceReport: report, lastFailureFingerprints: report.failureFingerprints }))
  }

  linkTask(itemId: string, taskId: string, isWorktree = false): WorkItemRecord | undefined {
    const items = this.load()
    const idx = items.findIndex(i => i.id === itemId)
    if (idx < 0) return undefined
    const cur = items[idx]!
    const hasTask = cur.taskIds.includes(taskId)
    const nextPrimary = isWorktree ? taskId : cur.primaryWorktreeTaskId
    if (hasTask && nextPrimary === cur.primaryWorktreeTaskId) return cur
    const nowIso = this.now().toISOString()
    const updated: WorkItemRecord = {
      ...cur,
      taskIds: hasTask ? cur.taskIds : [...cur.taskIds, taskId],
      ...(nextPrimary ? { primaryWorktreeTaskId: nextPrimary } : {}),
      updatedAt: nowIso,
    }
    const next = [...items]
    next[idx] = updated
    this.save(next)
    this.bus.emit('workitem.updated', updated, nowIso)
    return updated
  }

  linkRuling(itemId: string, rulingId: string): WorkItemRecord | undefined {
    const items = this.load()
    const idx = items.findIndex(i => i.id === itemId)
    if (idx < 0) return undefined
    const cur = items[idx]!
    if (cur.rulingIds.includes(rulingId)) return cur
    const nowIso = this.now().toISOString()
    const updated: WorkItemRecord = {
      ...cur,
      rulingIds: [...cur.rulingIds, rulingId],
      updatedAt: nowIso,
    }
    const next = [...items]
    next[idx] = updated
    this.save(next)
    this.bus.emit('workitem.updated', updated, nowIso)
    return updated
  }

  /** 根据关联任务与裁决推导未终态事项的三态进度（绝不覆盖 done / cancelled）。 */
  syncFromState(tasks: readonly TaskRecord[], rulings: readonly RulingRecord[]): WorkItemRecord[] {
    const items = this.load()
    const nowIso = this.now().toISOString()
    const changed: WorkItemRecord[] = []
    const next = items.map(item => {
      if (isTerminal(item.status)) return item
      const itemTasks = tasks.filter(t => item.taskIds.includes(t.id))
      const itemRulings = rulings.filter(r => item.rulingIds.includes(r.id) || (r.taskId !== undefined && item.taskIds.includes(r.taskId)))
      let derived: WorkItemStatus = 'working'
      if (itemRulings.some(r => r.status === 'pending') || itemTasks.some(t => t.status === 'waiting_approval')) {
        derived = 'needs_you'
      } else if (itemTasks.some(t => t.status === 'queued' || t.status === 'running')) {
        derived = 'working'
      } else if (itemTasks.some(t => t.status === 'failed' && !isSupersededFailed(t, tasks))) {
        derived = 'needs_you'
      } else if (itemTasks.some(t => blocksMerge(t, tasks))) {
        derived = 'ready_to_merge'
      } else if (itemTasks.length > 0 && itemTasks.every(t => t.status === 'completed' || t.status === 'cancelled' || isSupersededFailed(t, tasks))) {
        derived = 'ready_to_merge'
      }
      if (derived === item.status) return item
      const updated: WorkItemRecord = { ...item, status: derived, updatedAt: nowIso }
      changed.push(updated)
      return updated
    })
    if (changed.length > 0) {
      this.save(next)
      for (const item of changed) this.bus.emit('workitem.updated', item, nowIso)
    }
    return next
  }

  checkCloseGuard(item: WorkItemRecord, tasks: readonly TaskRecord[], rulings: readonly RulingRecord[]): WorkItemCloseBlockers {
    const blockers: string[] = []
    const itemTasks = tasks.filter(t => item.taskIds.includes(t.id))
    const itemRulings = rulings.filter(r => item.rulingIds.includes(r.id) || (r.taskId !== undefined && item.taskIds.includes(r.taskId)))
    for (const t of itemTasks) {
      if (ACTIVE_TASK_STATUSES.has(t.status)) {
        blockers.push(`关联任务 ${t.id} (${t.title}) 仍处于 ${t.status}`)
      }
      if (blocksMerge(t, tasks)) {
        blockers.push(`关联 worktree 任务 ${t.id} (分支 ${t.branch}) 尚未合并或清理`)
      }
    }
    for (const r of itemRulings) {
      if (r.status === 'pending') {
        blockers.push(`关联裁决 ${r.id} 仍处于 pending`)
      }
    }
    return { ok: blockers.length === 0, blockers }
  }

  close(
    id: string,
    opts: {
      readonly tasks: readonly TaskRecord[]
      readonly rulings: readonly RulingRecord[]
      readonly note?: string
      readonly cancel?: boolean
    },
  ): WorkItemRecord {
    const items = this.load()
    const idx = items.findIndex(i => i.id === id)
    if (idx < 0) throw Object.assign(new Error(`未找到事项: ${id}`), { statusCode: 404 })
    const cur = items[idx]!
    if (isTerminal(cur.status)) return cur
    if (!opts.cancel) {
      const guard = this.checkCloseGuard(cur, opts.tasks, opts.rulings)
      if (!guard.ok) {
        throw Object.assign(new Error(`无法关闭事项：${guard.blockers.join('；')}`), {
          statusCode: 409,
          blockers: guard.blockers,
        })
      }
    }
    const nowIso = this.now().toISOString()
    const updated: WorkItemRecord = {
      ...cur,
      status: opts.cancel ? 'cancelled' : 'done',
      ...(opts.note ? { closeNote: opts.note } : {}),
      updatedAt: nowIso,
      closedAt: nowIso,
    }
    const next = [...items]
    next[idx] = updated
    this.save(next)
    this.bus.emit('workitem.updated', updated, nowIso)
    return updated
  }
}
