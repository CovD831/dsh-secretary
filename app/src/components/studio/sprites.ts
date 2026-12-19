import { STUDIO_PALETTE, WORKER_VARIANTS } from './palette.ts'
import { DIORAMA_ASSETS } from './plans.ts'

export const SHADOW_PAD = { x: 5, t: 2, b: 5 } as const

export interface SharedAssetsState {
  loaded: boolean
  promise: Promise<void> | null
  images: Record<string, HTMLImageElement>
  shadows: Map<string, HTMLCanvasElement>
  variants: HTMLCanvasElement[]
  backChair: HTMLCanvasElement | null
}

export const sharedAssets: SharedAssetsState = {
  loaded: false,
  promise: null,
  images: {},
  shadows: new Map(),
  variants: [],
  backChair: null,
}

function createCanvas(w: number, h: number): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const cv = document.createElement('canvas')
  cv.width = w
  cv.height = h
  return cv
}

function hexRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

export function makeContactShadow(img: HTMLImageElement): HTMLCanvasElement | null {
  const w = img.naturalWidth || img.width
  const h = img.naturalHeight || img.height
  if (!w || !h) return null
  const cv = createCanvas(w, h)
  const c = cv?.getContext('2d', { willReadFrequently: true })
  if (!cv || !c) return null
  c.drawImage(img, 0, 0)
  const rgba = c.getImageData(0, 0, w, h).data
  const botY = new Int16Array(w).fill(-1)
  let lMax = -1e9
  let rMax = -1e9
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = rgba[(y * w + x) * 4 + 3] ?? 0
      if (a === 0) continue
      if (y > (botY[x] ?? -1)) botY[x] = y
      if (y - 0.5 * x > lMax) lMax = y - 0.5 * x
      if (y + 0.5 * x > rMax) rMax = y + 0.5 * x
    }
  }
  const out = createCanvas(w + SHADOW_PAD.x * 2, h + SHADOW_PAD.t + SHADOW_PAD.b)
  const oc = out?.getContext('2d')
  if (!out || !oc) return null
  oc.fillStyle = STUDIO_PALETTE.shadowFill
  for (let x = 0; x < w; x++) {
    const by = botY[x] ?? -1
    if (by >= 0 && by >= Math.min(lMax + 0.5 * x, rMax - 0.5 * x) - 4) {
      oc.fillRect(x + SHADOW_PAD.x - 1, by + SHADOW_PAD.t - 1, 3, 3)
    }
  }
  return out
}

export function makeSilhouette(
  img: CanvasImageSource,
  frame: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
): HTMLCanvasElement | null {
  const cw = frame.w + 2
  const ch = frame.h + 2
  const cv = createCanvas(cw, ch)
  const c = cv?.getContext('2d', { willReadFrequently: true })
  if (!cv || !c) return null
  c.imageSmoothingEnabled = false
  c.drawImage(img, frame.x, frame.y, frame.w, frame.h, 1, 1, frame.w, frame.h)
  const raw = c.getImageData(0, 0, cw, ch).data
  const out = c.createImageData(cw, ch)
  const d = out.data
  const op = (x: number, y: number) => x >= 0 && y >= 0 && x < cw && y < ch && (raw[(y * cw + x) * 4 + 3] ?? 0) >= 128
  const [fr, fg, fb, fa] = STUDIO_PALETTE.silhouetteFill
  const [er, eg, eb, ea] = STUDIO_PALETTE.silhouetteEdge
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const i = (y * cw + x) * 4
      if (op(x, y)) {
        d[i] = fr; d[i + 1] = fg; d[i + 2] = fb; d[i + 3] = fa
      } else if (op(x - 1, y) || op(x + 1, y) || op(x, y - 1) || op(x, y + 1)) {
        d[i] = er; d[i + 1] = eg; d[i + 2] = eb; d[i + 3] = ea
      }
    }
  }
  c.putImageData(out, 0, 0)
  return cv
}

/** 按 naturalWidth×naturalHeight（含 6 列 192×96 全帧）重着色工人衬衫与头发调色板。 */
export function makeWorkerVariant(baseImg: HTMLImageElement, idx: number): HTMLCanvasElement | null {
  const spec = WORKER_VARIANTS[idx % WORKER_VARIANTS.length]!
  const w = baseImg.naturalWidth || baseImg.width
  const h = baseImg.naturalHeight || baseImg.height
  if (!w || !h) return null
  const cv = createCanvas(w, h)
  const c = cv?.getContext('2d', { willReadFrequently: true })
  if (!cv || !c) return null
  c.drawImage(baseImg, 0, 0)
  const data = c.getImageData(0, 0, w, h)
  const d = data.data
  const [sM, sD, sH] = [hexRgb(spec.shirt[0]), hexRgb(spec.shirt[1]), hexRgb(spec.shirt[2])] as const
  const [hM, hD] = [hexRgb(spec.hair[0]), hexRgb(spec.hair[1])] as const
  for (let i = 0; i < d.length; i += 4) {
    if ((d[i + 3] ?? 0) < 128) continue
    const r = d[i] ?? 0, g = d[i + 1] ?? 0, b = d[i + 2] ?? 0
    if (b > r + 14 && b > 80) {
      const lum = (r + g + b) / 3
      const t = lum > 135 ? sH : lum < 92 ? sD : sM
      d[i] = t[0]; d[i + 1] = t[1]; d[i + 2] = t[2]
    } else if (r < 85 && g < 65 && b < 55 && r + g + b > 48) {
      const t = r + g + b < 115 ? hD : hM
      d[i] = t[0]; d[i + 1] = t[1]; d[i + 2] = t[2]
    }
  }
  c.putImageData(data, 0, 0)
  return cv
}

export function makeBackChair(collabImg: HTMLImageElement): HTMLCanvasElement | null {
  const cv = createCanvas(36, 52)
  const c = cv?.getContext('2d', { willReadFrequently: true })
  if (!cv || !c) return null
  c.drawImage(collabImg, 12, 44, 36, 52, 0, 0, 36, 52)
  const data = c.getImageData(0, 0, 36, 52)
  const d = data.data
  for (let py = 0; py < 22; py++) {
    for (let px = 0; px < 36; px++) {
      const i = (py * 36 + px) * 4
      const r = d[i] ?? 0, b = d[i + 2] ?? 0
      if ((py < 20 && px > 10 + py * 1.9) || (r > 105 && r - b > 25)) {
        d[i + 3] = 0
      }
    }
  }
  c.putImageData(data, 0, 0)
  return cv
}

export function loadSharedAssets(): Promise<void> {
  if (sharedAssets.promise) return sharedAssets.promise
  if (typeof Image === 'undefined') {
    sharedAssets.loaded = true
    sharedAssets.promise = Promise.resolve()
    return sharedAssets.promise
  }
  sharedAssets.promise = Promise.all(
    Object.entries(DIORAMA_ASSETS).map(([id, meta]) =>
      new Promise<void>((resolve) => {
        const img = new Image()
        img.onload = () => {
          sharedAssets.images[id] = img
          if (meta.h >= 36 && !/^(char_|rug_|window|wall_|whiteboard|idea_|clock)/.test(id)) {
            const sh = makeContactShadow(img)
            if (sh) sharedAssets.shadows.set(id, sh)
          }
          resolve()
        }
        img.onerror = () => resolve()
        img.src = meta.url
      }),
    ),
  ).then(() => {
    const workerImg = sharedAssets.images.char_worker
    if (workerImg) {
      sharedAssets.variants = WORKER_VARIANTS
        .map((_, i) => makeWorkerVariant(workerImg, i))
        .filter((v): v is HTMLCanvasElement => Boolean(v))
    }
    const collabImg = sharedAssets.images.collab_table
    if (collabImg) {
      sharedAssets.backChair = makeBackChair(collabImg)
    }
    sharedAssets.loaded = true
  })
  return sharedAssets.promise
}
