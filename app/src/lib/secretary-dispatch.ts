/** 解析总秘每轮派工对应的并发工位批次与五态优先级视图（只读投影，严禁泄漏内部 ID）。 */
import type { FeedEntry, RulingItem, TaskRecord, ThreadRecord } from '../types.ts'
import { clipSentence, formatTaskError } from './summary-cleaner.ts'

export interface ParallelPulseLike {
  readonly key: string
  readonly kind: 'task' | 'thread'
  readonly targetId: string
  readonly title: string
  readonly actionLabel: string
  readonly elapsedSec: number
  readonly tone: 'running' | 'approval'
  readonly stalled?: { readonly quietSec: number; readonly cause: string; readonly label: string; readonly detail: string } | null
  readonly secDispatchedAt?: string
}

export type ParallelRowState = 'needs_you' | 'stalled' | 'running' | 'error' | 'done'

export interface SecretaryParallelRow {
  readonly id: string; readonly kind: 'task' | 'thread'; readonly title: string
  readonly harness: string; readonly state: ParallelRowState; readonly badge: string; readonly activity: string
}

export interface SecretaryDispatchBatch {
  readonly entryId: string; readonly rows: readonly SecretaryParallelRow[]; readonly supersededByBriefing: boolean
}

const RAW_ID_TOKEN_RE = /\b(?:tk|th)-[a-z0-9-]+\b/gi
const safeTitle = (raw: unknown, fallback: string) =>
  (typeof raw === 'string' ? raw.replace(RAW_ID_TOKEN_RE, '').replace(/\s+/g, ' ').trim() : '') || fallback

function extractIds(raw: unknown, key: 'id' | 'threadId'): string[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap(item => {
    if (typeof item === 'string' && item) return [item]
    if (item && typeof item === 'object') {
      const r = item as Record<string, unknown>
      const v = typeof r[key] === 'string' ? r[key] : (typeof r.id === 'string' ? r.id : '')
      if (v) return [v]
    }
    return []
  })
}

function buildBriefedMap(feed: readonly FeedEntry[]): Map<string, number> {
  const byId = new Map(feed.map(e => [e.id, e]))
  const map = new Map<string, number>()
  const mark = (k: string, atMs: number) => {
    if (Number.isFinite(atMs) && (map.get(k) ?? -Infinity) < atMs) map.set(k, atMs)
  }
  for (const e of feed) {
    if (e.role !== 'secretary' || e.meta?.briefing !== true) continue
    const atMs = Date.parse(e.at)
    for (const id of extractIds(e.meta?.sourceTasks, 'id')) mark(`task:${id}`, atMs)
    for (const id of extractIds(e.meta?.sourceThreads, 'threadId')) mark(`thread:${id}`, atMs)
    if (Array.isArray(e.meta?.foldsFeedIds)) {
      for (const fid of e.meta.foldsFeedIds) {
        const d = typeof fid === 'string' ? byId.get(fid) : undefined
        if (!d || d.kind !== 'delivery') continue
        if (typeof d.meta?.threadId === 'string') mark(`thread:${d.meta.threadId}`, atMs)
        else if (d.taskId) mark(`task:${d.taskId}`, atMs)
      }
    }
  }
  return map
}

function buildRow(
  id: string, kind: 'task' | 'thread', rawTitle: unknown, harness: string, status: string,
  pulse: ParallelPulseLike | undefined, hasPendingRuling: boolean, errRaw: string | undefined, doneActivity: string,
): SecretaryParallelRow & { readonly rank: number } {
  const title = safeTitle(rawTitle, kind === 'task' ? '后台任务' : '子会话')
  if (status === 'waiting_approval' || hasPendingRuling) {
    return { id, kind, title, harness, state: 'needs_you', badge: '待你拍板', activity: '等待你确认操作权限或选项', rank: 0 }
  }
  if (status === 'running' && pulse?.stalled) {
    return { id, kind, title, harness, state: 'stalled', badge: '慢响应', activity: pulse.stalled.label, rank: 1 }
  }
  if (status === 'running' || status === 'queued' || status === 'waiting_quota') {
    const badge = pulse ? `${pulse.elapsedSec}s` : (status === 'queued' ? '排队中' : '进行中')
    const activity = pulse?.actionLabel || (status === 'waiting_quota' ? '等待配额' : '正在处理…')
    return { id, kind, title, harness, state: 'running', badge, activity, rank: 2 }
  }
  if (status === 'error' || status === 'failed') {
    return { id, kind, title, harness, state: 'error', badge: '异常', activity: errRaw ? clipSentence(formatTaskError(errRaw), 60) : '执行中断', rank: 3 }
  }
  return { id, kind, title, harness, state: 'done', badge: '已完成', activity: doneActivity, rank: 4 }
}

export function resolveSecretaryDispatchBatches(inp: {
  readonly feed: readonly FeedEntry[]; readonly tasks: readonly TaskRecord[]; readonly threads: readonly ThreadRecord[]
  readonly rulings?: readonly RulingItem[]; readonly pulseItems?: readonly ParallelPulseLike[]
}): Map<string, SecretaryDispatchBatch> {
  const { feed, tasks, threads } = inp
  const out = new Map<string, SecretaryDispatchBatch>()
  if (feed.length === 0 || (tasks.length === 0 && threads.length === 0)) return out

  const briefedAt = buildBriefedMap(feed)
  const taskMap = new Map(tasks.map(t => [t.id, t]))
  const threadMap = new Map(threads.map(t => [t.id, t]))
  const pulseMap = new Map((inp.pulseItems ?? []).map(p => [`${p.kind}:${p.targetId}`, p]))
  const pendingTasks = new Set((inp.rulings ?? []).filter(r => r.status === 'pending' && r.taskId).map(r => r.taskId!))
  const claimed = new Set<string>()
  let lastBoss: FeedEntry | null = null

  for (let i = 0; i < feed.length; i += 1) {
    const sec = feed[i]!
    if (sec.role === 'boss') { lastBoss = sec; continue }
    if (sec.role !== 'secretary' || sec.kind !== 'message') continue
    const pairedBoss = lastBoss
    lastBoss = null
    if (sec.meta?.briefing === true || sec.meta?.aborted) continue

    const secMs = Date.parse(sec.at)
    let nextBossMs = Infinity
    for (let j = i + 1; j < feed.length; j += 1) {
      if (feed[j]!.role === 'boss') { nextBossMs = Date.parse(feed[j]!.at); break }
    }
    const bossMs = pairedBoss ? Date.parse(pairedBoss.at) : NaN
    const hasWin = Number.isFinite(bossMs) && Number.isFinite(secMs)
    const winStart = hasWin ? bossMs - 200 : NaN
    const winEnd = hasWin ? Math.min(secMs + 1500, nextBossMs - 1) : NaN

    const matched: Array<SecretaryParallelRow & { readonly rank: number; readonly idx: number }> = []
    const seen = new Set<string>()
    const addTask = (t: TaskRecord) => {
      const k = `task:${t.id}`
      if (seen.has(k)) return
      seen.add(k); claimed.add(k)
      const fc = t.delivery?.changedFiles?.length ?? 0
      const row = buildRow(t.id, 'task', t.title, t.harness ?? 'pi', t.status, pulseMap.get(k), pendingTasks.has(t.id), t.error, fc > 0 ? `改动 ${fc} 文件` : '已交卷')
      matched.push({ ...row, idx: matched.length })
    }
    const addThread = (th: ThreadRecord) => {
      const k = `thread:${th.id}`
      if (seen.has(k)) return
      seen.add(k); claimed.add(k)
      const ds = th.diffStat
      const doneAct = ds && (ds.additions > 0 || ds.deletions > 0) ? `+${ds.additions} / -${ds.deletions}` : '已交卷'
      const row = buildRow(th.id, 'thread', th.title, th.harness, th.status, pulseMap.get(k), false, th.lastError, doneAct)
      matched.push({ ...row, idx: matched.length })
    }

    for (const id of extractIds(sec.meta?.dispatchedTasks, 'id')) {
      const t = taskMap.get(id); if (t && !claimed.has(`task:${id}`)) addTask(t)
    }
    for (const id of extractIds(sec.meta?.dispatchedThreads, 'threadId')) {
      const th = threadMap.get(id)
      if (th && !th.archivedAt && !th.race && !th.swarm && !claimed.has(`thread:${id}`)) addThread(th)
    }
    if (hasWin) {
      for (const t of tasks) {
        if (!claimed.has(`task:${t.id}`)) {
          const ms = Date.parse(t.createdAt)
          if (Number.isFinite(ms) && ms >= winStart && ms <= winEnd) addTask(t)
        }
      }
      for (const th of threads) {
        if (th.archivedAt || th.race || th.swarm) continue
        const pMs = Date.parse(pulseMap.get(`thread:${th.id}`)?.secDispatchedAt ?? '')
        const inPulse = Number.isFinite(pMs) && pMs >= winStart && pMs <= winEnd
        if (!inPulse && claimed.has(`thread:${th.id}`)) continue
        const thMs = Date.parse(th.createdAt)
        const inCreated = Number.isFinite(thMs) && thMs >= winStart && thMs <= winEnd
          && (th.status === 'running' || th.status === 'waiting_approval' || th.lastReport?.origin === 'secretary')
        if (inCreated || inPulse) addThread(th)
      }
    }

    if (matched.length === 0) continue
    matched.sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    const rows: SecretaryParallelRow[] = matched.map(({ rank: _r, idx: _i, ...rest }) => rest)
    const allSettled = rows.every(r => r.state === 'done' || r.state === 'error')
    const allBriefed = Number.isFinite(secMs) && rows.every(r => (briefedAt.get(`${r.kind}:${r.id}`) ?? -Infinity) >= secMs)
    out.set(sec.id, { entryId: sec.id, rows, supersededByBriefing: allSettled && allBriefed })
  }
  return out
}
