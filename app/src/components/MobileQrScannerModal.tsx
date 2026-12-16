/** 应用内二维码扫码弹窗：HTTPS 下自动开启后置摄像头 10fps 扫雷，HTTP/无权限自动降级为拍照/相册识码。 */
import { Camera, QrCode, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import { parsePairInput } from '../lib/fleet-store'
import { decodeQrFromImageFile, decodeQrFromVideoFrame } from '../lib/qr-decode'

interface MobileQrScannerModalProps {
  readonly onClose: () => void
  readonly onDecoded: (rawText: string) => void | Promise<void>
  readonly busy?: boolean
  readonly error?: string
}

type CameraState = 'starting' | 'active' | 'insecure' | 'denied' | 'unavailable'

export function MobileQrScannerModal({ onClose, onDecoded, busy = false, error = '' }: MobileQrScannerModalProps) {
  const canLiveScan = typeof window !== 'undefined' && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia)
  const [cameraState, setCameraState] = useState<CameraState>(() => (canLiveScan ? 'starting' : 'insecure'))
  const [fileBusy, setFileBusy] = useState(false)
  const [localError, setLocalError] = useState('')

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const timerRef = useRef<number | null>(null)
  const decodingRef = useRef(false)
  const matchedRef = useRef(false)
  const busyRef = useRef(busy)
  const onDecodedRef = useRef(onDecoded)
  busyRef.current = busy
  onDecodedRef.current = onDecoded

  const stopCamera = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current)
      timerRef.current = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop()
      streamRef.current = null
    }
    if (videoRef.current) videoRef.current.srcObject = null
  }, [])

  const handleClose = useCallback(() => {
    stopCamera()
    onClose()
  }, [onClose, stopCamera])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') handleClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleClose])

  useEffect(() => {
    if (!canLiveScan) return
    let cancelled = false
    const onVisibility = () => { if (document.hidden) stopCamera() }
    document.addEventListener('visibilitychange', onVisibility)

    void navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    }).then(stream => {
      if (cancelled) {
        for (const t of stream.getTracks()) t.stop()
        return
      }
      streamRef.current = stream
      if (videoRef.current) videoRef.current.srcObject = stream
      setCameraState('active')
      timerRef.current = window.setInterval(() => {
        if (decodingRef.current || matchedRef.current || busyRef.current || document.hidden) return
        const video = videoRef.current
        const canvas = canvasRef.current
        if (!video || !canvas) return
        decodingRef.current = true
        void decodeQrFromVideoFrame(video, canvas).then(text => {
          if (!text || matchedRef.current) return
          if (!parsePairInput(text)?.token) return
          matchedRef.current = true
          stopCamera()
          navigator.vibrate?.(40)
          void onDecodedRef.current(text)
        }).finally(() => {
          decodingRef.current = false
        })
      }, 100)
    }).catch(err => {
      if (cancelled) return
      const name = (err as { name?: string })?.name
      setCameraState(name === 'NotAllowedError' || name === 'PermissionDeniedError' ? 'denied' : 'unavailable')
    })

    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisibility)
      stopCamera()
    }
  }, [canLiveScan, stopCamera])

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || busy || fileBusy) return
    setLocalError('')
    setFileBusy(true)
    try {
      const text = await decodeQrFromImageFile(file)
      if (!text) {
        setLocalError('未在照片中识别到二维码，请对准电脑屏幕二维码重新拍摄')
        return
      }
      if (!parsePairInput(text)?.token) {
        setLocalError('识别到二维码，但不是有效的配对链接（缺少 #pair= 令牌）')
        return
      }
      matchedRef.current = true
      stopCamera()
      navigator.vibrate?.(40)
      await onDecodedRef.current(text)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : '图片识码失败，请重试')
    } finally {
      setFileBusy(false)
    }
  }

  const displayError = error || localError
  const hintText = cameraState === 'insecure'
    ? '当前连接未启用 HTTPS 实时取景，点击下方「拍照 / 相册识码」即可直接拍屏幕二维码完成配对'
    : cameraState === 'denied'
      ? '未获得摄像头实时取景权限，可直接点击下方「拍照 / 相册识码」完成配对'
      : cameraState === 'unavailable'
        ? '未检测到可用摄像头，请点击下方「拍照 / 相册识码」上传或拍摄二维码'
        : '将电脑左下角「手机」弹窗里的二维码置于取景框内，识别后自动配对'

  return (
    <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) handleClose() }}>
      <div className="modal-card mobile-qr-modal" role="dialog" aria-modal="true" aria-label="扫码配对电脑">
        <div className="modal-head">
          <span className="topbar-group"><QrCode size={16} /><strong>扫描电脑配对二维码</strong></span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={handleClose} aria-label="关闭扫码窗口">
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">
          {displayError && <div className="banner-err" role="alert">{displayError}</div>}

          {canLiveScan && (cameraState === 'starting' || cameraState === 'active') ? (
            <div className="qr-viewfinder">
              <video ref={videoRef} className="qr-scan-video" autoPlay playsInline muted />
              <div className="qr-scan-reticle" aria-hidden="true" />
              {cameraState === 'starting' && <div className="qr-scan-status">正在启动后置摄像头…</div>}
            </div>
          ) : (
            <div className="banner-info qr-fallback-hint">{hintText}</div>
          )}

          {canLiveScan && cameraState === 'active' && (
            <div className="qr-live-caption muted">{hintText}</div>
          )}

          <label className={`btn btn-primary qr-photo-trigger${busy || fileBusy ? ' is-disabled' : ''}`}>
            <Camera size={16} />
            <span>{fileBusy ? '正在本地识别二维码…' : busy ? '正在配对连接…' : '📸 调用系统相机拍照 / 从相册识码'}</span>
            <input
              type="file"
              accept="image/*"
              capture="environment"
              className="sr-only-input"
              disabled={busy || fileBusy}
              onChange={e => void handleFileChange(e)}
            />
          </label>
          <canvas ref={canvasRef} className="sr-only-canvas" aria-hidden="true" />
        </div>
      </div>
    </div>
  )
}
