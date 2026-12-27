/** 零截屏每日人机协同复盘摘要：只读聚合当日任务、直连工位、工作事项、群聊双向线索与人类介入税。 */
import { inferImActionDirection, type ImActionDirection, type ImProcessedSignal } from '../runtime/im-monitor/index.ts'
import { scrubVaultAndRedact } from '../runtime/vault-scrub.ts'
import type { TaskRecord } from '../runtime/worker-types.ts'
import type { WorkItemRecord } from '../runtime/work-items.ts'
import type { SpineEnvelope } from '../spine/types.ts'
import { computeHumanInterventionTax, type HumanInterventionReport } from './human-intervention.ts'

export interface DailyWorkDigestThread {
  readonly id: string
  readonly title: string
  readonly harness: string
  readonly workspaceId?: string
  readonly status: string
  readonly updatedAt: string
}

export interface DailyDigestTaskEntry {
  readonly id: string
  readonly title: string
  readonly mode: TaskRecord['mode']
  readonly status: TaskRecord['status']
  readonly workspaceId?: string
  readonly branch?: string
  readonly changedFileCount: number
  readonly updatedAt: string
}

export interface DailyDigestThreadEntry {
  readonly id: string
  readonly title: string
  readonly harness: string
  readonly workspaceId?: string
  readonly status: string
  readonly updatedAt: string
}

export interface DailyDigestWorkItemEntry {
  readonly id: string
  readonly number: number
  readonly title: string
  readonly kind: 'code' | 'matter'
  readonly status: WorkItemRecord['status']
  readonly workspaceId?: string
  readonly updatedAt: string
}

export interface DailyDigestImSignalEntry {
  readonly signalId: string
  readonly priority: ImProcessedSignal['priority']
  readonly platform: string
  readonly chatName: string
  readonly sender: string
  readonly summary: string
  readonly actionNeeded: boolean
  readonly actionDirection?: ImActionDirection
  readonly createdAt: string
}

export interface DailyWorkDigestReport {
  readonly date: string
  readonly windowFrom: string
  readonly windowTo: string
  readonly tasks: readonly DailyDigestTaskEntry[]
  readonly threads: readonly DailyDigestThreadEntry[]
  readonly workItems: readonly DailyDigestWorkItemEntry[]
  readonly imSignals: readonly DailyDigestImSignalEntry[]
  readonly actionSummary: {
    readonly assignInCount: number
    readonly assignOutCount: number
    readonly syncCount: number
  }
  readonly humanTax: HumanInterventionReport
  readonly imIncluded: boolean
}

export interface BuildDailyWorkDigestInput {
  readonly date?: string
  readonly since?: string
  readonly events: readonly SpineEnvelope[]
  readonly tasks: readonly TaskRecord[]
  readonly workItems: readonly WorkItemRecord[]
  readonly threads?: readonly DailyWorkDigestThread[]
  readonly imSignals?: readonly ImProcessedSignal[]
  readonly selfAliases?: readonly string[]
  readonly getVaultSecrets?: () => readonly string[]
  readonly now?: Date
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const SINCE_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const badReq = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 })
const formatLocalDate = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const normUnixMs = (raw: number): number => (!Number.isFinite(raw) || raw <= 0 ? NaN : raw < 1e11 ? raw * 1000 : raw)

function resolveWindow(rawDate: string | undefined, rawSince: string | undefined, now: Date) {
  const dateStr = rawDate?.trim() || formatLocalDate(now)
  const dm = DATE_RE.exec(dateStr)
  if (!dm) throw badReq('date 须为有效的 YYYY-MM-DD 日期')
  const y = Number(dm[1]), m = Number(dm[2]), day = Number(dm[3])
  const startDay = new Date(y, m - 1, day, 0, 0, 0, 0)
  if (startDay.getFullYear() !== y || startDay.getMonth() !== m - 1 || startDay.getDate() !== day) {
    throw badReq('date 须为有效的 YYYY-MM-DD 日期')
  }
  const sinceClean = rawSince?.trim()
  let sh = 0, sm = 0
  if (sinceClean) {
    const tm = SINCE_RE.exec(sinceClean)
    if (!tm) throw badReq('since 须为有效的 HH:MM 时间')
    sh = Number(tm[1]); sm = Number(tm[2])
  }
  const windowStartMs = new Date(y, m - 1, day, sh, sm, 0, 0).getTime()
  const windowEndMs = new Date(y, m - 1, day + 1, 0, 0, 0, 0).getTime()
  return { date: dateStr, windowFrom: sinceClean || '00:00', windowStartMs, windowEndMs }
}

export function buildDailyWorkDigest(input: BuildDailyWorkDigestInput): DailyWorkDigestReport {
  const now = input.now ?? new Date()
  const { date, windowFrom, windowStartMs, windowEndMs } = resolveWindow(input.date, input.since, now)
  const inWin = (ms: number) => Number.isFinite(ms) && ms >= windowStartMs && ms < windowEndMs
  const scrub = (s: string) => (s ? scrubVaultAndRedact(s, input.getVaultSecrets) : '')

  const windowEvents = input.events.filter(ev => inWin(Date.parse(ev.at)))
  const tasks: DailyDigestTaskEntry[] = []
  for (const t of input.tasks) {
    const updatedAt = (t as { readonly updatedAt?: string }).updatedAt ?? t.endedAt ?? t.createdAt
    if (!inWin(Date.parse(updatedAt))) continue
    tasks.push({
      id: t.id,
      title: scrub(t.title),
      mode: t.mode,
      status: t.status,
      ...(t.workspaceId ? { workspaceId: t.workspaceId } : {}),
      ...(t.branch ? { branch: t.branch } : {}),
      changedFileCount: t.delivery?.changedFiles.length ?? 0,
      updatedAt,
    })
  }

  const threads: DailyDigestThreadEntry[] = []
  for (const th of input.threads ?? []) {
    if (!inWin(Date.parse(th.updatedAt))) continue
    threads.push({
      id: th.id,
      title: scrub(th.title),
      harness: th.harness,
      ...(th.workspaceId ? { workspaceId: th.workspaceId } : {}),
      status: th.status,
      updatedAt: th.updatedAt,
    })
  }

  const workItems: DailyDigestWorkItemEntry[] = []
  for (const wi of input.workItems) {
    if (!inWin(Date.parse(wi.updatedAt))) continue
    workItems.push({
      id: wi.id,
      number: wi.number,
      title: scrub(wi.title),
      kind: wi.kind ?? 'code',
      status: wi.status,
      ...(wi.workspaceId ? { workspaceId: wi.workspaceId } : {}),
      updatedAt: wi.updatedAt,
    })
  }

  const imSignals: DailyDigestImSignalEntry[] = []
  let assignInCount = 0, assignOutCount = 0, syncCount = 0
  for (const sig of input.imSignals ?? []) {
    const sigMs = normUnixMs(sig.updated_at && sig.updated_at > 0 ? sig.updated_at : sig.created_at)
    if (!inWin(sigMs)) continue
    const actionDirection = inferImActionDirection(
      { sender: sig.sender, text: sig.raw_excerpt || sig.summary },
      {
        isSelfMention: Boolean(sig.is_mention),
        hasActionCue: Boolean(sig.has_ddl || sig.action_needed),
        ...(input.selfAliases ? { selfAliases: input.selfAliases } : {}),
      },
    )
    if (actionDirection === 'assign_in') assignInCount += 1
    else if (actionDirection === 'assign_out') assignOutCount += 1
    else if (actionDirection === 'sync') syncCount += 1
    imSignals.push({
      signalId: sig.signal_id,
      priority: sig.priority,
      platform: sig.platform,
      chatName: scrub(sig.chat_name),
      sender: scrub(sig.sender),
      summary: scrub(sig.summary),
      actionNeeded: sig.action_needed,
      ...(actionDirection ? { actionDirection } : {}),
      createdAt: new Date(normUnixMs(sig.created_at) || sigMs).toISOString(),
    })
  }

  return {
    date,
    windowFrom,
    windowTo: '24:00',
    tasks,
    threads,
    workItems,
    imSignals,
    actionSummary: { assignInCount, assignOutCount, syncCount },
    humanTax: computeHumanInterventionTax(windowEvents),
    imIncluded: input.imSignals !== undefined,
  }
}
