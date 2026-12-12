/** Diff 行内批注组件：行内输入框、本地暂存篮、已落批注（已解决 / 重开）。 */
import { Check, RotateCcw, Send, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import type { DiffLineComment } from '../../types'

export interface DiffAnchor {
  readonly path: string
  readonly line: number
  readonly side: 'old' | 'new'
}

export interface StagedComment extends DiffAnchor {
  readonly key: string
  readonly comment: string
}

export const sameAnchor = (a: DiffAnchor | null, b: DiffAnchor | null): boolean =>
  Boolean(a && b && a.path === b.path && a.line === b.line && a.side === b.side)

export function InlineCommentBox(props: {
  readonly anchor: DiffAnchor
  readonly submitting: boolean
  readonly onStage: (text: string) => void
  readonly onSubmitAll: (text: string) => void
  readonly onCancel: () => void
}) {
  const [text, setText] = useState('')
  const sideLabel = props.anchor.side === 'old' ? '旧' : '新'
  return (
    <div className="diff-cmt-box">
      <textarea
        className="diff-cmt-input"
        autoFocus
        rows={2}
        value={text}
        placeholder={`批注 ${sideLabel}第 ${props.anchor.line} 行：说清要改什么（⌘Enter 打包发回返工）`}
        onChange={e => setText(e.target.value)}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); props.onSubmitAll(text) }
          else if (e.key === 'Escape') props.onCancel()
        }}
      />
      <div className="topbar-group">
        <button type="button" className="btn btn-xs" disabled={!text.trim()} onClick={() => props.onStage(text)}>加入暂存篮</button>
        <button type="button" className="btn btn-primary btn-xs" disabled={props.submitting} onClick={() => props.onSubmitAll(text)}>
          <Send size={11} /> 暂存并发回返工
        </button>
        <button type="button" className="btn btn-ghost btn-xs" onClick={props.onCancel}><X size={12} /> 取消</button>
      </div>
    </div>
  )
}

export function StagedBasket(props: {
  readonly items: readonly StagedComment[]
  readonly submitting: boolean
  readonly onRemove: (key: string) => void
  readonly onClear: () => void
  readonly onSubmit: () => void
}) {
  if (props.items.length === 0) return null
  return (
    <div className="diff-basket">
      <div className="diff-basket-head">
        <span className="pill pill-brass">待提交批注 {props.items.length} 条</span>
        <span className="topbar-group">
          <button type="button" className="btn btn-ghost btn-xs" disabled={props.submitting} onClick={props.onClear}>清空</button>
          <button type="button" className="btn btn-primary btn-xs" disabled={props.submitting} onClick={props.onSubmit}>
            <Send size={11} /> {props.submitting ? '发回中…' : '打包发回返工'}
          </button>
        </span>
      </div>
      <ul className="diff-basket-list">
        {props.items.map(it => (
          <li key={it.key} className="diff-basket-item">
            <span className="mono diff-basket-loc">{it.path}:{it.side === 'old' ? '旧' : ''}{it.line}</span>
            <span className="diff-basket-text">{it.comment}</span>
            <button type="button" className="btn btn-ghost btn-xs" title="移除此条" onClick={() => props.onRemove(it.key)}><Trash2 size={11} /></button>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function ExistingComments(props: {
  readonly items: readonly DiffLineComment[]
  readonly onToggle?: (id: string, resolved: boolean) => void
}) {
  return (
    <div className="diff-cmt-list">
      {props.items.map(c => (
        <div key={c.id} className={`diff-cmt-item${c.resolved ? ' is-resolved' : ''}`}>
          <span className={`pill ${c.resolved ? 'pill-sage' : 'pill-brass'}`}>{c.resolved ? '已解决' : '待返工'}</span>
          <span className="diff-cmt-text">{c.comment}</span>
          {props.onToggle && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onToggle?.(c.id, !c.resolved)}>
              {c.resolved ? <><RotateCcw size={11} /> 重开</> : <><Check size={11} /> 已解决</>}
            </button>
          )}
        </div>
      ))}
    </div>
  )
}
