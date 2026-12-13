/** Paseo 式 Paced Text Reveal 节奏器：平滑吸收模型阵发 Token，消除 300ms+ 阶梯跳动感。 */
import { useEffect, useRef, useState } from 'react'
import { computeRevealStep, TEXT_REVEAL_HORIZON_MS } from './stream-math'

export { computeRevealStep, TEXT_REVEAL_HORIZON_MS }

/** 仅在 streaming=true 时对新增字符做 rAF 平滑推进；流结束瞬间收敛到完整文本零延迟。 */
export function usePacedText(targetText: string, streaming: boolean): string {
  const [visibleLen, setVisibleLen] = useState<number>(() => (streaming ? Math.min(targetText.length, 48) : targetText.length))
  const targetRef = useRef(targetText)
  targetRef.current = targetText

  const clampedLen = Math.min(visibleLen, targetText.length)
  const overflowed = visibleLen > targetText.length
  const needsAnim = streaming && clampedLen < targetText.length

  useEffect(() => {
    if (overflowed) setVisibleLen(targetRef.current.length)
  }, [overflowed])

  useEffect(() => {
    if (!streaming) {
      setVisibleLen(targetRef.current.length)
      return
    }
    if (!needsAnim) return

    let rafId = 0
    let cancelled = false
    let lastTs = performance.now()
    const tick = (now: number) => {
      if (cancelled) return
      const dt = now - lastTs
      lastTs = now
      setVisibleLen(cur => {
        const total = targetRef.current.length
        const base = Math.min(cur, total)
        if (base >= total) return total
        const next = base + computeRevealStep(total - base, dt)
        if (!cancelled && next < total) rafId = requestAnimationFrame(tick)
        return next
      })
    }
    rafId = requestAnimationFrame(tick)
    return () => { cancelled = true; cancelAnimationFrame(rafId) }
  }, [streaming, needsAnim])

  return needsAnim ? targetText.slice(0, clampedLen) : targetText
}
