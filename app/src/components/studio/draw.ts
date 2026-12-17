import { STUDIO_PALETTE } from './palette.ts'
import type { ActorStatus, GridPoint, WallSeg } from './plans.ts'

export type ToScreenFn = (u: number, v: number) => { readonly x: number; readonly y: number }

export function drawWallSeg(
  ctx: CanvasRenderingContext2D,
  seg: WallSeg,
  toScreen: ToScreenFn,
  z: number,
): void {
  const p1 = toScreen(seg.from.u, seg.from.v)
  const p2 = toScreen(seg.to.u, seg.to.v)
  const h1 = seg.startH * z
  const h2 = seg.endH * z
  const isCut = seg.tier === 'cutaway'
  const t = 0.24
  const capH = isCut ? 4 * z : Math.min(5 * z, h1 * 0.25)
  const baseH = Math.min(isCut ? 7 * z : 11 * z, Math.max(0, Math.min(h1, h2) - capH))
  const off: GridPoint = seg.from.v === seg.to.v ? { u: 0, v: -t } : { u: -t, v: 0 }
  const q1 = toScreen(seg.from.u + off.u, seg.from.v + off.v)
  const q2 = toScreen(seg.to.u + off.u, seg.to.v + off.v)
  const plaster = isCut
    ? (seg.shade === 'shaded' ? STUDIO_PALETTE.wallCutawayShaded : STUDIO_PALETTE.wallCutawayLit)
    : (seg.shade === 'shaded' ? STUDIO_PALETTE.wallPlasterShaded : STUDIO_PALETTE.wallPlasterLit)
  const baseCol = isCut
    ? STUDIO_PALETTE.wallBaseCutaway
    : seg.tier === 'back'
      ? STUDIO_PALETTE.wallBaseBack
      : STUDIO_PALETTE.wallBasePart

  const poly = (pts: readonly number[], fill: string) => {
    ctx.beginPath()
    ctx.moveTo(pts[0] ?? 0, pts[1] ?? 0)
    for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i] ?? 0, pts[i + 1] ?? 0)
    ctx.closePath()
    ctx.fillStyle = fill
    ctx.fill()
  }

  poly([q1.x, q1.y - h1, q2.x, q2.y - h2, p2.x, p2.y - h2, p1.x, p1.y - h1], STUDIO_PALETTE.wallTop)
  poly([p1.x, p1.y - h1, p2.x, p2.y - h2, p2.x, p2.y - h2 + capH, p1.x, p1.y - h1 + capH], STUDIO_PALETTE.wallCap)
  poly([p1.x, p1.y - h1 + capH, p2.x, p2.y - h2 + capH, p2.x, p2.y - baseH, p1.x, p1.y - baseH], plaster)
  poly([p1.x, p1.y - baseH, p2.x, p2.y - baseH, p2.x, p2.y, p1.x, p1.y], baseCol)

  ctx.lineWidth = Math.max(1, z)
  ctx.strokeStyle = STUDIO_PALETTE.wallStroke
  ctx.beginPath()
  ctx.moveTo(q1.x, q1.y - h1)
  ctx.lineTo(q2.x, q2.y - h2)
  ctx.lineTo(p2.x, p2.y - h2)
  ctx.lineTo(p1.x, p1.y - h1)
  ctx.closePath()
  ctx.stroke()
}

export function drawBubble(
  ctx: CanvasRenderingContext2D,
  cx: number,
  topY: number,
  kind: ActorStatus,
  elapsedMs: number,
  z: number,
): void {
  const bob = kind !== 'done' && Math.floor(elapsedMs / 360) % 2 === 1 ? -z : 0
  const bx = Math.round(cx - 10 * z)
  const by = Math.round(topY + bob)
  const bw = 20 * z
  const bh = 13 * z

  ctx.fillStyle = STUDIO_PALETTE.bubbleBorder
  ctx.fillRect(bx - z, by - z, bw + 2 * z, bh + 2 * z)
  ctx.fillRect(Math.round(cx - 2 * z), by + bh + z, 4 * z, 2 * z)

  if (kind === 'needsDecision') {
    const alpha = 0.78 + 0.22 * Math.sin(elapsedMs * 0.008)
    ctx.fillStyle = `rgba(${STUDIO_PALETTE.bubbleDecisionRgb}, ${alpha})`
    ctx.fillRect(bx, by, bw, bh)
    ctx.fillStyle = STUDIO_PALETTE.bubbleBorder
    ctx.fillRect(Math.round(cx - z), by + 2 * z, 2 * z, 5 * z)
    ctx.fillRect(Math.round(cx - z), by + 9 * z, 2 * z, 2 * z)
    return
  }
  if (kind === 'reviewing') {
    ctx.fillStyle = STUDIO_PALETTE.bubbleReviewBg
    ctx.fillRect(bx, by, bw, bh)
    ctx.fillStyle = STUDIO_PALETTE.bubbleReviewFg
    ctx.fillRect(bx + 4 * z, by + 3 * z, 5 * z, 5 * z)
    ctx.fillStyle = STUDIO_PALETTE.bubbleReviewBg
    ctx.fillRect(bx + 5 * z, by + 4 * z, 3 * z, 3 * z)
    ctx.fillStyle = STUDIO_PALETTE.bubbleReviewFg
    ctx.fillRect(bx + 9 * z, by + 8 * z, 3 * z, 2 * z)
    ctx.fillRect(bx + 13 * z, by + 4 * z, 3 * z, 2 * z)
    ctx.fillRect(bx + 13 * z, by + 7 * z, 3 * z, 2 * z)
    return
  }
  if (kind === 'done') {
    ctx.fillStyle = STUDIO_PALETTE.bubbleDoneBg
    ctx.fillRect(bx, by, bw, bh)
    ctx.fillStyle = STUDIO_PALETTE.bubbleDoneFg
    ctx.fillRect(bx + 5 * z, by + 6 * z, 2 * z, 3 * z)
    ctx.fillRect(bx + 7 * z, by + 8 * z, 2 * z, 2 * z)
    ctx.fillRect(bx + 9 * z, by + 6 * z, 2 * z, 2 * z)
    ctx.fillRect(bx + 11 * z, by + 4 * z, 2 * z, 2 * z)
    ctx.fillRect(bx + 13 * z, by + 2 * z, 2 * z, 2 * z)
    return
  }
  ctx.fillStyle = STUDIO_PALETTE.bubbleWorkBg
  ctx.fillRect(bx, by, bw, bh)
  const dot = Math.floor(elapsedMs / 260) % 3
  for (let i = 0; i < 3; i++) {
    ctx.fillStyle = i === dot ? STUDIO_PALETTE.bubbleWorkActive : STUDIO_PALETTE.bubbleWorkMuted
    ctx.fillRect(bx + (4 + i * 5) * z, by + 5 * z, 2 * z, 3 * z)
  }
}

export function drawActorTag(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  tag: string,
  status: ActorStatus,
  z: number,
): void {
  ctx.font = `600 ${z >= 2 ? 11 : 9}px "SF Mono", ui-monospace, Menlo, monospace`
  const tw = Math.ceil(ctx.measureText(tag).width)
  const pw = tw + 8
  const ph = z >= 2 ? 16 : 13
  const tx = Math.round(cx - pw / 2)
  const ty = Math.round(cy + (z >= 2 ? 6 : 2))

  ctx.fillStyle = STUDIO_PALETTE.tagBg
  ctx.fillRect(tx, ty, pw, ph)
  ctx.strokeStyle = status === 'needsDecision' ? STUDIO_PALETTE.tagBorderAlert : STUDIO_PALETTE.tagBorderNormal
  ctx.lineWidth = 1
  ctx.strokeRect(tx + 0.5, ty + 0.5, pw - 1, ph - 1)
  ctx.fillStyle = status === 'needsDecision' ? STUDIO_PALETTE.tagTextAlert : STUDIO_PALETTE.tagTextNormal
  ctx.textBaseline = 'middle'
  ctx.fillText(tag, tx + 4, ty + ph / 2 + 0.5)
}
