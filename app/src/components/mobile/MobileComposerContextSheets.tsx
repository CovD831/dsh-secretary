/** 手机端总秘输入栏工作区限定与添加文件夹底部抽屉。 */
import { Check, FolderGit2, FolderPlus, Sparkles, X } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api } from '../../lib/api'
import type { ComposerContextProps } from '../composer/types'

export function MobileWorkspaceSheet(props: {
  readonly context: ComposerContextProps
  readonly onClose: () => void
}) {
  const ctx = props.context
  const [showManual, setShowManual] = useState(!ctx.isLoopback)
  const [manualPath, setManualPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const pickNative = async () => {
    setBusy(true); setErr('')
    try {
      const res = await api.pickDirectory()
      if (res.cancelled) return
      if (!res.supported || res.busy) { setShowManual(true); setErr(res.reason ?? '请在下方输入本机目录路径'); return }
      const p = res.probe
      if (p?.exists && p.isDirectory) {
        const added = await ctx.onAddWorkspaceFolder({ path: p.path, id: p.suggestedId, ...(p.currentBranch ? { baseBranch: p.currentBranch } : {}), editMode: p.suggestedEditMode })
        ctx.onToast(added.existed ? `已选中 ${added.workspace.id}` : `已添加工作区 ${added.workspace.id}`)
        props.onClose()
      } else {
        setShowManual(true); setErr(p?.error ?? res.reason ?? '目录无效')
      }
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const submitManual = async (e: FormEvent) => {
    e.preventDefault()
    if (!manualPath.trim()) { setErr('请输入文件夹绝对路径'); return }
    setBusy(true); setErr('')
    try {
      const added = await ctx.onAddWorkspaceFolder({ path: manualPath.trim(), editMode: 'auto' })
      ctx.onToast(added.existed ? `已选中 ${added.workspace.id}` : `已添加工作区 ${added.workspace.id}`)
      props.onClose()
    } catch (e2) { setErr(e2 instanceof Error ? e2.message : String(e2)) }
    finally { setBusy(false) }
  }

  return (
    <div className="mob-sheet-backdrop" onClick={props.onClose}>
      <div className="mob-sheet" role="dialog" aria-modal="true" aria-label="指定工作区" onClick={e => e.stopPropagation()}>
        <div className="mob-sheet-head">
          <strong className="mob-sheet-title">指定工作区</strong>
          <button type="button" className="btn btn-ghost mob-head-icon-btn" onClick={props.onClose}><X size={16} /></button>
        </div>
        <div className="mob-sheet-body">
          <button type="button" className={`mob-action-row${!ctx.selectedWorkspaceId ? ' is-active' : ''}`} onClick={() => { ctx.onSelectWorkspace(undefined); props.onClose() }}>
            <Sparkles size={15} />
            <span className="mob-nav-item-main">
              <span className="mob-nav-item-title">自动匹配</span>
              <span className="mob-nav-item-sub">根据对话内容自动识别项目</span>
            </span>
            {!ctx.selectedWorkspaceId && <Check size={15} />}
          </button>

          {ctx.workspaces.map(w => {
            const active = ctx.selectedWorkspaceId === w.id
            return (
              <button key={w.id} type="button" className={`mob-action-row${active ? ' is-active' : ''}`} onClick={() => { ctx.onSelectWorkspace(w.id); props.onClose() }}>
                <FolderGit2 size={15} />
                <span className="mob-nav-item-main">
                  <span className="mob-nav-item-title mono">{w.id}</span>
                  <span className="mob-nav-item-sub mono">{w.repository}</span>
                </span>
                {active && <Check size={15} />}
              </button>
            )
          })}

          <div className="mob-sheet-sec">
            <div className="mob-sheet-actions">
              {ctx.isLoopback && (
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void pickNative()}>
                  <FolderPlus size={14} /> 选本机目录
                </button>
              )}
              <button type="button" className="btn btn-sm" onClick={() => setShowManual(v => !v)}>
                {showManual ? '收起路径输入' : '输入目录路径'}
              </button>
            </div>
            {showManual && (
              <form className="composer-ws-manual-form" onSubmit={e => void submitManual(e)}>
                <input className="input input-sm mono" value={manualPath} onChange={e => setManualPath(e.target.value)} placeholder="~/Desktop/my-project" disabled={busy} />
                <button type="submit" className="btn btn-primary btn-xs" disabled={busy || !manualPath.trim()}>添加</button>
              </form>
            )}
            {err && <div className="composer-pop-error">{err}</div>}
          </div>
        </div>
      </div>
    </div>
  )
}
