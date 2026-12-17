import { buildCompactPlan, buildExpandedPlan, type DioramaBackdrop, type HitBox, type RoomPlan, type StudioSnapshot } from './plans.ts'
import { drawDynamicScene, drawStaticLayer, TILE_H, TILE_W } from './scene.ts'
import { loadSharedAssets, sharedAssets } from './sprites.ts'

export const DIORAMA_FRAME_INTERVAL_MS = 80

export function hasActiveDioramaMotion(snapshot: StudioSnapshot | null | undefined): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false
  if (snapshot.secretary && snapshot.secretary !== 'idle') return true
  if (snapshot.dreamer) return true
  const workers = Array.isArray(snapshot.workers) ? snapshot.workers : []
  return workers.some(w => Boolean(w?.status && w.status !== 'idle' && w.status !== 'done'))
}

function snapshotSignature(snapshot: StudioSnapshot): string {
  const workers = Array.isArray(snapshot.workers)
    ? snapshot.workers.map(w => `${w.id ?? ''}:${w.status ?? ''}:${w.tag ?? ''}:${w.subtitle ?? ''}`).join('|')
    : ''
  return `${snapshot.secretary ?? 'idle'}|${snapshot.dreamer ? 1 : 0}|${workers}`
}

export interface DioramaEngineOptions {
  readonly mode?: 'compact' | 'expanded'; readonly zoom?: number; readonly backdrop?: DioramaBackdrop
  readonly onPick?: (hit: HitBox) => void; readonly onHoverChange?: (hit: HitBox | null) => void
  readonly doc?: Document | null
  readonly win?: { readonly devicePixelRatio?: number; addEventListener?: (t: string, fn: () => void) => void; removeEventListener?: (t: string, fn: () => void) => void } | null
  readonly raf?: (cb: (ts: number) => void) => number; readonly cancelRaf?: (id: number) => void
  readonly now?: () => number; readonly frameIntervalMs?: number; readonly assetsReady?: boolean
  readonly autoLoadAssets?: boolean; readonly createCanvas?: () => HTMLCanvasElement | null
}

export class DioramaEngine {
  readonly canvas: HTMLCanvasElement; readonly ctx: CanvasRenderingContext2D | null; readonly mode: 'compact' | 'expanded'
  zoom: number; backdrop: DioramaBackdrop; plan: RoomPlan; hitBoxes: HitBox[] = []; hoveredId: string | null = null
  snapshot: StudioSnapshot = { secretary: 'idle', dreamer: false, workers: [] }; paused = false; staticRedrawCount = 0

  private readonly onPick: (hit: HitBox) => void; private readonly onHoverChange: (hit: HitBox | null) => void
  private readonly _doc: Document | null; private readonly _win: DioramaEngineOptions['win']
  private readonly _raf: (cb: (ts: number) => void) => number; private readonly _cancelRaf: (id: number) => void
  private readonly _now: () => number; private readonly frameIntervalMs: number; private readonly _createCanvas: () => HTMLCanvasElement | null
  private readonly outlines = new Map<string, HTMLCanvasElement | null>()
  private _lastSnapKey: string; private startAt: number; private lastDrawAt: number | null = null
  private rafId = 0; private _hasRendered = false; private _assetsReady: boolean
  private _resizeObserver: ResizeObserver | null = null; private _staticCanvas: HTMLCanvasElement | null = null; private _staticKey = ''

  private readonly _onVisibilityChange = () => {
    if (this._isHidden()) { this._stopLoop(); return }
    if (this.paused || !this._isReady()) return
    if (this._isAnimating()) { this.lastDrawAt = null; this._ensureLoop() } else this._renderOnce()
  }
  private readonly _onResize = () => { if (!this.paused && !this._isHidden() && this._isReady()) this._renderOnce() }
  private readonly _onMouseMove = (e: MouseEvent) => {
    const hit = this._hitAt(e), next = hit?.id ?? null
    this.canvas.classList?.toggle('is-pointer', Boolean(hit))
    if (next !== this.hoveredId) { this.hoveredId = next; this.onHoverChange(hit); if (!this._isAnimating()) this._renderOnce() }
  }
  private readonly _onMouseLeave = () => {
    this.canvas.classList?.remove('is-pointer')
    if (this.hoveredId !== null) { this.hoveredId = null; this.onHoverChange(null); if (!this._isAnimating()) this._renderOnce() }
  }
  private readonly _onClick = (e: MouseEvent) => { const hit = this._hitAt(e); if (hit) this.onPick(hit) }

  constructor(canvas: HTMLCanvasElement, opts: DioramaEngineOptions = {}) {
    this.canvas = canvas; this.ctx = canvas.getContext('2d'); this.mode = opts.mode ?? 'compact'; this.zoom = opts.zoom ?? 1
    this.onPick = opts.onPick ?? (() => {}); this.onHoverChange = opts.onHoverChange ?? (() => {})
    this.plan = this.mode === 'expanded' ? buildExpandedPlan() : buildCompactPlan()
    this._doc = opts.doc !== undefined ? opts.doc : (typeof document !== 'undefined' ? document : null)
    this._win = opts.win !== undefined ? opts.win : (typeof window !== 'undefined' ? window : null)
    this.backdrop = opts.backdrop ?? (this._doc?.documentElement?.dataset?.theme === 'dark' ? 'walnut' : 'transparent')
    this._raf = opts.raf ?? (cb => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : 0))
    this._cancelRaf = opts.cancelRaf ?? (id => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id) })
    this._now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
    this.frameIntervalMs = opts.frameIntervalMs ?? DIORAMA_FRAME_INTERVAL_MS
    this.startAt = this._now(); this._lastSnapKey = snapshotSignature(this.snapshot)
    this._assetsReady = Boolean(opts.assetsReady) || sharedAssets.loaded
    this._createCanvas = opts.createCanvas ?? (() => this._doc?.createElement?.('canvas') ?? null)
    this.canvas.addEventListener?.('mousemove', this._onMouseMove as EventListener)
    this.canvas.addEventListener?.('mouseleave', this._onMouseLeave)
    this.canvas.addEventListener?.('click', this._onClick as EventListener)
    this._bindLifecycle()
    if (this._assetsReady) this._syncAnimation(true)
    else if (opts.autoLoadAssets !== false) void loadSharedAssets().then(() => { this._assetsReady = true; this._syncAnimation(true) })
  }

  private _isReady(): boolean { return this._assetsReady || sharedAssets.loaded }
  private _isHidden(): boolean { return Boolean(this._doc?.hidden) }
  private _isAnimating(): boolean { return hasActiveDioramaMotion(this.snapshot) }
  private _stopLoop(): void { if (this.rafId) { this._cancelRaf(this.rafId); this.rafId = 0 } }

  private _renderOnce(): void {
    if (this.paused || this._isHidden() || !this._isReady()) return
    if (this.canvas.clientWidth > 0 && this.canvas.clientHeight > 0) {
      const now = this._now(); this.lastDrawAt = now; this.render(now - this.startAt); this._hasRendered = true
    }
  }

  private _ensureLoop(): void {
    if (this.rafId || this.paused || this._isHidden() || !this._isReady() || !this._isAnimating()) return
    this.rafId = this._raf(ts => this._tick(ts))
  }

  private _syncAnimation(forceRender = false): void {
    if (this.paused || this._isHidden() || !this._isReady()) { this._stopLoop(); return }
    if (this._isAnimating()) { if (forceRender || !this._hasRendered) this._renderOnce(); this._ensureLoop(); return }
    this._stopLoop(); if (forceRender || !this._hasRendered) this._renderOnce()
  }

  private _bindLifecycle(): void {
    this._doc?.addEventListener?.('visibilitychange', this._onVisibilityChange)
    if (typeof ResizeObserver === 'function' && this.canvas && typeof this.canvas === 'object') {
      try { this._resizeObserver = new ResizeObserver(this._onResize); this._resizeObserver.observe(this.canvas) } catch { this._resizeObserver = null }
    } else this._win?.addEventListener?.('resize', this._onResize)
  }

  destroy(): void {
    this.paused = true; this._stopLoop(); this._staticCanvas = null; this._staticKey = ''; this.outlines.clear()
    this.canvas.removeEventListener?.('mousemove', this._onMouseMove as EventListener)
    this.canvas.removeEventListener?.('mouseleave', this._onMouseLeave)
    this.canvas.removeEventListener?.('click', this._onClick as EventListener)
    this._doc?.removeEventListener?.('visibilitychange', this._onVisibilityChange)
    if (this._resizeObserver) { this._resizeObserver.disconnect(); this._resizeObserver = null }
    else this._win?.removeEventListener?.('resize', this._onResize)
  }

  setZoom(z: number): void { if (this.zoom !== z) { this.zoom = z; this._renderOnce() } }
  setBackdrop(mode: DioramaBackdrop): void { if (this.backdrop !== mode) { this.backdrop = mode; this._renderOnce() } }
  update(snap: StudioSnapshot): void {
    const nextKey = snapshotSignature(snap), changed = nextKey !== this._lastSnapKey
    this.snapshot = snap; this._lastSnapKey = nextKey; this._syncAnimation(changed)
  }
  setPaused(flag: boolean): void { this.paused = Boolean(flag); if (this.paused) this._stopLoop(); else this._syncAnimation(true) }

  _hitAt(e: { readonly clientX: number; readonly clientY: number }): HitBox | null {
    const rect = this.canvas.getBoundingClientRect(), mx = e.clientX - rect.left, my = e.clientY - rect.top
    for (let i = this.hitBoxes.length - 1; i >= 0; i--) {
      const b = this.hitBoxes[i]; if (b && mx >= b.x && mx <= b.x + b.w && my >= b.y && my <= b.y + b.h) return b
    }
    return null
  }

  private _tick(ts: number): void {
    this.rafId = 0
    if (this.paused || this._isHidden() || !this._isReady() || !this._isAnimating()) return
    const now = typeof ts === 'number' ? ts : this._now()
    if (this.lastDrawAt === null || now - this.lastDrawAt >= this.frameIntervalMs) {
      this.lastDrawAt = now
      if (this.canvas.clientWidth > 0 && this.canvas.clientHeight > 0) { this.render(now - this.startAt); this._hasRendered = true }
    }
    this.rafId = this._raf(nextTs => this._tick(nextTs))
  }

  private _ensureStaticLayer(staticKey: string, cssW: number, cssH: number, dpr: number, needW: number, needH: number, toScreen: (u: number, v: number) => { readonly x: number; readonly y: number }): boolean {
    if (this._staticCanvas && this._staticKey === staticKey) return true
    if (!this._staticCanvas) this._staticCanvas = this._createCanvas()
    const sc = this._staticCanvas, sctx = sc?.getContext?.('2d')
    if (!sc || !sctx || typeof sctx.fillRect !== 'function') return false
    sc.width = needW; sc.height = needH; sctx.setTransform?.(dpr, 0, 0, dpr, 0, 0); sctx.imageSmoothingEnabled = false
    drawStaticLayer(sctx, cssW, cssH, this.plan, this.zoom, this.backdrop, toScreen)
    this._staticKey = staticKey; this.staticRedrawCount += 1; return true
  }

  render(elapsedMs: number): void {
    if (!this._isReady() || !this.ctx) return
    const dpr = Math.min(2, (this._win?.devicePixelRatio ?? (typeof window !== 'undefined' ? window.devicePixelRatio : 1)) || 1)
    const cssW = this.canvas.clientWidth, cssH = this.canvas.clientHeight
    const needW = Math.round(cssW * dpr), needH = Math.round(cssH * dpr)
    if (this.canvas.width !== needW || this.canvas.height !== needH) { this.canvas.width = needW; this.canvas.height = needH }

    const ox = Math.round(cssW * 0.5 - (this.plan.cols * 0.5 - this.plan.rows * 0.5) * (TILE_W * this.zoom) / 2)
    const oy = Math.round(cssH * 0.56 - (this.plan.cols * 0.5 + this.plan.rows * 0.5) * (TILE_H * this.zoom) / 2)
    const toScreen = (u: number, v: number) => ({ x: ox + (u - v) * ((TILE_W * this.zoom) / 2), y: oy + (u + v) * ((TILE_H * this.zoom) / 2) })
    const ctx = this.ctx, staticKey = `${this.mode}|${needW}|${needH}|${dpr}|${this.zoom}|${this.backdrop}|${sharedAssets.loaded ? 1 : 0}`
    if (this._ensureStaticLayer(staticKey, cssW, cssH, dpr, needW, needH, toScreen)) {
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect?.(0, 0, needW, needH); ctx.imageSmoothingEnabled = false
      ctx.drawImage(this._staticCanvas!, 0, 0); ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    } else {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.imageSmoothingEnabled = false
      drawStaticLayer(ctx, cssW, cssH, this.plan, this.zoom, this.backdrop, toScreen)
    }
    this.hitBoxes = drawDynamicScene(ctx, this.plan, this.snapshot, this.zoom, elapsedMs, toScreen, this.hoveredId, this.outlines)
  }
}
