/** 老板视角工作事项管理器：聚合同源任务与裁决、推导三态进度并守卫关单硬闸。 */
import { randomUUID } from 'node:crypto'
import type { StateStore } from '../storage/state-store.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingRecord } from './rulings.ts'
import { normalizeAcceptanceInput, type AcceptanceContract, type AcceptanceInput, type AcceptanceReport } from './work-item-acceptance.ts'
import {
  appendBoundedNote, blocksMerge, collectActiveWatchBlockers, DEFAULT_MATTER_TTL_MS, deriveMatterAwareStatus, isSupersededFailed,
  isWorkItemTerminal, MAX_ACTIVE_MATTERS, MAX_MATTER_TTL_MS, resolveExpiryIso,
  type WatchLikeForSync, type WorkItemKind, type WorkItemNote, type WorkItemStatus,
} from './work-item-matter.ts'
import type { TaskRecord } from './worker-guard.ts'

export { MAX_ACTIVE_MATTERS, DEFAULT_MATTER_TTL_MS, MAX_MATTER_TTL_MS, type WatchLikeForSync, type WorkItemKind, type WorkItemNote, type WorkItemStatus }

export interface WorkItemRecord {
  readonly id: string
  readonly number: number
  readonly title: string
  readonly kind?: WorkItemKind
  readonly spaceKind?: 'workspace' | 'general'
  readonly doneMeans?: string
  readonly status: WorkItemStatus
  readonly workspaceId?: string
  readonly taskIds: readonly string[]
  readonly rulingIds: readonly string[]
  readonly watchIds?: readonly string[]
  readonly primaryWorktreeTaskId?: string
  readonly expiresAt?: string
  readonly notes?: readonly WorkItemNote[]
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
const isTerminal = isWorkItemTerminal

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

  findByWatch(watchId: string): WorkItemRecord | undefined {
    return this.load().find(i => i.watchIds?.includes(watchId))
  }

  create(input: {
    readonly title: string
    readonly kind?: WorkItemKind
    readonly spaceKind?: 'workspace' | 'general'
    readonly doneMeans?: string
    readonly workspaceId?: string
    readonly taskId?: string
    readonly watchId?: string
    readonly expiresAt?: string
    readonly ttlDays?: number
    readonly note?: string
    readonly acceptance?: AcceptanceInput | AcceptanceContract
  }): WorkItemRecord {
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    const isMatter = input.kind === 'matter'
    const expiresAt = isMatter
      ? resolveExpiryIso(nowMs, { expiresAt: input.expiresAt, ttlDays: input.ttlDays }, { defaultMs: DEFAULT_MATTER_TTL_MS, maxMs: MAX_MATTER_TTL_MS, label: '事项' })
      : undefined
    const seededNotes = input.note?.trim()
      ? appendBoundedNote(undefined, { at: nowIso, source: 'boss', text: input.note }).notes
      : undefined
    const item = this.store.atomic(() => {
      const existing = this.load()
      if (isMatter && existing.filter(i => i.kind === 'matter' && !isTerminal(i.status)).length >= MAX_ACTIVE_MATTERS) {
        throw Object.assign(new Error(`进行中长期事项已达上限（${MAX_ACTIVE_MATTERS} 条），请先结项或取消旧事项`), { statusCode: 400 })
      }
      const nextNum = (this.store.getRaw<number>(KV_WORK_ITEM_SEQ) ?? 0) + 1
      this.store.setRaw(KV_WORK_ITEM_SEQ, nextNum)
      const created: WorkItemRecord = {
        id: `wi-${randomUUID().slice(0, 10)}`,
        number: nextNum,
        title: input.title.trim(),
        ...(isMatter ? { kind: 'matter' as const } : {}),
        ...(input.spaceKind ? { spaceKind: input.spaceKind } : {}),
        ...(input.doneMeans ? { doneMeans: input.doneMeans } : {}),
        ...(input.acceptance ? { acceptance: 'frozenHash' in input.acceptance ? input.acceptance : normalizeAcceptanceInput(input.acceptance) } : {}),
        status: isMatter && !input.taskId ? 'tracking' : 'working',
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        taskIds: input.taskId ? [input.taskId] : [],
        rulingIds: [],
        ...(input.watchId ? { watchIds: [input.watchId] } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(seededNotes?.length ? { notes: seededNotes } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      this.save([...existing, created])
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

  linkWatch(itemId: string, watchId: string): WorkItemRecord | undefined {
    const cur = this.get(itemId)
    if (!cur || cur.watchIds?.includes(watchId)) return cur
    return this.patchItem(itemId, c => ({ watchIds: [...(c.watchIds ?? []), watchId] }))
  }

  appendNote(
    itemId: string,
    note: { readonly source: WorkItemNote['source']; readonly text: string; readonly watchId?: string; readonly at?: string },
  ): WorkItemRecord | undefined {
    const cur = this.get(itemId)
    if (!cur) return undefined
    const at = note.at ?? this.now().toISOString()
    const res = appendBoundedNote(cur.notes, { at, source: note.source, text: note.text, ...(note.watchId ? { watchId: note.watchId } : {}) })
    if (!res.added) return cur
    return this.patchItem(itemId, () => ({ notes: res.notes }))
  }

  /** 根据关联任务、裁决与追踪事项推导未终态事项状态（绝不覆盖 done / cancelled）。 */
  syncFromState(tasks: readonly TaskRecord[], rulings: readonly RulingRecord[], watches: readonly WatchLikeForSync[] = []): WorkItemRecord[] {
    const items = this.load()
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    const changed: WorkItemRecord[] = []
    const next = items.map(item => {
      if (isTerminal(item.status)) return item
      const itemTasks = tasks.filter(t => item.taskIds.includes(t.id))
      const itemRulings = rulings.filter(r => item.rulingIds.includes(r.id) || (r.taskId !== undefined && item.taskIds.includes(r.taskId)))
      const itemWatches = watches.filter(w => Boolean(item.watchIds?.includes(w.id)) || w.workItemId === item.id)
      const derived = deriveMatterAwareStatus({
        kind: item.kind, expiresAt: item.expiresAt, itemTasks, itemRulings, itemWatches, allTasks: tasks, nowMs, isSupersededFailed, blocksMerge,
      })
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

  checkCloseGuard(
    item: WorkItemRecord,
    tasks: readonly TaskRecord[],
    rulings: readonly RulingRecord[],
    watches: readonly WatchLikeForSync[] = [],
  ): WorkItemCloseBlockers {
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
    blockers.push(...collectActiveWatchBlockers(item.id, item.watchIds, watches))
    return { ok: blockers.length === 0, blockers }
  }

  close(
    id: string,
    opts: {
      readonly tasks: readonly TaskRecord[]
      readonly rulings: readonly RulingRecord[]
      readonly watches?: readonly WatchLikeForSync[]
      readonly note?: string
      readonly cancel?: boolean
      readonly force?: boolean
    },
  ): WorkItemRecord {
    const items = this.load()
    const idx = items.findIndex(i => i.id === id)
    if (idx < 0) throw Object.assign(new Error(`未找到事项: ${id}`), { statusCode: 404 })
    const cur = items[idx]!
    if (isTerminal(cur.status)) return cur
    if (!opts.cancel) {
      if (opts.force) {
        if (!opts.note?.trim()) throw Object.assign(new Error('强制关闭事项必须提供原因 note'), { statusCode: 400 })
      } else {
        const guard = this.checkCloseGuard(cur, opts.tasks, opts.rulings, opts.watches ?? [])
        if (!guard.ok) {
          throw Object.assign(new Error(`无法关闭事项：${guard.blockers.join('；')}`), {
            statusCode: 409,
            blockers: guard.blockers,
          })
        }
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
