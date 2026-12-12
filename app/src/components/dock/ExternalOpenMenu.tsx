/** 一键外部原生应用打开菜单（Cursor / VS Code / Zed / Ghostty / Terminal / Finder）。 */
import { ChevronDown, ExternalLink, FolderOpen, Terminal } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import type { ExternalAppTarget } from '../../types'

const APPS: readonly { readonly id: ExternalAppTarget; readonly label: string }[] = [
  { id: 'cursor', label: '在 Cursor 打开' },
  { id: 'vscode', label: '在 VS Code 打开' },
  { id: 'zed', label: '在 Zed 打开' },
  { id: 'ghostty', label: '在 Ghostty 终端打开' },
  { id: 'terminal', label: '在系统 Terminal 打开' },
  { id: 'finder', label: '在 Finder 中显示' },
]

export function ExternalOpenMenu(props: {
  readonly threadId?: string
  readonly workspaceId?: string
  readonly onToast: (msg: string) => void
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  const launch = async (app: ExternalAppTarget) => {
    setOpen(false)
    try {
      await api.openExternal({ app, ...(props.threadId ? { threadId: props.threadId } : {}), ...(props.workspaceId ? { workspaceId: props.workspaceId } : {}) })
      props.onToast(`已在 ${app} 打开工作目录`)
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div ref={wrapRef} className="menu-wrap">
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(v => !v)} title="用原生编辑器或终端打开当前目录">
        <ExternalLink size={13} /> 打开 <ChevronDown size={12} />
      </button>
      {open && (
        <div className="dropdown-menu">
          {APPS.map(a => (
            <button key={a.id} type="button" className="dropdown-item" onClick={() => void launch(a.id)}>
              <span>{a.label}</span>
              {a.id === 'finder' ? <FolderOpen size={13} /> : <Terminal size={13} />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
