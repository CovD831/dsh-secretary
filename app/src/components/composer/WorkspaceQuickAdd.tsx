/** 对话框工作区浮层内嵌的快速添加目录表单：支持 macOS 原生选文件夹与手动路径兜底。 */
import { FolderPlus } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api } from '../../lib/api'
import type { WorkspaceDef } from '../../types'

interface WorkspaceQuickAddProps {
  readonly isLoopback: boolean
  readonly onAddFolder: (input: {
    readonly path: string
    readonly id?: string
    readonly baseBranch?: string
    readonly editMode?: 'worktree' | 'in-place' | 'auto'
  }) => Promise<{ readonly workspace: WorkspaceDef; readonly existed: boolean }>
  readonly onDone: (msg: string) => void
}

export function WorkspaceQuickAdd(props: WorkspaceQuickAddProps) {
  const [busy, setBusy] = useState(false)
  const [showManual, setShowManual] = useState(!props.isLoopback)
  const [manualPath, setManualPath] = useState('')
  const [error, setError] = useState('')

  const pickNativeFolder = async () => {
    setBusy(true); setError('')
    try {
      const res = await api.pickDirectory()
      if (res.cancelled) return
      if (!res.supported || res.busy) {
        setShowManual(true)
        setError(res.reason ?? '当前环境不支持原生选目录弹窗，请直接输入路径')
        return
      }
      const p = res.probe
      if (p?.exists && p.isDirectory) {
        const added = await props.onAddFolder({
          path: p.path,
          id: p.suggestedId,
          ...(p.currentBranch ? { baseBranch: p.currentBranch } : {}),
          editMode: p.suggestedEditMode,
        })
        props.onDone(added.existed ? `已选中工作区 ${added.workspace.id}` : `已添加并锁定工作区 ${added.workspace.id}`)
        return
      }
      setShowManual(true)
      setError(p?.error ?? res.reason ?? '未获取到有效目录路径')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const submitManual = async (e: FormEvent) => {
    e.preventDefault()
    const clean = manualPath.trim()
    if (!clean) { setError('请输入本地文件夹绝对路径（如 ~/Desktop/my-project）'); return }
    setBusy(true); setError('')
    try {
      const added = await props.onAddFolder({ path: clean, editMode: 'auto' })
      setManualPath('')
      props.onDone(added.existed ? `已选中工作区 ${added.workspace.id}` : `已添加并锁定工作区 ${added.workspace.id}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="composer-ws-quickadd">
      <div className="composer-ws-quick-actions">
        <button
          type="button" className="composer-pop-item composer-pop-accent"
          data-testid="composer-add-folder-btn" disabled={busy} onClick={() => void pickNativeFolder()}
        >
          <span className="composer-pop-title"><FolderPlus size={13} /> {busy ? '正在打开目录…' : '选择本地文件夹为工作区…'}</span>
        </button>
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setShowManual(v => !v); setError('') }}>
          {showManual ? '收起输入' : '输入路径'}
        </button>
      </div>

      {showManual && (
        <form className="composer-ws-manual-form" onSubmit={e => void submitManual(e)}>
          <input
            className="input input-sm mono"
            data-testid="composer-add-folder-input"
            value={manualPath}
            onChange={e => setManualPath(e.target.value)}
            placeholder="~/Desktop/my-project"
            disabled={busy}
          />
          <button type="submit" className="btn btn-primary btn-xs" data-testid="composer-add-folder-submit" disabled={busy || !manualPath.trim()}>
            添加
          </button>
        </form>
      )}

      {error && <div className="composer-pop-error" role="status">{error}</div>}
    </div>
  )
}
