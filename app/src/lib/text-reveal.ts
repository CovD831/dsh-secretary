/** Paseo 式 Paced Text Reveal 节奏器：平滑吸收模型阵发 Token，消除 300ms+ 阶梯跳动感。 */
import { useEffect, useRef, useState } from 'react'
import { computeRevealStep, TEXT_REVEAL_HORIZON_MS } from './stream-math'

export { computeRevealStep, TEXT_REVEAL_HORIZON_MS }

/** 仅在 streaming=true 时对新增字符做 rAF 平滑推进；流结束瞬间收敛到完整文本零延迟。 */
export function usePacedText(targetText: string, streaming: boolean): string {
  const [visibleLen, setVisibleLen] = useState<number>(() => (streaming ? Math.min(targetText.length, 48) : targetText.length))
  const targetRef = useRef(targetText)
  targetRef.current = targetText

  useEffect(() => {
    if (!streaming) {
      setVisibleLen(targetText.length)
      return
    }
    if (visibleLen > targetText.length) {
      setVisibleLen(targetText.length)
      return
    }
    if (visibleLen === targetText.length) return

    let rafId = 0
    let lastTs = performance.now()
    const tick = (now: number) => {
      const dt = now - lastTs
      lastTs = now
      setVisibleLen(cur => {
        const total = targetRef.current.length
        if (cur >= total) return total
        const next = cur + computeRevealStep(total - cur, dt)
        if (next < total) rafId = requestAnimationFrame(tick)
        return next
      })
    }
    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [targetText, streaming, visibleLen < targetText.length])

  return streaming && visibleLen < targetText.length ? targetText.slice(0, visibleLen) : targetText
}
