/** 回合过程步骤归并纯逻辑：将连续已完成的思考与工具调用聚合成可展开摘要段。 */
import type { ThreadTimelineItem } from '../types.ts'
import { formatDuration } from './task-trace.ts'

export type CollapsibleStep = Extract<ThreadTimelineItem, { kind: 'reasoning' | 'tool_call' }>

export type TimelineSegment =
  | { readonly kind: 'single'; readonly item: ThreadTimelineItem }
  | { readonly kind: 'collapsed_run'; readonly id: string; readonly items: readonly CollapsibleStep[] }

function isCollapsibleStep(item: ThreadTimelineItem): item is CollapsibleStep {
  return item.kind === 'reasoning' || item.kind === 'tool_call'
}

function isStepActive(item: CollapsibleStep): boolean {
  return item.kind === 'reasoning' ? Boolean(item.streaming) : item.status === 'running'
}

export function groupTimelineItems(items: readonly ThreadTimelineItem[]): readonly TimelineSegment[] {
  const out: TimelineSegment[] = []
  let buf: CollapsibleStep[] = []

  const flush = (followedByOutcome: boolean) => {
    if (buf.length === 0) return
    const hasActive = buf.some(isStepActive)
    if (!hasActive && (buf.length >= 2 || (followedByOutcome && buf.length === 1 && buf[0]!.kind === 'reasoning'))) {
      out.push({ kind: 'collapsed_run', id: `run-${buf[0]!.id}`, items: buf })
    } else {
      for (const it of buf) out.push({ kind: 'single', item: it })
    }
    buf = []
  }

  for (const item of items) {
    if (isCollapsibleStep(item)) buf.push(item)
    else {
      flush(item.kind === 'assistant_message' || item.kind === 'user_message' || item.kind === 'error')
      out.push({ kind: 'single', item })
    }
  }
  flush(false)
  return out
}

export function summarizeRun(items: readonly CollapsibleStep[]): {
  readonly label: string
  readonly detail: string
  readonly durationLabel: string
  readonly hasFailed: boolean
} {
  let reads = 0, edits = 0, searches = 0, commands = 0, otherTools = 0, thoughts = 0, totalMs = 0, failed = 0
  let minStartMs = Number.POSITIVE_INFINITY, maxEndMs = Number.NEGATIVE_INFINITY
  for (const it of items) {
    const startMs = Date.parse(it.createdAt)
    if (Number.isFinite(startMs)) {
      if (startMs < minStartMs) minStartMs = startMs
      const endFromUpdated = it.kind === 'tool_call' && it.updatedAt ? Date.parse(it.updatedAt) : Number.NaN
      const endMs = Number.isFinite(endFromUpdated) ? endFromUpdated : startMs + (it.durationMs ?? 0)
      if (endMs > maxEndMs) maxEndMs = endMs
    }
    if (it.kind === 'reasoning') {
      thoughts += 1
      totalMs += it.durationMs ?? 0
      continue
    }
    totalMs += it.durationMs ?? 0
    if (it.status === 'failed') failed += 1
    if (it.category === 'read') reads += 1
    else if (it.category === 'edit') edits += 1
    else if (it.category === 'search' || it.category === 'web') searches += 1
    else if (it.category === 'bash') commands += 1
    else otherTools += 1
  }
  const spanMs = Number.isFinite(minStartMs) && Number.isFinite(maxEndMs) ? Math.max(0, maxEndMs - minStartMs) : 0
  const displayMs = Math.max(totalMs, spanMs)
  const parts: string[] = []
  if (failed) parts.push(`失败 ${failed}`)
  if (reads) parts.push(`读 ${reads}`)
  if (searches) parts.push(`查 ${searches}`)
  if (edits) parts.push(`改 ${edits}`)
  if (commands) parts.push(`命令 ${commands}`)
  if (otherTools) parts.push(`工具 ${otherTools}`)
  if (thoughts) parts.push(`思考 ${thoughts}`)
  return {
    label: `已完成 ${items.length} 步过程操作`,
    detail: parts.join(' · '),
    durationLabel: formatDuration(displayMs),
    hasFailed: failed > 0,
  }
}
