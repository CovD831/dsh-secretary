/** 四栏实态状态墙投影模型：按真实运行态归入「需要你 / 运行中 / 外部等待与休眠 / 已完成」，复用线程排序与待验收状态。 */
import type { MediaJobView, MuseTaskView } from '../../lib/api-media-muse.ts'
import { formatHumanError } from '../../lib/feed-digest.ts'
import { isThreadPendingReview } from '../../lib/thread-review-state.ts'
import type { BlockedPrereqKind, RulingItem, TaskRecord, ThreadRecord, WatchItem, WorkerHarnessId } from '../../types.ts'
import { sortThreadsByPriority } from '../sidebar/thread-sidebar-model.ts'

export type StatusWallColumnId = 'needs_you' | 'running' | 'waiting_dormant' | 'completed'

export const STATUS_WALL_COLUMNS: ReadonlyArray<{ readonly id: StatusWallColumnId; readonly label: string }> = [
  { id: 'needs_you', label: '需要你（审批与缺件）' },
  { id: 'running', label: '运行中' },
  { id: 'waiting_dormant', label: '外部等待与休眠' },
  { id: 'completed', label: '已完成' },
]

export interface StatusWallCard {
  readonly id: string
  readonly source: 'thread' | 'task' | 'ruling' | 'watch' | 'generator' | 'muse'
  readonly column: StatusWallColumnId
  readonly title: string
  readonly subtitle: string
  readonly harness?: WorkerHarnessId
  readonly tag: string
  readonly updatedAt: string
  readonly threadId?: string
  readonly taskId?: string
  readonly threadStatus?: ThreadRecord['status']
  readonly ruling?: RulingItem
  readonly prereqKind?: BlockedPrereqKind
  readonly pendingReview?: boolean
  readonly canQuickMerge?: boolean
  readonly diffStat?: ThreadRecord['diffStat']
  readonly swarmMember?: string
}

export interface StatusWallProjectionInput {
  readonly threads: readonly ThreadRecord[]
  readonly reviewedThreads?: Readonly<Record<string, string>>
  readonly tasks?: readonly TaskRecord[]
  readonly rulings: readonly RulingItem[]
  readonly watches?: readonly WatchItem[]
  readonly mediaJobs?: readonly MediaJobView[]
  readonly museTasks?: readonly MuseTaskView[]
  readonly secBusy: boolean
  readonly nowMs?: number
  readonly lingerMs?: number
}

export interface StatusWallProjectionResult {
  readonly columns: Readonly<Record<StatusWallColumnId, readonly StatusWallCard[]>>
  readonly feed: readonly StatusWallCard[]
  readonly activeCount: number
  readonly attentionCount: number
}

const ACTIVE_TASK_STATUSES = new Set(['running', 'queued', 'waiting_approval', 'waiting_quota'])
const UNMERGED_WORKTREE_WINDOW_MS = 24 * 3600_000
const DEFAULT_LINGER_MS = 25_000

const PREREQ_TAGS: Record<BlockedPrereqKind, string> = {
  missing_key: '缺密钥',
  auth_expired: '登录过期',
  budget_exhausted: '预算硬停',
  rate_limited: '订阅限流',
}

function isUnmergedWorktreeTask(task: TaskRecord): boolean {
  return task.status === 'completed'
    && task.editMode === 'worktree'
    && !task.worktreeMergedAt
    && !task.worktreeCleanedAt
    && (task.delivery?.changedFiles?.length ?? 0) > 0
}

function classifyThreadCard(
  th: ThreadRecord,
  reviewedThreads: Readonly<Record<string, string>> | undefined,
  rulingByTarget: ReadonlyMap<string, RulingItem>,
): StatusWallCard {
  const pendingReview = Boolean(reviewedThreads && isThreadPendingReview(th, reviewedThreads))
  const hasDiff = Boolean(th.diffStat && (th.diffStat.additions > 0 || th.diffStat.deletions > 0))
  const canQuickMerge = Boolean(
    hasDiff && th.status === 'idle' && th.editMode === 'worktree' && th.branch && !th.worktreeMergedAt && !th.worktreeCleanedAt,
  )
  const r = rulingByTarget.get(th.id)
  const swarmMember = th.swarm ? `@${th.swarm.memberName}` : undefined
  const base = {
    id: th.id,
    source: 'thread' as const,
    title: th.title || th.id,
    harness: th.harness,
    updatedAt: th.updatedAt ?? '',
    threadId: th.id,
    threadStatus: th.status,
    pendingReview,
    diffStat: th.diffStat,
    ...(swarmMember ? { swarmMember } : {}),
    ...(canQuickMerge ? { canQuickMerge: true } : {}),
    ...(r ? { ruling: r } : {}),
  }

  if (th.blockedPrereq) {
    return {
      ...base,
      column: 'needs_you',
      prereqKind: th.blockedPrereq.kind,
      tag: PREREQ_TAGS[th.blockedPrereq.kind] ?? '缺件',
      subtitle: th.blockedPrereq.message,
    }
  }
  if (th.status === 'waiting_approval' || Boolean(th.lastReport?.needsBoss) || th.status === 'error') {
    const isErr = th.status === 'error'
    return {
      ...base,
      column: 'needs_you',
      tag: isErr ? '异常' : '待拍板',
      subtitle: isErr
        ? (th.lastError ? formatHumanError(th.lastError, 48) : '执行异常，点击查看')
        : (r?.question || th.lastReport?.brief?.slice(0, 48) || '等待老板拍板'),
    }
  }
  if (th.status === 'running') {
    return { ...base, column: 'running', tag: th.harness, subtitle: th.lastReport?.brief?.slice(0, 48) || '运行中…' }
  }
  if (th.status === 'resting') {
    const restText = th.persistent?.rest?.reason || '休眠等待唤醒'
    return { ...base, column: 'waiting_dormant', tag: '休眠', subtitle: restText }
  }
  return {
    ...base,
    column: 'completed',
    tag: pendingReview ? '待验收' : hasDiff ? '待审变更' : th.harness,
    subtitle: hasDiff && th.diffStat
      ? `待审变更 (+${th.diffStat.additions}/-${th.diffStat.deletions})`
      : (th.lastReport?.brief?.slice(0, 48) || '已完成 / 待命中'),
  }
}

function classifyTaskCard(task: TaskRecord, rulingByTarget: ReadonlyMap<string, RulingItem>): StatusWallCard {
  const r = rulingByTarget.get(task.id)
  const base = {
    id: task.id,
    source: 'task' as const,
    title: task.title || task.id,
    harness: task.harness ?? 'pi',
    updatedAt: task.endedAt ?? task.createdAt ?? '',
    taskId: task.id,
    ...(r ? { ruling: r } : {}),
  }
  if (task.status === 'waiting_approval' || task.status === 'failed' || task.status === 'error') {
    const isErr = task.status === 'failed' || task.status === 'error'
    return {
      ...base,
      column: 'needs_you',
      tag: isErr ? '异常' : '待审批',
      subtitle: isErr ? (task.error?.slice(0, 48) || '执行异常，点击查看') : (r?.question || '等待确认'),
    }
  }
  if (task.status === 'waiting_quota') {
    return { ...base, column: 'waiting_dormant', tag: '限流等待', subtitle: '接口限流，等待重试…' }
  }
  if (task.status === 'running' || task.status === 'queued') {
    return {
      ...base,
      column: 'running',
      tag: task.mode === 'readonly' ? '排查' : '开发',
      subtitle: task.status === 'queued' ? '排队等待中…' : task.mode === 'readonly' ? '后台排查中…' : '后台处理中…',
    }
  }
  return {
    ...base,
    column: 'completed',
    tag: isUnmergedWorktreeTask(task) ? '待审' : '已完成',
    subtitle: isUnmergedWorktreeTask(task) ? '有待审变更，点击查看' : '已完成，点击查看详情',
  }
}

export function projectToStatusWall(input: StatusWallProjectionInput): StatusWallProjectionResult {
  const pendingRulings = input.rulings.filter(r => !r.status || r.status === 'pending')
  const rulingByTarget = new Map<string, RulingItem>()
  const rulingById = new Map<string, RulingItem>()
  for (const r of pendingRulings) {
    rulingById.set(r.id, r)
    if (r.taskId && r.kind !== 'secretary_ask' && !rulingByTarget.has(r.taskId)) rulingByTarget.set(r.taskId, r)
  }

  const visibleThreads = sortThreadsByPriority(input.threads.filter(t => !t.archivedAt), input.reviewedThreads)
  const cards: StatusWallCard[] = visibleThreads.map((th: ThreadRecord) => classifyThreadCard(th, input.reviewedThreads, rulingByTarget))
  const claimedRulingIds = new Set(cards.map(c => c.ruling?.id).filter((x): x is string => Boolean(x)))

  const tasks = input.tasks ?? []
  const nowMs = input.nowMs
  const lingerMs = input.lingerMs ?? DEFAULT_LINGER_MS
  for (const t of tasks) {
    if (ACTIVE_TASK_STATUSES.has(t.status)) {
      const card = classifyTaskCard(t, rulingByTarget)
      cards.push(card)
      if (card.ruling?.id) claimedRulingIds.add(card.ruling.id)
      continue
    }
    if (nowMs === undefined) continue
    const endedMs = t.endedAt ? Date.parse(t.endedAt) : Number.NaN
    if (isUnmergedWorktreeTask(t)) {
      if (!t.endedAt || !Number.isFinite(endedMs) || nowMs - endedMs <= UNMERGED_WORKTREE_WINDOW_MS) cards.push(classifyTaskCard(t, rulingByTarget))
      continue
    }
    if (t.endedAt && Number.isFinite(endedMs) && nowMs - endedMs <= lingerMs && (t.status === 'completed' || t.status === 'failed' || t.status === 'error')) {
      cards.push(classifyTaskCard(t, rulingByTarget))
    }
  }

  for (const j of input.mediaJobs ?? []) {
    if (j.status === 'cancelled' || j.status === 'unmeasured') continue
    const linkedRuling = j.rulingId ? rulingById.get(j.rulingId) : undefined
    if (linkedRuling) claimedRulingIds.add(linkedRuling.id)
    if (j.status === 'blocked_prereq' || j.status === 'failed') {
      cards.push({
        id: `media:${j.id}`, source: 'generator', column: 'needs_you',
        title: `${j.kind.toUpperCase()} 生成 · ${j.prompt.slice(0, 32)}`,
        subtitle: j.error || j.notice || '媒体生成需要处理或补齐额度',
        tag: j.status === 'blocked_prereq' ? '生成受阻' : '生成失败',
        updatedAt: j.updatedAt, ...(linkedRuling ? { ruling: linkedRuling, ...(linkedRuling.prereqKind ? { prereqKind: linkedRuling.prereqKind } : {}) } : {}),
      })
    } else if (j.status === 'queued' || j.status === 'running' || j.status === 'polling') {
      cards.push({
        id: `media:${j.id}`, source: 'generator', column: 'running',
        title: `${j.kind.toUpperCase()} · ${j.prompt.slice(0, 36)}`,
        subtitle: `${j.providerId ?? 'auto'} · ${j.model ?? j.protocol ?? j.kind}`,
        tag: j.status === 'polling' ? '轮询产出中' : '生成中', updatedAt: j.updatedAt,
      })
    } else if (j.status === 'completed') {
      cards.push({
        id: `media:${j.id}`, source: 'generator', column: 'completed',
        title: `${j.kind.toUpperCase()} · ${j.prompt.slice(0, 36)}`,
        subtitle: `${j.artifactIds?.length ?? 0} 个产物已落盘 media-blobs`,
        tag: '已生成', updatedAt: j.updatedAt,
      })
    }
  }

  for (const mt of input.museTasks ?? []) {
    if (mt.status === 'cancelled') continue
    if (mt.status === 'acked' && mt.ackStatus === 'failed') {
      cards.push({ id: `muse:${mt.id}`, source: 'muse', column: 'needs_you', title: `Muse · ${mt.title}`, subtitle: mt.ackError || mt.prompt, tag: 'Muse 失败', updatedAt: mt.updatedAt })
    } else if (mt.status === 'queued' || mt.status === 'leased') {
      cards.push({ id: `muse:${mt.id}`, source: 'muse', column: 'waiting_dormant', title: `Muse · ${mt.title}`, subtitle: mt.prompt, tag: mt.status === 'leased' ? 'Muse 执行中' : 'Muse 待拉取', updatedAt: mt.updatedAt })
    } else if (mt.status === 'acked' && mt.ackStatus === 'completed') {
      cards.push({ id: `muse:${mt.id}`, source: 'muse', column: 'completed', title: `Muse · ${mt.title}`, subtitle: mt.ackSummary || mt.prompt, tag: 'Muse 已回执', updatedAt: mt.updatedAt })
    }
  }

  for (const r of pendingRulings) {
    if (claimedRulingIds.has(r.id)) continue
    cards.push({
      id: `ruling:${r.id}`,
      source: r.sourceTrust === 'external_untrusted' ? 'muse' : 'ruling',
      column: 'needs_you',
      title: r.question || r.reason || r.toolName || '待你裁决',
      subtitle: r.inputSummary || (r.kind === 'blocked_prereq' ? '补齐缺件后自动唤醒续跑' : r.toolName || '点击处理'),
      tag: r.kind === 'blocked_prereq' ? (PREREQ_TAGS[r.prereqKind ?? 'missing_key'] ?? '缺件') : r.kind === 'proposal' ? '异步提案' : r.kind === 'secretary_ask' ? '方案选型' : '待审批',
      updatedAt: r.createdAt,
      ...(r.taskId ? { taskId: r.taskId } : {}),
      ...(r.prereqKind ? { prereqKind: r.prereqKind } : {}),
      ruling: r,
    })
  }

  for (const w of input.watches ?? []) {
    if (w.status === 'triggered') {
      cards.push({ id: `watch:${w.id}`, source: 'watch', column: 'needs_you', title: w.title, subtitle: w.lastObservation || '追踪条件已触发', tag: '追踪触发', updatedAt: w.updatedAt, ...(w.threadId ? { threadId: w.threadId } : {}) })
    } else if (w.status === 'active' || w.status === 'snoozed') {
      cards.push({ id: `watch:${w.id}`, source: 'watch', column: 'waiting_dormant', title: w.title, subtitle: w.onlyWhen || w.checkCommand || w.targetUrl || '等待条件满足', tag: w.status === 'snoozed' ? '已延后' : '外部等待', updatedAt: w.updatedAt, ...(w.threadId ? { threadId: w.threadId } : {}) })
    }
  }

  const columns: Record<StatusWallColumnId, StatusWallCard[]> = {
    needs_you: [], running: [], waiting_dormant: [], completed: [],
  }
  for (const c of cards) columns[c.column].push(c)

  const feed = [...columns.needs_you, ...columns.running, ...columns.waiting_dormant, ...columns.completed]
  const activeCount = columns.running.length + (input.secBusy ? 1 : 0)
  return { columns, feed, activeCount, attentionCount: columns.needs_you.length }
}
