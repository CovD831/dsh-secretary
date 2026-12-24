/** 工位实时状态条：展示运行中/待拍板态与慢响应诊断，无内联样式。 */
import type { LivePulseItem } from '../../hooks/useLiveActivityPulse'
import type { ThreadRecord, ThreadTimelineItem } from '../../types'

export interface ThreadLiveStatusStripProps {
  readonly thread?: ThreadRecord
  readonly items: readonly ThreadTimelineItem[]
  readonly pulseItems?: readonly LivePulseItem[]
}

export function ThreadLiveStatusStrip(props: ThreadLiveStatusStripProps) {
  const th = props.thread
  if (!th || (th.status !== 'running' && th.status !== 'waiting_approval')) return null

  const pulse = props.pulseItems?.find(p => p.kind === 'thread' && p.targetId === th.id)
  let fallbackTool = ''
  if (!pulse) {
    for (let i = props.items.length - 1; i >= 0; i--) {
      const it = props.items[i]
      if (it.kind === 'tool_call' && it.status === 'running') {
        const summary = typeof it.summary === 'string' ? it.summary.trim() : ''
        fallbackTool = summary ? `${it.name} · ${summary}` : it.name
        break
      }
    }
  }

  const isApproval = th.status === 'waiting_approval'
  const stalled = !isApproval ? (pulse?.stalled ?? null) : null
  const action = pulse?.activeTool || fallbackTool
  const statusText = isApproval
    ? '等待你拍板确认后继续执行'
    : stalled
      ? `慢响应诊断：${stalled.detail} · 按 Esc 可随时停止`
      : action
        ? `正在执行：${action}`
        : '正在思考与处理…'

  return (
    <div
      className={`thread-live-strip${isApproval ? ' is-approval' : stalled ? ' is-stalled' : ''}`}
      role="status"
      aria-live="polite"
      data-testid="thread-live-status"
    >
      <span className={`pulse-dot ${isApproval ? 'is-approval' : 'is-running'}`} />
      <span className="thread-live-text">{statusText}</span>
      {pulse && !isApproval && (
        <span className="thread-live-time mono tabular">{pulse.elapsedSec}s</span>
      )}
    </div>
  )
}
