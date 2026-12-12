/** 可沉淀多步工作流配方页签：浏览内置/自定义 /xxx 配方、一键启动、编辑与保存沉淀草稿。 */
import { Play, Plus, RotateCcw, Save, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { WorkflowRecipe, WorkspaceDef } from '../../types'

const NEW_RECIPE_TEMPLATE: Omit<WorkflowRecipe, 'builtin' | 'overridden'> = {
  id: 'my-flow',
  name: '自定义多 AI 协同流',
  description: '先只读分析方案，再交由执行位隔离实现',
  steps: [
    { kind: 'agent', id: 'plan', label: '分析方案', profile: 'ideator', mode: 'readonly', prompt: '分析需求并输出实现计划：\n\n{{input}}' },
    { kind: 'gate', id: 'confirm', label: '老板拍板', showStepOutput: 'plan', question: '确认方案后开始编码？' },
    { kind: 'agent', id: 'code', label: '隔离实现', profile: 'executor', mode: 'coding', editMode: 'worktree', prompt: '按方案实现：\n{{steps.plan.output}}\n补充：{{gate.confirm.note}}' },
  ],
}

export function WorkflowRecipesTab(props: {
  readonly recipes: readonly WorkflowRecipe[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly initialDraft?: WorkflowRecipe | null
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
  readonly onStartedRun: () => void
  readonly onConsumeDraft: () => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editId, setEditId] = useState('')
  const [editName, setEditName] = useState('')
  const [editDesc, setEditDesc] = useState('')
  const [editStepsJson, setEditStepsJson] = useState('')
  const [runInput, setRunInput] = useState('')
  const [runWsId, setRunWsId] = useState(props.workspaces[0]?.id ?? '')
  const [busy, setBusy] = useState(false)

  const openEditor = (r: Omit<WorkflowRecipe, 'builtin' | 'overridden'>) => {
    setSelectedId(r.id)
    setEditId(r.id)
    setEditName(r.name)
    setEditDesc(r.description)
    setEditStepsJson(JSON.stringify(r.steps, null, 2))
  }

  useEffect(() => {
    if (props.initialDraft) {
      openEditor(props.initialDraft)
      props.onMessage(`已载入沉淀草稿「/${props.initialDraft.id}」，微调后点击保存即可永久复用`)
      props.onConsumeDraft()
    }
  }, [props.initialDraft])

  const saveEditor = async () => {
    const cleanId = editId.trim().toLowerCase()
    if (!cleanId) { props.onMessage('请填写工作流 ID（小写字母与连字符）'); return }
    setBusy(true); props.onMessage('')
    try {
      const steps = JSON.parse(editStepsJson) as readonly Record<string, unknown>[]
      await api.saveWorkflow(cleanId, { id: cleanId, name: editName.trim() || cleanId, description: editDesc.trim(), steps })
      props.onMessage(`已保存工作流 /${cleanId}，现在可在主输入框敲 /${cleanId} 直接调用`)
      setSelectedId(null)
      props.onRefresh()
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally { setBusy(false) }
  }

  const deleteOrReset = async (r: WorkflowRecipe) => {
    try {
      const res = await api.deleteWorkflow(r.id)
      props.onMessage(res.restoredBuiltin ? `已恢复 /${r.id} 为内置默认配方` : `已删除工作流 /${r.id}`)
      props.onRefresh()
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const runRecipe = async (id: string) => {
    if (!runInput.trim()) { props.onMessage('请先填写本次工作流要处理的任务/问题'); return }
    setBusy(true); props.onMessage('')
    try {
      await api.runWorkflow(id, { input: runInput.trim(), ...(runWsId ? { workspaceId: runWsId } : {}) })
      setRunInput('')
      props.onRefresh()
      props.onStartedRun()
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally { setBusy(false) }
  }

  if (selectedId !== null) {
    return (
      <div className="field">
        <div className="topbar-group">
          <strong>编辑工作流配方</strong>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setSelectedId(null)}>返回列表</button>
        </div>
        <div className="field-row">
          <input className="input mono" value={editId} onChange={e => setEditId(e.target.value)} placeholder="命令 ID（如 my-ship）" />
          <input className="input" value={editName} onChange={e => setEditName(e.target.value)} placeholder="工作流名称" />
        </div>
        <input className="input" value={editDesc} onChange={e => setEditDesc(e.target.value)} placeholder="一句话说明用途" />
        <label className="field-label">步骤定义 JSON（支持 agent / parallel / gate、skipIfSameTargetAs 与 {'{{input}}'} 模板）</label>
        <textarea className="wf-json-editor mono" rows={13} value={editStepsJson} onChange={e => setEditStepsJson(e.target.value)} />
        <div className="topbar-group">
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void saveEditor()}>
            <Save size={13} /> 保存为 /{editId || 'id'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedId(null)}>取消</button>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="field">
        <div className="topbar-group">
          <input className="input" value={runInput} onChange={e => setRunInput(e.target.value)} placeholder="输入任务或问题，点击下方任意配方的「运行」直接启动…" />
          {props.workspaces.length > 0 && (
            <select className="select select-sm" value={runWsId} onChange={e => setRunWsId(e.target.value)}>
              {props.workspaces.map(w => <option key={w.id} value={w.id}>{w.id}</option>)}
            </select>
          )}
          <button type="button" className="btn btn-primary btn-sm" onClick={() => openEditor(NEW_RECIPE_TEMPLATE)}>
            <Plus size={13} /> 新建配方
          </button>
        </div>
      </div>

      <div className="gov-list">
        {props.recipes.map(r => (
          <div key={r.id} className="gov-row">
            <div className="gov-row-main">
              <span className="gov-row-title">
                <span className="pill mono">/{r.id}</span> {r.name}
                {r.builtin && <span className="pill pill-slate">{r.overridden ? '已定制' : '内置'}</span>}
              </span>
              <span className="gov-row-sub">
                {r.description || `${r.steps.length} 步`} · 步骤：{r.steps.map(s => String(s.label ?? s.id ?? '')).join(' → ')}
              </span>
            </div>
            <div className="topbar-group">
              <button type="button" className="btn btn-primary btn-xs" disabled={busy} onClick={() => void runRecipe(r.id)}>
                <Play size={12} /> 运行
              </button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => openEditor(r)}>编辑</button>
              {(!r.builtin || r.overridden) && (
                <button type="button" className="btn btn-ghost btn-xs" title={r.overridden ? '恢复内置' : '删除'} onClick={() => void deleteOrReset(r)}>
                  {r.overridden ? <RotateCcw size={12} /> : <Trash2 size={12} />}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
