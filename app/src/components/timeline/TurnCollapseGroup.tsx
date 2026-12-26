/** Paseo 风格回合折叠条：将已完成的连续思考与工具调用收敛为单行摘要，点击无损展开且保持滚动零跳变。 */
import { ChevronDown, ChevronRight, Layers } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useDisclosure } from '../../hooks/useDisclosureHold'
import { summarizeRun, type CollapsibleStep } from '../../lib/turn-collapse'
import { useUiPrefs } from '../../lib/ui-prefs'
import { ReasoningBlock, ToolCallCard } from './ToolCallCard'

export { groupTimelineItems } from '../../lib/turn-collapse'

const ANSI_ESCAPE_RE = /(?:\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|(?:\u001b\[|\u009b)[0-9;?]*[ -/]*[@-~])/g
const USER_MSG_MAX_LINES = 18
const USER_MSG_MAX_CHARS = 1200

export function stripAnsi(text: string): string {
  return text.includes('\u001b') || text.includes('\u009b') ? text.replace(ANSI_ESCAPE_RE, '') : text
}

export function CollapsibleUserText({ text }: { readonly text: string }) {
  const [expanded, setExpanded] = useState(false)
  const clean = stripAnsi(text)
  const lines = clean.split('\n')
  const oversized = lines.length > USER_MSG_MAX_LINES || clean.length > USER_MSG_MAX_CHARS
  if (!oversized) return <div className="msg-user-text">{clean}</div>
  const preview = lines.slice(0, USER_MSG_MAX_LINES).join('\n').slice(0, USER_MSG_MAX_CHARS)
  return (
    <>
      <div className={`msg-user-text${expanded ? '' : ' is-clamped'}`}>{expanded ? clean : preview}</div>
      <button
        type="button"
        className="msg-user-expand"
        data-testid="msg-user-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(v => !v)}
      >
        {expanded ? '收起' : `展开全部 (${lines.length} 行)`}
      </button>
    </>
  )
}

export function TurnCollapseGroup(props: { readonly items: readonly CollapsibleStep[] }) {
  const { prefs } = useUiPrefs()
  const [open, setOpen] = useState(() => prefs.expandToolsByDefault)
  const [hasOpened, setHasOpened] = useState(() => prefs.expandToolsByDefault)
  useEffect(() => {
    setOpen(prefs.expandToolsByDefault)
    if (prefs.expandToolsByDefault) setHasOpened(true)
  }, [prefs.expandToolsByDefault])
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const { holdTrigger } = useDisclosure()
  const stats = summarizeRun(props.items)
  const shouldRenderBody = open || hasOpened
  const toggle = () => holdTrigger(triggerRef.current, () => {
    setOpen(v => {
      const next = !v
      if (next) setHasOpened(true)
      return next
    })
  })

  return (
    <div className={`turn-collapse${open ? ' is-open' : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className="turn-collapse-trigger"
        aria-expanded={open}
        onClick={toggle}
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
        {shouldRenderBody && props.items.map(it => (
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
