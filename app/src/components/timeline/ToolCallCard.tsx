/** 结构化工具调用与思考块（1-line 无边框折叠，接入 Disclosure Hold 零滚动跳变）。 */
import { Brain, ChevronDown, ChevronRight, FileCode2, FileText, Globe, Plug, Search, Terminal, Wrench } from 'lucide-react'
import { useRef, useState } from 'react'
import { useDisclosure } from '../../hooks/useDisclosureHold'
import type { ToolCallCategory, ToolCallStatus } from '../../types'

function categoryIcon(cat: ToolCallCategory) {
  switch (cat) {
    case 'read': return <FileText size={13} />
    case 'edit': return <FileCode2 size={13} />
    case 'bash': return <Terminal size={13} />
    case 'search': return <Search size={13} />
    case 'web': return <Globe size={13} />
    case 'mcp': return <Plug size={13} />
    default: return <Wrench size={13} />
  }
}

function statusPill(status: ToolCallStatus): { cls: string; label: string } {
  switch (status) {
    case 'running': return { cls: 'pill-brass', label: '执行中' }
    case 'completed': return { cls: 'pill-sage', label: '完成' }
    case 'failed': return { cls: 'pill-rust', label: '失败' }
    case 'canceled': return { cls: '', label: '已取消' }
  }
}

export function ToolCallCard(props: {
  readonly name: string
  readonly category: ToolCallCategory
  readonly status: ToolCallStatus
  readonly summary?: string
  readonly inputPreview?: string
  readonly outputPreview?: string
  readonly diffPreview?: string
  readonly durationMs?: number
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const { holdTrigger } = useDisclosure()
  const st = statusPill(props.status)
  const showStatus = props.status === 'running' || props.status === 'failed'
  const hasDetails = Boolean(props.inputPreview || props.outputPreview || props.diffPreview)

  const toggle = () => {
    if (!hasDetails) return
    holdTrigger(triggerRef.current, () => setOpen(v => !v))
  }

  return (
    <div className={`disclosure-card${open ? ' is-open' : ''}`}>
      <button ref={triggerRef} type="button" className="disclosure-trigger" onClick={toggle} aria-expanded={open}>
        <span className="disclosure-left">
          {hasDetails ? (open ? <ChevronDown size={13} /> : <ChevronRight size={13} />) : null}
          {categoryIcon(props.category)}
          <strong className="mono">{props.name}</strong>
          {props.summary && <span className="disclosure-summary mono">{props.summary}</span>}
        </span>
        <span className="topbar-group">
          {props.durationMs !== undefined && <span className="muted mono">{props.durationMs}ms</span>}
          {showStatus && <span className={`pill ${st.cls}`}>{st.label}</span>}
        </span>
      </button>
      {open && hasDetails && (
        <div className="disclosure-body">
          {props.inputPreview && (
            <div className="field">
              <span className="field-label">调用参数</span>
              <pre className="tool-pre">{props.inputPreview}</pre>
            </div>
          )}
          {props.diffPreview && (
            <div className="field">
              <span className="field-label">变更预览</span>
              <pre className="tool-pre">{props.diffPreview}</pre>
            </div>
          )}
          {props.outputPreview && (
            <div className="field">
              <span className="field-label">输出摘要</span>
              <pre className="tool-pre">{props.outputPreview}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function ReasoningBlock({ text, streaming }: { readonly text: string; readonly streaming?: boolean }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const { holdTrigger } = useDisclosure()
  const firstLine = text.split('\n').find(l => l.trim())?.trim().slice(0, 80) ?? ''

  return (
    <div className={`disclosure-card${open ? ' is-open' : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className="disclosure-trigger"
        onClick={() => holdTrigger(triggerRef.current, () => setOpen(v => !v))}
        aria-expanded={open}
      >
        <span className="disclosure-left">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Brain size={13} />
          <span>{streaming ? '思考中…' : '思考过程'}</span>
          {!open && firstLine && <span className="disclosure-summary">{firstLine}</span>}
        </span>
        <span className="muted mono">{text.length} 字</span>
      </button>
      {open && (
        <div className="disclosure-body">
          <pre className="tool-pre">{text}</pre>
        </div>
      )}
    </div>
  )
}
