import { ArrowUp, AtSign, Camera, ChevronDown, FileCode2, FileText, FolderGit2, Laptop, Mic, MicOff, Plus, SlidersHorizontal, Square, X, Zap } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import type { ApprovalGrantScope, AttachmentRef, HarnessProbe, ProviderSummary, QueuedMessage, RulingItem, ThreadRecord, WorkflowRecipe } from '../../types'
import { SLASH_COMMANDS } from '../composer/composer-commands'
import { RulingOptions } from '../composer/RulingOptions'
import { COMPOSER_FILE_ACCEPT, isSupportedUploadFile, type ComposerContextProps, type ComposerSendPayload } from '../composer/types'
import { MobileWorkspaceSheet } from './MobileComposerContextSheets'
import { MobileAtFileSheet, MobileModelSheet, MobileQuickCommandsSheet } from './MobileComposerSheets'

interface SpeechRecEventLike { readonly results: ArrayLike<{ readonly isFinal: boolean; readonly 0: { readonly transcript: string } }> }
interface SpeechRecLike { lang: string; interimResults: boolean; continuous: boolean; onresult: ((ev: SpeechRecEventLike) => void) | null; onerror: (() => void) | null; onend: (() => void) | null; start: () => void; stop: () => void; abort: () => void }

interface MobileComposerProps {
  readonly mode: 'thread' | 'secretary'
  readonly thread?: ThreadRecord
  readonly workspaceId?: string
  readonly harnesses: readonly HarnessProbe[]
  readonly providers: readonly ProviderSummary[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly busy: boolean
  readonly canSteer: boolean
  readonly queuedMessages: readonly QueuedMessage[]
  readonly pendingRulings: readonly RulingItem[]
  readonly draftValue: string
  readonly attachedFiles: readonly string[]
  readonly composerContext?: ComposerContextProps
  readonly onAttachedFilesChange: (fn: (prev: string[]) => string[]) => void
  readonly onDraftChange: (val: string) => void
  readonly onSend: (payload: ComposerSendPayload) => Promise<void>
  readonly onAbort: () => Promise<void>
  readonly onPromoteQueue?: (qid: string) => Promise<void>
  readonly onRemoveQueue?: (qid: string) => Promise<void>
  readonly onSlashAction: (cmd: string, arg: string) => Promise<boolean>
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope, selectedOptionId?: string) => Promise<void>
  readonly onThreadUpdated: (th: ThreadRecord) => void
  readonly onToast: (msg: string) => void
}

export function MobileComposer(props: MobileComposerProps) {
  const [attachments, setAttachments] = useState<AttachmentRef[]>([])
  const [uploading, setUploading] = useState(false)
  const [recording, setRecording] = useState(false)
  const [sheet, setSheet] = useState<'plus' | 'model' | 'quick' | 'at' | 'workspace' | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const recRef = useRef<SpeechRecLike | null>(null)
  const baseDraftRef = useRef('')
  const effectiveWsId = props.mode === 'thread' ? props.workspaceId : props.composerContext?.selectedWorkspaceId

  useEffect(() => {
    setAttachments([]); setSheet(null)
    if (recRef.current) { try { recRef.current.abort() } catch { /* ignore */ } recRef.current = null; setRecording(false) }
  }, [props.thread?.id])

  useEffect(() => { props.onAttachedFilesChange(() => []) }, [effectiveWsId, props.onAttachedFilesChange])

  useEffect(() => () => { if (recRef.current) { try { recRef.current.abort() } catch { /* ignore */ } recRef.current = null } }, [])

  const toggleVoice = () => {
    if (recording && recRef.current) { try { recRef.current.stop() } catch { /* ignore */ } setRecording(false); return }
    const w = window as unknown as { SpeechRecognition?: new () => SpeechRecLike; webkitSpeechRecognition?: new () => SpeechRecLike }
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition
    if (!Ctor) { props.onToast('当前浏览器内核暂不支持端侧语音听写，可使用系统键盘麦克风'); return }
    try {
      const rec = new Ctor()
      rec.lang = navigator.language || 'zh-CN'; rec.interimResults = true; rec.continuous = true
      baseDraftRef.current = props.draftValue
      rec.onresult = ev => {
        let finals = '', interim = ''
        for (let i = 0; i < ev.results.length; i++) {
          const r = ev.results[i]!, t = r[0]?.transcript ?? ''
          if (r.isFinal) finals += t; else interim += t
        }
        const base = baseDraftRef.current
        const sep = base && !/\s$/.test(base) && (finals || interim) ? ' ' : ''
        props.onDraftChange(`${base}${sep}${finals}${interim}`)
      }
      rec.onerror = () => { setRecording(false); recRef.current = null }
      rec.onend = () => { setRecording(false); recRef.current = null }
      recRef.current = rec; rec.start(); setRecording(true)
    } catch { setRecording(false); props.onToast('无法启动语音听写，请检查麦克风权限') }
  }

  const uploadAttachment = async (file: File) => {
    if (!isSupportedUploadFile(file)) { props.onToast('仅支持图片与常见文本/代码文件'); return }
    setUploading(true)
    try {
      const b64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result ?? ''))
        reader.onerror = () => reject(new Error('文件读取失败'))
        reader.readAsDataURL(file)
      })
      const att = await api.uploadAttachment({ name: file.name || 'photo.png', mimeType: file.type || 'text/plain', dataBase64: b64 })
      setAttachments(prev => [...prev, att])
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setUploading(false) }
  }

  const submit = async (textOverride?: string) => {
    const text = (textOverride ?? props.draftValue).trim()
    if (!text || uploading) return
    if (recording && recRef.current) { try { recRef.current.stop() } catch { /* ignore */ } setRecording(false) }
    if (text.startsWith('/')) {
      const [cmd, ...rest] = text.split(/\s+/)
      if (!textOverride) props.onDraftChange('')
      const handled = await props.onSlashAction(cmd!.toLowerCase(), rest.join(' '))
      if (handled) return
    }
    const files = [...props.attachedFiles]
    const attachmentIds = attachments.map(a => a.id)
    if (!textOverride) { props.onDraftChange(''); props.onAttachedFilesChange(() => []); setAttachments([]) }
    try {
      await props.onSend({ text, delivery: props.busy ? (props.canSteer ? 'steer' : 'queue') : 'auto', files, attachmentIds, workspaceId: effectiveWsId })
    } catch (e) {
      if (!textOverride) props.onDraftChange(text)
      props.onToast(e instanceof Error ? e.message : String(e))
    }
  }

  const topRuling = props.pendingRulings[0]
  const harnessLabel = props.thread ? `${props.thread.harness}${props.thread.model ? ` · ${props.thread.model}` : ''}` : '总秘'

  return (
    <footer className="mob-composer">
      {topRuling && (
        <div className="mob-ruling-card">
          <div className="mob-ruling-head">
            <span className="pill pill-rust tabular">待拍板 {props.pendingRulings.length}</span>
            {topRuling.toolName && <span className="pill mono">{topRuling.toolName}</span>}
          </div>
          <div className="mob-ruling-q">{topRuling.question}</div>
          {topRuling.kind !== 'tool_approval' && topRuling.options && topRuling.options.length > 0 ? (
            <RulingOptions options={topRuling.options} onSelect={optId => void props.onResolveRuling(topRuling.id, 'approve', false, undefined, optId)} />
          ) : (
            <div className="mob-ruling-actions">
              <button type="button" className="btn btn-primary" onClick={() => void props.onResolveRuling(topRuling.id, 'approve', false, 'once')}>允许本次</button>
              {(topRuling.maxGrantScope === 'thread' || topRuling.maxGrantScope === 'persistent') && (
                <button type="button" className="btn" onClick={() => void props.onResolveRuling(topRuling.id, 'approve', false, 'thread')}>本会话允许</button>
              )}
              <button type="button" className="btn btn-danger" onClick={() => void props.onResolveRuling(topRuling.id, 'reject')}>拒绝</button>
            </div>
          )}
        </div>
      )}

      {props.queuedMessages.length > 0 && (
        <div className="mob-queue-strip">
          {props.queuedMessages.map(q => (
            <div key={q.id} className="mob-queue-item">
              <span className="mob-queue-txt"><span className="pill pill-brass">排队</span> {q.text}</span>
              <div className="topbar-group">
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onPromoteQueue?.(q.id)}>切入</button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onRemoveQueue?.(q.id)}>撤回</button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="mob-composer-pod">
        {(props.attachedFiles.length > 0 || attachments.length > 0) && (
          <div className="mob-pod-chips">
            {props.attachedFiles.map(f => (
              <span key={f} className="chip-pill mono">
                <FileCode2 size={12} /> {f.split('/').pop()}
                <button type="button" className="chip-x" aria-label={`移除 ${f}`} onClick={() => props.onAttachedFilesChange(p => p.filter(x => x !== f))}>×</button>
              </span>
            ))}
            {attachments.map(a => (
              <span key={a.id} className="chip-pill">
                {a.mimeType.startsWith('image/') ? <img className="chip-thumb" src={a.url} alt={a.name} /> : <FileText size={12} />} {a.name}
                <button type="button" className="chip-x" aria-label={`移除 ${a.name}`} onClick={() => setAttachments(p => p.filter(x => x.id !== a.id))}>×</button>
              </span>
            ))}
          </div>
        )}

        <div className="mob-ta-grow" data-replicated-value={props.draftValue}>
          <textarea
            className="mob-ta" rows={1} value={props.draftValue}
            onChange={e => props.onDraftChange(e.target.value)}
            placeholder={props.busy ? '输入以实时插队或排队…' : '发指令，或点右下角语音口述…'}
          />
        </div>

        <div className="mob-pod-toolbar">
          <div className="mob-pod-tools">
            <button type="button" className="mob-pod-plus" aria-label="更多输入选项" onClick={() => setSheet('plus')}>
              <Plus size={18} />
            </button>
            {props.composerContext && (
              <button type="button" className="mob-pod-pill" data-testid="mob-device-btn" onClick={props.composerContext.onOpenFleet}>
                <Laptop size={12} />
                <span className="mob-pod-pill-txt">{props.composerContext.fleetLabel}</span>
                <ChevronDown size={12} />
              </button>
            )}
            {props.mode === 'secretary' && props.composerContext ? (
              <button type="button" className={`mob-pod-pill${effectiveWsId ? ' is-pinned' : ''}`} data-testid="mob-workspace-btn" onClick={() => setSheet('workspace')}>
                <FolderGit2 size={12} />
                <span className="mono mob-pod-pill-txt">{effectiveWsId ?? '自动匹配'}</span>
                <ChevronDown size={12} />
              </button>
            ) : props.thread ? (
              <button type="button" className="mob-pod-pill" onClick={() => setSheet('model')}>
                <SlidersHorizontal size={12} />
                <span className="mono mob-pod-pill-txt">{harnessLabel}</span>
                <ChevronDown size={12} />
              </button>
            ) : null}
            <button type="button" className="mob-pod-pill" onClick={() => setSheet('quick')}>
              <Zap size={12} /> 快捷
            </button>
            {effectiveWsId && (
              <button type="button" className="mob-pod-pill" onClick={() => setSheet('at')}>
                <AtSign size={12} /> 文件
              </button>
            )}
          </div>

          <div className="mob-pod-actions">
            <button type="button" className={`mob-pod-mic${recording ? ' is-recording' : ''}`} aria-label={recording ? '停止语音听写' : '语音听写'} onClick={toggleVoice}>
              {recording ? <MicOff size={17} /> : <Mic size={17} />}
            </button>
            {props.busy && !props.draftValue.trim() ? (
              <button type="button" className="mob-pod-send is-stop" aria-label="停止" onClick={() => void props.onAbort()}>
                <Square size={14} />
              </button>
            ) : (
              <button type="button" className="mob-pod-send" aria-label="发送" disabled={!props.draftValue.trim() || uploading} onClick={() => void submit()}>
                <ArrowUp size={17} />
              </button>
            )}
          </div>
        </div>
      </div>

      <input ref={fileInputRef} type="file" accept={COMPOSER_FILE_ACCEPT} hidden onChange={e => { const f = e.target.files?.[0]; if (f) void uploadAttachment(f); e.target.value = '' }} />

      {sheet === 'plus' && (
        <div className="mob-sheet-backdrop" onClick={() => setSheet(null)}>
          <div className="mob-sheet" role="dialog" aria-modal="true" aria-label="输入工具" onClick={e => e.stopPropagation()}>
            <div className="mob-sheet-head"><strong className="mob-sheet-title">快捷工具</strong><button type="button" className="btn btn-ghost mob-head-icon-btn" onClick={() => setSheet(null)}><X size={16} /></button></div>
            <div className="mob-sheet-body">
              <button type="button" className="mob-action-row" onClick={() => { setSheet(null); fileInputRef.current?.click() }}><Camera size={16} /> 上传图片或文本文件</button>
              {effectiveWsId && <button type="button" className="mob-action-row" onClick={() => setSheet('at')}><AtSign size={16} /> 引用工作区文件</button>}
              <button type="button" className="mob-action-row" onClick={() => setSheet('quick')}><Zap size={16} /> 快捷指令与只读命令</button>
              <div className="mob-chip-wrap">
                {SLASH_COMMANDS.map(c => (
                  <button key={c.key} type="button" className="mob-chip mono" onClick={() => { setSheet(null); if (c.value.endsWith(' ')) props.onDraftChange(c.value); else void props.onSlashAction(c.value, '') }}>
                    {c.label}
                  </button>
                ))}
                {props.workflows.map(w => (
                  <button key={w.id} type="button" className="mob-chip mono" onClick={() => { setSheet(null); props.onDraftChange(`/${w.id} `) }}>/{w.id}</button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {sheet === 'model' && props.thread && (
        <MobileModelSheet thread={props.thread} harnesses={props.harnesses} providers={props.providers} onClose={() => setSheet(null)} onApplied={props.onThreadUpdated} onToast={props.onToast} />
      )}
      {sheet === 'quick' && (
        <MobileQuickCommandsSheet workspaceId={effectiveWsId ?? props.workspaceId} threadId={props.thread?.id} onClose={() => setSheet(null)} onInsertDraft={t => props.onDraftChange(t)} onSendPrompt={t => submit(t)} onToast={props.onToast} />
      )}
      {sheet === 'at' && effectiveWsId && (
        <MobileAtFileSheet workspaceId={effectiveWsId} threadId={props.thread?.id} onClose={() => setSheet(null)} onPickFile={f => props.onAttachedFilesChange(p => (p.includes(f) ? p : [...p, f]))} />
      )}
      {sheet === 'workspace' && props.composerContext && (
        <MobileWorkspaceSheet context={props.composerContext} onClose={() => setSheet(null)} />
      )}
    </footer>
  )
}
