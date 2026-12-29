/** Orca 悬浮输入台：@文件、贴图/附图、/命令、#执行器、语音听写、吸底裁决条与队列控制。 */
import { ArrowUp, FileCode2, FileText, Mic, MicOff, Square, Zap } from 'lucide-react'
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import { api } from '../../lib/api'
import { createHistoryState, mergeRecalledDraft, mergeUniqueAttachments, mergeUniqueFiles, pushSentHistory, recallNextPrompt, recallPrevPrompt } from '../../lib/composer-history'
import { isImeComposing } from '../../lib/ruling-dock'
import { getComposerPlaceholder, resolveComposerEnterDecision, useUiPrefs } from '../../lib/ui-prefs'
import { useVoiceDictation } from '../../hooks/useVoiceDictation'
import type { AppSettings, AttachmentRef, FeedEntry, HarnessProbe, ProviderSummary, QueuedMessage, ResolveRulingFn, RulingItem, ThreadRecord, ThreadTimelineItem, WorkflowRecipe } from '../../types'
import { HASH_HARNESSES, matchSlashCommands, type PopoverOption } from './composer-commands'
import { ComposerCapabilityMenu } from './ComposerCapabilityMenu'
import { ComposerContextBar } from './ComposerContextBar'
import { ComposerHarnessMenu } from './ComposerHarnessMenu'
import { ComposerPlusMenu } from './ComposerPlusMenu'
import { ComposerTelemetryBar } from './ComposerTelemetryBar'
import { RulingDock } from './RulingDock'
import { COMPOSER_FILE_ACCEPT, isSupportedUploadFile, type ComposerCapabilitiesProps, type ComposerContextProps, type ComposerSendPayload, type SecretaryBrainMode } from './types'
import { useRulingDockGuard } from './useRulingDockGuard'
import { stripAnsi } from '../timeline/TurnCollapseGroup'

export interface RichComposerProps {
  readonly mode: 'thread' | 'secretary'; readonly threadId?: string; readonly workspaceId?: string; readonly harnessId?: string; readonly harnessLabel: string
  readonly busy: boolean; readonly canSteer: boolean; readonly queueHeld?: boolean; readonly hasHistory?: boolean
  readonly queuedMessages: readonly QueuedMessage[]; readonly pendingRulings: readonly RulingItem[]
  readonly workflows?: readonly WorkflowRecipe[]; readonly thread?: ThreadRecord
  readonly timeline?: readonly ThreadTimelineItem[]; readonly feed?: readonly FeedEntry[]
  readonly harnesses?: readonly HarnessProbe[]; readonly providers?: readonly ProviderSummary[]; readonly settings?: AppSettings
  readonly draftValue: string; readonly lastUserPrompt?: string
  readonly secretaryMode?: SecretaryBrainMode; readonly suppressRulingDock?: boolean
  readonly onSecretaryModeChange?: (mode: SecretaryBrainMode) => void
  readonly composerContext?: ComposerContextProps; readonly capabilities?: ComposerCapabilitiesProps
  readonly onDraftChange: (v: string) => void; readonly onSend: (payload: ComposerSendPayload) => Promise<void>; readonly onAbort: () => Promise<void>
  readonly onPromoteQueue?: (qid: string) => Promise<void>; readonly onRemoveQueue?: (qid: string) => Promise<void>
  readonly onSlashAction: (cmd: string, arg: string) => Promise<boolean>; readonly onHashSwitch: (target: string) => Promise<void>
  readonly onThreadUpdated?: (th?: ThreadRecord) => void; readonly onOpenSettings?: () => void; readonly onOpenObservability?: () => void; readonly onToast?: (msg: string) => void
  readonly onResolveRuling: ResolveRulingFn
}

export function RichComposer(props: RichComposerProps) {
  const { prefs: uiPrefs } = useUiPrefs()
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
  const historyRef = useRef(createHistoryState())
  const sizeCacheRef = useRef({ h: 44, lines: 1, len: 0 })
  const sessionKey = props.mode === 'thread' ? (props.threadId ?? 'thread') : 'secretary'
  const clearInput = () => { lastEnterClearAtRef.current = Date.now(); if (textareaRef.current) textareaRef.current.value = '' }
  const dockRulings = props.pendingRulings.filter(r => r.kind !== 'proposal')
  const rulingGuard = useRulingDockGuard({ pendingRulings: dockRulings, draftValue: props.draftValue, hasAttachments: files.length > 0 || attachments.length > 0, onDraftChange: props.onDraftChange, onResolveRuling: props.onResolveRuling, clearTextarea: clearInput })

  const effectiveWsId = props.mode === 'thread' ? props.workspaceId : props.composerContext?.selectedWorkspaceId
  const closePopover = () => { setPopKind(null); setPopItems([]); setTriggerRange(null) }
  const focusAtEnd = (len: number) => requestAnimationFrame(() => {
    const ta = textareaRef.current; if (ta) { ta.focus(); ta.setSelectionRange(len, len) }
  })

  const uploadAttachmentFile = async (file: File) => {
    if (!isSupportedUploadFile(file)) { setNote('仅支持图片与常见文本/代码文件'); return }
    setUploading(true); setNote('')
    try {
      const b64 = await new Promise<string>((resolve, reject) => {
        const r = new FileReader(); r.onload = () => resolve(String(r.result ?? '')); r.onerror = () => reject(new Error('文件读取失败')); r.readAsDataURL(file)
      })
      const att = await api.uploadAttachment({ name: file.name || 'paste.png', mimeType: file.type || 'text/plain', dataBase64: b64 })
      setAttachments(prev => [...prev, att])
    } catch (err) { setNote(err instanceof Error ? err.message : String(err)) }
    finally { setUploading(false) }
  }

  const voice = useVoiceDictation({ draftValue: props.draftValue, workspaceId: effectiveWsId, onDraftChange: props.onDraftChange, onUploadFile: uploadAttachmentFile, onNote: setNote, onFocusAtEnd: focusAtEnd })

  useEffect(() => {
    setFiles([]); setAttachments([]); closePopover(); voice.stopVoice(true); setNote('')
    if (searchTimerRef.current) { clearTimeout(searchTimerRef.current); searchTimerRef.current = undefined }
    searchSeqRef.current += 1
  }, [props.threadId])
  useEffect(() => { setFiles([]) }, [effectiveWsId])
  useEffect(() => { if (props.lastUserPrompt?.trim()) pushSentHistory(historyRef.current, sessionKey, props.lastUserPrompt) }, [sessionKey, props.lastUserPrompt])
  useEffect(() => () => { if (searchTimerRef.current) clearTimeout(searchTimerRef.current); voice.stopVoice(true) }, [])
  useEffect(() => {
    const ta = textareaRef.current; if (!ta) return
    const val = props.draftValue, lines = val ? val.split('\n').length : 1, prev = sizeCacheRef.current
    const host = ta.closest<HTMLElement>('[data-composer-stage], .composer-area') ?? ta
    const setH = (h: number) => { prev.h = h; host.style.setProperty('--composer-h', `${h}px`) }
    if (!val) { prev.lines = 1; prev.len = 0; if (prev.h !== 44) setH(44); return }
    const sameLines = lines === prev.lines, singleCap = window.innerWidth >= 720 ? 44 : 20, prevLines = prev.lines, prevLen = prev.len
    prev.lines = lines; prev.len = val.length
    if (sameLines && lines === 1 && val.length <= singleCap && prevLen <= singleCap && prev.h === 44) return
    const shrinking = lines < prevLines || (sameLines && val.length < prevLen && prev.h > 44)
    if (shrinking) host.style.setProperty('--composer-h', '44px')
    const measured = Math.max(44, Math.min(180, Math.round(ta.scrollHeight || 44)))
    if (measured !== prev.h || (shrinking && measured !== 44)) setH(measured)
  }, [props.draftValue])

  const detectTrigger = (val: string, caret: number, wsOverride?: string) => {
    if (searchTimerRef.current) { clearTimeout(searchTimerRef.current); searchTimerRef.current = undefined }
    const before = val.slice(0, caret)
    const slashM = /^\/([a-z0-9:-]*)$/i.exec(before)
    if (slashM) {
      const m = matchSlashCommands(slashM[1]!.toLowerCase(), props.workflows, props.capabilities?.skills)
      setPopKind(m.length ? 'slash' : null); setPopItems(m); setPopIdx(0); setTriggerRange([0, caret]); return
    }
    if (props.mode === 'thread') {
      const hashM = /(?:^|\s)#([a-z0-9_-]*)$/i.exec(before)
      if (hashM) {
        const q = hashM[1]!.toLowerCase(), m = HASH_HARNESSES.filter(c => c.value.startsWith(q))
        setPopKind(m.length ? 'hash' : null); setPopItems(m); setPopIdx(0); setTriggerRange([caret - q.length - 1, caret]); return
      }
    }
    const atM = /(?:^|\s)@([^\s@]*)$/.exec(before)
    const targetWs = wsOverride ?? effectiveWsId
    if (atM && targetWs) {
      const q = atM[1]!, seq = ++searchSeqRef.current, tid = props.mode === 'thread' ? props.threadId : undefined
      setPopKind('at'); setTriggerRange([caret - q.length - 1, caret]); setPopIdx(0)
      searchTimerRef.current = setTimeout(() => {
        void api.searchFiles(targetWs, q, tid)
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
        clearInput(); props.onDraftChange(''); rulingGuard.markDraftCleared(); void props.onSlashAction(opt.value.toLowerCase(), ''); return
      }
      props.onDraftChange(s === 0 && e === 0 && cur.trim() ? `${opt.value}${cur}` : opt.value)
    } else if (kind === 'hash') {
      if (s !== e) props.onDraftChange(`${cur.slice(0, s)}${cur.slice(e)}`.trim())
      void props.onHashSwitch(opt.value)
    }
    textareaRef.current?.focus()
  }

  const triggerAtButton = () => {
    let targetWs = effectiveWsId
    if (!targetWs && props.mode === 'secretary' && props.composerContext?.workspaces.length === 1) {
      targetWs = props.composerContext.workspaces[0]!.id
      props.composerContext.onSelectWorkspace(targetWs)
    }
    if (!targetWs) { if (props.mode === 'secretary') setNote('请先选择工作区，再 @ 引用文件'); return }
    const cur = props.draftValue, next = cur && !/\s$/.test(cur) ? `${cur} @` : `${cur}@`
    setNote(''); props.onDraftChange(next); detectTrigger(next, next.length, targetWs); focusAtEnd(next.length)
  }

  const triggerSlashButton = () => {
    if (!props.draftValue.trim()) { props.onDraftChange('/'); detectTrigger('/', 1); focusAtEnd(1); return }
    if (popKind === 'slash') { closePopover(); return }
    const m = matchSlashCommands('', props.workflows, props.capabilities?.skills)
    setPopKind(m.length ? 'slash' : null); setPopItems(m); setPopIdx(0); setTriggerRange([0, 0]); textareaRef.current?.focus()
  }

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    for (const item of Array.from(e.clipboardData?.items ?? [])) {
      const f = item.kind === 'file' ? item.getAsFile() : null
      if (f && isSupportedUploadFile(f)) { e.preventDefault(); void uploadAttachmentFile(f); return }
    }
    const raw = typeof e.clipboardData?.getData === 'function' ? e.clipboardData.getData('text/plain') : '', clean = raw ? stripAnsi(raw) : raw
    if (!raw || clean === raw) return
    e.preventDefault()
    const el = e.currentTarget, start = el.selectionStart ?? props.draftValue.length, end = el.selectionEnd ?? start
    const next = `${props.draftValue.slice(0, start)}${clean}${props.draftValue.slice(end)}`, caret = start + clean.length
    props.onDraftChange(next); detectTrigger(next, caret); focusAtEnd(caret)
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.files.length) return; e.preventDefault()
    for (const f of Array.from(e.dataTransfer.files)) void uploadAttachmentFile(f)
  }

  const submit = async (delivery: 'auto' | 'steer' | 'queue') => {
    const text = (textareaRef.current?.value ?? props.draftValue).trim()
    if (!text) return
    if (voice.recording) voice.stopVoice(false)
    closePopover(); setNote('')
    let sendMode = props.mode === 'secretary' ? (props.secretaryMode ?? 'fast') : undefined
    if (text.startsWith('/')) {
      const [cmd, ...rest] = text.split(/\s+/)
      if (props.mode === 'secretary' && cmd!.toLowerCase() === '/plan') { sendMode = 'plan'; props.onSecretaryModeChange?.('plan') }
      if (textareaRef.current) textareaRef.current.value = ''
      props.onDraftChange('')
      if (await props.onSlashAction(cmd!.toLowerCase(), rest.join(' '))) return
      props.onDraftChange(text)
    }
    const sendFiles = [...files], sendAtts = attachments.map(a => a.id)
    pushSentHistory(historyRef.current, sessionKey, text)
    clearInput(); props.onDraftChange(''); setFiles([]); setAttachments([]); rulingGuard.markDraftCleared()
    try { await props.onSend({ text, delivery, files: sendFiles, attachmentIds: sendAtts, workspaceId: effectiveWsId, ...(sendMode ? { secretaryMode: sendMode } : {}) }) } catch (err) { props.onDraftChange(text); setNote(err instanceof Error ? err.message : String(err)) }
  }

  const handleRecallQueue = async (q: QueuedMessage) => {
    if (!props.onRemoveQueue) return
    try { await props.onRemoveQueue(q.id) } catch (err) { setNote(err instanceof Error ? err.message : String(err)); return }
    const next = mergeRecalledDraft(textareaRef.current?.value ?? props.draftValue, q.text)
    rulingGuard.markDraftCarried(); props.onDraftChange(next)
    if (q.files?.length) setFiles(p => mergeUniqueFiles(p, q.files))
    if (q.attachments?.length) setAttachments(p => mergeUniqueAttachments(p, q.attachments))
    focusAtEnd(next.length)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e.nativeEvent)) return
    if (popKind && popItems.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setPopIdx(i => (i + 1) % popItems.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setPopIdx(i => (i - 1 + popItems.length) % popItems.length); return }
      if (e.key === 'Tab' || e.key === 'Enter') { e.preventDefault(); applyOption(popItems[popIdx]!); return }
      if (e.key === 'Escape') { e.preventDefault(); closePopover(); return }
    }
    if (!popKind && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const el = e.currentTarget, val = el.value ?? props.draftValue
      const atStart = el.selectionStart === 0 && el.selectionEnd === 0
      const res = e.key === 'ArrowUp' ? recallPrevPrompt(historyRef.current, sessionKey, val, props.lastUserPrompt, { allowStashDraft: atStart }) : recallNextPrompt(historyRef.current, sessionKey, val)
      if (res.handled) { e.preventDefault(); rulingGuard.markDraftCarried(); props.onDraftChange(res.text); focusAtEnd(res.text.length); return }
    }
    if (e.key === 'Escape' && props.busy) { e.preventDefault(); void props.onAbort(); return }
    if (e.key === 'Enter') {
      const decision = resolveComposerEnterDecision({
        shiftKey: e.shiftKey, modKey: e.metaKey || e.ctrlKey,
        isMultiline: (e.currentTarget.value ?? props.draftValue).includes('\n'),
        busy: props.busy, canSteer: props.canSteer,
        sendKey: uiPrefs.sendKey, busyFollowUp: uiPrefs.busyFollowUp,
      })
      if (decision === 'newline') return
      e.preventDefault()
      if (rulingGuard.handleEnter(e)) return
      void submit(decision)
    }
  }

  return (
    <footer className="composer-area" data-composer-stage="" onDragOver={e => e.preventDefault()} onDrop={handleDrop}>
      <RulingDock pendingRulings={dockRulings} queuedMessages={props.queuedMessages} queueHeld={props.queueHeld} suppressed={props.suppressRulingDock} {...rulingGuard.dockProps} onPromoteQueue={props.onPromoteQueue} onRemoveQueue={props.onRemoveQueue} onRecallQueue={props.onRemoveQueue ? handleRecallQueue : undefined} />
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
            {attachments.map(a => <span key={a.id} className="chip-pill">{a.mimeType.startsWith('image/') ? <img className="chip-thumb" src={a.url} alt={a.name} /> : <FileText size={12} />} {a.name}<button type="button" className="chip-x" onClick={() => setAttachments(p => p.filter(x => x.id !== a.id))}>×</button></span>)}
          </div>
        )}
        <div className="composer-input-row">
          <textarea ref={textareaRef} className="composer-textarea" rows={1} value={props.draftValue} onChange={e => { const v = e.target.value; if (v === '\n' && Date.now() - lastEnterClearAtRef.current < 150) { props.onDraftChange(''); return }; props.onDraftChange(v); detectTrigger(v, e.target.selectionStart ?? v.length) }} onKeyDown={handleKeyDown} onPaste={handlePaste} placeholder={getComposerPlaceholder(props.mode, props.busy, props.canSteer, uiPrefs.sendKey, uiPrefs.busyFollowUp)} />
        </div>
        <div className="composer-foot">
          <div className="composer-foot-left">
            <ComposerPlusMenu mode={props.mode} workspaceId={props.workspaceId} effectiveWsId={effectiveWsId} threadId={props.threadId} uploading={uploading} onPickFile={() => fileInputRef.current?.click()} onSnapAndDictate={() => void voice.snapScreenAndDictate()} onTriggerAt={triggerAtButton} onTriggerSlash={triggerSlashButton} onInsertDraft={t => { rulingGuard.markDraftCarried(); props.onDraftChange(t); focusAtEnd(t.length) }} onSendPrompt={t => props.onSend({ text: t, delivery: 'auto', files: [], attachmentIds: [], workspaceId: effectiveWsId })} onToast={props.onToast ?? setNote} />
            <input ref={fileInputRef} type="file" accept={COMPOSER_FILE_ACCEPT} hidden onChange={e => { const f = e.target.files?.[0]; if (f) void uploadAttachmentFile(f); e.target.value = '' }} />
            <ComposerContextBar mode={props.mode} context={props.composerContext} />
            {props.mode === 'secretary' && props.onSecretaryModeChange && (
              <div className="composer-brain-pill" role="group" aria-label="总秘思考模式" data-testid="composer-brain-mode">
                <button type="button" data-testid="composer-brain-fast" aria-pressed={(props.secretaryMode ?? 'fast') === 'fast'} className={`composer-brain-opt${(props.secretaryMode ?? 'fast') === 'fast' ? ' is-active' : ''}`} onClick={() => props.onSecretaryModeChange?.('fast')}>快答</button>
                <button type="button" data-testid="composer-brain-plan" aria-pressed={props.secretaryMode === 'plan'} className={`composer-brain-opt${props.secretaryMode === 'plan' ? ' is-active' : ''}`} onClick={() => props.onSecretaryModeChange?.('plan')}>深谋</button>
              </div>
            )}
            {props.mode === 'thread' && <ComposerHarnessMenu harnessId={props.harnessId} harnessLabel={props.harnessLabel} thread={props.thread} busy={props.busy} hasHistory={props.hasHistory} harnesses={props.harnesses} providers={props.providers} settings={props.settings} onHashSwitch={props.onHashSwitch} onThreadUpdated={props.onThreadUpdated} onOpenSettings={props.onOpenSettings} onToast={props.onToast ?? setNote} />}
            {props.mode === 'thread' && props.capabilities && <ComposerCapabilityMenu capabilities={props.capabilities} approvalMode={props.settings?.approvalMode} threadId={props.threadId} onToast={props.onToast ?? setNote} />}
            {note && <span className="pill pill-rust">{note}</span>}
          </div>
          <div className="composer-foot-right">
            <button type="button" className={`composer-tool-btn composer-mic-btn${voice.recording ? ' is-recording' : voice.transcribing ? ' is-transcribing' : ''}`} data-testid="composer-mic-btn" disabled={voice.transcribing} onClick={() => void voice.toggleVoice()} title={voice.transcribing ? '正在转写语音…' : voice.recording ? '停止并转写语音' : '语音听写'} aria-label="语音听写">{voice.recording ? <MicOff size={14} /> : <Mic size={14} />}</button>
            {props.busy && <button type="button" className="composer-stop-btn" onClick={() => void props.onAbort()} title="停止生成 (Esc)"><Square size={11} /> 停止</button>}
            <button type="button" className="composer-send-btn" data-testid="composer-submit" disabled={!props.draftValue.trim() || uploading} title={props.busy ? (props.canSteer ? (uiPrefs.busyFollowUp === 'steer' ? '实时插队' : '排队发送') : '排队发送') : '发送'} aria-label="发送" onMouseDown={e => e.preventDefault()} onClick={() => void submit(props.busy ? (props.canSteer ? uiPrefs.busyFollowUp : 'queue') : 'auto')}>{props.busy && props.canSteer && uiPrefs.busyFollowUp === 'steer' ? <Zap size={14} /> : <ArrowUp size={15} />}</button>
          </div>
        </div>
      </div>
      {uiPrefs.showContextTelemetry && (
        <ComposerTelemetryBar
          mode={props.mode} thread={props.thread} timeline={props.timeline} feed={props.feed} maxTaskTokens={props.settings?.maxTaskTokens}
          onOpenObservability={props.onOpenObservability}
          onSuggestHandoff={props.mode === 'thread' ? () => { props.onDraftChange('/handoff '); focusAtEnd(9); (props.onToast ?? setNote)('接近上下文或预算上限，可选择 /handoff 交接或新开工位') } : undefined}
        />
      )}
    </footer>
  )
}
