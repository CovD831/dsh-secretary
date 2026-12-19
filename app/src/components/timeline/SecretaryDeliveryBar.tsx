/** 总秘汇报底部的紧凑行内交付芯片栏：汇总源码任务与直连工位的结果、验证/复核状态与两步合入动作。 */
import { ChevronRight, GitMerge } from 'lucide-react'
import { useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { canMergeTaskWorktree, formatDuration } from '../../lib/summary-cleaner'
import type { FeedEntry, TaskDetailTab, TaskRecord, ThreadRecord } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'
import { HarnessIcon } from '../HarnessIcon'

interface SourceTaskMeta { readonly id: string; readonly title?: string; readonly mode?: string; readonly status?: string }
interface SourceThreadMeta { readonly threadId?: string; readonly id?: string; readonly title?: string; readonly harness?: string; readonly status?: string }
interface ResolvedThreadItem { readonly threadId: string; readonly title: string; readonly harness: string; readonly live?: ThreadRecord }

const INTERNAL_ID_RE = /^(?:tk|th)-[a-z0-9-]+$/i
function safeTitle(raw: unknown, fallback: string): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  return s && !INTERNAL_ID_RE.test(s) ? s : fallback
}

export interface SecretaryDeliveryBarProps {
  readonly entry: FeedEntry
  readonly attachedDeliveries?: readonly FeedEntry[]
  readonly taskMap: ReadonlyMap<string, TaskRecord>
  readonly threadMap: ReadonlyMap<string, ThreadRecord>
  readonly onOpenTask?: (taskId?: string, tab?: TaskDetailTab) => void
  readonly onOpenThread?: (threadId: string, view?: DesktopSessionView) => void
  readonly onTaskUpdated?: () => void
  readonly onThreadUpdated?: () => void
  readonly onToast?: (msg: string) => void
}

export function SecretaryDeliveryBar(props: SecretaryDeliveryBarProps) {
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const [mergingKey, setMergingKey] = useState<string | null>(null)
  const [mergedTasks, setMergedTasks] = useState<Record<string, boolean>>({})
  const [mergedThreads, setMergedThreads] = useState<Record<string, boolean>>({})
  const [mergeErrors, setMergeErrors] = useState<Record<string, string>>({})

  const { taskItems, threadItems } = useMemo(() => {
    const attached = props.attachedDeliveries ?? []
    const srcTasks = Array.isArray(props.entry.meta?.sourceTasks)
      ? (props.entry.meta.sourceTasks as SourceTaskMeta[]).filter(x => Boolean(x && typeof x.id === 'string'))
      : []
    const srcThreads = Array.isArray(props.entry.meta?.sourceThreads)
      ? (props.entry.meta.sourceThreads as SourceThreadMeta[]).filter(x => Boolean(x && typeof (x.threadId ?? x.id) === 'string'))
      : []

    const taskIds: string[] = []
    const seenTask = new Set<string>()
    for (const s of srcTasks) {
      if (!seenTask.has(s.id)) { seenTask.add(s.id); taskIds.push(s.id) }
    }
    for (const d of attached) {
      if (d.taskId && typeof d.meta?.threadId !== 'string' && !seenTask.has(d.taskId)) {
        seenTask.add(d.taskId); taskIds.push(d.taskId)
      }
    }

    const tasks: Array<{ readonly task: TaskRecord; readonly isSuperseded: boolean }> = taskIds.map(id => {
      const live = props.taskMap.get(id)
      const deliv = attached.find(d => d.taskId === id)
      const snap = deliv?.meta as Partial<TaskRecord> | undefined
      const src = srcTasks.find(s => s.id === id)
      const modeRaw = snap?.mode ?? src?.mode ?? live?.mode
      const isSuperseded = typeof live?.reworkCount === 'number' && typeof snap?.reworkCount === 'number'
        ? live.reworkCount > snap.reworkCount
        : (typeof live?.reworkCount === 'number' && live.reworkCount > 0 && Boolean(deliv) && props.entry.at < (live.endedAt ?? ''))
      return {
        isSuperseded,
        task: {
          id,
          title: safeTitle(snap?.title ?? src?.title ?? live?.title, '后台任务'),
          mode: modeRaw === 'readonly' ? 'readonly' : 'coding',
          status: (typeof snap?.status === 'string' ? snap.status : undefined) ?? src?.status ?? live?.status ?? 'completed',
          editMode: snap?.editMode ?? live?.editMode,
          branch: snap?.branch ?? live?.branch,
          workDir: snap?.workDir ?? live?.workDir ?? '',
          createdAt: snap?.createdAt ?? deliv?.at ?? live?.createdAt ?? props.entry.at,
          worktreeMergedAt: live?.worktreeMergedAt ?? snap?.worktreeMergedAt,
          worktreeCleanedAt: live?.worktreeCleanedAt ?? snap?.worktreeCleanedAt,
          delivery: snap?.delivery ?? live?.delivery,
        },
      }
    })

    const threadIds: string[] = []
    const seenThread = new Set<string>()
    for (const s of srcThreads) {
      const tid = s.threadId ?? s.id
      if (tid && !seenThread.has(tid)) { seenThread.add(tid); threadIds.push(tid) }
    }
    for (const d of attached) {
      const tid = typeof d.meta?.threadId === 'string' ? d.meta.threadId : ''
      if (tid && !seenThread.has(tid)) { seenThread.add(tid); threadIds.push(tid) }
    }

    const threads: ResolvedThreadItem[] = threadIds.map(tid => {
      const live = props.threadMap.get(tid)
      const deliv = attached.find(d => d.meta?.threadId === tid)
      const src = srcThreads.find(s => (s.threadId ?? s.id) === tid)
      const harness = live?.harness ?? (typeof deliv?.meta?.harness === 'string' ? deliv.meta.harness : src?.harness) ?? 'pi'
      const title = safeTitle(live?.title ?? deliv?.meta?.threadTitle ?? src?.title, '子会话')
      return { threadId: tid, title, harness, live }
    })

    return { taskItems: tasks, threadItems: threads }
  }, [props.entry, props.attachedDeliveries, props.taskMap, props.threadMap])

  if (taskItems.length === 0 && threadItems.length === 0) return null

  const clearMergeErr = (key: string) => setMergeErrors(prev => {
    if (!prev[key]) return prev
    const next = { ...prev }; delete next[key]; return next
  })

  const runMergeTask = async (taskId: string) => {
    const key = `task:${taskId}`
    if (confirmKey !== key) { setConfirmKey(key); return }
    setConfirmKey(null); setMergingKey(key); clearMergeErr(key)
    try {
      await api.mergeTask(taskId)
      setMergedTasks(prev => ({ ...prev, [taskId]: true }))
      props.onTaskUpdated?.()
      props.onToast?.('已合并回主干')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setMergeErrors(prev => ({ ...prev, [key]: msg }))
      props.onToast?.(msg)
    } finally {
      setMergingKey(null)
    }
  }

  const runMergeThread = async (threadId: string) => {
    const key = `thread:${threadId}`
    if (confirmKey !== key) { setConfirmKey(key); return }
    setConfirmKey(null); setMergingKey(key); clearMergeErr(key)
    try {
      await api.mergeThread(threadId)
      setMergedThreads(prev => ({ ...prev, [threadId]: true }))
      props.onThreadUpdated?.()
      props.onToast?.('已合并回主干')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setMergeErrors(prev => ({ ...prev, [key]: msg }))
      props.onToast?.(msg)
    } finally {
      setMergingKey(null)
    }
  }

  return (
    <div className="sec-delivery-bar">
      {taskItems.map(({ task, isSuperseded }) => {
        const dur = formatDuration(task.delivery?.durationMs)
        const filesCount = task.delivery?.changedFiles?.length ?? 0
        const verify = task.delivery?.verifyResults
        const hasVerify = Array.isArray(verify) && verify.length > 0
        const verifyPass = hasVerify && verify.every(v => v.exitCode === 0)
        const dr = task.delivery?.diffReview
        const mKey = `task:${task.id}`
        const isMerged = Boolean(mergedTasks[task.id] || (task.editMode === 'worktree' && task.worktreeMergedAt))
        const isUnmeasuredHalt = task.delivery?.acceptanceReport?.haltedReason === 'unmeasured'
        const canMerge = !isMerged && !isSuperseded && canMergeTaskWorktree(task) && filesCount > 0

        return (
          <div key={mKey} className="sec-delivery-chip">
            <div className="sec-delivery-info">
              <strong className="sec-delivery-title">{task.title}</strong>
              {dur && <span className="mono tabular muted">{dur}</span>}
              {filesCount > 0 && <span className="tabular muted">改动 {filesCount} 文件</span>}
              {hasVerify && (
                <span className={`pill ${verifyPass ? 'pill-sage' : 'pill-rust'}`}>{verifyPass ? '验证通过' : '验证未过'}</span>
              )}
              {!hasVerify && (task.status === 'failed' || task.status === 'error') && (
                <span className={`pill ${isUnmeasuredHalt ? 'pill-brass' : 'pill-rust'}`} title={task.error}>{isUnmeasuredHalt ? '存在未测项' : '未完成验证'}</span>
              )}
              {dr && (
                <span className={`pill ${dr.kind === 'allow' ? 'pill-sage' : dr.kind === 'deny' ? 'pill-rust' : 'pill-brass'}`} title={dr.cause}>
                  {dr.kind === 'allow' ? '复核通过' : dr.kind === 'deny' ? '复核拦截' : '复核未测'}
                </span>
              )}
              {isMerged && <span className="pill pill-sage">已合入</span>}
              {!isMerged && isSuperseded && <span className="pill">已由后续轮次接续</span>}
            </div>
            <div className="sec-delivery-actions">
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask?.(task.id, task.mode === 'readonly' ? 'brief' : 'diff')}>
                {task.mode === 'readonly' ? '查看详情' : '审阅变更'} <ChevronRight size={12} />
              </button>
              {canMerge && (
                <button
                  type="button"
                  className={`btn btn-xs ${confirmKey === mKey ? 'btn-danger' : 'btn-ghost'}`}
                  disabled={mergingKey === mKey}
                  onClick={() => void runMergeTask(task.id)}
                  onBlur={() => setConfirmKey(k => (k === mKey ? null : k))}
                >
                  <GitMerge size={12} /> {confirmKey === mKey ? '确认合入?' : '合并回主干'}
                </button>
              )}
            </div>
            {mergeErrors[mKey] && (
              <div className="banner-err sec-delivery-err" role="alert">
                <span>{mergeErrors[mKey]}</span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => clearMergeErr(mKey)}>关闭</button>
              </div>
            )}
          </div>
        )
      })}

      {threadItems.map(th => {
        const live = th.live
        const ds = live?.diffStat
        const hasDiff = Boolean(ds && (ds.additions > 0 || ds.deletions > 0))
        const mKey = `thread:${th.threadId}`
        const isMerged = Boolean(mergedThreads[th.threadId] || (live?.editMode === 'worktree' && live.worktreeMergedAt))
        const canMerge = Boolean(
          !isMerged && live && live.status === 'idle' && live.editMode === 'worktree' && live.branch
          && !live.worktreeMergedAt && !live.worktreeCleanedAt && hasDiff,
        )

        return (
          <div key={mKey} className="sec-delivery-chip">
            <div className="sec-delivery-info">
              <HarnessIcon harness={th.harness} size={12} />
              <strong className="sec-delivery-title">{th.title}</strong>
              {hasDiff && ds && (
                <span className="diff-stat-chip mono tabular">
                  <span className="diff-stat-add">+{ds.additions}</span>
                  <span className="diff-stat-del">-{ds.deletions}</span>
                </span>
              )}
              {isMerged && <span className="pill pill-sage">已合入</span>}
            </div>
            <div className="sec-delivery-actions">
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread?.(th.threadId)}>
                进入现场 <ChevronRight size={12} />
              </button>
              {canMerge && (
                <>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread?.(th.threadId, 'changes')}>
                    审阅 Diff <ChevronRight size={12} />
                  </button>
                  <button
                    type="button"
                    className={`btn btn-xs ${confirmKey === mKey ? 'btn-danger' : 'btn-ghost'}`}
                    disabled={mergingKey === mKey}
                    onClick={() => void runMergeThread(th.threadId)}
                    onBlur={() => setConfirmKey(k => (k === mKey ? null : k))}
                  >
                    <GitMerge size={12} /> {confirmKey === mKey ? '确认合入?' : '合并回主干'}
                  </button>
                </>
              )}
            </div>
            {mergeErrors[mKey] && (
              <div className="banner-err sec-delivery-err" role="alert">
                <span>{mergeErrors[mKey]}</span>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => clearMergeErr(mKey)}>关闭</button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
