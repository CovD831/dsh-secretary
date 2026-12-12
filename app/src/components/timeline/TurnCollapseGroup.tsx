/** Paseo 风格回合折叠条：将已完成的连续思考与工具调用收敛为单行摘要，点击无损展开且保持滚动零跳变。 */
import { ChevronDown, ChevronRight, Layers } from 'lucide-react'
import { useRef, useState } from 'react'
import { useDisclosure } from '../../hooks/useDisclosureHold'
import { summarizeRun, type CollapsibleStep } from '../../lib/turn-collapse'
import { ReasoningBlock, ToolCallCard } from './ToolCallCard'

export { groupTimelineItems } from '../../lib/turn-collapse'

export function TurnCollapseGroup(props: { readonly items: readonly CollapsibleStep[] }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const { holdTrigger } = useDisclosure()
  const stats = summarizeRun(props.items)

  return (
    <div className={`turn-collapse${open ? ' is-open' : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className="turn-collapse-trigger"
        onClick={() => holdTrigger(triggerRef.current, () => setOpen(v => !v))}
      >
        <span className="disclosure-left">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Layers size={13} />
          <span className="turn-collapse-label">{stats.label}</span>
          {stats.detail && <span className="disclosure-summary">{stats.detail}</span>}
        </span>
        <span className="topbar-group">
          {stats.hasFailed && <span className="pill pill-rust">含异常</span>}
          {stats.durationLabel && <span className="muted mono">{stats.durationLabel}</span>}
        </span>
      </button>

      {open && (
        <div className="turn-collapse-body">
          {props.items.map(it => (
            it.kind === 'reasoning' ? (
              <ReasoningBlock key={it.id} text={it.text} streaming={it.streaming} />
            ) : (
              <ToolCallCard
                key={it.id}
                name={it.name}
                category={it.category}
                status={it.status}
                summary={it.summary}
                inputPreview={it.inputPreview}
                outputPreview={it.outputPreview}
                diffPreview={it.diffPreview}
                durationMs={it.durationMs}
              />
            )
          ))}
        </div>
      )}
    </div>
  )
}
