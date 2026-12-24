/** 输入框上方的零 Token 实时进度脉冲条：空闲零占高，活跃时单行展示「标题 · 当前动作 · 耗时Ns」。 */
import type { LivePulseItem } from '../../hooks/useLiveActivityPulse'

export interface LiveActivityBarProps {
  readonly items: readonly LivePulseItem[]
  readonly onOpenTask?: (taskId?: string) => void
  readonly onOpenThread?: (threadId: string) => void
}

export function LiveActivityBar(props: LiveActivityBarProps) {
  if (props.items.length === 0) return null
  const visible = props.items.slice(0, 2)
  const extra = props.items.length - visible.length

  return (
    <div className="live-activity-bar" role="status" aria-live="polite">
      {visible.map(item => (
        <button
          key={item.key}
          type="button"
          className={`live-activity-item${item.stalled ? ' is-stalled' : ''}`}
          title={item.stalled?.detail}
          onClick={() => (item.kind === 'task' ? props.onOpenTask?.(item.targetId) : props.onOpenThread?.(item.targetId))}
        >
          <span className={`pulse-dot ${item.tone === 'approval' ? 'is-approval' : 'is-running'}`} />
          <span className="live-activity-title">{item.title}</span>
          <span className="live-activity-sep" aria-hidden="true">·</span>
          <span className="live-activity-action">{item.actionLabel}</span>
          <span className="live-activity-sep" aria-hidden="true">·</span>
          <span className="live-activity-time mono tabular">{item.elapsedSec}s</span>
        </button>
      ))}
      {extra > 0 && <span className="live-activity-more mono tabular">+{extra} 项并行</span>}
    </div>
  )
}
