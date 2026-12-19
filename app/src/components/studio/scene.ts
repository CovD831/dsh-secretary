import { drawActorTag, drawBubble, drawWallSeg, type ToScreenFn } from './draw.ts'
import { STUDIO_PALETTE } from './palette.ts'
import { DIORAMA_ASSETS, type ActorStatus, type DioramaBackdrop, type EntitySpec, type HitBox, type RoomPlan, type StudioSnapshot, type StudioWorkerItem, type WallSeg } from './plans.ts'
import { makeSilhouette, SHADOW_PAD, sharedAssets } from './sprites.ts'

export const TILE_W = 32
export const TILE_H = 16

export interface SeatAssignmentOptions {
  readonly crewMode?: boolean
  readonly seatOf?: ReadonlyMap<string, number>
}

export interface ActorMotionOverride {
  readonly id: string
  readonly u: number
  readonly v: number
  readonly facing: 'SE' | 'SW'
  readonly walking: boolean
  readonly clickable: boolean
  readonly leaving?: boolean
  readonly worker?: StudioWorkerItem
  readonly variantIdx?: number
}

export interface SceneRenderOptions extends SeatAssignmentOptions {
  readonly overrides?: ReadonlyMap<string, ActorMotionOverride>
  readonly extraActors?: readonly ActorMotionOverride[]
}

interface SeatSpec {
  readonly suite: EntitySpec
  readonly u: number
  readonly v: number
  readonly facing: 'SE' | 'SW'
  readonly cropH: number
  readonly sitSink: number
  readonly zDelta: number
}

interface SceneActor {
  readonly id: string; readonly role: 'secretary' | 'worker'; readonly u: number; readonly v: number
  readonly facing: 'SE' | 'SW'; readonly suite: EntitySpec; readonly cropH: number; readonly sitSink: number
  readonly zDelta: number; readonly status: ActorStatus; readonly title: string; readonly subtitle: string
  readonly harness?: string; readonly tag?: string; readonly actionType: 'open-thread' | 'open-task' | 'open-focus'
  readonly threadId?: string; readonly variantIdx?: number
  readonly walking?: boolean; readonly clickable?: boolean; readonly leaving?: boolean
}

const CREW_DEFAULTS: readonly (StudioWorkerItem | null)[] = [
  { id: 'crew-builder', title: '研发工程师', harness: 'pi', status: 'idle', tag: '', subtitle: '安静待命 · 负责代码实现与修改', actionType: 'open-focus' },
  { id: 'crew-scout', title: '调研探员', harness: 'pi', status: 'idle', tag: '', subtitle: '安静待命 · 负责项目梳理与排查', actionType: 'open-focus' },
  null,
]

function drawImg(ctx: CanvasRenderingContext2D, img: CanvasImageSource | undefined, x: number, y: number, w: number, h: number, mirror = false): void {
  if (!img) return
  if (!mirror) { ctx.drawImage(img, Math.round(x), Math.round(y), Math.round(w), Math.round(h)); return }
  ctx.save(); ctx.translate(Math.round(x + w), Math.round(y)); ctx.scale(-1, 1)
  ctx.drawImage(img, 0, 0, Math.round(w), Math.round(h)); ctx.restore()
}

export function resolveSeatCoords(plan: RoomPlan): readonly (SeatSpec | null)[] {
  const devDesk = plan.entities.find(e => e.id === 'dev-cluster')
  const collab = plan.entities.find(e => e.id === 'review-table')
  return [
    devDesk ? { suite: devDesk, u: devDesk.u + 0.67, v: devDesk.v - 1.87, facing: 'SW', cropH: 48, sitSink: -2, zDelta: -3 } : null,
    collab ? { suite: collab, u: collab.u - 1.45, v: collab.v - 0.10, facing: 'SE', cropH: 29, sitSink: 0, zDelta: 1 } : null,
    collab ? { suite: collab, u: collab.u + 0.35, v: collab.v - 1.90, facing: 'SW', cropH: 29, sitSink: 0, zDelta: 1 } : null,
  ]
}

export function assignWorkerSeats(workers: readonly StudioWorkerItem[], opts?: SeatAssignmentOptions): Array<StudioWorkerItem | null> {
  if (!opts?.crewMode && !opts?.seatOf) return [workers[0] ?? null, workers[1] ?? null, workers[2] ?? null]
  const slots: Array<StudioWorkerItem | null> = [null, null, null]
  const placed = new Set<string>()
  if (opts.seatOf) {
    for (const worker of workers) {
      const s = opts.seatOf.get(worker.id)
      if (s !== undefined && s >= 0 && s < 3 && slots[s] === null) {
        slots[s] = worker; placed.add(worker.id)
      }
    }
  }
  for (const worker of workers) {
    if (placed.has(worker.id)) continue
    const isReadonly = worker.tag === '查看' || worker.tag === '已交卷'
    const order = opts.crewMode ? (isReadonly ? [1, 2, 0] : [0, 2, 1]) : [0, 1, 2]
    const open = order.find(idx => slots[idx] === null)
    if (open !== undefined) { slots[open] = worker; placed.add(worker.id) }
  }
  return slots
}

export function buildActors(plan: RoomPlan, snap: StudioSnapshot, opts?: SeatAssignmentOptions): SceneActor[] {
  const actors: SceneActor[] = []
  const secDesk = plan.entities.find(e => e.id === 'sec-desk')
  if (secDesk) {
    const secStatus = snap.secretary || 'idle'
    const secSub = secStatus === 'needsDecision' ? '有待拍板事项，点击进入待处理' : secStatus === 'working' ? '正在整理回复或简报' : '随时待命 · 统筹协调'
    actors.push({
      id: 'secretary', role: 'secretary', u: secDesk.u - 0.52, v: secDesk.v + 1.0, facing: 'SE', suite: secDesk,
      cropH: 48, sitSink: 2, zDelta: -3, status: secStatus, title: '私人工程秘书', subtitle: secSub,
      harness: 'secretary', actionType: 'open-focus',
    })
  }
  const seats = resolveSeatCoords(plan)
  const slots = assignWorkerSeats(snap.workers ?? [], opts)
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i], worker = slots[i] ?? (opts?.crewMode ? CREW_DEFAULTS[i] ?? null : null)
    if (!seat || !worker) continue
    const actionType = worker.actionType === 'open-focus' || worker.actionType === 'open-task' ? worker.actionType : 'open-thread'
    actors.push({
      ...seat, id: worker.id, role: 'worker', status: worker.status, title: worker.title, subtitle: worker.subtitle,
      harness: worker.harness, tag: worker.tag, actionType,
      threadId: actionType === 'open-thread' ? worker.id : undefined, variantIdx: i,
    })
  }
  return actors
}

export function drawStaticLayer(sctx: CanvasRenderingContext2D, cssW: number, cssH: number, plan: RoomPlan, z: number, backdrop: DioramaBackdrop, toScreen: ToScreenFn): void {
  const imgs = sharedAssets.images
  if (backdrop === 'transparent') {
    sctx.clearRect?.(0, 0, cssW, cssH)
  } else {
    sctx.fillStyle = STUDIO_PALETTE.walnutBg; sctx.fillRect(0, 0, cssW, cssH)
    const grad = sctx.createRadialGradient(cssW * 0.5, cssH * 0.5, 20, cssW * 0.5, cssH * 0.5, Math.max(cssW, cssH) * 0.62)
    grad.addColorStop(0, STUDIO_PALETTE.walnutGlowInner); grad.addColorStop(1, STUDIO_PALETTE.walnutGlowOuter)
    sctx.fillStyle = grad; sctx.fillRect(0, 0, cssW, cssH)
  }
  for (const s of plan.stone) { const p = toScreen(s.u + 0.5, s.v + 0.5); drawImg(sctx, imgs.stone_tile, p.x - 16 * z, p.y - 8 * z, 32 * z, 16 * z) }
  for (const t of plan.tiles) { const p = toScreen(t.u + 0.5, t.v + 0.5); drawImg(sctx, imgs[t.id], p.x - 16 * z, p.y - 8 * z, 32 * z, 16 * z) }
  if (imgs.welcome_mat) { const p = toScreen(plan.entrance.u, plan.entrance.v + 0.5); drawImg(sctx, imgs.welcome_mat, p.x - 24 * z, p.y - 12 * z, 48 * z, 24 * z) }
  for (const r of plan.rugs) {
    const rw = Math.round(((r.w + r.h) / 2) * 32 * z), rh = Math.round(rw / 2), p = toScreen(r.u + r.w / 2, r.v + r.h / 2)
    drawImg(sctx, imgs[r.id], p.x - rw / 2, p.y - rh / 2, rw, rh)
  }
  sctx.save(); sctx.globalCompositeOperation = 'multiply'
  const isoQuad = (u0: number, v0: number, u1: number, v1: number, a: number) => {
    const p0 = toScreen(u0, v0), p1 = toScreen(u1, v0), p2 = toScreen(u1, v1), p3 = toScreen(u0, v1)
    sctx.beginPath(); sctx.moveTo(p0.x, p0.y); sctx.lineTo(p1.x, p1.y); sctx.lineTo(p2.x, p2.y); sctx.lineTo(p3.x, p3.y); sctx.closePath()
    sctx.fillStyle = `rgba(${STUDIO_PALETTE.isoShadowRgb}, ${a})`; sctx.fill()
  }
  for (const seg of plan.walls) {
    if (seg.tier === 'back' && seg.from.v === seg.to.v) isoQuad(seg.from.u, seg.from.v, seg.to.u, seg.from.v + 0.42, 0.28)
    else if ((seg.tier === 'back' || seg.tier === 'partition') && seg.from.u === seg.to.u) isoQuad(seg.from.u, seg.from.v, seg.from.u + 0.36, seg.to.v, 0.24)
  }
  for (const e of plan.entities) {
    const meta = DIORAMA_ASSETS[e.assetId], sh = sharedAssets.shadows.get(e.assetId); if (!meta || !sh) continue
    const p = toScreen(e.u + e.size[0] / 2, e.v + e.size[1] / 2)
    drawImg(sctx, sh, p.x - (meta.ax + SHADOW_PAD.x) * z, p.y - (meta.ay + SHADOW_PAD.t) * z, (meta.w + SHADOW_PAD.x * 2) * z, (meta.h + SHADOW_PAD.t + SHADOW_PAD.b) * z)
  }
  sctx.restore()
  for (const seg of plan.walls) if (seg.tier === 'back') drawWallSeg(sctx, seg, toScreen, z)
  for (const m of plan.wallMounts) {
    const meta = DIORAMA_ASSETS[m.assetId], img = imgs[m.assetId]; if (!meta || !img) continue
    const p = m.wall === 'back' ? toScreen(m.at, m.bv) : toScreen(m.bu, m.at), sc = m.assetId === 'clock_wall' ? 0.85 : 0.7
    const w = Math.round(meta.w * sc * z), h = Math.round(meta.h * sc * z)
    drawImg(sctx, img, p.x - w / 2, p.y - h - m.h * z, w, h, m.wall === 'back')
  }
}

export function drawDynamicScene(
  ctx: CanvasRenderingContext2D, plan: RoomPlan, snapshot: StudioSnapshot, z: number, elapsedMs: number,
  toScreen: ToScreenFn, hoveredId: string | null, outlines: Map<string, HTMLCanvasElement | null>,
  sceneOpts?: SceneRenderOptions,
): HitBox[] {
  const imgs = sharedAssets.images, drawList: Array<{ zIndex: number; draw: () => void }> = [], hitBoxes: HitBox[] = []

  for (const seg of plan.walls) {
    if (seg.tier === 'back') continue
    const steps = Math.max(1, Math.round(Math.max(Math.abs(seg.to.u - seg.from.u), Math.abs(seg.to.v - seg.from.v))))
    for (let i = 0; i < steps; i++) {
      const t0 = i / steps, t1 = (i + 1) / steps
      const sub: WallSeg = { ...seg, from: { u: seg.from.u + (seg.to.u - seg.from.u) * t0, v: seg.from.v + (seg.to.v - seg.from.v) * t0 }, to: { u: seg.from.u + (seg.to.u - seg.from.u) * t1, v: seg.from.v + (seg.to.v - seg.from.v) * t1 } }
      drawList.push({ zIndex: Math.round((toScreen(sub.from.u, sub.from.v).y + toScreen(sub.to.u, sub.to.v).y) / 2), draw: () => drawWallSeg(ctx, sub, toScreen, z) })
    }
    if (seg.hasWindow && imgs.facade_window) {
      const wu = (seg.from.u + seg.to.u) / 2, wp = toScreen(wu, seg.from.v)
      drawList.push({ zIndex: Math.round(toScreen(wu + 1, seg.from.v).y) + 4, draw: () => drawImg(ctx, imgs.facade_window, wp.x - 21 * z, wp.y - 31 * z, 42 * z, 26 * z, true) })
    }
  }

  for (const e of plan.entities) {
    const meta = DIORAMA_ASSETS[e.assetId], img = imgs[e.assetId]; if (!meta || !img) continue
    const p = toScreen(e.u + e.size[0] / 2, e.v + e.size[1] / 2), footY = Math.round(toScreen(e.u + e.size[0], e.v + e.size[1]).y) - (e.exterior ? 0 : 3 * z)
    const bx = Math.round(p.x - meta.ax * z), by = Math.round(p.y - meta.ay * z)
    drawList.push({
      zIndex: footY,
      draw: () => {
        drawImg(ctx, img, bx, by, meta.w * z, meta.h * z)
        if (e.kind === 'memory' && snapshot.dreamer) {
          ctx.fillStyle = `rgba(${STUDIO_PALETTE.dreamerGlowRgb}, ${0.22 + 0.14 * Math.sin(elapsedMs * 0.005)})`
          ctx.fillRect(bx + 14 * z, by + 12 * z, 34 * z, 26 * z)
        }
      },
    })
    if (e.kind === 'memory') hitBoxes.push({ id: e.id, x: bx + 8 * z, y: by + 6 * z, w: 48 * z, h: 42 * z, title: 'M1–M6 长期记忆库', subtitle: '点击打开记忆治理', actionType: 'open-memory' })
    if (imgs.office_chair && (e.suiteKind === 'reception' || e.suiteKind === 'workstation' || e.suiteKind === 'study')) {
      const [cu, cv, mir]: [number, number, boolean] = e.assetId === 'desk_cluster' ? [e.u + 0.72, e.v - 2.22, true] : e.assetId === 'exec_desk' ? [e.u + 1.14, e.v - 1.32, true] : [e.u - 0.88, e.v + 1.05, false]
      const cp = toScreen(cu + 0.5, cv + 0.5)
      drawList.push({ zIndex: footY - 6, draw: () => drawImg(ctx, imgs.office_chair, cp.x - 16 * z, cp.y - 44 * z, 32 * z, 48 * z, mir) })
    }
    if (e.suiteKind === 'collab' && imgs.office_chair) {
      const cp1 = toScreen(e.u + 0.85, e.v - 1.40)
      drawList.push({ zIndex: footY - 6, draw: () => drawImg(ctx, imgs.office_chair, cp1.x - 16 * z, cp1.y - 44 * z, 32 * z, 48 * z, true) })
      if (sharedAssets.backChair) {
        const cp2 = toScreen(e.u - 0.85, e.v + 0.45)
        drawList.push({ zIndex: footY - 2, draw: () => drawImg(ctx, sharedAssets.backChair!, cp2.x - 18 * z, cp2.y - 48 * z, 36 * z, 52 * z) })
      }
    }
  }

  const actors = buildActors(plan, snapshot, sceneOpts).map(a => {
    const ov = sceneOpts?.overrides?.get(a.id)
    return ov ? { ...a, u: ov.u, v: ov.v, facing: ov.facing, walking: ov.walking, clickable: ov.clickable, leaving: ov.leaving } : a
  })
  const fallbackSuite = resolveSeatCoords(plan)[2]?.suite ?? plan.entities[0]
  if (fallbackSuite && sceneOpts?.extraActors) {
    for (const ex of sceneOpts.extraActors) {
      const w = ex.worker
      actors.push({
        id: ex.id, role: 'worker', u: ex.u, v: ex.v, facing: ex.facing, suite: fallbackSuite,
        cropH: 48, sitSink: 0, zDelta: 1, status: w?.status ?? 'idle', title: w?.title ?? '', subtitle: w?.subtitle ?? '',
        harness: w?.harness, tag: w?.tag, actionType: 'open-focus', variantIdx: ex.variantIdx ?? 2,
        walking: ex.walking, clickable: ex.clickable, leaving: ex.leaving,
      })
    }
  }

  for (const a of actors) {
    const sheet: CanvasImageSource | undefined = a.role === 'secretary' ? imgs.char_secretary : (sharedAssets.variants[a.variantIdx ?? 0] ?? imgs.char_worker)
    if (!sheet) continue
    const row = a.facing === 'SW' ? 1 : 0, active = a.status !== 'idle' && a.status !== 'done'
    const col = a.walking
      ? (Math.floor(elapsedMs / 180) % 2 === 0 ? 1 : 2)
      : active ? (Math.floor(elapsedMs / 320 + (a.variantIdx ?? 0)) % 2 === 0 ? 4 : 5) : 3
    const cropH = a.walking ? 48 : a.cropH
    const sitSink = a.walking ? 0 : a.sitSink
    const p = toScreen(a.u + 0.5, a.v + 0.5), dx = Math.round(p.x - 16 * z), dy = Math.round(p.y - 44 * z + sitSink * z)
    const footY = a.walking
      ? Math.round(p.y)
      : Math.round(toScreen(a.suite.u + a.suite.size[0], a.suite.v + a.suite.size[1]).y) - Math.round(3 * z) + a.zDelta
    const frame = { x: col * 32, y: row * 48, w: 32, h: cropH }, key = `${a.id}:${col}:${row}:${cropH}`
    const clickable = a.clickable !== false
    drawList.push({
      zIndex: footY,
      draw: () => {
        ctx.drawImage(sheet, frame.x, frame.y, frame.w, frame.h, dx, dy, 32 * z, cropH * z)
        if (clickable && hoveredId === a.id) {
          let ol = outlines.get(key)
          if (ol === undefined) { ol = makeSilhouette(sheet, frame); outlines.set(key, ol) }
          if (ol) ctx.drawImage(ol, dx - z, dy - z, (32 + 2) * z, (cropH + 2) * z)
        }
      },
    })
    if (clickable) {
      hitBoxes.push({ id: a.id, x: dx - 4 * z, y: dy - 16 * z, w: 40 * z, h: (cropH + 20) * z, title: a.title, subtitle: a.subtitle, harness: a.harness, status: a.status, actionType: a.actionType, threadId: a.threadId, taskId: a.actionType === 'open-task' ? a.id : undefined })
    }
  }

  drawList.sort((a, b) => a.zIndex - b.zIndex)
  for (const item of drawList) item.draw()

  ctx.save(); ctx.globalCompositeOperation = 'screen'
  for (let i = 0; i < plan.lights.length; i++) {
    const ls = plan.lights[i]!, p = toScreen(ls.u, ls.v), pulse = ls.kind === 'window' ? 1 : 1 + 0.07 * Math.sin(elapsedMs * 0.0025 + i * 1.4)
    const rx = ls.r * 16 * z * pulse, ry = ls.r * 9 * z * pulse, lg = ctx.createRadialGradient(p.x, p.y, 1, p.x, p.y, rx)
    lg.addColorStop(0, ls.kind === 'window' ? STUDIO_PALETTE.lightWindowInner : STUDIO_PALETTE.lightWarmInner)
    lg.addColorStop(1, STUDIO_PALETTE.lightOuter)
    ctx.fillStyle = lg; ctx.beginPath(); ctx.ellipse(p.x, p.y, rx, ry, 0, 0, Math.PI * 2); ctx.fill()
  }
  ctx.restore()

  for (const a of actors) {
    if (a.status === 'idle' || a.leaving) continue
    const p = toScreen(a.u + 0.5, a.v + 0.5)
    drawBubble(ctx, p.x, p.y - 56 * z + (a.walking ? 0 : a.sitSink) * z, a.status, elapsedMs, z)
    if (a.tag) drawActorTag(ctx, p.x, p.y, a.tag, a.status, z)
  }
  return hitBoxes
}
