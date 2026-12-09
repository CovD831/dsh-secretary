/** 零构建 Canvas2D 微缩像素工作室引擎：复用 38 色归档 PNG 素材，完整还原 6 层等距管线。 */
import { DIORAMA_ASSETS, buildCompactPlan, buildExpandedPlan } from './diorama-plans.js'

const TILE_W = 32
const TILE_H = 16
const SHADOW_PAD = { x: 5, t: 2, b: 5 }
export const DIORAMA_FRAME_INTERVAL_MS = 80

export function hasActiveDioramaMotion(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return false
  if (snapshot.secretary && snapshot.secretary !== 'idle') return true
  if (snapshot.dreamer) return true
  const workers = Array.isArray(snapshot.workers) ? snapshot.workers : []
  return workers.some(w => Boolean(w?.status && w.status !== 'idle' && w.status !== 'done'))
}

function snapshotSignature(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return ''
  const workers = Array.isArray(snapshot.workers)
    ? snapshot.workers.map(w => `${w.id ?? ''}:${w.status ?? ''}:${w.tag ?? ''}:${w.subtitle ?? ''}`).join('|')
    : ''
  return `${snapshot.secretary ?? 'idle'}|${snapshot.dreamer ? 1 : 0}|${workers}`
}

const WORKER_VARIANTS = [
  { shirt: ['#4D7EA8', '#3B6387', '#6E9BC2'], hair: ['#3A281E', '#251812'] },
  { shirt: ['#3E7C6B', '#2C5E50', '#5FA08D'], hair: ['#5C3D28', '#3D2618'] },
  { shirt: ['#B86B43', '#8E4E2E', '#D58C63'], hair: ['#4E4A47', '#322F2C'] },
]

const hexRgb = (hex) => {
  const n = Number.parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function makeContactShadow(img) {
  const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height
  if (!w || !h) return null
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h
  const c = cv.getContext('2d', { willReadFrequently: true }); c.drawImage(img, 0, 0)
  const rgba = c.getImageData(0, 0, w, h).data
  const botY = new Int16Array(w).fill(-1)
  let lMax = -1e9, rMax = -1e9
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (rgba[(y * w + x) * 4 + 3] === 0) continue
    if (y > botY[x]) botY[x] = y
    if (y - 0.5 * x > lMax) lMax = y - 0.5 * x
    if (y + 0.5 * x > rMax) rMax = y + 0.5 * x
  }
  const out = document.createElement('canvas')
  out.width = w + SHADOW_PAD.x * 2; out.height = h + SHADOW_PAD.t + SHADOW_PAD.b
  const oc = out.getContext('2d'); oc.fillStyle = 'rgba(26, 20, 18, 0.34)'
  for (let x = 0; x < w; x++) {
    const by = botY[x]
    if (by >= 0 && by >= Math.min(lMax + 0.5 * x, rMax - 0.5 * x) - 4) oc.fillRect(x + SHADOW_PAD.x - 1, by + SHADOW_PAD.t - 1, 3, 3)
  }
  return out
}

function makeSilhouette(img, frame) {
  const w = frame.w, h = frame.h, cw = w + 2, ch = h + 2
  const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch
  const c = cv.getContext('2d', { willReadFrequently: true })
  c.imageSmoothingEnabled = false; c.drawImage(img, frame.x, frame.y, w, h, 1, 1, w, h)
  const raw = c.getImageData(0, 0, cw, ch).data, out = c.createImageData(cw, ch), d = out.data
  const op = (x, y) => x >= 0 && y >= 0 && x < cw && y < ch && raw[(y * cw + x) * 4 + 3] >= 128
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const i = (y * cw + x) * 4
    if (op(x, y)) { d[i] = 255; d[i + 1] = 244; d[i + 2] = 214; d[i + 3] = 36 }
    else if (op(x - 1, y) || op(x + 1, y) || op(x, y - 1) || op(x, y + 1)) { d[i] = 242; d[i + 1] = 169; d[i + 2] = 59; d[i + 3] = 255 }
  }
  c.putImageData(out, 0, 0); return cv
}

function makeWorkerVariant(baseImg, idx) {
  const spec = WORKER_VARIANTS[idx % WORKER_VARIANTS.length]
  const w = baseImg.naturalWidth, h = baseImg.naturalHeight
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h
  const c = cv.getContext('2d', { willReadFrequently: true }); c.drawImage(baseImg, 0, 0)
  const data = c.getImageData(0, 0, w, h), d = data.data
  const [sM, sD, sH] = spec.shirt.map(hexRgb), [hM, hD] = spec.hair.map(hexRgb)
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 128) continue
    const r = d[i], g = d[i + 1], b = d[i + 2]
    if (b > r + 14 && b > 80) {
      const t = (r + g + b) / 3 > 135 ? sH : (r + g + b) / 3 < 92 ? sD : sM
      d[i] = t[0]; d[i + 1] = t[1]; d[i + 2] = t[2]
    } else if (r < 85 && g < 65 && b < 55 && (r + g + b) > 48) {
      const t = (r + g + b) < 115 ? hD : hM
      d[i] = t[0]; d[i + 1] = t[1]; d[i + 2] = t[2]
    }
  }
  c.putImageData(data, 0, 0); return cv
}

function makeBackChair(collabImg) {
  const cv = document.createElement('canvas'); cv.width = 36; cv.height = 52
  const c = cv.getContext('2d', { willReadFrequently: true }); c.drawImage(collabImg, 12, 44, 36, 52, 0, 0, 36, 52)
  const data = c.getImageData(0, 0, 36, 52), d = data.data
  for (let py = 0; py < 22; py++) for (let px = 0; px < 36; px++) {
    const i = (py * 36 + px) * 4
    if ((py < 20 && px > 10 + py * 1.9) || (d[i] > 105 && d[i] - d[i + 2] > 25)) d[i + 3] = 0
  }
  c.putImageData(data, 0, 0); return cv
}

function drawWallSeg(ctx, seg, toScreen, z) {
  const p1 = toScreen(seg.from.u, seg.from.v), p2 = toScreen(seg.to.u, seg.to.v)
  const h1 = seg.startH * z, h2 = seg.endH * z, isCut = seg.tier === 'cutaway', t = 0.24
  const capH = isCut ? 4 * z : Math.min(5 * z, h1 * 0.25)
  const baseH = Math.min(isCut ? 7 * z : 11 * z, Math.max(0, Math.min(h1, h2) - capH))
  const off = seg.from.v === seg.to.v ? { du: 0, dv: -t } : { du: -t, dv: 0 }
  const q1 = toScreen(seg.from.u + off.du, seg.from.v + off.dv), q2 = toScreen(seg.to.u + off.du, seg.to.v + off.dv)
  const plaster = isCut ? (seg.shade === 'shaded' ? '#7a6150' : '#8a6f5b') : (seg.shade === 'shaded' ? '#bfa48c' : '#d9c4a8')
  const baseCol = isCut ? '#3a2e28' : seg.tier === 'back' ? '#4a3428' : '#6b4a32'
  const poly = (pts, fill) => {
    ctx.beginPath(); ctx.moveTo(pts[0], pts[1])
    for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1])
    ctx.closePath(); ctx.fillStyle = fill; ctx.fill()
  }
  poly([q1.x, q1.y - h1, q2.x, q2.y - h2, p2.x, p2.y - h2, p1.x, p1.y - h1], '#5a463a')
  poly([p1.x, p1.y - h1, p2.x, p2.y - h2, p2.x, p2.y - h2 + capH, p1.x, p1.y - h1 + capH], '#4a3428')
  poly([p1.x, p1.y - h1 + capH, p2.x, p2.y - h2 + capH, p2.x, p2.y - baseH, p1.x, p1.y - baseH], plaster)
  poly([p1.x, p1.y - baseH, p2.x, p2.y - baseH, p2.x, p2.y, p1.x, p1.y], baseCol)
  ctx.lineWidth = Math.max(1, z); ctx.strokeStyle = '#1a1412'
  ctx.beginPath(); ctx.moveTo(q1.x, q1.y - h1); ctx.lineTo(q2.x, q2.y - h2); ctx.lineTo(p2.x, p2.y - h2); ctx.lineTo(p1.x, p1.y - h1); ctx.closePath(); ctx.stroke()
}

function drawBubble(ctx, cx, topY, kind, elapsedMs, z) {
  const bob = kind !== 'done' && Math.floor(elapsedMs / 360) % 2 === 1 ? -z : 0
  const bx = Math.round(cx - 10 * z), by = Math.round(topY + bob), bw = 20 * z, bh = 13 * z
  ctx.fillStyle = '#1a1412'; ctx.fillRect(bx - z, by - z, bw + 2 * z, bh + 2 * z)
  ctx.fillRect(Math.round(cx - 2 * z), by + bh + z, 4 * z, 2 * z)
  if (kind === 'needsDecision') {
    ctx.fillStyle = `rgba(245, 179, 53, ${0.78 + 0.22 * Math.sin(elapsedMs * 0.008)})`
    ctx.fillRect(bx, by, bw, bh); ctx.fillStyle = '#1a1412'
    ctx.fillRect(Math.round(cx - z), by + 2 * z, 2 * z, 5 * z); ctx.fillRect(Math.round(cx - z), by + 9 * z, 2 * z, 2 * z)
    return
  }
  if (kind === 'reviewing') {
    ctx.fillStyle = '#dff2f0'; ctx.fillRect(bx, by, bw, bh); ctx.fillStyle = '#2e6653'
    ctx.fillRect(bx + 4 * z, by + 3 * z, 5 * z, 5 * z); ctx.fillStyle = '#dff2f0'; ctx.fillRect(bx + 5 * z, by + 4 * z, 3 * z, 3 * z)
    ctx.fillStyle = '#2e6653'; ctx.fillRect(bx + 9 * z, by + 8 * z, 3 * z, 2 * z); ctx.fillRect(bx + 13 * z, by + 4 * z, 3 * z, 2 * z); ctx.fillRect(bx + 13 * z, by + 7 * z, 3 * z, 2 * z)
    return
  }
  if (kind === 'done') {
    ctx.fillStyle = '#e3f5ea'; ctx.fillRect(bx, by, bw, bh); ctx.fillStyle = '#2e6653'
    ctx.fillRect(bx + 5 * z, by + 6 * z, 2 * z, 3 * z); ctx.fillRect(bx + 7 * z, by + 8 * z, 2 * z, 2 * z)
    ctx.fillRect(bx + 9 * z, by + 6 * z, 2 * z, 2 * z); ctx.fillRect(bx + 11 * z, by + 4 * z, 2 * z, 2 * z); ctx.fillRect(bx + 13 * z, by + 2 * z, 2 * z, 2 * z)
    return
  }
  ctx.fillStyle = '#efe5d6'; ctx.fillRect(bx, by, bw, bh)
  const dot = Math.floor(elapsedMs / 260) % 3
  for (let i = 0; i < 3; i++) { ctx.fillStyle = i === dot ? '#2e6653' : '#6b5648'; ctx.fillRect(bx + (4 + i * 5) * z, by + 5 * z, 2 * z, 3 * z) }
}

const sharedAssets = { loaded: false, promise: null, images: {}, shadows: new Map(), variants: [], backChair: null }

function loadSharedAssets() {
  if (sharedAssets.promise) return sharedAssets.promise
  sharedAssets.promise = Promise.all(Object.entries(DIORAMA_ASSETS).map(([id, meta]) => new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      sharedAssets.images[id] = img
      if (meta.h >= 36 && !/^(char_|rug_|window|wall_|whiteboard|idea_|clock)/.test(id)) {
        const sh = makeContactShadow(img); if (sh) sharedAssets.shadows.set(id, sh)
      }
      resolve()
    }
    img.onerror = () => resolve()
    img.src = meta.url
  }))).then(() => {
    if (sharedAssets.images.char_worker) sharedAssets.variants = WORKER_VARIANTS.map((_, i) => makeWorkerVariant(sharedAssets.images.char_worker, i))
    if (sharedAssets.images.collab_table) sharedAssets.backChair = makeBackChair(sharedAssets.images.collab_table)
    sharedAssets.loaded = true
  })
  return sharedAssets.promise
}

export class StudioDioramaEngine {
  constructor(canvas, opts = {}) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
    this.mode = opts.mode || 'compact'
    this.zoom = opts.zoom || 1
    this.onPick = opts.onPick || (() => {})
    this.onHoverChange = opts.onHoverChange || (() => {})
    this.plan = this.mode === 'expanded' ? buildExpandedPlan() : buildCompactPlan()
    this.outlines = new Map()
    this.hoveredId = null
    this.hitBoxes = []
    this.snapshot = { secretary: 'idle', dreamer: false, workers: [] }
    this._lastSnapKey = snapshotSignature(this.snapshot)
    this._doc = opts.doc !== undefined ? opts.doc : (typeof document !== 'undefined' ? document : null)
    this._win = opts.win !== undefined ? opts.win : (typeof window !== 'undefined' ? window : null)
    this._raf = opts.raf || ((cb) => requestAnimationFrame(cb))
    this._cancelRaf = opts.cancelRaf || ((id) => cancelAnimationFrame(id))
    this._now = opts.now || (() => performance.now())
    this.frameIntervalMs = opts.frameIntervalMs ?? DIORAMA_FRAME_INTERVAL_MS
    this.startAt = this._now()
    this.lastDrawAt = null
    this.rafId = 0
    this.paused = false
    this._hasRendered = false
    this._assetsReady = Boolean(opts.assetsReady) || sharedAssets.loaded
    this._resizeObserver = null
    this._staticCanvas = null
    this._staticKey = ''
    this.staticRedrawCount = 0
    this._createCanvas = opts.createCanvas || (() => this._doc?.createElement?.('canvas') ?? null)

    this._onVisibilityChange = () => {
      if (this._isHidden()) {
        this._stopLoop()
        return
      }
      if (this.paused || !this._isReady()) return
      if (this._isAnimating()) {
        this.lastDrawAt = null
        this._ensureLoop()
      } else {
        this._renderOnce()
      }
    }
    this._onResize = () => {
      if (this.paused || this._isHidden() || !this._isReady()) return
      this._renderOnce()
    }

    this._bindPointer()
    this._bindLifecycle()
    if (this._assetsReady) {
      this._syncAnimation(true)
    } else if (opts.autoLoadAssets !== false) {
      void loadSharedAssets().then(() => {
        this._assetsReady = true
        this._syncAnimation(true)
      })
    }
  }

  _isReady() { return this._assetsReady || sharedAssets.loaded }
  _isHidden() { return Boolean(this._doc?.hidden) }
  _isAnimating() { return hasActiveDioramaMotion(this.snapshot) }

  _stopLoop() {
    if (this.rafId) {
      this._cancelRaf(this.rafId)
      this.rafId = 0
    }
  }

  _renderOnce() {
    if (this.paused || this._isHidden() || !this._isReady()) return
    if (this.canvas.clientWidth > 0 && this.canvas.clientHeight > 0) {
      const now = this._now()
      this.lastDrawAt = now
      this.render(now - this.startAt)
      this._hasRendered = true
    }
  }

  _ensureLoop() {
    if (this.rafId || this.paused || this._isHidden() || !this._isReady() || !this._isAnimating()) return
    this.rafId = this._raf((ts) => this._tick(ts))
  }

  _syncAnimation(forceRender = false) {
    if (this.paused || this._isHidden() || !this._isReady()) {
      this._stopLoop()
      return
    }
    if (this._isAnimating()) {
      if (forceRender || !this._hasRendered) this._renderOnce()
      this._ensureLoop()
      return
    }
    this._stopLoop()
    if (forceRender || !this._hasRendered) this._renderOnce()
  }

  _bindLifecycle() {
    if (this._doc && typeof this._doc.addEventListener === 'function') {
      this._doc.addEventListener('visibilitychange', this._onVisibilityChange)
    }
    if (typeof ResizeObserver === 'function' && this.canvas && typeof this.canvas === 'object') {
      try {
        this._resizeObserver = new ResizeObserver(this._onResize)
        this._resizeObserver.observe(this.canvas)
      } catch {
        this._resizeObserver = null
      }
    } else if (this._win && typeof this._win.addEventListener === 'function') {
      this._win.addEventListener('resize', this._onResize)
    }
  }

  destroy() {
    this.paused = true
    this._stopLoop()
    this._staticCanvas = null
    this._staticKey = ''
    if (this._doc && typeof this._doc.removeEventListener === 'function') {
      this._doc.removeEventListener('visibilitychange', this._onVisibilityChange)
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect()
      this._resizeObserver = null
    } else if (this._win && typeof this._win.removeEventListener === 'function') {
      this._win.removeEventListener('resize', this._onResize)
    }
  }

  setZoom(z) {
    if (this.zoom === z) return
    this.zoom = z
    this._renderOnce()
  }

  setSnapshot(snap) {
    const nextKey = snapshotSignature(snap)
    const changed = nextKey !== this._lastSnapKey
    this.snapshot = snap
    this._lastSnapKey = nextKey
    this._syncAnimation(changed)
  }

  setPaused(flag) {
    this.paused = Boolean(flag)
    if (this.paused) {
      this._stopLoop()
      return
    }
    this._syncAnimation(true)
  }

  _hitAt(e) {
    const rect = this.canvas.getBoundingClientRect(), mx = e.clientX - rect.left, my = e.clientY - rect.top
    for (let i = this.hitBoxes.length - 1; i >= 0; i--) {
      const b = this.hitBoxes[i]
      if (mx >= b.x && mx <= b.x + b.w && my >= b.y && my <= b.y + b.h) return b
    }
    return null
  }

  _bindPointer() {
    this.canvas.addEventListener('mousemove', (e) => {
      const hit = this._hitAt(e), next = hit?.id ?? null
      this.canvas.classList.toggle('is-pointer', Boolean(hit))
      if (next !== this.hoveredId) {
        this.hoveredId = next
        this.onHoverChange(hit)
        if (!this._isAnimating()) this._renderOnce()
      }
    })
    this.canvas.addEventListener('mouseleave', () => {
      this.canvas.classList.remove('is-pointer')
      if (this.hoveredId !== null) {
        this.hoveredId = null
        this.onHoverChange(null)
        if (!this._isAnimating()) this._renderOnce()
      }
    })
    this.canvas.addEventListener('click', (e) => { const hit = this._hitAt(e); if (hit) this.onPick(hit) })
  }

  _tick(ts) {
    this.rafId = 0
    if (this.paused || this._isHidden() || !this._isReady() || !this._isAnimating()) return
    const now = typeof ts === 'number' ? ts : this._now()
    if (this.lastDrawAt === null || now - this.lastDrawAt >= this.frameIntervalMs) {
      this.lastDrawAt = now
      if (this.canvas.clientWidth > 0 && this.canvas.clientHeight > 0) {
        this.render(now - this.startAt)
        this._hasRendered = true
      }
    }
    this.rafId = this._raf((nextTs) => this._tick(nextTs))
  }

  _buildActors() {
    const { entities } = this.plan, snap = this.snapshot, actors = []
    const secDesk = entities.find(e => e.id === 'sec-desk')
    if (secDesk) actors.push({
      id: 'secretary', role: 'secretary', u: secDesk.u - 0.52, v: secDesk.v + 1.0, facing: 'SE',
      suite: secDesk, cropH: 48, sitSink: 2, zDelta: -3, status: snap.secretary,
      title: '私人工程秘书', subtitle: snap.secretary === 'working' ? '正在整理回复或简报' : '随时待命 · 物理零执行', actionType: 'focus-chat',
    })
    const devDesk = entities.find(e => e.id === 'dev-cluster'), collab = entities.find(e => e.id === 'review-table')
    const w = snap.workers ?? []
    const seats = [
      devDesk ? { suite: devDesk, u: devDesk.u + 0.67, v: devDesk.v - 1.87, facing: 'SW', cropH: 48, sitSink: -2, zDelta: -3 } : null,
      collab ? { suite: collab, u: collab.u - 1.45, v: collab.v - 0.10, facing: 'SE', cropH: 29, sitSink: 0, zDelta: 1 } : null,
      collab ? { suite: collab, u: collab.u + 0.35, v: collab.v - 1.90, facing: 'SW', cropH: 29, sitSink: 0, zDelta: 1 } : null,
    ]
    for (let i = 0; i < w.length && i < seats.length; i++) {
      if (seats[i]) actors.push({ ...w[i], ...seats[i], role: 'worker', variantIdx: i })
    }
    return actors
  }

  _drawStaticLayer(sctx, cssW, cssH, toScreen, imgs) {
    const plan = this.plan, z = this.zoom
    const drawImg = (img, x, y, w, h, mirror = false) => {
      if (!img) return
      if (!mirror) { sctx.drawImage(img, Math.round(x), Math.round(y), Math.round(w), Math.round(h)); return }
      sctx.save(); sctx.translate(Math.round(x + w), Math.round(y)); sctx.scale(-1, 1); sctx.drawImage(img, 0, 0, Math.round(w), Math.round(h)); sctx.restore()
    }

    sctx.fillStyle = '#201a18'; sctx.fillRect(0, 0, cssW, cssH)
    const grad = sctx.createRadialGradient(cssW * 0.5, cssH * 0.5, 20, cssW * 0.5, cssH * 0.5, Math.max(cssW, cssH) * 0.62)
    grad.addColorStop(0, 'rgba(54, 43, 36, 0.85)'); grad.addColorStop(1, 'rgba(32, 26, 24, 0)')
    sctx.fillStyle = grad; sctx.fillRect(0, 0, cssW, cssH)

    for (const s of plan.stone) { const p = toScreen(s.u + 0.5, s.v + 0.5); drawImg(imgs.stone_tile, p.x - 16 * z, p.y - 8 * z, 32 * z, 16 * z) }
    for (const t of plan.tiles) { const p = toScreen(t.u + 0.5, t.v + 0.5); drawImg(imgs[t.id], p.x - 16 * z, p.y - 8 * z, 32 * z, 16 * z) }
    if (imgs.welcome_mat) { const p = toScreen(plan.entrance.u, plan.entrance.v + 0.5); drawImg(imgs.welcome_mat, p.x - 24 * z, p.y - 12 * z, 48 * z, 24 * z) }
    for (const r of plan.rugs) {
      const rw = Math.round(((r.w + r.h) / 2) * 32 * z), rh = Math.round(rw / 2), p = toScreen(r.u + r.w / 2, r.v + r.h / 2)
      drawImg(imgs[r.id], p.x - rw / 2, p.y - rh / 2, rw, rh)
    }

    sctx.save(); sctx.globalCompositeOperation = 'multiply'
    const isoQuad = (u0, v0, u1, v1, a) => {
      const p0 = toScreen(u0, v0), p1 = toScreen(u1, v0), p2 = toScreen(u1, v1), p3 = toScreen(u0, v1)
      sctx.beginPath(); sctx.moveTo(p0.x, p0.y); sctx.lineTo(p1.x, p1.y); sctx.lineTo(p2.x, p2.y); sctx.lineTo(p3.x, p3.y); sctx.closePath()
      sctx.fillStyle = `rgba(26, 20, 18, ${a})`; sctx.fill()
    }
    for (const seg of plan.walls) {
      if (seg.tier === 'back' && seg.from.v === seg.to.v) isoQuad(seg.from.u, seg.from.v, seg.to.u, seg.from.v + 0.42, 0.28)
      else if ((seg.tier === 'back' || seg.tier === 'partition') && seg.from.u === seg.to.u) isoQuad(seg.from.u, seg.from.v, seg.from.u + 0.36, seg.to.v, 0.24)
    }
    for (const e of plan.entities) {
      const meta = DIORAMA_ASSETS[e.assetId], sh = sharedAssets.shadows.get(e.assetId); if (!meta || !sh) continue
      const p = toScreen(e.u + e.size[0] / 2, e.v + e.size[1] / 2)
      drawImg(sh, p.x - (meta.ax + SHADOW_PAD.x) * z, p.y - (meta.ay + SHADOW_PAD.t) * z, (meta.w + SHADOW_PAD.x * 2) * z, (meta.h + SHADOW_PAD.t + SHADOW_PAD.b) * z)
    }
    sctx.restore()

    for (const seg of plan.walls) if (seg.tier === 'back') drawWallSeg(sctx, seg, toScreen, z)
    for (const m of plan.wallMounts) {
      const meta = DIORAMA_ASSETS[m.assetId], img = imgs[m.assetId]; if (!meta || !img) continue
      const p = m.wall === 'back' ? toScreen(m.at, m.bv) : toScreen(m.bu, m.at)
      const sc = m.assetId === 'clock_wall' ? 0.85 : 0.7, w = Math.round(meta.w * sc * z), h = Math.round(meta.h * sc * z)
      drawImg(img, p.x - w / 2, p.y - h - m.h * z, w, h, m.wall === 'back')
    }
  }

  _ensureStaticLayer(staticKey, cssW, cssH, dpr, needW, needH, toScreen, imgs) {
    if (this._staticCanvas && this._staticKey === staticKey) return true
    if (!this._staticCanvas) this._staticCanvas = this._createCanvas()
    const sc = this._staticCanvas
    const sctx = sc?.getContext?.('2d')
    if (!sc || !sctx || typeof sctx.fillRect !== 'function') return false
    sc.width = needW
    sc.height = needH
    sctx.setTransform?.(dpr, 0, 0, dpr, 0, 0)
    sctx.imageSmoothingEnabled = false
    this._drawStaticLayer(sctx, cssW, cssH, toScreen, imgs)
    this._staticKey = staticKey
    this.staticRedrawCount += 1
    return true
  }

  render(elapsedMs) {
    if (!this._isReady()) return
    const dpr = Math.min(2, (this._win?.devicePixelRatio ?? (typeof window !== 'undefined' ? window.devicePixelRatio : 1)) || 1)
    const cssW = this.canvas.clientWidth, cssH = this.canvas.clientHeight
    const needW = Math.round(cssW * dpr), needH = Math.round(cssH * dpr)
    if (this.canvas.width !== needW || this.canvas.height !== needH) { this.canvas.width = needW; this.canvas.height = needH }

    const ctx = this.ctx, plan = this.plan, z = this.zoom, imgs = sharedAssets.images
    const ox = Math.round(cssW * 0.5 - (plan.cols * 0.5 - plan.rows * 0.5) * (TILE_W * z) / 2)
    const oy = Math.round(cssH * 0.56 - (plan.cols * 0.5 + plan.rows * 0.5) * (TILE_H * z) / 2)
    const toScreen = (u, v) => ({ x: ox + (u - v) * ((TILE_W * z) / 2), y: oy + (u + v) * ((TILE_H * z) / 2) })
    const drawImg = (img, x, y, w, h, mirror = false) => {
      if (!img) return
      if (!mirror) { ctx.drawImage(img, Math.round(x), Math.round(y), Math.round(w), Math.round(h)); return }
      ctx.save(); ctx.translate(Math.round(x + w), Math.round(y)); ctx.scale(-1, 1); ctx.drawImage(img, 0, 0, Math.round(w), Math.round(h)); ctx.restore()
    }

    const theme = this._doc?.documentElement?.dataset?.theme || ''
    const staticKey = `${this.mode}|${needW}|${needH}|${dpr}|${z}|${theme}|${sharedAssets.loaded ? 1 : 0}`
    if (this._ensureStaticLayer(staticKey, cssW, cssH, dpr, needW, needH, toScreen, imgs)) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(this._staticCanvas, 0, 0)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    } else {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.imageSmoothingEnabled = false
      this._drawStaticLayer(ctx, cssW, cssH, toScreen, imgs)
    }

    const drawList = []; this.hitBoxes = []
    for (const seg of plan.walls) {
      if (seg.tier === 'back') continue
      const steps = Math.max(1, Math.round(Math.max(Math.abs(seg.to.u - seg.from.u), Math.abs(seg.to.v - seg.from.v))))
      for (let i = 0; i < steps; i++) {
        const t0 = i / steps, t1 = (i + 1) / steps
        const sub = { ...seg, from: { u: seg.from.u + (seg.to.u - seg.from.u) * t0, v: seg.from.v + (seg.to.v - seg.from.v) * t0 }, to: { u: seg.from.u + (seg.to.u - seg.from.u) * t1, v: seg.from.v + (seg.to.v - seg.from.v) * t1 } }
        drawList.push({ zIndex: Math.round((toScreen(sub.from.u, sub.from.v).y + toScreen(sub.to.u, sub.to.v).y) / 2), draw: () => drawWallSeg(ctx, sub, toScreen, z) })
      }
      if (seg.hasWindow && imgs.facade_window) {
        const wu = (seg.from.u + seg.to.u) / 2, wp = toScreen(wu, seg.from.v)
        drawList.push({ zIndex: Math.round(toScreen(wu + 1, seg.from.v).y) + 4, draw: () => drawImg(imgs.facade_window, wp.x - 21 * z, wp.y - 31 * z, 42 * z, 26 * z, true) })
      }
    }

    for (const e of plan.entities) {
      const meta = DIORAMA_ASSETS[e.assetId], img = imgs[e.assetId]; if (!meta || !img) continue
      const p = toScreen(e.u + e.size[0] / 2, e.v + e.size[1] / 2)
      const footY = Math.round(toScreen(e.u + e.size[0], e.v + e.size[1]).y) - (e.exterior ? 0 : 3 * z)
      const bx = Math.round(p.x - meta.ax * z), by = Math.round(p.y - meta.ay * z)
      drawList.push({
        zIndex: footY,
        draw: () => {
          drawImg(img, bx, by, meta.w * z, meta.h * z)
          if (e.kind === 'memory' && this.snapshot.dreamer) {
            ctx.fillStyle = `rgba(242, 189, 86, ${0.22 + 0.14 * Math.sin(elapsedMs * 0.005)})`
            ctx.fillRect(bx + 14 * z, by + 12 * z, 34 * z, 26 * z)
          }
        },
      })
      if (e.kind === 'memory') this.hitBoxes.push({ id: e.id, x: bx + 8 * z, y: by + 6 * z, w: 48 * z, h: 42 * z, title: 'M1–M6 长期记忆库', subtitle: '点击打开记忆治理', actionType: 'open-memory' })
      if (imgs.office_chair && (e.suiteKind === 'reception' || e.suiteKind === 'workstation' || e.suiteKind === 'study')) {
        const [cu, cv, mir] = e.assetId === 'desk_cluster' ? [e.u + 0.72, e.v - 2.22, true] : e.assetId === 'exec_desk' ? [e.u + 1.14, e.v - 1.32, true] : [e.u - 0.88, e.v + 1.05, false]
        const cp = toScreen(cu + 0.5, cv + 0.5)
        drawList.push({ zIndex: footY - 6, draw: () => drawImg(imgs.office_chair, cp.x - 16 * z, cp.y - 44 * z, 32 * z, 48 * z, mir) })
      }
      if (e.suiteKind === 'collab' && imgs.office_chair) {
        const cp1 = toScreen(e.u + 0.85, e.v - 1.40)
        drawList.push({ zIndex: footY - 6, draw: () => drawImg(imgs.office_chair, cp1.x - 16 * z, cp1.y - 44 * z, 32 * z, 48 * z, true) })
        if (sharedAssets.backChair) {
          const cp2 = toScreen(e.u - 0.85, e.v + 0.45)
          drawList.push({ zIndex: footY - 2, draw: () => drawImg(sharedAssets.backChair, cp2.x - 18 * z, cp2.y - 48 * z, 36 * z, 52 * z) })
        }
      }
    }

    const actors = this._buildActors()
    for (const a of actors) {
      const sheet = a.role === 'secretary' ? imgs.char_secretary : (sharedAssets.variants[a.variantIdx] ?? imgs.char_worker)
      if (!sheet) continue
      const row = a.facing === 'SW' ? 1 : 0, active = Boolean(a.status && a.status !== 'idle' && a.status !== 'done')
      const col = active ? (Math.floor(elapsedMs / 460 + (a.variantIdx ?? 0)) % 2 === 0 ? 3 : 0) : 3
      const bob = active && Math.floor(elapsedMs / 520 + (a.variantIdx ?? 0)) % 2 === 1 ? z : 0
      const p = toScreen(a.u + 0.5, a.v + 0.5), dx = Math.round(p.x - 16 * z), dy = Math.round(p.y - 44 * z + a.sitSink * z) + bob
      const footY = Math.round(toScreen(a.suite.u + a.suite.size[0], a.suite.v + a.suite.size[1]).y) - Math.round(3 * z) + a.zDelta
      const frame = { x: col * 32, y: row * 48, w: 32, h: a.cropH }, key = `${a.id}:${col}:${row}:${a.cropH}`
      drawList.push({
        zIndex: footY,
        draw: () => {
          ctx.drawImage(sheet, frame.x, frame.y, frame.w, frame.h, dx, dy, 32 * z, a.cropH * z)
          if (this.hoveredId === a.id) {
            let ol = this.outlines.get(key)
            if (!ol) { ol = makeSilhouette(sheet, frame); this.outlines.set(key, ol) }
            ctx.drawImage(ol, dx - z, dy - z, (32 + 2) * z, (a.cropH + 2) * z)
          }
        },
      })
      this.hitBoxes.push({ id: a.id, x: dx - 4 * z, y: dy - 16 * z, w: 40 * z, h: (a.cropH + 20) * z, title: a.title, subtitle: a.subtitle, actionType: a.actionType, taskId: a.taskId })
    }

    drawList.sort((a, b) => a.zIndex - b.zIndex)
    for (const item of drawList) item.draw()

    ctx.save(); ctx.globalCompositeOperation = 'screen'
    for (let i = 0; i < plan.lights.length; i++) {
      const ls = plan.lights[i], p = toScreen(ls.u, ls.v), pulse = ls.kind === 'window' ? 1 : 1 + 0.07 * Math.sin(elapsedMs * 0.0025 + i * 1.4)
      const rx = ls.r * 16 * z * pulse, ry = ls.r * 9 * z * pulse, lg = ctx.createRadialGradient(p.x, p.y, 1, p.x, p.y, rx)
      lg.addColorStop(0, ls.kind === 'window' ? 'rgba(255, 240, 204, 0.22)' : 'rgba(242, 169, 59, 0.30)')
      lg.addColorStop(1, 'rgba(242, 169, 59, 0)')
      ctx.fillStyle = lg; ctx.beginPath(); ctx.ellipse(p.x, p.y, rx, ry, 0, 0, Math.PI * 2); ctx.fill()
    }
    ctx.restore()

    for (const a of actors) {
      if (!a.status || a.status === 'idle') continue
      const p = toScreen(a.u + 0.5, a.v + 0.5)
      drawBubble(ctx, p.x, p.y - 56 * z + a.sitSink * z, a.status, elapsedMs, z)
      if (a.tag) {
        ctx.font = `600 ${z >= 2 ? 11 : 9}px "SF Mono", ui-monospace, Menlo, monospace`
        const tw = Math.ceil(ctx.measureText(a.tag).width), pw = tw + 8, ph = z >= 2 ? 16 : 13
        const tx = Math.round(p.x - pw / 2), ty = Math.round(p.y + (z >= 2 ? 6 : 2))
        ctx.fillStyle = 'rgba(26, 20, 18, 0.88)'; ctx.fillRect(tx, ty, pw, ph)
        ctx.strokeStyle = a.status === 'needsDecision' ? '#f2a93b' : '#7c604c'; ctx.lineWidth = 1; ctx.strokeRect(tx + 0.5, ty + 0.5, pw - 1, ph - 1)
        ctx.fillStyle = a.status === 'needsDecision' ? '#f7ca73' : '#e8dccb'; ctx.textBaseline = 'middle'; ctx.fillText(a.tag, tx + 4, ty + ph / 2 + 0.5)
      }
    }
  }
}
