/** 可沉淀多步工作流配方页签：浏览内置/自定义 /xxx 配方、一键启动、实时 Schema 校验 JSON 编辑与只读步骤流程图预览。 */
import { Play, Plus, RotateCcw, Save, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import type { WorkflowRecipe, WorkspaceDef } from '../../types'
import { validateRecipeDraft, type RecipeStepPreview } from './recipe-validate'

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

function StepPreviewCard(props: { readonly step: RecipeStepPreview; readonly index: number }) {
  const { step, index } = props
  const kindPill = step.kind === 'gate' ? 'pill-rust' : step.kind === 'parallel' ? 'pill-brass' : 'pill-sage'
  return (
    <div className="recipe-flow-step">
      <div className="gov-card-head">
        <span className="gov-row-title">
          <span className="muted mono">#{index + 1}</span>{' '}
          <span className={`pill mono ${kindPill}`}>{step.kind}</span>{' '}
          {step.label} <span className="muted mono">({step.id})</span>
        </span>
        <div className="topbar-group">
          {step.profile && <span className="pill mono">@{step.profile}</span>}
          {step.mode && <span className="pill pill-slate mono">{step.mode}{step.editMode ? `/${step.editMode}` : ''}</span>}
          {step.authorizesSpend && <span className="pill pill-rust">扣费授权门</span>}
        </div>
      </div>
      <div className="gov-card-meta mono">
        {step.capabilities?.length ? <span>能力包: [{step.capabilities.join(', ')}]</span> : null}
        {step.cwdFromStep ? <span>复用目录: {step.cwdFromStep}</span> : null}
        {step.skipIfSameTargetAs ? <span>同源折叠: {step.skipIfSameTargetAs}</span> : null}
        {step.showStepOutput ? <span>审阅前置: {step.showStepOutput}</span> : null}
      </div>
      {step.question && <div className="gov-row-sub">门禁提问：{step.question}</div>}
      {step.branches && step.branches.length > 0 && (
        <div className="wf-branches">
          {step.branches.map(b => (
            <div key={b.id} className="wf-branch-row mono">
              <span className="pill">{b.id}</span>
              <span>{b.label}</span>
              <span className="pill pill-slate">@{b.profile}</span>
              <span className="muted">{b.mode}{b.editMode ? `/${b.editMode}` : ''}</span>
              {b.capabilities.length > 0 && <span className="pill pill-brass">+{b.capabilities.join(',+')}</span>}
              {b.cwdFromStep && <span className="muted">cwd←{b.cwdFromStep}</span>}
              {b.skipIfSameTargetAs && <span className="muted">同源折叠:{b.skipIfSameTargetAs}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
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

  const validation = useMemo(
    () => (selectedId === null ? null : validateRecipeDraft({ id: editId, name: editName, description: editDesc, stepsJson: editStepsJson })),
    [selectedId, editId, editName, editDesc, editStepsJson],
  )

  const saveEditor = async () => {
    if (!validation || !validation.ok || !validation.parsedSteps) {
      props.onMessage(validation?.errors[0] ?? '配方校验未通过')
      return
    }
    const cleanId = editId.trim().toLowerCase()
    setBusy(true); props.onMessage('')
    try {
      await api.saveWorkflow(cleanId, { id: cleanId, name: editName.trim(), description: editDesc.trim(), steps: validation.parsedSteps })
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

  const enableRecipe = async (id: string) => {
    setBusy(true); props.onMessage('')
    try {
      await api.setWorkflowEnabled(id, true)
      props.onMessage(`已启用工作流 /${id}`)
      props.onRefresh()
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally { setBusy(false) }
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

  if (selectedId !== null && validation) {
    return (
      <div className="gov-section">
        <div className="gov-section-head">
          <strong className="gov-section-title">编辑工作流配方</strong>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setSelectedId(null)}>返回列表</button>
        </div>
        <div className="field-row">
          <input className="input mono" value={editId} onChange={e => setEditId(e.target.value)} placeholder="命令 ID（如 my-ship）" />
          <input className="input" value={editName} onChange={e => setEditName(e.target.value)} placeholder="工作流名称" />
        </div>
        <input className="input" value={editDesc} onChange={e => setEditDesc(e.target.value)} placeholder="一句话说明用途" />
        <label className="field-label">步骤定义 JSON（支持 agent / parallel / gate、cwdFromStep、authorizesSpend 与 {'{{input}}'} 模板）</label>
        <textarea className="wf-json-editor mono" rows={11} value={editStepsJson} onChange={e => setEditStepsJson(e.target.value)} />

        {!validation.ok && (
          <div className="banner-err">
            <strong>配方校验未通过（{validation.errors.length} 处）</strong>
            <ul className="recipe-err-list mono">
              {validation.errors.slice(0, 8).map((err, i) => <li key={i}>{err}</li>)}
            </ul>
          </div>
        )}

        {validation.steps.length > 0 && (
          <div className="recipe-preview">
            <div className="gov-section-head">
              <span className="field-label">只读步骤流预览（{validation.steps.length} 步）</span>
              <span className={`pill ${validation.ok ? 'pill-sage' : 'pill-rust'}`}>{validation.ok ? 'Schema 通过' : '存在错误'}</span>
            </div>
            {validation.steps.map((st, idx) => (
              <div key={`${st.id}-${idx}`}>
                {idx > 0 && <div className="recipe-flow-arrow">↓</div>}
                <StepPreviewCard step={st} index={idx} />
              </div>
            ))}
          </div>
        )}

        <div className="topbar-group">
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !validation.ok} onClick={() => void saveEditor()}>
            <Save size={13} /> 保存为 /{editId.trim().toLowerCase() || 'id'}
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
                {r.enabled === false && <span className="pill pill-brass">待启用草稿</span>}
              </span>
              <span className="gov-row-sub">
                {r.description || `${r.steps.length} 步`} · 步骤：{r.steps.map(s => String(s.label ?? s.id ?? '')).join(' → ')}
              </span>
            </div>
            <div className="topbar-group">
              {r.enabled === false && (
                <button type="button" className="btn btn-primary btn-xs" disabled={busy} onClick={() => void enableRecipe(r.id)}>
                  启用
                </button>
              )}
              <button type="button" className={r.enabled === false ? 'btn btn-ghost btn-xs' : 'btn btn-primary btn-xs'} disabled={busy || r.enabled === false} onClick={() => void runRecipe(r.id)}>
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
