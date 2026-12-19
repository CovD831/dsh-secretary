/** 任务详情「代码变更」页签：Diff + 行内批量批注返工 + 单文件回滚 + 合并预检 / 一键变基解冲突。 */
import { GitMerge } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import { isTaskUnmergedWorktree } from '../../lib/summary-cleaner'
import type { MergePreflight, StructuredDiff, TaskRecord } from '../../types'
import { DiffTableView, type BatchCommentInput } from './DiffTableView'

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function TaskDiffTab(props: {
  readonly task: TaskRecord
  readonly path: string
  readonly onPath: (p: string) => void
  readonly onTaskUpdated: () => void
  readonly onToast: (msg: string) => void
}) {
  const { task, onToast, onTaskUpdated } = props
  const [diff, setDiff] = useState<StructuredDiff | null>(null)
  const [loading, setLoading] = useState(false)
  const [mode, setMode] = useState<'unified' | 'split'>('unified')
  const [check, setCheck] = useState<MergePreflight | null>(null)
  const [armedRevert, setArmedRevert] = useState('')
  const [rebasing, setRebasing] = useState(false)
  const live = isTaskUnmergedWorktree(task)
  const pathRef = useRef(props.path)
  pathRef.current = props.path
  const activeTaskRef = useRef(task.id)
  activeTaskRef.current = task.id

  const load = useCallback(async () => {
    const reqTaskId = task.id
    setDiff(null); setCheck(null); setArmedRevert(''); setLoading(true)
    try {
      const d = await api.getTaskDiff(reqTaskId)
      if (activeTaskRef.current !== reqTaskId) return
      setDiff(d)
      props.onPath(d.files.some(f => f.path === pathRef.current) ? pathRef.current : (d.files[0]?.path ?? ''))
      const nextCheck = live ? await api.getTaskMergeCheck(reqTaskId).catch(() => null) : null
      if (activeTaskRef.current !== reqTaskId) return
      setCheck(nextCheck)
    } catch (e) { if (activeTaskRef.current === reqTaskId) onToast(errMsg(e)) }
    finally { if (activeTaskRef.current === reqTaskId) setLoading(false) }
  }, [task.id, live, onToast, props.onPath])

  useEffect(() => { void load() }, [load])

  const submitComments = async (items: BatchCommentInput[]) => {
    try {
      await api.submitTaskComments(task.id, items.map(i => ({ ...i })))
      onToast(`已将 ${items.length} 条批注打包发回同一 Worktree 返工`)
      onTaskUpdated()
    } catch (e) { onToast(errMsg(e)); throw e }
  }

  const toggleResolve = async (id: string, resolved: boolean) => {
    try { await api.resolveTaskComment(task.id, id, resolved); onTaskUpdated() }
    catch (e) { onToast(errMsg(e)) }
  }

  const revert = async (path: string) => {
    if (armedRevert !== path) { setArmedRevert(path); return }
    setArmedRevert('')
    try { await api.revertTaskFile(task.id, path); onToast(`已回滚 ${path}`); onTaskUpdated(); await load() }
    catch (e) { onToast(errMsg(e)) }
  }

  const rebase = async () => {
    setRebasing(true)
    try { await api.rebaseTask(task.id); onToast('已发起变基并解冲突'); onTaskUpdated(); await load() }
    catch (e) { onToast(errMsg(e)) }
    finally { setRebasing(false) }
  }

  const open = (task.comments ?? []).filter(c => !c.resolved).length

  return (
    <div className="task-tab-body">
      {(task.reworkCount ?? 0) > 0 && <div className="topbar-group"><span className="pill pill-brass mono">已返工 {task.reworkCount} 次</span>{open > 0 && <span className="pill pill-rust mono">待返工批注 {open}</span>}</div>}
      {check && (check.blockers.length > 0 || check.behind > 0 || check.conflicts.length > 0) && (
        <div className="merge-check">
          <div className="topbar-group">
            <span className={`pill ${check.canMerge ? 'pill-brass' : 'pill-rust'}`}><GitMerge size={11} /> {check.canMerge ? '可合并，但需留意' : '暂不可合并'}</span>
            {check.behind > 0 && <span className="pill pill-slate mono">落后 {check.baseBranch} {check.behind} 个提交</span>}
            {check.conflicts.length > 0 && <span className="pill pill-rust mono">冲突 {check.conflicts.length} 个文件</span>}
          </div>
          {check.blockers.map(b => <div key={b} className="muted merge-check-line">{b}</div>)}
          {check.conflicts.map(f => <div key={f} className="mono merge-check-line">{f}</div>)}
          {(check.behind > 0 || check.conflicts.length > 0) && (
            <button type="button" className="btn btn-xs" disabled={rebasing} onClick={() => void rebase()}>
              {rebasing ? '变基中…' : '变基并解冲突'}
            </button>
          )}
        </div>
      )}
      <DiffTableView
        diff={diff}
        loading={loading}
        viewMode={mode}
        onViewModeChange={setMode}
        selectedPath={props.path}
        onSelectPath={props.onPath}
        branch={task.branch}
        canRevertFile={live}
        armedRevertPath={armedRevert}
        onRevertFile={p => void revert(p)}
        canComment={live}
        comments={task.comments}
        onSubmitBatchComments={submitComments}
        onToggleResolveComment={(id, r) => void toggleResolve(id, r)}
        emptyText={task.mode === 'readonly' ? '只读分析任务不产生代码改动。' : '该任务暂无可展示的 Diff 补丁。'}
      />
    </div>
  )
}
