/** Paseo 风格回合折叠条：将已完成的连续思考与工具调用收敛为单行摘要，点击无损展开且保持滚动零跳变。 */
import { ChevronDown, ChevronRight, Layers } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useDisclosure } from '../../hooks/useDisclosureHold'
import { summarizeRun, type CollapsibleStep } from '../../lib/turn-collapse'
import { useUiPrefs } from '../../lib/ui-prefs'
import { ReasoningBlock, ToolCallCard } from './ToolCallCard'

export { groupTimelineItems } from '../../lib/turn-collapse'

export function TurnCollapseGroup(props: { readonly items: readonly CollapsibleStep[] }) {
  const { prefs } = useUiPrefs()
  const [open, setOpen] = useState(() => prefs.expandToolsByDefault)
  useEffect(() => { setOpen(prefs.expandToolsByDefault) }, [prefs.expandToolsByDefault])
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const { holdTrigger } = useDisclosure()
  const stats = summarizeRun(props.items)

  return (
    <div className={`turn-collapse${open ? ' is-open' : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className="turn-collapse-trigger"
        aria-expanded={open}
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

      <div className="turn-collapse-body" hidden={!open}>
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
    </div>
  )
}
