/** 纯函数流式算法：Paced Text Reveal 步长与 Disclosure Hold Y 轴锚定补偿（无 React 依赖，可独立单测）。 */

export const TEXT_REVEAL_HORIZON_MS = 140
const MAX_FRAME_DT_MS = 50

export function computeRevealStep(pendingChars: number, dtMs: number, horizonMs = TEXT_REVEAL_HORIZON_MS): number {
  if (pendingChars <= 0) return 0
  if (horizonMs <= 0) return pendingChars
  const safeDt = Math.max(4, Math.min(MAX_FRAME_DT_MS, dtMs))
  const rate = pendingChars / horizonMs
  const step = Math.ceil(Math.max(2, rate * safeDt))
  return Math.min(pendingChars, step)
}

export interface ScrollAnchorAdjustment {
  readonly prevScrollTop: number
  readonly prevTop: number
  readonly nextTop: number
}

export function computeDisclosureScrollTop(adj: ScrollAnchorAdjustment): number {
  const deltaY = adj.nextTop - adj.prevTop
  if (Math.abs(deltaY) < 0.5) return adj.prevScrollTop
  return Math.max(0, adj.prevScrollTop + deltaY)
}
