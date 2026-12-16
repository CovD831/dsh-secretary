/** 离线二维码解码器：优先硬件 BarcodeDetector，全平台回退 jsQR（兼容 iOS Safari 与 HTTP 拍照识码）。 */
import jsQR from 'jsqr'

interface BarcodeHit {
  readonly rawValue?: string
}

interface BarcodeDetectorLike {
  detect: (source: HTMLVideoElement | HTMLCanvasElement | ImageBitmap) => Promise<BarcodeHit[]>
}

type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => BarcodeDetectorLike

let cachedDetector: BarcodeDetectorLike | null | undefined

function getDetector(): BarcodeDetectorLike | null {
  if (cachedDetector !== undefined) return cachedDetector
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
  if (!ctor) { cachedDetector = null; return null }
  try { cachedDetector = new ctor({ formats: ['qr_code'] }) } catch { cachedDetector = null }
  return cachedDetector
}

async function detectNative(source: HTMLVideoElement | HTMLCanvasElement): Promise<string | null> {
  const detector = getDetector()
  if (!detector) return null
  try {
    const hits = await detector.detect(source)
    const val = hits.find(h => typeof h.rawValue === 'string' && h.rawValue.trim())?.rawValue?.trim()
    return val || null
  } catch {
    return null
  }
}

function drawAndDecodeJsQr(source: CanvasImageSource, srcW: number, srcH: number, maxDim: number, canvas: HTMLCanvasElement): string | null {
  if (srcW <= 0 || srcH <= 0) return null
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH))
  const w = Math.max(1, Math.round(srcW * scale))
  const h = Math.max(1, Math.round(srcH * scale))
  if (canvas.width !== w) canvas.width = w
  if (canvas.height !== h) canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, w, h)
  ctx.drawImage(source, 0, 0, w, h)
  const img = ctx.getImageData(0, 0, w, h)
  const res = jsQR(img.data, w, h, { inversionAttempts: 'attemptBoth' })
  return res?.data?.trim() || null
}

function loadImageElement(file: File): Promise<{ img: HTMLImageElement; revoke: () => void }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => resolve({ img, revoke: () => URL.revokeObjectURL(url) })
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取所选图片')) }
    img.src = url
  })
}

export async function decodeQrFromVideoFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement): Promise<string | null> {
  if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return null
  const native = await detectNative(video)
  if (native) return native
  return drawAndDecodeJsQr(video, video.videoWidth, video.videoHeight, 640, canvas)
}

export async function decodeQrFromImageFile(file: File): Promise<string | null> {
  const canvas = document.createElement('canvas')
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null
    try {
      bitmap = await createImageBitmap(file)
      const decoded = drawAndDecodeJsQr(bitmap, bitmap.width, bitmap.height, 1200, canvas)
      return decoded ?? await detectNative(canvas)
    } catch { /* fallback to Image element */ } finally {
      bitmap?.close()
    }
  }
  const { img, revoke } = await loadImageElement(file)
  try {
    const decoded = drawAndDecodeJsQr(img, img.naturalWidth, img.naturalHeight, 1200, canvas)
    return decoded ?? await detectNative(canvas)
  } finally {
    revoke()
  }
}
