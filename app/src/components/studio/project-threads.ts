import type { RulingItem, TaskRecord, ThreadRecord } from '../../types.ts'
import type { ActorStatus, StudioSnapshot, StudioWorkerItem } from './plans.ts'

export interface StudioProjectionInput {
  readonly threads: readonly ThreadRecord[]
  readonly tasks?: readonly TaskRecord[]
  readonly rulings: readonly RulingItem[]
  readonly secBusy: boolean
  readonly dreamer?: boolean
}

export interface StudioProjectionResult {
  readonly snapshot: StudioSnapshot
  readonly overflowCount: number
  readonly activeCount: number
  readonly attentionCount: number
}

interface RankedThread {
  readonly priority: number
  readonly updatedAt: string
  readonly index: number
  readonly worker: StudioWorkerItem
}

function classifyThread(thread: ThreadRecord, index: number): RankedThread {
  const harness = thread.harness
  const base = { id: thread.id, title: thread.title || thread.id, harness, actionType: 'open-thread' as const }
  const updatedAt = thread.updatedAt ?? ''

  if (thread.status === 'waiting_approval' || Boolean(thread.lastReport?.needsBoss) || thread.status === 'error') {
    const isErr = thread.status === 'error'
    const subtitle = isErr
      ? (thread.lastError?.slice(0, 48) || '执行异常，点击查看')
      : (thread.lastReport?.brief?.slice(0, 48) || '等待老板拍板')
    return {
      priority: 0, updatedAt, index,
      worker: { ...base, status: 'needsDecision', tag: isErr ? '异常' : '拍板', subtitle },
    }
  }
  if (thread.status === 'running') {
    return {
      priority: 1, updatedAt, index,
      worker: { ...base, status: 'working', tag: harness, subtitle: thread.lastReport?.brief?.slice(0, 48) || '运行中…' },
    }
  }
  if (thread.status === 'idle' && thread.diffStat && (thread.diffStat.additions > 0 || thread.diffStat.deletions > 0)) {
    return {
      priority: 2, updatedAt, index,
      worker: { ...base, status: 'done', tag: harness, subtitle: `待审变更 (+${thread.diffStat.additions}/-${thread.diffStat.deletions})` },
    }
  }
  return {
    priority: 3, updatedAt, index,
    worker: { ...base, status: 'idle', tag: harness, subtitle: thread.status === 'resting' ? '休眠待唤醒' : '空闲待命中' },
  }
}

function classifyTask(task: TaskRecord, index: number): RankedThread {
  const isWait = task.status === 'waiting_approval'
  const subtitle = isWait ? '等待确认' : task.status === 'waiting_quota' ? '接口限流，等待重试…'
    : task.status === 'queued' ? '排队等待中…' : task.mode === 'readonly' ? '后台排查中…' : '后台处理中…'
  return {
    priority: isWait ? 0 : 1,
    updatedAt: task.createdAt ?? '',
    index,
    worker: {
      id: task.id, title: task.title || task.id, harness: task.harness ?? 'pi', actionType: 'open-focus',
      status: isWait ? 'needsDecision' : 'working', tag: task.mode === 'readonly' ? '查看' : '开发', subtitle,
    },
  }
}

export function projectThreadsToStudio(input: StudioProjectionInput): StudioProjectionResult {
  const pendingRulings = input.rulings.filter(r => !r.status || r.status === 'pending')
  const secretary: ActorStatus = pendingRulings.length > 0 ? 'needsDecision' : input.secBusy ? 'working' : 'idle'

  const visible = input.threads.filter(t => !t.archivedAt)
  const activeTasks = (input.tasks ?? []).filter(
    t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval' || t.status === 'waiting_quota',
  )
  const ranked = [
    ...visible.map((t, i) => classifyThread(t, i)),
    ...activeTasks.map((t, i) => classifyTask(t, visible.length + i)),
  ]
  ranked.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt)
    return a.index - b.index
  })

  return {
    snapshot: { secretary, dreamer: Boolean(input.dreamer), workers: ranked.slice(0, 3).map(item => item.worker) },
    overflowCount: Math.max(0, (visible.length + activeTasks.length) - 3),
    activeCount: visible.filter(t => t.status === 'running' || t.status === 'waiting_approval').length + activeTasks.length,
    attentionCount: ranked.filter(item => item.priority === 0).length,
  }
}
