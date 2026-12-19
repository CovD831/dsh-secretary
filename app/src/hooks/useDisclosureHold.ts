/** Paseo 式展开/折叠 Y 轴锚定控制器（Disclosure Hold）+ 智能底部粘滞控制器（Bottom Anchor）。 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { computeDisclosureScrollTop, type ScrollAnchorAdjustment } from '../lib/stream-math.ts'

export { computeDisclosureScrollTop, type ScrollAnchorAdjustment }

export interface DisclosureController {
  readonly holdTrigger: (el: HTMLElement | null, apply: () => void) => void
  readonly isPinnedBottom: boolean
  readonly scrollToBottom: () => void
}

const DisclosureCtx = createContext<DisclosureController>({
  holdTrigger: (_el, apply) => apply(),
  isPinnedBottom: true,
  scrollToBottom: () => {},
})

export const DisclosureProvider = DisclosureCtx.Provider
export function useDisclosure(): DisclosureController {
  return useContext(DisclosureCtx)
}

interface PendingHold {
  readonly triggerEl: HTMLElement
  readonly prevTop: number
  readonly prevScrollTop: number
}

export function useTimelineScrollController(contentFingerprint: string, sessionKey?: string, scrollNonce = 0) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const pinnedRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const pendingHoldRef = useRef<PendingHold | null>(null)
  const prevSessionKeyRef = useRef(sessionKey)
  const prevScrollNonceRef = useRef(scrollNonce)
  const [isPinnedBottom, setIsPinnedBottom] = useState(true)
  const [holdVersion, setHoldVersion] = useState(0)

  const handleScroll = useCallback(() => {
    if (pendingHoldRef.current) return
    const el = containerRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    const scrolledUp = el.scrollTop < lastScrollTopRef.current - 2
    lastScrollTopRef.current = el.scrollTop
    const nextPinned = dist <= 36 ? true : (scrolledUp ? false : pinnedRef.current)
    if (pinnedRef.current !== nextPinned) {
      pinnedRef.current = nextPinned
      setIsPinnedBottom(nextPinned)
    }
  }, [])

  const scrollToBottom = useCallback(() => {
    pinnedRef.current = true
    setIsPinnedBottom(true)
    const el = containerRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    lastScrollTopRef.current = el.scrollTop
  }, [])

  const holdTrigger = useCallback((triggerEl: HTMLElement | null, apply: () => void) => {
    const scroller = containerRef.current
    if (scroller && triggerEl) {
      pendingHoldRef.current = {
        triggerEl,
        prevTop: triggerEl.getBoundingClientRect().top,
        prevScrollTop: scroller.scrollTop,
      }
      setHoldVersion(v => v + 1)
    }
    apply()
  }, [])

  useLayoutEffect(() => {
    const scroller = containerRef.current
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey
      prevScrollNonceRef.current = scrollNonce
      pendingHoldRef.current = null
      pinnedRef.current = true
      setIsPinnedBottom(true)
      lastScrollTopRef.current = 0
      if (scroller) {
        scroller.scrollTop = scroller.scrollHeight
        lastScrollTopRef.current = scroller.scrollTop
      }
      return
    }
    if (scrollNonce !== prevScrollNonceRef.current) {
      prevScrollNonceRef.current = scrollNonce
      pendingHoldRef.current = null
      scrollToBottom()
      return
    }
    const hold = pendingHoldRef.current
    if (hold && scroller) {
      pendingHoldRef.current = null
      const nextTop = hold.triggerEl.getBoundingClientRect().top
      scroller.scrollTop = computeDisclosureScrollTop({
        prevScrollTop: hold.prevScrollTop,
        prevTop: hold.prevTop,
        nextTop,
      })
      lastScrollTopRef.current = scroller.scrollTop
      return
    }
    if (scroller && pinnedRef.current) {
      scroller.scrollTop = scroller.scrollHeight
      lastScrollTopRef.current = scroller.scrollTop
    }
  }, [contentFingerprint, holdVersion, sessionKey, scrollNonce, scrollToBottom])

  useEffect(() => {
    const scroller = containerRef.current
    if (!scroller || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (pinnedRef.current) {
        scroller.scrollTop = scroller.scrollHeight
        lastScrollTopRef.current = scroller.scrollTop
      }
    })
    ro.observe(scroller)
    if (scroller.firstElementChild) ro.observe(scroller.firstElementChild)
    return () => ro.disconnect()
  }, [])

  return { containerRef, handleScroll, holdTrigger, isPinnedBottom, scrollToBottom }
}
