/** 直连工位旁路只读快问组件：折叠轻量入口，就地核实 Diff 与代码细节而不污染主工位历史。 */
import { ChevronDown, ChevronRight, HelpCircle, Send, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'

interface SideChatMsg {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly model?: string
  readonly focusPath?: string
}

interface ThreadSideChatBoxProps {
  readonly threadId: string
  readonly focusPath?: string
}

export function ThreadSideChatBox(props: ThreadSideChatBoxProps) {
  const [open, setOpen] = useState(false)
  const [question, setQuestion] = useState('')
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState('')
  const historyMapRef = useRef<Map<string, SideChatMsg[]>>(new Map())
  const [items, setItems] = useState<SideChatMsg[]>([])

  useEffect(() => {
    setItems(historyMapRef.current.get(props.threadId) ?? [])
    setErr('')
  }, [props.threadId])

  const saveItems = (next: SideChatMsg[]) => {
    historyMapRef.current.set(props.threadId, next)
    setItems(next)
  }

  const submit = async () => {
    const q = question.trim()
    if (!q || loading) return
    setErr('')
    setLoading(true)
    const userMsg: SideChatMsg = { id: `u-${Date.now()}`, role: 'user', text: q, ...(props.focusPath ? { focusPath: props.focusPath } : {}) }
    const prior = items.slice(-6).map(x => ({ role: x.role, text: x.text }))
    saveItems([...items, userMsg])
    setQuestion('')
    try {
      const res = await api.askThreadSideChat(props.threadId, {
        question: q,
        ...(props.focusPath ? { focusPath: props.focusPath } : {}),
        ...(prior.length ? { history: prior } : {}),
      })
      const botMsg: SideChatMsg = { id: `a-${Date.now()}`, role: 'assistant', text: res.answer, model: res.model }
      saveItems([...(historyMapRef.current.get(props.threadId) ?? []), botMsg])
    } catch (e) {
      setErr(e instanceof Error ? e.message : '旁路提问失败')
    } finally {
      setLoading(false)
    }
  }

  const focusName = props.focusPath ? props.focusPath.split('/').pop() : undefined

  return (
    <section className="side-chat-box" aria-label="旁路只读快问">
      <div className="side-chat-bar">
        <button type="button" className="side-chat-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <HelpCircle size={13} />
          <span>旁路快问</span>
          <span className="muted side-chat-hint">只读 · 不入主线历史</span>
          {focusName && <span className="pill pill-slate mono">{focusName}</span>}
        </button>
        {items.length > 0 && (
          <button type="button" className="btn btn-ghost btn-xs side-chat-clear" onClick={() => saveItems([])}>
            <Trash2 size={12} /> 清空
          </button>
        )}
      </div>

      {open && (
        <div className="side-chat-body">
          {items.length > 0 && (
            <div className="side-chat-list">
              {items.map(m => (
                <div key={m.id} className={`side-chat-msg ${m.role === 'user' ? 'is-user' : 'is-bot'}`}>
                  <div className="side-chat-msg-head">
                    <strong>{m.role === 'user' ? '我' : '旁路助手'}</strong>
                    {m.model && <span className="muted mono">{m.model}</span>}
                    {m.focusPath && <span className="muted mono">{m.focusPath}</span>}
                  </div>
                  <div className="side-chat-msg-text">{m.text}</div>
                </div>
              ))}
            </div>
          )}
          {err && <div className="banner-err">{err}</div>}
          <div className="side-chat-input-row">
            <textarea
              className="textarea side-chat-textarea"
              rows={2}
              value={question}
              disabled={loading}
              onChange={e => setQuestion(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void submit()
                }
              }}
              placeholder={focusName ? `围绕 ${focusName} 问一个只读问题（Enter 发送）…` : '在不打断当前工位的情况下随手问一句（Enter 发送）…'}
            />
            <button type="button" className="btn btn-primary btn-sm side-chat-send" disabled={loading || !question.trim()} onClick={() => void submit()} aria-label="发送旁路快问">
              <Send size={13} /> {loading ? '核实中…' : '提问'}
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
