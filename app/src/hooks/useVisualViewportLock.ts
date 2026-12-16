import { useEffect } from 'react'

export function useVisualViewportLock(): void {
  useEffect(() => {
    const rootStyle = document.documentElement.style
    const sync = () => {
      const vv = window.visualViewport
      const height = Math.round(vv ? vv.height : window.innerHeight)
      const offsetTop = Math.round(vv ? vv.offsetTop : 0)
      rootStyle.setProperty('--vvh', `${height}px`)
      rootStyle.setProperty('--vv-top', `${offsetTop}px`)
    }

    const resetWindowScroll = () => {
      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0)
      }
    }

    let rafId = 0
    const onFocusIn = (ev: FocusEvent) => {
      const target = ev.target
      if (!(target instanceof HTMLElement)) return
      if (!/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) && !target.isContentEditable) return
      resetWindowScroll()
      cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        resetWindowScroll()
        sync()
      })
    }

    const onViewportScroll = () => {
      resetWindowScroll()
      sync()
    }

    sync()
    const vv = window.visualViewport
    vv?.addEventListener('resize', sync)
    vv?.addEventListener('scroll', onViewportScroll)
    window.addEventListener('resize', sync)
    window.addEventListener('orientationchange', sync)
    document.addEventListener('focusin', onFocusIn)

    return () => {
      cancelAnimationFrame(rafId)
      vv?.removeEventListener('resize', sync)
      vv?.removeEventListener('scroll', onViewportScroll)
      window.removeEventListener('resize', sync)
      window.removeEventListener('orientationchange', sync)
      document.removeEventListener('focusin', onFocusIn)
      rootStyle.removeProperty('--vvh')
      rootStyle.removeProperty('--vv-top')
    }
  }, [])
}
