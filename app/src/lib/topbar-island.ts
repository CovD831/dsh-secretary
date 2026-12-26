/** 顶部灵动岛交互视图模型与脱敏聚合器（纯函数，不直接耦合轮询 Hook）。 */
import type { ApprovalGrantScope, RulingItem, RulingOption, TaskRecord, ThreadRecord, WorkflowRunRecord } from '../types.ts'
import { waitingGates } from './focus-count.ts'
import { formatTaskError, stripInlineMarkdown } from './summary-cleaner.ts'

export interface IslandPulseLike {
  readonly key: string; readonly kind: 'task' | 'thread'; readonly targetId: string
  readonly title: string; readonly actionLabel: string; readonly elapsedSec: number
  readonly tone: 'running' | 'approval'; readonly quietSec?: number
  readonly stalled?: { readonly quietSec: number; readonly cause: string; readonly label: string; readonly detail: string } | null
}
export interface IslandSourceLink { readonly kind: 'thread' | 'task' | 'focus'; readonly id: string; readonly title: string }
export interface IslandRulingView {
  readonly id: string; readonly kind: 'tool_approval' | 'secretary_ask'; readonly question: string
  readonly toolName?: string; readonly inputSummary?: string
  readonly maxGrantScope?: ApprovalGrantScope; readonly options?: readonly RulingOption[]; readonly source?: IslandSourceLink
}
export interface IslandGateView {
  readonly key: string; readonly rulingId?: string; readonly recipeLabel: string
  readonly stepTitle: string; readonly gateNote?: string; readonly canRework?: boolean
}
export interface IslandAttentionView {
  readonly key: string; readonly kind: 'thread' | 'task' | 'stalled' | 'im_signal'
  readonly targetKind: 'thread' | 'task' | 'focus'; readonly targetId: string
  readonly badgeLabel: string; readonly badgeTone: 'rust' | 'brass'; readonly title: string; readonly detail: string
}
export interface IslandImSignalLike {
  readonly signal_id: string; readonly priority: string; readonly chat_name: string; readonly title: string
  readonly summary: string; readonly message_count?: number; readonly is_mention?: boolean
}
export interface TopbarIslandModel {
  readonly rulings: readonly IslandRulingView[]; readonly gates: readonly IslandGateView[]
  readonly attentionRows: readonly IslandAttentionView[]; readonly totalQuickCount: number
  readonly stalledCount: number; readonly hiddenCount: number; readonly extraInboxCount: number
}

const RAW_ID_RE = /^(?:th|tk)-[a-zA-Z0-9_-]+$/i
const EMBEDDED_ID_RE = /\b(th|tk)-[a-zA-Z0-9][a-zA-Z0-9_-]*/gi

const lookupTitle = (raw: string | undefined, fallback: string): string => {
  const t = raw?.trim() ?? ''
  if (!t || RAW_ID_RE.test(t)) return fallback
  return t.replace(EMBEDDED_ID_RE, fallback).replace(/\s+/g, ' ').trim() || fallback
}

const cleanGateSummary = (raw: string): string => stripInlineMarkdown(raw)
  .replace(/\*\*/g, '').replace(/`/g, '')
  .replace(/[,\s，、;；]+.{0,6}$/, s => (raw.includes('...') || raw.endsWith('…') ? '' : s))
  .replace(/\.\.\.$/, '…').trim()

export function buildTopbarIslandModel(input: {
  readonly rulings: readonly RulingItem[]; readonly threads: readonly ThreadRecord[]; readonly tasks: readonly TaskRecord[]
  readonly workflowRuns?: readonly WorkflowRunRecord[]; readonly livePulseItems?: readonly IslandPulseLike[]
  readonly imSignals?: readonly IslandImSignalLike[]
  readonly focusBadgeCount?: number; readonly maxActionCards?: number; readonly maxAttentionRows?: number
}): TopbarIslandModel {
  const threadById = new Map(input.threads.map(t => [t.id, t]))
  const taskById = new Map(input.tasks.map(t => [t.id, t]))
  const redactIds = (text: string): string => text.replace(EMBEDDED_ID_RE, (id, prefix: string) => (
    prefix.toLowerCase() === 'th' ? lookupTitle(threadById.get(id)?.title, '工位会话') : lookupTitle(taskById.get(id)?.title, '后台任务')
  ))
  const safeTitle = (raw: string | undefined, fallback: string): string => {
    const t = raw?.trim() ?? ''
    return !t || RAW_ID_RE.test(t) ? fallback : redactIds(t).trim() || fallback
  }
  const resolveSource = (taskId?: string): IslandSourceLink | undefined => {
    if (!taskId) return undefined
    const th = threadById.get(taskId)
    if (th) return { kind: 'thread', id: th.id, title: safeTitle(th.title, '工位会话') }
    const tk = taskById.get(taskId)
    return tk ? { kind: 'task', id: tk.id, title: safeTitle(tk.title, '后台任务') } : undefined
  }

  const allGates: IslandGateView[] = []
  const gateRulingIds = new Set<string>()
  for (const g of waitingGates(input.workflowRuns ?? [])) {
    if (g.rulingId) gateRulingIds.add(g.rulingId)
    const canRework = Boolean(g.step.reworkToStep) && (g.step.reworkCount ?? 0) < (g.step.maxReworks ?? 1)
    allGates.push({
      key: `${g.run.id}:${g.step.id}`, ...(g.rulingId ? { rulingId: g.rulingId } : {}),
      recipeLabel: redactIds(g.run.recipeName || '工作流门禁'),
      stepTitle: cleanGateSummary(redactIds(g.step.label || '等待拍板')),
      ...(g.step.gateNote ? { gateNote: cleanGateSummary(redactIds(g.step.gateNote)) } : {}),
      ...(canRework ? { canRework: true } : {}),
    })
  }

  const pendingRulings = input.rulings.filter(r => r.status === 'pending')
  const rulingTaskIds = new Set(pendingRulings.map(r => r.taskId).filter((id): id is string => Boolean(id)))
  const allRulings: IslandRulingView[] = []
  for (const r of pendingRulings) {
    if (r.toolName === 'workflow.gate') {
      if (!gateRulingIds.has(r.id)) {
        gateRulingIds.add(r.id)
        allGates.push({
          key: `ruling-${r.id}`, rulingId: r.id, recipeLabel: '工作流门禁',
          stepTitle: cleanGateSummary(redactIds(r.question)),
          ...(r.inputSummary ? { gateNote: cleanGateSummary(redactIds(r.inputSummary)) } : {}),
          ...(r.canRework ? { canRework: true } : {}),
        })
      }
      continue
    }
    const source = resolveSource(r.taskId)
    allRulings.push({
      id: r.id, kind: r.kind === 'secretary_ask' ? 'secretary_ask' : 'tool_approval',
      question: redactIds(r.question),
      ...(r.toolName !== undefined ? { toolName: r.toolName } : {}),
      ...(r.inputSummary !== undefined ? { inputSummary: r.inputSummary } : {}),
      ...(r.maxGrantScope !== undefined ? { maxGrantScope: r.maxGrantScope } : {}),
      ...(r.options !== undefined ? { options: r.options } : {}),
      ...(source ? { source } : {}),
    })
  }

  const allAttention: IslandAttentionView[] = []
  const attentionTargetIds = new Set<string>()
  for (const t of input.threads) {
    if (t.status !== 'error' && !t.lastReport?.needsBoss && !(t.status === 'waiting_approval' && !rulingTaskIds.has(t.id))) continue
    attentionTargetIds.add(t.id)
    const isErr = t.status === 'error'
    allAttention.push({
      key: `thread-${t.id}`, kind: 'thread', targetKind: 'thread', targetId: t.id,
      badgeTone: isErr ? 'rust' : 'brass',
      badgeLabel: isErr ? '会话异常' : t.lastReport?.needsBoss ? '待老板拍板' : '等待审批',
      title: safeTitle(t.title, '工位会话'),
      detail: redactIds(t.lastError || t.lastReport?.brief || '需要你的关注'),
    })
  }
  for (const t of input.tasks) {
    const isErr = t.status === 'failed' || t.status === 'error'
    if (!isErr && t.status !== 'waiting_quota' && !(t.status === 'waiting_approval' && !rulingTaskIds.has(t.id))) continue
    attentionTargetIds.add(t.id)
    const rawDetail = isErr
      ? formatTaskError(t.error ?? '')
      : t.error ? formatTaskError(t.error) : t.status === 'waiting_quota' ? '等待模型配额恢复后继续' : '等待你的审批裁决后继续推进'
    allAttention.push({
      key: `task-${t.id}`, kind: 'task', targetKind: 'task', targetId: t.id,
      badgeTone: isErr ? 'rust' : 'brass',
      badgeLabel: isErr ? '任务失败' : t.status === 'waiting_quota' ? '等待配额' : '等待审批',
      title: safeTitle(t.title, '后台任务'),
      detail: redactIds(rawDetail),
    })
  }
  for (const sig of input.imSignals ?? []) {
    attentionTargetIds.add(sig.signal_id)
    const cnt = (sig.message_count ?? 1) > 1 ? `（${sig.message_count}条）` : ''
    allAttention.push({
      key: `im-${sig.signal_id}`, kind: 'im_signal', targetKind: 'focus', targetId: sig.signal_id,
      badgeTone: sig.priority === 'P0' ? 'rust' : 'brass',
      badgeLabel: sig.priority === 'P0' ? '群聊紧急' : (sig.is_mention ? '群内点名' : '群聊重点'),
      title: `${sig.chat_name || sig.title}${cnt}`,
      detail: redactIds(sig.summary.slice(0, 90)),
    })
  }
  const nonStalledAttentionCount = allAttention.length
  const pulseItems = input.livePulseItems ?? []
  for (const p of pulseItems) {
    if (!p.stalled || rulingTaskIds.has(p.targetId) || attentionTargetIds.has(p.targetId)) continue
    allAttention.push({
      key: `stalled-${p.key}`, kind: 'stalled', targetKind: p.kind, targetId: p.targetId,
      badgeTone: 'brass', badgeLabel: `慢响应 ${p.stalled.quietSec}s`,
      title: safeTitle(p.title, p.kind === 'thread' ? '工位会话' : '后台任务'), detail: redactIds(p.stalled.detail || p.stalled.label || p.actionLabel),
    })
  }

  const maxActionCards = Math.max(0, input.maxActionCards ?? 4)
  const maxAttentionRows = Math.max(0, input.maxAttentionRows ?? 3)
  const gates = allGates.slice(0, maxActionCards)
  const rulings = allRulings.slice(0, Math.max(0, maxActionCards - gates.length))
  const attentionRows = allAttention.slice(0, maxAttentionRows)
  const totalQuickCount = allGates.length + allRulings.length + allAttention.length
  const stalledCount = pulseItems.filter(p => Boolean(p.stalled)).length
  const hiddenCount = Math.max(0, totalQuickCount - (gates.length + rulings.length + attentionRows.length))
  const coveredInboxCount = allGates.length + allRulings.length + nonStalledAttentionCount
  const extraInboxCount = Math.max(0, (input.focusBadgeCount ?? 0) - coveredInboxCount)
  return { rulings, gates, attentionRows, totalQuickCount, stalledCount, hiddenCount, extraInboxCount }
}
