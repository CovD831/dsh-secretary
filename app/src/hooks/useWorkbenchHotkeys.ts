/** 全局快捷键：⌘K 命令面板、⌘B 侧栏、⌘⇧D Dock、⌘, 设置；处理器经 ref 取最新闭包，监听只挂一次。 */
import { useEffect, useRef } from 'react'

export function useWorkbenchHotkeys(handlers: {
  readonly cmdK: () => void
  readonly sidebar: () => void
  readonly dock: () => void
  readonly settings?: () => void
}) {
  const ref = useRef(handlers)
  ref.current = handlers

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      const k = e.key.toLowerCase()
      if (k === 'k') { e.preventDefault(); ref.current.cmdK() }
      else if (k === 'b') { e.preventDefault(); ref.current.sidebar() }
      else if (e.shiftKey && k === 'd') { e.preventDefault(); ref.current.dock() }
      else if (k === ',' && !e.shiftKey) { e.preventDefault(); ref.current.settings?.() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}
