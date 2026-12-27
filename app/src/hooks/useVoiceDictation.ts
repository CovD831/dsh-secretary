/** 应用内多媒体语音录音与转写 Hook（MediaRecorder -> /api/voice/transcribe，含局域网非 HTTPS 诚实提示与屏幕抓拍联动）。 */
import { useRef, useState } from 'react'
import { api } from '../lib/api'
import { apiExt } from '../lib/api-ext'

const PREFERRED_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']

function pickSupportedMime(ctor: typeof MediaRecorder): string {
  if (typeof ctor.isTypeSupported !== 'function') return 'audio/webm'
  return PREFERRED_MIMES.find(m => ctor.isTypeSupported(m)) ?? 'audio/webm'
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const raw = String(reader.result ?? '')
      const idx = raw.indexOf('base64,')
      resolve(idx >= 0 ? raw.slice(idx + 7) : raw)
    }
    reader.onerror = () => reject(new Error('音频读取失败'))
    reader.readAsDataURL(blob)
  })
}

export function useVoiceDictation(opts: {
  readonly draftValue: string
  readonly workspaceId?: string
  readonly onDraftChange: (v: string) => void
  readonly onUploadFile: (file: File) => Promise<void>
  readonly onNote: (msg: string) => void
  readonly onFocusAtEnd: (len: number) => void
}) {
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const abortRef = useRef(false)
  const baseDraftRef = useRef('')
  const draftRef = useRef(opts.draftValue)
  draftRef.current = opts.draftValue

  const releaseStream = () => {
    const st = streamRef.current
    if (st) {
      for (const tr of st.getTracks()) { try { tr.stop() } catch { /* ignore */ } }
      streamRef.current = null
    }
  }

  const stopVoice = (abort = false) => {
    abortRef.current = abort
    const rec = recorderRef.current
    if (rec && rec.state !== 'inactive') {
      try { rec.stop() } catch { /* ignore */ }
    } else {
      releaseStream()
      chunksRef.current = []
      setRecording(false)
    }
    if (abort) {
      recorderRef.current = null
      chunksRef.current = []
      releaseStream()
      setRecording(false)
    }
  }

  const startVoice = async (): Promise<boolean> => {
    if (recording || transcribing) return false
    if (typeof window !== 'undefined' && window.isSecureContext === false) {
      opts.onNote('当前为局域网 HTTP 非安全连接，浏览器已禁用麦克风；请切换 HTTPS 远程通道或使用系统键盘语音')
      return false
    }
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
    const RecCtor = typeof window !== 'undefined' ? (window.MediaRecorder ?? globalThis.MediaRecorder) : globalThis.MediaRecorder
    if (!md?.getUserMedia || typeof RecCtor === 'undefined') {
      opts.onNote('当前环境不支持麦克风录音，请使用系统键盘语音输入')
      return false
    }
    try {
      const stream = await md.getUserMedia({ audio: true })
      const mimeType = pickSupportedMime(RecCtor)
      const rec = new RecCtor(stream, mimeType ? { mimeType } : undefined)
      streamRef.current = stream
      recorderRef.current = rec
      chunksRef.current = []
      abortRef.current = false
      baseDraftRef.current = draftRef.current
      opts.onNote('')

      rec.ondataavailable = ev => {
        if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data)
      }
      rec.onerror = () => {
        releaseStream(); recorderRef.current = null; chunksRef.current = []; setRecording(false)
        opts.onNote('录音过程中断，请检查麦克风权限')
      }
      rec.onstop = () => {
        const wasAborted = abortRef.current
        const blobs = chunksRef.current
        chunksRef.current = []
        recorderRef.current = null
        releaseStream()
        setRecording(false)
        if (wasAborted || blobs.length === 0) return
        const finalMime = rec.mimeType || mimeType || 'audio/webm'
        const audioBlob = new Blob(blobs, { type: finalMime })
        if (audioBlob.size < 64) { opts.onNote('录音片段过短，请按住多说几句再试'); return }
        setTranscribing(true)
        void (async () => {
          try {
            const audioBase64 = await blobToBase64(audioBlob)
            const res = await apiExt.transcribeVoice({
              audioBase64, mimeType: finalMime,
              ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
            })
            const spoken = res.text.trim()
            if (!spoken) { opts.onNote('未识别到有效语音内容'); return }
            const base = draftRef.current || baseDraftRef.current
            const sep = base && !/\s$/.test(base) ? ' ' : ''
            const next = `${base}${sep}${spoken}`
            opts.onDraftChange(next)
            opts.onFocusAtEnd(next.length)
          } catch (err) {
            opts.onNote(err instanceof Error ? err.message : String(err))
          } finally {
            setTranscribing(false)
          }
        })()
      }

      rec.start()
      setRecording(true)
      return true
    } catch {
      releaseStream(); recorderRef.current = null; setRecording(false)
      opts.onNote('无法启动麦克风录音，请检查系统与浏览器麦克风权限')
      return false
    }
  }

  const toggleVoice = async () => {
    if (recording) { stopVoice(false); return }
    await startVoice()
  }

  const snapScreenAndDictate = async () => {
    if (recording || transcribing) return
    opts.onNote('')
    const frame = await api.fetchScreenFrame(1280)
    if (!frame.ok) {
      opts.onNote(frame.message || '暂时无法抓拍桌面画面')
      return
    }
    const file = new File([frame.blob], `screen-${Date.now()}.jpg`, { type: frame.blob.type || 'image/jpeg' })
    await opts.onUploadFile(file)
    const started = await startVoice()
    if (started) opts.onNote('已附上当前屏幕截图，请口述指令，再次点击麦克风完成转写')
  }

  return { recording, transcribing, startVoice, stopVoice, toggleVoice, snapScreenAndDictate }
}
