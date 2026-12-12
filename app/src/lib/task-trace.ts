/** 任务状态标签、时长/相对时间格式化与无损 Trace 事件结构化聚合器。 */
import type { TaskTraceEvent } from '../types.ts'
import { clipSentence, stripFillerPreamble, stripInlineMarkdown } from './summary-cleaner.ts'

export interface TraceStepView {
  readonly id: string
  readonly seq: number
  readonly kind: 'prompt' | 'tool' | 'assistant'
  readonly name: string
  readonly summary: string
  readonly durationMs?: number
  readonly isError?: boolean
  readonly inputText?: string
  readonly outputText?: string
}

export function formatTaskStatus(status: string): { readonly label: string; readonly tone: 'sage' | 'brass' | 'rust' | 'slate' } {
  if (status === 'completed') return { label: '已完成', tone: 'sage' }
  if (status === 'running') return { label: '执行中', tone: 'brass' }
  if (status === 'queued' || status === 'pending') return { label: '排队中', tone: 'slate' }
  if (status === 'waiting_approval') return { label: '待裁决', tone: 'rust' }
  if (status === 'waiting_quota') return { label: '配额受限', tone: 'brass' }
  if (status === 'cancelled' || status === 'aborted') return { label: '已取消', tone: 'slate' }
  return { label: '失败', tone: 'rust' }
}

export function formatDuration(ms?: number): string {
  if (!ms || ms <= 0) return ''
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return secs > 0 ? `${mins}m${secs}s` : `${mins}m`
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return ''
  const diff = Date.now() - Date.parse(iso)
  if (!Number.isFinite(diff) || diff < 0) return ''
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins}分钟前`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}小时前`
  const days = Math.floor(hrs / 24)
  return days < 30 ? `${days}天前` : iso.slice(5, 10)
}

function stringifyTextContent(val: unknown): string {
  if (typeof val === 'string') return val
  if (Array.isArray(val)) {
    return val
      .map(p => (typeof p === 'object' && p && 'text' in p ? String((p as { text?: unknown }).text ?? '') : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

export function buildTraceSteps(events: readonly TaskTraceEvent[]): readonly TraceStepView[] {
  const steps: TraceStepView[] = []
  const toolsByCall = new Map<string, TraceStepView & { inputText?: string; outputText?: string; durationMs?: number; isError?: boolean }>()

  for (const ev of events) {
    const d = (ev.data ?? {}) as Record<string, unknown>
    if (ev.type === 'user/message') {
      const txt = stringifyTextContent(d.content)
      if (txt) steps.push({ id: `p-${ev.seq}`, seq: ev.seq, kind: 'prompt', name: '任务指令', summary: clipSentence(txt, 80), outputText: txt })
    } else if (ev.type === 'tool/call') {
      const callId = String(d.callId ?? `seq-${ev.seq}`)
      const name = String(d.name ?? 'tool')
      const args = typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? {})
      const step = { id: `t-${ev.seq}`, seq: ev.seq, kind: 'tool' as const, name, summary: clipSentence(args, 72), inputText: args }
      toolsByCall.set(callId, step)
      steps.push(step)
    } else if (ev.type === 'trace/trace_tool_end') {
      const hit = toolsByCall.get(String(d.callId ?? ''))
      if (hit) {
        if (typeof d.durationMs === 'number') hit.durationMs = d.durationMs
        if (typeof d.isError === 'boolean') hit.isError = d.isError
      }
    } else if (ev.type === 'tool/result') {
      const msg = (typeof d.message === 'object' && d.message ? d.message : d) as Record<string, unknown>
      const callId = String(msg.toolCallId ?? d.toolCallId ?? d.callId ?? '')
      const hit = toolsByCall.get(callId)
      const txt = stringifyTextContent(msg.content ?? d.content) || (typeof d.output === 'string' ? d.output : '')
      if (hit && txt) hit.outputText = txt.slice(0, 4000)
      if (hit && typeof msg.isError === 'boolean') hit.isError = hit.isError || msg.isError
    } else if (ev.type === 'assistant/message') {
      const msg = (d.message ?? d) as Record<string, unknown>
      const txt = stringifyTextContent(msg.content).trim()
      if (txt && txt.length > 40) {
        steps.push({ id: `a-${ev.seq}`, seq: ev.seq, kind: 'assistant', name: '阶段输出', summary: clipSentence(stripInlineMarkdown(stripFillerPreamble(txt)), 80), outputText: txt })
      }
    }
  }
  return steps
}
