/** 零 Token 实时进度脉冲 Hook：从活跃任务/工位与轻量总线事件推导单行状态，空闲时不启定时器。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { computeStallDiagnostic, type StallDiagnostic } from '../lib/stall-diagnostics'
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
  readonly quietSec?: number
  readonly stalled?: StallDiagnostic | null
  readonly activeTool?: string
  readonly secDispatchedAt?: string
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
  const lastActivityRef = useRef<Map<string, number>>(new Map())
  const hasOutputRef = useRef<Map<string, boolean>>(new Map())
  const secDispatchAtRef = useRef<Map<string, string>>(new Map())
  const prevThreadStatusRef = useRef<Map<string, string>>(new Map())
  const patrolStaleRef = useRef<Map<string, number>>(new Map())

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
    const now = Date.now()
    for (const k of activeKeys) if (!lastActivityRef.current.has(k)) lastActivityRef.current.set(k, now)
    for (const k of livePhaseRef.current.keys()) if (!activeKeys.has(k)) livePhaseRef.current.delete(k)
    for (const k of liveToolRef.current.keys()) if (!activeKeys.has(k)) liveToolRef.current.delete(k)
    for (const k of lastActivityRef.current.keys()) if (!activeKeys.has(k)) lastActivityRef.current.delete(k)
    for (const k of hasOutputRef.current.keys()) if (!activeKeys.has(k)) hasOutputRef.current.delete(k)
    for (const k of patrolStaleRef.current.keys()) if (!activeKeys.has(k)) patrolStaleRef.current.delete(k)
    const activeThreadIds = new Set(activeThreads.map(th => th.id))
    for (const th of activeThreads) prevThreadStatusRef.current.set(th.id, th.status)
    for (const tid of prevThreadStatusRef.current.keys()) if (!activeThreadIds.has(tid)) prevThreadStatusRef.current.delete(tid)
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
    const now = Date.now()
    if (ev.type === 'task.started' || ev.type === 'task.usage') {
      const id = typeof d.id === 'string' ? d.id : ''
      if (id) {
        lastActivityRef.current.set(`task:${id}`, now)
        if (patrolStaleRef.current.delete(`task:${id}`)) setBusTick(v => v + 1)
      }
    } else if (ev.type === 'task.text') {
      const id = typeof d.id === 'string' ? d.id : ''
      if (id) {
        lastActivityRef.current.set(`task:${id}`, now)
        hasOutputRef.current.set(`task:${id}`, true)
        if (patrolStaleRef.current.delete(`task:${id}`)) setBusTick(v => v + 1)
      }
    } else if (ev.type === 'task.phase') {
      const id = typeof d.id === 'string' ? d.id : ''
      const phase = typeof d.phase === 'string' ? d.phase : ''
      if (!id || !phase) return
      patrolStaleRef.current.delete(`task:${id}`)
      lastActivityRef.current.set(`task:${id}`, now)
      livePhaseRef.current.set(`task:${id}`, PHASE_LABELS[phase] ?? phase)
      liveToolRef.current.delete(`task:${id}`)
      setBusTick(v => v + 1)
    } else if (ev.type === 'task.tool') {
      const id = typeof d.id === 'string' ? d.id : ''
      if (!id) return
      patrolStaleRef.current.delete(`task:${id}`)
      lastActivityRef.current.set(`task:${id}`, now)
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
    } else if (ev.type === 'thread.updated') {
      const tid = typeof d.id === 'string' ? d.id : ''
      const status = typeof d.status === 'string' ? d.status : ''
      if (tid) {
        const prevStatus = prevThreadStatusRef.current.get(tid)
        if (status === 'running' && (prevStatus !== 'running' || !lastActivityRef.current.has(`thread:${tid}`))) {
          lastActivityRef.current.set(`thread:${tid}`, now)
        }
        if (status) prevThreadStatusRef.current.set(tid, status)
      }
    } else if (ev.type === 'thread.delta') {
      const tid = typeof d.threadId === 'string' ? d.threadId : ''
      if (tid) {
        lastActivityRef.current.set(`thread:${tid}`, now)
        hasOutputRef.current.set(`thread:${tid}`, true)
      }
    } else if (ev.type === 'thread.item') {
      const tid = typeof d.threadId === 'string' ? d.threadId : ''
      const item = d.item as ThreadTimelineItem | undefined
      if (!tid || !item) return
      const k = `thread:${tid}`
      lastActivityRef.current.set(k, now)
      if (item.kind === 'assistant_message' || item.kind === 'reasoning') {
        hasOutputRef.current.set(k, true)
      } else if (item.kind === 'user_message') {
        hasOutputRef.current.set(k, false)
        if (item.origin === 'secretary' && item.createdAt) {
          secDispatchAtRef.current.set(tid, item.createdAt)
          if (secDispatchAtRef.current.size > 80) {
            const first = secDispatchAtRef.current.keys().next().value
            if (first !== undefined) secDispatchAtRef.current.delete(first)
          }
        }
        setBusTick(v => v + 1)
      } else if (item.kind === 'tool_call') {
        if (item.status === 'running') {
          const summary = typeof item.summary === 'string' ? item.summary.trim() : ''
          const label = summary ? `${item.name} · ${summary}` : item.name
          liveToolRef.current.set(k, clipLabel(label))
        } else {
          liveToolRef.current.delete(k)
        }
        setBusTick(v => v + 1)
      }
    } else if (ev.type === 'patrol.alert') {
      const key = typeof d.itemKey === 'string' ? d.itemKey : ''
      const mins = typeof d.staleMinutes === 'number' ? d.staleMinutes : 0
      if (d.jobId === 'stale-ticket-patrol' && key.startsWith('task:') && mins > 0) {
        patrolStaleRef.current.set(key, mins)
        setBusTick(v => v + 1)
      }
    } else if (ev.type === 'thread.report_ready') {
      const tid = typeof d.threadId === 'string' ? d.threadId : ''
      if (tid) {
        lastActivityRef.current.set(`thread:${tid}`, now)
        setBusTick(v => v + 1)
      }
    }
  }, [])

  const items = useMemo<LivePulseItem[]>(() => {
    if (!hasActive) return []
    const out: LivePulseItem[] = []
    for (const t of activeTasks) {
      const k = `task:${t.id}`
      const startedMs = Date.parse(t.createdAt)
      const elapsedSec = Math.max(0, Math.floor((nowMs - (Number.isFinite(startedMs) ? startedMs : nowMs)) / 1000))
      const rawQuietSec = Math.max(0, Math.floor((nowMs - (lastActivityRef.current.get(k) ?? nowMs)) / 1000))
      const patrolMins = patrolStaleRef.current.get(k)
      const quietSec = patrolMins ? Math.max(rawQuietSec, patrolMins * 60) : rawQuietSec
      const activeTool = liveToolRef.current.get(k)
      const stalled = computeStallDiagnostic({ status: t.status, quietSec, activeTool, hasTurnOutput: hasOutputRef.current.get(k) })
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
        : (stalled ? stalled.label : (activeTool ?? livePhaseRef.current.get(k) ?? fallbackAction))
      out.push({
        key: k,
        kind: 'task',
        targetId: t.id,
        title: safeTitle(t.title, '后台任务'),
        actionLabel,
        elapsedSec,
        tone,
        quietSec,
        stalled,
        activeTool,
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
      const quietSec = Math.max(0, Math.floor((nowMs - (lastActivityRef.current.get(k) ?? nowMs)) / 1000))
      const activeTool = liveToolRef.current.get(k)
      const stalled = computeStallDiagnostic({ status: th.status, quietSec, activeTool, hasTurnOutput: hasOutputRef.current.get(k) })
      const tone = th.status === 'waiting_approval' ? 'approval' : 'running'
      const actionLabel = tone === 'approval' ? '等待审批' : (stalled ? stalled.label : (activeTool ?? '处理中'))
      out.push({
        key: k,
        kind: 'thread',
        targetId: th.id,
        title: safeTitle(th.title, '子会话'),
        actionLabel,
        elapsedSec,
        tone,
        quietSec,
        stalled,
        activeTool,
        secDispatchedAt: secDispatchAtRef.current.get(th.id),
      })
    }
    return out
  }, [hasActive, activeTasks, activeThreads, nowMs, busTick])

  return { items, onBusEvent }
}
