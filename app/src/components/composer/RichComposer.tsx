/** 高频 Rich Composer：@文件模糊补全、粘贴/拖拽图片、/斜杠命令、#执行器切换、吸底裁决条与 Paseo 队列/插队。 */
import { FileCode2, Image as ImageIcon, Paperclip, Send, Square, Zap } from 'lucide-react'
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import { api } from '../../lib/api'
import type { ApprovalGrantScope, AttachmentRef, QueuedMessage, RulingItem, WorkflowRecipe } from '../../types'
import { HASH_HARNESSES, matchSlashCommands, type PopoverOption } from './composer-commands'

export interface RichComposerProps {
  readonly mode: 'thread' | 'secretary'
  readonly threadId?: string
  readonly workspaceId?: string
  readonly harnessLabel: string
  readonly busy: boolean
  readonly canSteer: boolean
  readonly queuedMessages: readonly QueuedMessage[]
  readonly queueHeld?: boolean
  readonly pendingRulings: readonly RulingItem[]
  readonly workflows?: readonly WorkflowRecipe[]
  readonly draftValue: string
  readonly onDraftChange: (v: string) => void
  readonly onSend: (payload: { text: string; delivery: 'auto' | 'steer' | 'queue' | 'interrupt'; files: string[]; attachmentIds: string[] }) => Promise<void>
  readonly onAbort: () => Promise<void>
  readonly onPromoteQueue?: (qid: string) => Promise<void>
  readonly onRemoveQueue?: (qid: string) => Promise<void>
  readonly onSlashAction: (cmd: string, arg: string) => Promise<boolean>
  readonly onHashSwitch: (target: string) => Promise<void>
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope) => Promise<void>
}

export function RichComposer(props: RichComposerProps) {
  const [files, setFiles] = useState<string[]>([])
  const [attachments, setAttachments] = useState<AttachmentRef[]>([])
  const [uploading, setUploading] = useState(false)
  const [note, setNote] = useState('')
  const [popKind, setPopKind] = useState<'at' | 'slash' | 'hash' | null>(null)
  const [popItems, setPopItems] = useState<PopoverOption[]>([])
  const [popIdx, setPopIdx] = useState(0)
  const [triggerRange, setTriggerRange] = useState<[number, number] | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const lastEnterClearAtRef = useRef(0)
  const searchSeqRef = useRef(0)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    setFiles([]); setAttachments([]); setPopKind(null); setPopItems([]); setTriggerRange(null)
    if (searchTimerRef.current) { clearTimeout(searchTimerRef.current); searchTimerRef.current = undefined }
    searchSeqRef.current += 1
  }, [props.threadId])

  useEffect(() => () => { if (searchTimerRef.current) clearTimeout(searchTimerRef.current) }, [])

  useEffect(() => {
    const ta = textareaRef.current
    if (!ta) return
    document.documentElement.style.setProperty('--composer-h', '40px')
    const h = Math.max(40, Math.min(180, ta.scrollHeight || 40))
    document.documentElement.style.setProperty('--composer-h', `${h}px`)
  }, [props.draftValue])

  const detectTrigger = (val: string, caret: number) => {
    if (searchTimerRef.current) { clearTimeout(searchTimerRef.current); searchTimerRef.current = undefined }
    const before = val.slice(0, caret)
    const slashM = /^\/([a-z0-9-]*)$/i.exec(before)
    if (slashM) {
      const matches = matchSlashCommands(slashM[1]!.toLowerCase(), props.workflows)
      setPopKind(matches.length ? 'slash' : null); setPopItems(matches); setPopIdx(0); setTriggerRange([0, caret])
      return
    }
    const hashM = /(?:^|\s)#([a-z0-9_-]*)$/i.exec(before)
    if (hashM) {
      const q = hashM[1]!.toLowerCase()
      const start = caret - hashM[1]!.length - 1
      const matches = HASH_HARNESSES.filter(c => c.value.startsWith(q))
      setPopKind(matches.length ? 'hash' : null); setPopItems(matches); setPopIdx(0); setTriggerRange([start, caret])
      return
    }
    const atM = /(?:^|\s)@([^\s@]*)$/.exec(before)
    if (atM && props.workspaceId) {
      const q = atM[1]!
      const start = caret - q.length - 1
      const seq = ++searchSeqRef.current
      const wsId = props.workspaceId
      const tid = props.threadId
      setPopKind('at'); setTriggerRange([start, caret]); setPopIdx(0)
      searchTimerRef.current = setTimeout(() => {
        void api.searchFiles(wsId, q, tid)
          .then(list => { if (searchSeqRef.current === seq) setPopItems(list.map(p => ({ key: p, label: p, hint: '文件', value: p }))) })
          .catch(() => { if (searchSeqRef.current === seq) setPopItems([]) })
      }, 120)
      return
    }
    setPopKind(null); setPopItems([]); setTriggerRange(null)
  }

  const applyOption = (opt: PopoverOption) => {
    if (!triggerRange) return
    const [s, e] = triggerRange
    const cur = props.draftValue
    setPopKind(null); setPopItems([]); setTriggerRange(null)
    if (popKind === 'at') {
      if (!files.includes(opt.value)) setFiles(prev => [...prev, opt.value])
      props.onDraftChange(`${cur.slice(0, s)}${cur.slice(e)}`)
    } else if (popKind === 'slash') {
      if (!opt.value.endsWith(' ')) {
        lastEnterClearAtRef.current = Date.now()
        if (textareaRef.current) textareaRef.current.value = ''
        props.onDraftChange('')
        void props.onSlashAction(opt.value.toLowerCase(), '')
        return
      }
      props.onDraftChange(opt.value)
    } else if (popKind === 'hash') {
      props.onDraftChange(`${cur.slice(0, s)}${cur.slice(e)}`.trim())
      void props.onHashSwitch(opt.value)
    }
    textareaRef.current?.focus()
  }

  const uploadImageFile = async (file: File) => {
    if (!file.type.startsWith('image/')) return
    setUploading(true); setNote('')
    try {
      const b64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result ?? ''))
        reader.onerror = () => reject(new Error('图片读取失败'))
        reader.readAsDataURL(file)
      })
      const att = await api.uploadAttachment({ name: file.name || 'paste.png', mimeType: file.type, dataBase64: b64 })
      setAttachments(prev => [...prev, att])
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err))
    } finally { setUploading(false) }
  }

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.type.startsWith('image/')) {
        const f = item.getAsFile()
        if (f) { e.preventDefault(); void uploadImageFile(f) }
      }
    }
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.files.length) return
    e.preventDefault()
    for (const f of Array.from(e.dataTransfer.files)) {
      if (f.type.startsWith('image/')) void uploadImageFile(f)
    }
  }

  const submit = async (delivery: 'auto' | 'steer' | 'queue') => {
    const raw = textareaRef.current?.value ?? props.draftValue
    const text = raw.trim()
    if (!text) return
    setPopKind(null); setPopItems([]); setTriggerRange(null); setNote('')
    if (text.startsWith('/')) {
      const [cmd, ...rest] = text.split(/\s+/)
      if (textareaRef.current) textareaRef.current.value = ''
      props.onDraftChange('')
      const handled = await props.onSlashAction(cmd!.toLowerCase(), rest.join(' '))
      if (handled) return
      props.onDraftChange(text)
    }
    const sendFiles = [...files], sendAtts = attachments.map(a => a.id)
    props.onDraftChange(''); setFiles([]); setAttachments([])
    try {
      await props.onSend({ text, delivery, files: sendFiles, attachmentIds: sendAtts })
    } catch (err) {
      props.onDraftChange(text)
      setNote(err instanceof Error ? err.message : String(err))
    }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (popKind && popItems.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setPopIdx(i => (i + 1) % popItems.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setPopIdx(i => (i - 1 + popItems.length) % popItems.length); return }
      if (e.key === 'Tab' || e.key === 'Enter') { e.preventDefault(); applyOption(popItems[popIdx]!); return }
      if (e.key === 'Escape') { e.preventDefault(); setPopKind(null); return }
    }
    if (e.key === 'Escape' && props.busy) { e.preventDefault(); void props.onAbort(); return }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      if (!props.busy) void submit('auto')
      else void submit((e.metaKey || e.ctrlKey) ? 'queue' : 'steer')
    }
  }

  const topRuling = props.pendingRulings[0]

  return (
    <footer className="composer-area" onDragOver={e => e.preventDefault()} onDrop={handleDrop}>
            {topRuling && (
              <div className="ruling-dock">
                <div className="ruling-dock-top">
                  <span>待拍板 ({props.pendingRulings.length}) · {topRuling.question}</span>
                  {topRuling.toolName && <span className="pill mono">{topRuling.toolName}</span>}
                </div>
                {topRuling.inputSummary && <pre className="tool-pre">{topRuling.inputSummary}</pre>}
                <div className="ruling-dock-actions">
                  <button type="button" className="btn btn-primary btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'approve', false, 'once')}>允许本次</button>
                  {(topRuling.maxGrantScope === 'thread' || topRuling.maxGrantScope === 'persistent') && <button type="button" className="btn btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'approve', false, 'thread')}>本会话允许</button>}
                  {topRuling.maxGrantScope === 'persistent' && <button type="button" className="btn btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'approve', false, 'persistent')}>本工作区永久</button>}
                  <button type="button" className="btn btn-danger btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'reject')}>拒绝</button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onResolveRuling(topRuling.id, 'approve', true, 'once')}>记误拦</button>
                </div>
              </div>
            )}

      {props.queuedMessages.length > 0 && (
        <div className="queue-strip">
          {props.queuedMessages.map(q => (
            <div key={q.id} className="queue-row">
              <span className="queue-text">
                <span className={`pill ${props.queueHeld ? 'pill-rust' : 'pill-brass'}`}>{props.queueHeld ? '已挂起' : '排队中'}</span>{' '}
                {q.text}
              </span>
              <span className="topbar-group">
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onPromoteQueue?.(q.id)}>立即切入</button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onRemoveQueue?.(q.id)}>撤回</button>
              </span>
            </div>
          ))}
        </div>
      )}

      <div className="composer-shell">
        {popKind && popItems.length > 0 && (
          <div className="mention-popover" role="listbox">
            {popItems.map((opt, idx) => (
              <button key={opt.key} type="button" className={`mention-item${idx === popIdx ? ' is-selected' : ''}`} onMouseDown={e => { e.preventDefault(); applyOption(opt) }}>
                <span className="mono">{opt.label}</span>
                <span className="muted">{opt.hint}</span>
              </button>
            ))}
          </div>
        )}

        {(files.length > 0 || attachments.length > 0) && (
          <div className="composer-chips">
            {files.map(f => (
              <span key={f} className="chip-pill mono">
                <FileCode2 size={12} /> {f}
                <button type="button" className="chip-x" onClick={() => setFiles(prev => prev.filter(x => x !== f))}>×</button>
              </span>
            ))}
            {attachments.map(a => (
              <span key={a.id} className="chip-pill">
                <img className="chip-thumb" src={a.url} alt={a.name} /> {a.name}
                <button type="button" className="chip-x" onClick={() => setAttachments(prev => prev.filter(x => x.id !== a.id))}>×</button>
              </span>
            ))}
          </div>
        )}

        <div className="composer-input-row">
          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            value={props.draftValue}
            onChange={e => {
              const v = e.target.value
              if (v === '\n' && Date.now() - lastEnterClearAtRef.current < 150) { props.onDraftChange(''); return }
              props.onDraftChange(v)
              detectTrigger(v, e.target.selectionStart ?? v.length)
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={props.mode === 'thread'
              ? (props.busy
                ? (props.canSteer ? '输出中：Enter 实时插队，⌘Enter 排到下轮，Esc 停止…' : '输出中：Enter/⌘Enter 排入下轮队列，Esc 停止…')
                : '直接下达开发指令… 支持 @引用文件、⌘V 贴图、/命令、#切换执行器')
              : '对总秘说话（拆单 / 沉淀规则 / 记忆检索 / 巡检）…'}
          />
          <div className="topbar-group">
            {props.busy && <button type="button" className="btn btn-danger btn-sm" onClick={() => void props.onAbort()}><Square size={13} /> 停止</button>}
            <button type="button" className="btn btn-primary btn-sm" data-testid="composer-submit" disabled={!props.draftValue.trim() || uploading} onMouseDown={e => e.preventDefault()} onClick={() => void submit(props.busy ? 'steer' : 'auto')}>
              {props.busy ? <Zap size={13} /> : <Send size={13} />}
              {props.busy ? (props.canSteer ? '插队' : '排队') : '发送'}
            </button>
          </div>
        </div>

        <div className="composer-foot">
          <div className="composer-foot-left">
            <span className="pill">{props.harnessLabel}</span>
            {props.workspaceId && <span className="pill pill-slate mono">@{props.workspaceId}</span>}
            {props.mode === 'thread' && (
              <>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => fileInputRef.current?.click()} disabled={uploading}>
                  {uploading ? <ImageIcon size={12} /> : <Paperclip size={12} />} {uploading ? '上传中…' : '附图'}
                </button>
                <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={e => { const f = e.target.files?.[0]; if (f) void uploadImageFile(f); e.target.value = '' }} />
              </>
            )}
            {note && <span className="pill pill-rust">{note}</span>}
          </div>
          <span className="muted mono">
            {props.mode === 'thread' ? '@文件 · /命令 · #切换 · ⌘K 跳转' : 'Enter 发送 · ⌘K 跳转'}
          </span>
        </div>
      </div>
    </footer>
  )
}
