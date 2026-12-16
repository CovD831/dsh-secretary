/** Orca 悬浮输入台：@文件、贴图/附图、/命令、#执行器、语音听写、吸底裁决条与队列控制。 */
import { ArrowUp, AtSign, ChevronDown, FileCode2, Image as ImageIcon, Mic, MicOff, Paperclip, Slash, Square, Zap } from 'lucide-react'
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import { api } from '../../lib/api'
import type { ApprovalGrantScope, AttachmentRef, QueuedMessage, RulingItem, WorkflowRecipe } from '../../types'
import { HASH_HARNESSES, matchSlashCommands, type PopoverOption } from './composer-commands'

interface SpeechRecLike {
  lang: string; interimResults: boolean; continuous: boolean
  onresult: ((ev: { readonly results: ArrayLike<{ readonly isFinal: boolean; readonly 0: { readonly transcript: string } }> }) => void) | null
  onerror: (() => void) | null; onend: (() => void) | null; start: () => void; stop: () => void; abort: () => void
}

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
  const [recording, setRecording] = useState(false)
  const [note, setNote] = useState('')
  const [popKind, setPopKind] = useState<'at' | 'slash' | 'hash' | null>(null)
  const [popItems, setPopItems] = useState<PopoverOption[]>([])
  const [popIdx, setPopIdx] = useState(0)
  const [triggerRange, setTriggerRange] = useState<[number, number] | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const recRef = useRef<SpeechRecLike | null>(null)
  const baseDraftRef = useRef('')
  const lastEnterClearAtRef = useRef(0)
  const searchSeqRef = useRef(0)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const closePopover = () => { setPopKind(null); setPopItems([]); setTriggerRange(null) }
  const stopSpeech = (abort = false) => {
    if (recRef.current) { try { if (abort) recRef.current.abort(); else recRef.current.stop() } catch { /* ignore */ } recRef.current = null }
    setRecording(false)
  }

  useEffect(() => {
    setFiles([]); setAttachments([]); closePopover(); stopSpeech(true)
    if (searchTimerRef.current) { clearTimeout(searchTimerRef.current); searchTimerRef.current = undefined }
    searchSeqRef.current += 1
  }, [props.threadId])

  useEffect(() => () => { if (searchTimerRef.current) clearTimeout(searchTimerRef.current); stopSpeech(true) }, [])

  useEffect(() => {
    const ta = textareaRef.current
    if (!ta) return
    document.documentElement.style.setProperty('--composer-h', '40px')
    document.documentElement.style.setProperty('--composer-h', `${Math.max(40, Math.min(180, ta.scrollHeight || 40))}px`)
  }, [props.draftValue])

  const detectTrigger = (val: string, caret: number) => {
    if (searchTimerRef.current) { clearTimeout(searchTimerRef.current); searchTimerRef.current = undefined }
    const before = val.slice(0, caret)
    const slashM = /^\/([a-z0-9-]*)$/i.exec(before)
    if (slashM) {
      const m = matchSlashCommands(slashM[1]!.toLowerCase(), props.workflows)
      setPopKind(m.length ? 'slash' : null); setPopItems(m); setPopIdx(0); setTriggerRange([0, caret]); return
    }
    const hashM = /(?:^|\s)#([a-z0-9_-]*)$/i.exec(before)
    if (hashM) {
      const q = hashM[1]!.toLowerCase(), m = HASH_HARNESSES.filter(c => c.value.startsWith(q))
      setPopKind(m.length ? 'hash' : null); setPopItems(m); setPopIdx(0); setTriggerRange([caret - q.length - 1, caret]); return
    }
    const atM = /(?:^|\s)@([^\s@]*)$/.exec(before)
    if (atM && props.workspaceId) {
      const q = atM[1]!, seq = ++searchSeqRef.current, wsId = props.workspaceId, tid = props.threadId
      setPopKind('at'); setTriggerRange([caret - q.length - 1, caret]); setPopIdx(0)
      searchTimerRef.current = setTimeout(() => {
        void api.searchFiles(wsId, q, tid)
          .then(list => { if (searchSeqRef.current === seq) setPopItems(list.map(p => ({ key: p, label: p, hint: '文件', value: p }))) })
          .catch(() => { if (searchSeqRef.current === seq) setPopItems([]) })
      }, 120)
      return
    }
    closePopover()
  }

  const applyOption = (opt: PopoverOption) => {
    if (!triggerRange) return
    const [s, e] = triggerRange, cur = props.draftValue, kind = popKind
    closePopover()
    if (kind === 'at') {
      if (!files.includes(opt.value)) setFiles(prev => [...prev, opt.value])
      props.onDraftChange(`${cur.slice(0, s)}${cur.slice(e)}`)
    } else if (kind === 'slash') {
      if (!opt.value.endsWith(' ')) {
        lastEnterClearAtRef.current = Date.now()
        if (textareaRef.current) textareaRef.current.value = ''
        props.onDraftChange(''); void props.onSlashAction(opt.value.toLowerCase(), ''); return
      }
      props.onDraftChange(s === 0 && e === 0 && cur.trim() ? `${opt.value}${cur}` : opt.value)
    } else if (kind === 'hash') {
      if (s !== e) props.onDraftChange(`${cur.slice(0, s)}${cur.slice(e)}`.trim())
      void props.onHashSwitch(opt.value)
    }
    textareaRef.current?.focus()
  }

  const focusAtEnd = (len: number) => requestAnimationFrame(() => {
    const ta = textareaRef.current; if (ta) { ta.focus(); ta.setSelectionRange(len, len) }
  })

  const triggerAtButton = () => {
    if (!props.workspaceId) return
    const cur = props.draftValue, next = cur && !/\s$/.test(cur) ? `${cur} @` : `${cur}@`
    props.onDraftChange(next); detectTrigger(next, next.length); focusAtEnd(next.length)
  }

  const triggerSlashButton = () => {
    if (!props.draftValue.trim()) { props.onDraftChange('/'); detectTrigger('/', 1); focusAtEnd(1); return }
    if (popKind === 'slash') { closePopover(); return }
    const m = matchSlashCommands('', props.workflows)
    setPopKind(m.length ? 'slash' : null); setPopItems(m); setPopIdx(0); setTriggerRange([0, 0]); textareaRef.current?.focus()
  }

  const toggleHashPopover = () => {
    if (popKind === 'hash') { closePopover(); return }
    const len = props.draftValue.length
    setPopKind('hash'); setPopItems([...HASH_HARNESSES]); setPopIdx(0); setTriggerRange([len, len])
  }

  const toggleVoice = () => {
    if (recording) { stopSpeech(false); return }
    const w = window as unknown as { SpeechRecognition?: new () => SpeechRecLike; webkitSpeechRecognition?: new () => SpeechRecLike }
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition
    if (!Ctor) { setNote('当前浏览器内核暂不支持语音听写'); return }
    try {
      const rec = new Ctor()
      rec.lang = navigator.language || 'zh-CN'; rec.interimResults = true; rec.continuous = true
      baseDraftRef.current = props.draftValue; setNote('')
      rec.onresult = ev => {
        let finals = '', interim = ''
        for (let i = 0; i < ev.results.length; i++) {
          const r = ev.results[i]!, t = r[0]?.transcript ?? ''
          if (r.isFinal) finals += t; else interim += t
        }
        const base = baseDraftRef.current, sep = base && !/\s$/.test(base) && (finals || interim) ? ' ' : ''
        props.onDraftChange(`${base}${sep}${finals}${interim}`)
      }
      rec.onerror = () => { setRecording(false); recRef.current = null }
      rec.onend = () => { setRecording(false); recRef.current = null }
      recRef.current = rec; rec.start(); setRecording(true)
    } catch { setRecording(false); setNote('无法启动语音听写，请检查麦克风权限') }
  }

  const uploadImageFile = async (file: File) => {
    if (!file.type.startsWith('image/')) return
    setUploading(true); setNote('')
    try {
      const b64 = await new Promise<string>((resolve, reject) => {
        const r = new FileReader()
        r.onload = () => resolve(String(r.result ?? '')); r.onerror = () => reject(new Error('图片读取失败'))
        r.readAsDataURL(file)
      })
      const att = await api.uploadAttachment({ name: file.name || 'paste.png', mimeType: file.type, dataBase64: b64 })
      setAttachments(prev => [...prev, att])
    } catch (err) { setNote(err instanceof Error ? err.message : String(err)) }
    finally { setUploading(false) }
  }

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.type.startsWith('image/')) { const f = item.getAsFile(); if (f) { e.preventDefault(); void uploadImageFile(f) } }
    }
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.files.length) return
    e.preventDefault()
    for (const f of Array.from(e.dataTransfer.files)) { if (f.type.startsWith('image/')) void uploadImageFile(f) }
  }

  const submit = async (delivery: 'auto' | 'steer' | 'queue') => {
    const text = (textareaRef.current?.value ?? props.draftValue).trim()
    if (!text) return
    if (recording) stopSpeech(false)
    closePopover(); setNote('')
    if (text.startsWith('/')) {
      const [cmd, ...rest] = text.split(/\s+/)
      if (textareaRef.current) textareaRef.current.value = ''
      props.onDraftChange('')
      if (await props.onSlashAction(cmd!.toLowerCase(), rest.join(' '))) return
      props.onDraftChange(text)
    }
    const sendFiles = [...files], sendAtts = attachments.map(a => a.id)
    props.onDraftChange(''); setFiles([]); setAttachments([])
    try { await props.onSend({ text, delivery, files: sendFiles, attachmentIds: sendAtts }) }
    catch (err) { props.onDraftChange(text); setNote(err instanceof Error ? err.message : String(err)) }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (popKind && popItems.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setPopIdx(i => (i + 1) % popItems.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setPopIdx(i => (i - 1 + popItems.length) % popItems.length); return }
      if (e.key === 'Tab' || e.key === 'Enter') { e.preventDefault(); applyOption(popItems[popIdx]!); return }
      if (e.key === 'Escape') { e.preventDefault(); closePopover(); return }
    }
    if (e.key === 'Escape' && props.busy) { e.preventDefault(); void props.onAbort(); return }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void submit(!props.busy ? 'auto' : (e.metaKey || e.ctrlKey) ? 'queue' : 'steer')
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
              <span className="queue-text"><span className={`pill ${props.queueHeld ? 'pill-rust' : 'pill-brass'}`}>{props.queueHeld ? '已挂起' : '排队中'}</span> {q.text}</span>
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
                <span className="mono">{opt.label}</span><span className="muted">{opt.hint}</span>
              </button>
            ))}
          </div>
        )}
        {(files.length > 0 || attachments.length > 0) && (
          <div className="composer-chips">
            {files.map(f => <span key={f} className="chip-pill mono"><FileCode2 size={12} /> {f}<button type="button" className="chip-x" onClick={() => setFiles(p => p.filter(x => x !== f))}>×</button></span>)}
            {attachments.map(a => <span key={a.id} className="chip-pill"><img className="chip-thumb" src={a.url} alt={a.name} /> {a.name}<button type="button" className="chip-x" onClick={() => setAttachments(p => p.filter(x => x.id !== a.id))}>×</button></span>)}
          </div>
        )}
        <div className="composer-input-row">
          <textarea
            ref={textareaRef} className="composer-textarea" rows={1} value={props.draftValue}
            onChange={e => {
              const v = e.target.value
              if (v === '\n' && Date.now() - lastEnterClearAtRef.current < 150) { props.onDraftChange(''); return }
              props.onDraftChange(v); detectTrigger(v, e.target.selectionStart ?? v.length)
            }}
            onKeyDown={handleKeyDown} onPaste={handlePaste}
            placeholder={props.mode === 'thread'
              ? (props.busy ? (props.canSteer ? '输出中：Enter 实时插队，⌘Enter 排到下轮，Esc 停止…' : '输出中：Enter 排入下轮队列，Esc 停止…') : '直接下达开发指令… 支持 @引用文件、⌘V 贴图、/命令、#切换执行器')
              : '对总秘说话（拆单 / 沉淀规则 / 记忆检索 / 巡检）…'}
          />
        </div>
        <div className="composer-foot">
          <div className="composer-foot-left">
            {props.mode === 'thread' && (
              <>
                <button type="button" className="composer-tool-btn" onClick={() => fileInputRef.current?.click()} disabled={uploading} title="上传或粘贴图片" aria-label="添加图片">{uploading ? <ImageIcon size={14} /> : <Paperclip size={14} />}</button>
                <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={e => { const f = e.target.files?.[0]; if (f) void uploadImageFile(f); e.target.value = '' }} />
              </>
            )}
            <button type="button" className="composer-harness-btn" onClick={toggleHashPopover} title="切换执行器 (#)"><span>{props.harnessLabel}</span><ChevronDown size={12} /></button>
            {props.workspaceId && <button type="button" className="composer-tool-btn" onClick={triggerAtButton} title="引用工作区文件 (@)" aria-label="引用文件"><AtSign size={14} /></button>}
            <button type="button" className="composer-tool-btn" onClick={triggerSlashButton} title="快捷命令 (/)" aria-label="快捷命令"><Slash size={13} /></button>
            {props.workspaceId && <span className="pill pill-slate mono">@{props.workspaceId}</span>}
            {note && <span className="pill pill-rust">{note}</span>}
          </div>
          <div className="composer-foot-right">
            <button type="button" className={`composer-tool-btn composer-mic-btn${recording ? ' is-recording' : ''}`} onClick={toggleVoice} title={recording ? '停止语音听写' : '语音听写'} aria-label="语音听写">{recording ? <MicOff size={14} /> : <Mic size={14} />}</button>
            {props.busy && <button type="button" className="composer-stop-btn" onClick={() => void props.onAbort()} title="停止生成 (Esc)"><Square size={11} /> 停止</button>}
            <button type="button" className="composer-send-btn" data-testid="composer-submit" disabled={!props.draftValue.trim() || uploading} title={props.busy ? (props.canSteer ? '实时插队 (Enter)' : '排队发送 (Enter)') : '发送 (Enter)'} aria-label="发送" onMouseDown={e => e.preventDefault()} onClick={() => void submit(props.busy ? 'steer' : 'auto')}>
              {props.busy && props.canSteer ? <Zap size={14} /> : <ArrowUp size={15} />}
            </button>
          </div>
        </div>
      </div>
    </footer>
  )
}
