/** 桌面输入台快捷指令与只读命令浮层：复用 /api/quick-commands 端点，直接填入/发送或直跑看回显。 */
import { Play, Plus, Send, Terminal, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import type { QuickCommandItem } from '../../types'

export function DesktopQuickCommandsPopover(props: {
  readonly workspaceId?: string
  readonly threadId?: string
  readonly asMenuItem?: boolean
  readonly onInsertDraft: (text: string) => void
  readonly onSendPrompt: (text: string) => Promise<void>
  readonly onAfterInsert?: () => void
  readonly onToast?: (msg: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<QuickCommandItem[]>([])
  const [loading, setLoading] = useState(false)
  const [showAdd, setShowAdd] = useState(false)
  const [label, setLabel] = useState('')
  const [kind, setKind] = useState<'prompt' | 'command'>('command')
  const [body, setBody] = useState('')
  const [busyId, setBusyId] = useState('')
  const [runOut, setRunOut] = useState<{ readonly label: string; readonly output: string } | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try { setItems(await api.listQuickCommands()) }
    catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setLoading(false) }
  }, [props.onToast])

  useEffect(() => {
    if (!open) return
    void load()
    const onDoc = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open, load])

  const saveNew = async () => {
    if (!label.trim() || !body.trim()) return
    try {
      await api.saveQuickCommand({
        label: label.trim(), kind, body: body.trim(),
        workspaceId: props.workspaceId, autoSend: kind === 'prompt',
      })
      setLabel(''); setBody(''); setShowAdd(false)
      await load()
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
  }

  const runItem = async (item: QuickCommandItem) => {
    if (item.kind === 'prompt') {
      setOpen(false)
      props.onAfterInsert?.()
      await props.onSendPrompt(item.body)
      return
    }
    setBusyId(item.id)
    try {
      const res = await api.runQuickCommand(item.id, { workspaceId: props.workspaceId, threadId: props.threadId })
      const out = res.output ?? ([res.stdout, res.stderr].filter(Boolean).join('\n') || res.error || '(无输出)')
      setRunOut({ label: item.label, output: out })
    } catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  const removeItem = async (id: string) => {
    try { await api.deleteQuickCommand(id); setItems(prev => prev.filter(x => x.id !== id)) }
    catch (e) { props.onToast?.(e instanceof Error ? e.message : String(e)) }
  }

  return (
    <div ref={wrapRef} className="composer-pop-anchor">
      {props.asMenuItem ? (
        <button
          type="button"
          role="menuitem"
          className="composer-pop-item"
          data-testid="composer-quick-cmds-btn"
          aria-expanded={open}
          aria-label="快捷指令"
          onClick={() => setOpen(v => !v)}
        >
          <span className="composer-pop-title"><Terminal size={13} /> 快捷指令与只读命令…</span>
        </button>
      ) : (
        <button
          type="button"
          className={`composer-tool-btn${open ? ' is-open' : ''}`}
          data-testid="composer-quick-cmds-btn"
          aria-expanded={open}
          title="快捷提示词与安全只读命令"
          aria-label="快捷指令"
          onClick={() => setOpen(v => !v)}
        >
          <Terminal size={13} />
        </button>
      )}

      {open && (
        <div className="composer-ctx-popover composer-qc-popover" role="dialog" aria-label="快捷指令面板">
          <div className="composer-cap-head-row">
            <span className="composer-pop-head">快捷指令与只读命令</span>
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setShowAdd(v => !v)}>
              <Plus size={11} /> {showAdd ? '收起' : '新增'}
            </button>
          </div>

          {showAdd && (
            <div className="composer-qc-form">
              <input className="input input-sm" value={label} onChange={e => setLabel(e.target.value)} placeholder="名称（如：git 状态 / 单测总结）" />
              <div className="topbar-group">
                <button type="button" className={`btn btn-xs${kind === 'command' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setKind('command')}>只读命令</button>
                <button type="button" className={`btn btn-xs${kind === 'prompt' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setKind('prompt')}>提示词</button>
              </div>
              <textarea
                className="input input-sm mono"
                rows={2}
                value={body}
                onChange={e => setBody(e.target.value)}
                placeholder={kind === 'command' ? '例：git status --short' : '输入常用提示词…'}
              />
              <button type="button" className="btn btn-primary btn-xs" disabled={!label.trim() || !body.trim()} onClick={() => void saveNew()}>保存</button>
            </div>
          )}

          {runOut && (
            <div className="composer-qc-outbox">
              <div className="composer-cap-head-row">
                <strong className="composer-pop-head">{runOut.label}</strong>
                <div className="topbar-group">
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => { props.onInsertDraft(`【${runOut.label} 输出】\n\`\`\`\n${runOut.output}\n\`\`\`\n`); setOpen(false); props.onAfterInsert?.() }}
                  >
                    引用到输入
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => setRunOut(null)}>收起</button>
                </div>
              </div>
              <pre className="composer-qc-output mono">{runOut.output}</pre>
            </div>
          )}

          <div className="composer-qc-list">
            {loading && <div className="composer-cap-empty muted">加载中…</div>}
            {!loading && items.length === 0 && (
              <div className="composer-cap-empty muted">暂无快捷指令，点右上角「+ 新增」沉淀常用命令或提示词。</div>
            )}
            {items.map(item => (
              <div key={item.id} className="composer-cap-item">
                <div className="composer-ws-main">
                  <span className="composer-pop-title">
                    <span className={`pill ${item.kind === 'command' ? 'pill-slate' : 'pill-brass'}`}>{item.kind === 'command' ? '命令' : '提示'}</span>
                    <span>{item.label}</span>
                  </span>
                  <span className="composer-ws-path mono">{item.body}</span>
                </div>
                <div className="topbar-group">
                  {item.kind === 'prompt' && (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => { props.onInsertDraft(item.body); setOpen(false); props.onAfterInsert?.() }}>填入</button>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    data-testid={`qc-run-${item.id}`}
                    disabled={busyId === item.id}
                    onClick={() => void runItem(item)}
                  >
                    {item.kind === 'command' ? <><Play size={10} /> 直跑</> : <><Send size={10} /> 发送</>}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" aria-label={`删除 ${item.label}`} onClick={() => void removeItem(item.id)}>
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
