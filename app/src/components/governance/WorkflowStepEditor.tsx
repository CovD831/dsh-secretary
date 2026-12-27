/** 工作流步骤参数编辑器：支持 agent / parallel 分支（1–5 路）/ gate 门禁编辑、前置引用过滤与模板芯片光标插入。 */
import { Plus, Trash2 } from 'lucide-react'
import { useRef } from 'react'
import {
  addParallelBranch, changeWorkflowStepKind, listAvailableTemplateChips, listPrecedingSteps,
  removeParallelBranch, updateParallelBranch, updateWorkflowStep,
  type EditableAgentBranch, type EditableWorkflowStep, type TemplateChip, type WorkflowSelection, type WorkflowStepKind,
} from '../../lib/workflow-rail'

const PROFILE_PRESETS = ['ideator', 'lead', 'executor', 'reviewer'] as const
const CAPABILITY_OPTIONS = ['gflow', 'colab', 'web', 'github', 'cloudflare', 'ego', 'desktop'] as const
const CAPABILITY_LABELS: Partial<Record<(typeof CAPABILITY_OPTIONS)[number], string>> = { ego: '受控浏览器', desktop: '受控桌面' }

function BranchFieldsEditor(props: {
  readonly branch: EditableAgentBranch
  readonly idLabel: string
  readonly allowSkipSameTarget: boolean
  readonly precedingAgents: readonly EditableWorkflowStep[]
  readonly chips: readonly TemplateChip[]
  readonly onUpdate: (patch: Partial<EditableAgentBranch>) => void
  readonly onRenameId: (nextId: string) => void
}) {
  const { branch, precedingAgents } = props
  const promptRef = useRef<HTMLTextAreaElement | null>(null)
  const cursorRef = useRef<{ readonly start: number; readonly end: number } | null>(null)
  const caps = branch.capabilities ?? []

  const syncCursor = () => {
    const el = promptRef.current
    if (el) cursorRef.current = { start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length }
  }

  const insertChip = (expr: string) => {
    const el = promptRef.current, cur = branch.prompt
    const pos = document.activeElement === el && el ? { start: el.selectionStart ?? cur.length, end: el.selectionEnd ?? cur.length } : cursorRef.current
    const next = pos ? `${cur.slice(0, pos.start)}${expr}${cur.slice(pos.end)}` : `${cur}${cur && !cur.endsWith('\n') && !cur.endsWith(' ') ? ' ' : ''}${expr}`
    const caret = pos ? pos.start + expr.length : next.length
    cursorRef.current = { start: caret, end: caret }
    props.onUpdate({ prompt: next })
    requestAnimationFrame(() => { if (promptRef.current) { promptRef.current.focus(); promptRef.current.setSelectionRange(caret, caret) } })
  }

  const toggleCap = (cap: string) => props.onUpdate({ capabilities: caps.includes(cap) ? caps.filter(c => c !== cap) : [...caps, cap] })

  return (
    <>
      <div className="field-row">
        <label className="field"><span className="field-label">{props.idLabel}</span>
          <input className="input input-sm mono" aria-label={props.idLabel} value={branch.id} onChange={e => props.onRenameId(e.target.value)} />
        </label>
        <label className="field"><span className="field-label">显示名称</span>
          <input className="input input-sm" aria-label="显示名称" value={branch.label ?? ''} onChange={e => props.onUpdate({ label: e.target.value })} placeholder="可选" />
        </label>
      </div>

      <div className="field">
        <span className="field-label">工位预设</span>
        <div className="wf-preset-row">
          {PROFILE_PRESETS.map(p => (
            <button key={p} type="button" className={`btn btn-xs${branch.profile === p ? ' btn-primary' : ' btn-ghost'}`} aria-pressed={branch.profile === p} onClick={() => props.onUpdate({ profile: p })}>{p}</button>
          ))}
        </div>
        <input className="input input-sm mono" aria-label="工位预设" value={branch.profile} onChange={e => props.onUpdate({ profile: e.target.value })} placeholder="自定义 profile ID" />
      </div>

      <div className="field-row">
        <label className="field"><span className="field-label">执行模式</span>
          <select className="select select-sm" aria-label="执行模式" value={branch.mode} onChange={e => props.onUpdate({ mode: e.target.value === 'coding' ? 'coding' : 'readonly' })}>
            <option value="readonly">readonly（只读分析）</option>
            <option value="coding">coding（允许改动代码）</option>
          </select>
        </label>
        {branch.mode === 'coding' && (
          <label className="field"><span className="field-label">工作区策略</span>
            <select className="select select-sm" aria-label="工作区策略" value={branch.editMode ?? ''} onChange={e => props.onUpdate({ editMode: e.target.value === 'worktree' || e.target.value === 'in-place' ? e.target.value : undefined })}>
              <option value="">默认</option>
              <option value="worktree">worktree（隔离分支）</option>
              <option value="in-place">in-place（就地执行）</option>
            </select>
          </label>
        )}
      </div>

      <div className="field">
        <span className="field-label">能力包</span>
        <div className="wf-cap-row">
          {CAPABILITY_OPTIONS.map(cap => (
            <label key={cap} className={`check-label${CAPABILITY_LABELS[cap] ? '' : ' mono'}`} title={CAPABILITY_LABELS[cap] ? '受控浏览器桥接' : undefined}><input type="checkbox" checked={caps.includes(cap)} onChange={() => toggleCap(cap)} /> {CAPABILITY_LABELS[cap] ?? cap}</label>
          ))}
        </div>
      </div>

      <div className={props.allowSkipSameTarget ? 'field-row' : 'field'}>
        <label className="field"><span className="field-label">复用工作目录</span>
          <select className="select select-sm mono" aria-label="复用工作目录" value={branch.cwdFromStep ?? ''} onChange={e => props.onUpdate({ cwdFromStep: e.target.value || undefined })}>
            <option value="">默认工作区根目录</option>
            {precedingAgents.map(a => <option key={a.id} value={a.id}>{a.id} ({a.label || a.id})</option>)}
          </select>
        </label>
        {props.allowSkipSameTarget && (
          <label className="field"><span className="field-label">同源自动折叠</span>
            <select className="select select-sm mono" aria-label="同源自动折叠" value={branch.skipIfSameTargetAs ?? ''} onChange={e => props.onUpdate({ skipIfSameTargetAs: e.target.value || undefined })}>
              <option value="">不折叠</option>
              {precedingAgents.map(a => <option key={a.id} value={a.id}>{a.id} ({a.label || a.id})</option>)}
            </select>
          </label>
        )}
      </div>

      <div className="field">
        <span className="field-label">Prompt 提示词与变量插入</span>
        <div className="wf-chip-bar" role="group" aria-label="可用模板变量">
          {props.chips.map(ch => (
            <button key={ch.expr} type="button" className="btn btn-ghost btn-xs mono wf-var-chip" title={ch.label} onClick={() => insertChip(ch.expr)}>{ch.expr}</button>
          ))}
        </div>
        <textarea
          ref={promptRef} className="wf-json-editor mono" rows={5} aria-label="Prompt 提示词" value={branch.prompt}
          onFocus={syncCursor} onBlur={syncCursor} onSelect={syncCursor} onClick={syncCursor} onKeyUp={syncCursor}
          onChange={e => { syncCursor(); props.onUpdate({ prompt: e.target.value }) }}
        />
      </div>
    </>
  )
}

export function WorkflowStepEditor(props: {
  readonly steps: readonly EditableWorkflowStep[]
  readonly selection: WorkflowSelection | null
  readonly onChangeSteps: (next: EditableWorkflowStep[]) => void
  readonly onSelect: (sel: WorkflowSelection | null) => void
}) {
  const stepIndex = props.selection ? props.steps.findIndex(s => s.id === props.selection!.stepId) : -1
  const step = stepIndex >= 0 ? props.steps[stepIndex] : undefined
  if (!step || stepIndex < 0) return <div className="wf-editor-empty muted">点击左侧任意步骤或并行分支进行编辑。</div>

  const precedingAgents = listPrecedingSteps(props.steps, stepIndex, ['agent'])
  const precedingOutputs = listPrecedingSteps(props.steps, stepIndex, ['agent', 'parallel'])
  const chips = listAvailableTemplateChips(props.steps, stepIndex)
  const activeBranchIdx = step.kind === 'parallel' ? Math.max(0, step.branches.findIndex(b => b.id === props.selection?.branchId)) : 0
  const activeBranch = step.kind === 'parallel' ? step.branches[activeBranchIdx] : undefined

  const handleKindChange = (nextKind: WorkflowStepKind) => {
    const next = changeWorkflowStepKind(props.steps, stepIndex, nextKind)
    props.onChangeSteps(next)
    const updated = next[stepIndex]
    if (updated?.kind === 'parallel') props.onSelect({ stepId: updated.id, branchId: updated.branches[0]?.id })
    else if (updated) props.onSelect({ stepId: updated.id })
  }

  return (
    <div className="wf-step-editor">
      <div className="gov-section-head">
        <span className="gov-section-title">步骤 #{stepIndex + 1} 参数</span>
        <select className="select select-sm wf-kind-select" aria-label="步骤类型" value={step.kind} onChange={e => handleKindChange(e.target.value as WorkflowStepKind)}>
          <option value="agent">agent（单工位执行）</option>
          <option value="parallel">parallel（并行会诊）</option>
          <option value="check">check（零 Token 脚本校验）</option>
          <option value="gate">gate（老板拍板门）</option>
        </select>
      </div>

      {step.kind === 'agent' && (
        <BranchFieldsEditor
          branch={step} idLabel="步骤 ID" allowSkipSameTarget precedingAgents={precedingAgents} chips={chips}
          onUpdate={patch => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, patch))}
          onRenameId={nextId => { props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { id: nextId })); props.onSelect({ stepId: nextId }) }}
        />
      )}

      {step.kind === 'parallel' && (
        <>
          <div className="field-row">
            <label className="field"><span className="field-label">并行组 ID</span>
              <input className="input input-sm mono" aria-label="并行组 ID" value={step.id} onChange={e => {
                props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { id: e.target.value }))
                props.onSelect({ stepId: e.target.value, branchId: activeBranch?.id })
              }} />
            </label>
            <label className="field"><span className="field-label">并行组名称</span>
              <input className="input input-sm" aria-label="并行组名称" value={step.label ?? ''} onChange={e => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { label: e.target.value }))} placeholder="可选" />
            </label>
          </div>

          <div className="wf-branch-tabs">
            {step.branches.map((br, bi) => (
              <button key={`${bi}-${br.id}`} type="button" className={`btn btn-xs${bi === activeBranchIdx ? ' btn-primary' : ' btn-ghost'}`} onClick={() => props.onSelect({ stepId: step.id, branchId: br.id })}>
                {br.label || br.id}
              </button>
            ))}
            <button type="button" className="btn btn-ghost btn-xs" disabled={step.branches.length >= 5} onClick={() => {
              const next = addParallelBranch(props.steps, stepIndex)
              props.onChangeSteps(next)
              const added = next[stepIndex]?.kind === 'parallel' ? next[stepIndex].branches.at(-1) : undefined
              if (added) props.onSelect({ stepId: step.id, branchId: added.id })
            }}><Plus size={11} /> 添加分支</button>
            <button type="button" className="btn btn-ghost btn-xs" aria-label="删除当前分支" disabled={step.branches.length <= 1} onClick={() => {
              const next = removeParallelBranch(props.steps, stepIndex, activeBranchIdx)
              props.onChangeSteps(next)
              const fallback = next[stepIndex]?.kind === 'parallel' ? next[stepIndex].branches[Math.max(0, activeBranchIdx - 1)] : undefined
              props.onSelect({ stepId: step.id, ...(fallback ? { branchId: fallback.id } : {}) })
            }}><Trash2 size={11} /> 删除分支</button>
          </div>

          {activeBranch && (
            <BranchFieldsEditor
              branch={activeBranch} idLabel="分支 ID" allowSkipSameTarget={false} precedingAgents={precedingAgents} chips={chips}
              onUpdate={patch => props.onChangeSteps(updateParallelBranch(props.steps, stepIndex, activeBranchIdx, patch))}
              onRenameId={nextId => { props.onChangeSteps(updateParallelBranch(props.steps, stepIndex, activeBranchIdx, { id: nextId })); props.onSelect({ stepId: step.id, branchId: nextId }) }}
            />
          )}
        </>
      )}

      {step.kind === 'check' && (
        <>
          <div className="field-row">
            <label className="field"><span className="field-label">步骤 ID</span>
              <input className="input input-sm mono" aria-label="步骤 ID" value={step.id} onChange={e => {
                props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { id: e.target.value })); props.onSelect({ stepId: e.target.value })
              }} />
            </label>
            <label className="field"><span className="field-label">显示名称</span>
              <input className="input input-sm" aria-label="显示名称" value={step.label ?? ''} onChange={e => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { label: e.target.value }))} placeholder="可选" />
            </label>
          </div>
          <div className="field-row">
            <label className="field"><span className="field-label">复用工作目录</span>
              <select className="select select-sm mono" aria-label="复用工作目录" value={step.cwdFromStep ?? ''} onChange={e => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { cwdFromStep: e.target.value || undefined }))}>
                <option value="">默认工作区根目录</option>
                {precedingAgents.map(a => <option key={a.id} value={a.id}>{a.id} ({a.label || a.id})</option>)}
              </select>
            </label>
            <label className="field"><span className="field-label">超时秒数</span>
              <input className="input input-sm mono" type="number" min={1} max={600} aria-label="超时秒数" value={step.timeoutSeconds ?? ''} onChange={e => {
                const n = Number(e.target.value)
                props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { timeoutSeconds: e.target.value && Number.isInteger(n) ? n : undefined }))
              }} placeholder="默认 120" />
            </label>
          </div>
          <div className="field-row">
            <label className="field"><span className="field-label">失败打回步骤</span>
              <select className="select select-sm mono" aria-label="失败打回步骤" value={step.reworkToStep ?? ''} onChange={e => {
                const rw = e.target.value || undefined
                props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { reworkToStep: rw, maxReworks: rw ? (step.maxReworks ?? 1) : undefined }))
              }}>
                <option value="">不打回（直接失败）</option>
                {precedingAgents.map(a => <option key={a.id} value={a.id}>{a.id} ({a.label || a.id})</option>)}
              </select>
            </label>
            <label className="field"><span className="field-label">返工上限</span>
              <select className="select select-sm mono" aria-label="返工上限" disabled={!step.reworkToStep} value={String(step.maxReworks ?? 1)} onChange={e => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { maxReworks: Number(e.target.value) === 2 ? 2 : 1 }))}>
                <option value="1">最多 1 次</option>
                <option value="2">最多 2 次</option>
              </select>
            </label>
          </div>
          <label className="field"><span className="field-label">校验命令</span>
            <textarea className="wf-json-editor mono" rows={3} aria-label="校验命令" value={step.command} onChange={e => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { command: e.target.value }))} placeholder="例如：pnpm typecheck && pnpm test" />
          </label>
        </>
      )}

      {step.kind === 'gate' && (
        <>
          <div className="field-row">
            <label className="field"><span className="field-label">门禁 ID</span>
              <input className="input input-sm mono" aria-label="门禁 ID" value={step.id} onChange={e => {
                props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { id: e.target.value })); props.onSelect({ stepId: e.target.value })
              }} />
            </label>
            <label className="field"><span className="field-label">门禁名称</span>
              <input className="input input-sm" aria-label="门禁名称" value={step.label ?? ''} onChange={e => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { label: e.target.value }))} placeholder="可选" />
            </label>
          </div>
          <label className="field"><span className="field-label">审阅前置输出</span>
            <select className="select select-sm mono" aria-label="审阅前置输出" value={step.showStepOutput ?? ''} onChange={e => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { showStepOutput: e.target.value || undefined }))}>
              <option value="">不附带前置输出</option>
              {precedingOutputs.map(p => <option key={p.id} value={p.id}>{p.id} ({p.label || p.id})</option>)}
            </select>
          </label>
          <div className="field-row">
            <label className="field"><span className="field-label">驳回打回步骤</span>
              <select className="select select-sm mono" aria-label="驳回打回步骤" value={step.reworkToStep ?? ''} onChange={e => {
                const rw = e.target.value || undefined
                props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { reworkToStep: rw, maxReworks: rw ? (step.maxReworks ?? 1) : undefined }))
              }}>
                <option value="">不打回（直接中止）</option>
                {precedingAgents.map(a => <option key={a.id} value={a.id}>{a.id} ({a.label || a.id})</option>)}
              </select>
            </label>
            <label className="field"><span className="field-label">返工上限</span>
              <select className="select select-sm mono" aria-label="返工上限" disabled={!step.reworkToStep} value={String(step.maxReworks ?? 1)} onChange={e => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { maxReworks: Number(e.target.value) === 2 ? 2 : 1 }))}>
                <option value="1">最多 1 次</option>
                <option value="2">最多 2 次</option>
              </select>
            </label>
          </div>
          <label className="check-label">
            <input type="checkbox" checked={step.authorizesSpend === true} onChange={e => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { authorizesSpend: e.target.checked ? true : undefined }))} />
            扣费 / 高危授权门
          </label>
          <label className="field"><span className="field-label">门禁提问</span>
            <textarea className="wf-json-editor" rows={3} aria-label="门禁提问" value={step.question} onChange={e => props.onChangeSteps(updateWorkflowStep(props.steps, stepIndex, { question: e.target.value }))} />
          </label>
        </>
      )}
    </div>
  )
}
