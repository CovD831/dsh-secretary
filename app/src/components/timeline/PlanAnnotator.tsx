/** 方案与长回复逐段批注组件：支持分段行内批注、批注篮管理与一键发送修订意见。 */
import { MessageSquarePlus, Send, Trash2, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { formatPlanFeedback, splitMarkdownSections, type PlanSection, type PlanSectionNote } from '../../lib/plan-sections'
import { StreamingMarkdown } from './StreamingMarkdown'

export function PlanAnnotator(props: {
  readonly text: string
  readonly submitLabel?: string
  readonly onSubmitFeedback: (formatted: string) => Promise<void> | void
  readonly onClose?: () => void
}) {
  const sections = useMemo(() => splitMarkdownSections(props.text), [props.text])
  const [notes, setNotes] = useState<PlanSectionNote[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)

  const openEditor = (secId: string) => {
    setEditingId(prev => (prev === secId ? null : secId))
    setDraft('')
  }

  const addDraftToNotes = (sec: PlanSection): PlanSectionNote[] => {
    const comment = draft.trim()
    if (!comment) return notes
    const next: PlanSectionNote[] = [
      ...notes,
      { key: `${sec.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, sectionIndex: sec.index, sectionLabel: sec.label, comment },
    ]
    setNotes(next)
    setDraft('')
    setEditingId(null)
    return next
  }

  const submitAll = async (targetNotes: readonly PlanSectionNote[]) => {
    const formatted = formatPlanFeedback(targetNotes)
    if (!formatted || sending) return
    setSending(true)
    try {
      await props.onSubmitFeedback(formatted)
      setNotes([])
      setDraft('')
      setEditingId(null)
      props.onClose?.()
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="plan-annotate-wrap">
      {sections.map(sec => {
        const secNotes = notes.filter(n => n.sectionIndex === sec.index)
        const isEditing = editingId === sec.id
        return (
          <div key={sec.id} className={`plan-sec${secNotes.length > 0 ? ' has-notes' : ''}`}>
            <div className="plan-sec-head">
              <div className="plan-sec-body">
                <StreamingMarkdown text={sec.markdown} />
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-xs plan-sec-btn"
                onClick={() => openEditor(sec.id)}
              >
                <MessageSquarePlus size={12} /> 批注{secNotes.length > 0 ? ` (${secNotes.length})` : ''}
              </button>
            </div>

            {secNotes.map(n => (
              <div key={n.key} className="plan-note-chip">
                <span>{n.comment}</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  aria-label="删除此条批注"
                  onClick={() => setNotes(prev => prev.filter(item => item.key !== n.key))}
                >
                  <X size={11} />
                </button>
              </div>
            ))}

            {isEditing && (
              <div className="wf-gate-box">
                <textarea
                  className="diff-cmt-input"
                  rows={2}
                  autoFocus
                  value={draft}
                  onChange={e => setDraft(e.target.value)}
                  placeholder={`批注第 ${sec.index} 段「${sec.label}」…（⌘Enter 暂存并发送，Esc 关闭）`}
                  onKeyDown={e => {
                    if (e.key === 'Escape') {
                      setEditingId(null)
                      setDraft('')
                    } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault()
                      const next = addDraftToNotes(sec)
                      if (next.length > 0) void submitAll(next)
                    }
                  }}
                />
                <div className="topbar-group">
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    disabled={!draft.trim()}
                    onClick={() => addDraftToNotes(sec)}
                  >
                    加入批注篮
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => { setEditingId(null); setDraft('') }}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
          </div>
        )
      })}

      <div className="plan-basket">
        <div className="diff-basket-head">
          <span className="pill pill-brass">已收集 {notes.length} 条批注</span>
          <div className="topbar-group">
            {notes.length > 0 && (
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setNotes([])}>
                <Trash2 size={11} /> 清空
              </button>
            )}
            {props.onClose && (
              <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose}>
                退出批注
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={notes.length === 0 || sending}
              onClick={() => void submitAll(notes)}
            >
              <Send size={11} /> {sending ? '提交中…' : (props.submitLabel ?? '发送全部批注')}
            </button>
          </div>
        </div>
        {notes.map(n => (
          <div key={n.key} className="plan-note-chip">
            <span>
              <strong className="mono">#{n.sectionIndex}</strong> {n.sectionLabel}：{n.comment}
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              aria-label="移除批注"
              onClick={() => setNotes(prev => prev.filter(item => item.key !== n.key))}
            >
              <X size={11} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
