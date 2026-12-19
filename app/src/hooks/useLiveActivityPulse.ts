/** 零 Token 实时进度脉冲 Hook：从活跃任务/工位与轻量总线事件推导单行状态，空闲时不启定时器。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { StreamEvent } from '../lib/sse'
import type { TaskRecord, ThreadRecord, ThreadTimelineItem } from '../types'

export interface LivePulseItem {
  readonly key: string
  readonly kind: 'task' | 'thread'
  readonly targetId: string
  readonly title: string
  readonly actionLabel: string
  readonly elapsedSec: number
  readonly tone: 'running' | 'approval'
}

const INTERNAL_ID_RE = /^(?:tk|th)-[a-z0-9-]+$/i
const ACTIVE_TASK_STATUSES = new Set(['running', 'queued', 'waiting_approval', 'waiting_quota'])
const PHASE_LABELS: Record<string, string> = {
  running: '执行中',
  provisioning: '准备工作区',
  preparing: '初始化环境',
  diff_review: '复核变更',
  distilling: '提炼简报',
  waiting_quota: '等待配额',
  verifying: '验证中',
  settling: '收尾中',
  reworking: '返工修改',
  queued: '排队中',
  paused: '已暂停',
}

function safeTitle(raw: string | undefined, fallback: string): string {
  const s = (raw ?? '').trim()
  return s && !INTERNAL_ID_RE.test(s) ? s : fallback
}

function clipLabel(text: string, max = 48): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`
}

export function useLiveActivityPulse(tasks: readonly TaskRecord[], threads: readonly ThreadRecord[]) {
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [busTick, setBusTick] = useState(0)
  const livePhaseRef = useRef<Map<string, string>>(new Map())
  const liveToolRef = useRef<Map<string, string>>(new Map())
  const threadStartRef = useRef<Map<string, number>>(new Map())

  const activeTasks = useMemo(
    () => tasks.filter(t => ACTIVE_TASK_STATUSES.has(t.status)),
    [tasks],
  )
  const activeThreads = useMemo(
    () => threads.filter(th => !th.archivedAt && (th.status === 'running' || th.status === 'waiting_approval')),
    [threads],
  )
  const hasActive = activeTasks.length > 0 || activeThreads.length > 0

  useEffect(() => {
    const activeKeys = new Set([
      ...activeTasks.map(t => `task:${t.id}`),
      ...activeThreads.map(th => `thread:${th.id}`),
    ])
    for (const k of livePhaseRef.current.keys()) if (!activeKeys.has(k)) livePhaseRef.current.delete(k)
    for (const k of liveToolRef.current.keys()) if (!activeKeys.has(k)) liveToolRef.current.delete(k)
    const activeThreadIds = new Set(activeThreads.map(th => th.id))
    for (const tid of threadStartRef.current.keys()) if (!activeThreadIds.has(tid)) threadStartRef.current.delete(tid)
  }, [activeTasks, activeThreads])

  useEffect(() => {
    if (!hasActive) return
    setNowMs(Date.now())
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasActive])

  const onBusEvent = useCallback((ev: StreamEvent) => {
    const d = (ev.data ?? {}) as Record<string, unknown>
    if (ev.type === 'task.phase') {
      const id = typeof d.id === 'string' ? d.id : ''
      const phase = typeof d.phase === 'string' ? d.phase : ''
      if (!id || !phase) return
      livePhaseRef.current.set(`task:${id}`, PHASE_LABELS[phase] ?? phase)
      liveToolRef.current.delete(`task:${id}`)
      setBusTick(v => v + 1)
    } else if (ev.type === 'task.tool') {
      const id = typeof d.id === 'string' ? d.id : ''
      if (!id) return
      const phase = typeof d.phase === 'string' ? d.phase : 'start'
      if (phase === 'end') {
        liveToolRef.current.delete(`task:${id}`)
      } else {
        const toolName = typeof d.toolName === 'string' ? d.toolName.trim() : ''
        const summary = typeof d.summary === 'string' ? d.summary.trim() : ''
        const label = summary ? (toolName ? `${toolName} · ${summary}` : summary) : toolName
        if (label) liveToolRef.current.set(`task:${id}`, clipLabel(label))
      }
      setBusTick(v => v + 1)
    } else if (ev.type === 'thread.item') {
      const tid = typeof d.threadId === 'string' ? d.threadId : ''
      const item = d.item as ThreadTimelineItem | undefined
      if (!tid || !item || item.kind !== 'tool_call') return
      if (item.status === 'running') {
        const summary = typeof item.summary === 'string' ? item.summary.trim() : ''
        const label = summary ? `${item.name} · ${summary}` : item.name
        liveToolRef.current.set(`thread:${tid}`, clipLabel(label))
      } else {
        liveToolRef.current.delete(`thread:${tid}`)
      }
      setBusTick(v => v + 1)
    }
  }, [])

  const items = useMemo<LivePulseItem[]>(() => {
    if (!hasActive) return []
    const out: LivePulseItem[] = []
    for (const t of activeTasks) {
      const k = `task:${t.id}`
      const startedMs = Date.parse(t.createdAt)
      const elapsedSec = Math.max(0, Math.floor((nowMs - (Number.isFinite(startedMs) ? startedMs : nowMs)) / 1000))
      const tone = t.status === 'waiting_approval' ? 'approval' : 'running'
      const fallbackAction = t.status === 'waiting_approval'
        ? '等待审批'
        : t.status === 'waiting_quota'
          ? '等待配额'
          : t.status === 'queued'
            ? '排队中'
            : (t.phase ? (PHASE_LABELS[t.phase] ?? t.phase) : '执行中')
      const actionLabel = tone === 'approval'
        ? '等待审批'
        : (liveToolRef.current.get(k) ?? livePhaseRef.current.get(k) ?? fallbackAction)
      out.push({
        key: k,
        kind: 'task',
        targetId: t.id,
        title: safeTitle(t.title, '后台任务'),
        actionLabel,
        elapsedSec,
        tone,
      })
    }
    for (const th of activeThreads) {
      const k = `thread:${th.id}`
      let startMs = threadStartRef.current.get(th.id)
      if (startMs === undefined) {
        const parsed = Date.parse(th.updatedAt || th.createdAt)
        startMs = Number.isFinite(parsed) ? parsed : nowMs
        threadStartRef.current.set(th.id, startMs)
      }
      const elapsedSec = Math.max(0, Math.floor((nowMs - startMs) / 1000))
      const tone = th.status === 'waiting_approval' ? 'approval' : 'running'
      const actionLabel = tone === 'approval' ? '等待审批' : (liveToolRef.current.get(k) ?? '处理中')
      out.push({
        key: k,
        kind: 'thread',
        targetId: th.id,
        title: safeTitle(th.title, '子会话'),
        actionLabel,
        elapsedSec,
        tone,
      })
    }
    return out
  }, [hasActive, activeTasks, activeThreads, nowMs, busTick])

  return { items, onBusEvent }
}
