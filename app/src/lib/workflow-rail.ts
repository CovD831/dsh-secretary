/** 工作流可视化编排轨道的数据模型、双向序列化、引用自清理、模板芯片推导与运行态只读投影。 */
import type { WorkflowRunRecord } from '../types.ts'

export type WorkflowStepKind = 'agent' | 'parallel' | 'gate' | 'check'
export type WorkflowAgentMode = 'readonly' | 'coding'
export type WorkflowEditMode = 'worktree' | 'in-place'

export interface EditableAgentBranch {
  readonly id: string; readonly label?: string; readonly profile: string
  readonly mode: WorkflowAgentMode; readonly prompt: string; readonly editMode?: WorkflowEditMode
  readonly capabilities?: readonly string[]; readonly cwdFromStep?: string; readonly skipIfSameTargetAs?: string
}

export type EditableWorkflowStep =
  | (EditableAgentBranch & { readonly kind: 'agent' })
  | { readonly kind: 'parallel'; readonly id: string; readonly label?: string; readonly branches: readonly EditableAgentBranch[] }
  | { readonly kind: 'gate'; readonly id: string; readonly label?: string; readonly question: string; readonly showStepOutput?: string; readonly authorizesSpend?: boolean; readonly reworkToStep?: string; readonly maxReworks?: number }
  | { readonly kind: 'check'; readonly id: string; readonly label?: string; readonly command: string; readonly cwdFromStep?: string; readonly timeoutSeconds?: number; readonly reworkToStep?: string; readonly maxReworks?: number }

export interface TemplateChip { readonly expr: string; readonly label: string; readonly sourceStepId?: string }
export interface WorkflowSelection { readonly stepId: string; readonly branchId?: string }

export interface WorkflowRailBranchNode {
  readonly id: string; readonly label: string; readonly profile: string
  readonly mode?: WorkflowAgentMode; readonly editMode?: WorkflowEditMode; readonly status?: string
  readonly harness?: string; readonly resolvedProfileId?: string; readonly model?: string
  readonly taskId?: string; readonly cwdFromStep?: string; readonly capabilities?: readonly string[]
  readonly hasOutput?: boolean; readonly error?: string
}

export interface WorkflowRailNode {
  readonly index: number; readonly id: string; readonly kind: WorkflowStepKind; readonly label: string
  readonly status?: string; readonly profile?: string; readonly resolvedProfileId?: string
  readonly resolvedFromFallback?: boolean; readonly mode?: WorkflowAgentMode; readonly editMode?: WorkflowEditMode
  readonly harness?: string; readonly provider?: string; readonly model?: string
  readonly capabilities?: readonly string[]; readonly cwdFromStep?: string; readonly skipIfSameTargetAs?: string
  readonly collapsedFromStepId?: string; readonly skippedReason?: string; readonly showStepOutput?: string
  readonly authorizesSpend?: boolean; readonly question?: string; readonly gateNote?: string
  readonly command?: string; readonly exitCode?: number | null; readonly reworkToStep?: string
  readonly maxReworks?: number; readonly reworkCount?: number
  readonly rulingId?: string; readonly taskId?: string; readonly hasOutput?: boolean
  readonly error?: string; readonly branches?: readonly WorkflowRailBranchNode[]
}

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)
const optReworkCap = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 2 ? v : undefined)
const nextUniqueId = (base: string, used: ReadonlySet<string>) => { let i = 1; while (used.has(`${base}_${i}`)) i += 1; return `${base}_${i}` }

function parseBranch(raw: unknown, allowSkip: boolean): EditableAgentBranch | null {
  if (!isRec(raw) || (raw.mode !== undefined && raw.mode !== 'readonly' && raw.mode !== 'coding')) return null
  if (raw.editMode !== undefined && raw.editMode !== 'worktree' && raw.editMode !== 'in-place') return null
  if (raw.capabilities !== undefined && !Array.isArray(raw.capabilities)) return null
  const mode: WorkflowAgentMode = raw.mode === 'coding' ? 'coding' : 'readonly'
  const editMode = mode === 'coding' && (raw.editMode === 'worktree' || raw.editMode === 'in-place') ? raw.editMode : undefined
  const caps = Array.isArray(raw.capabilities) ? raw.capabilities.filter((c): c is string => typeof c === 'string' && c.trim().length > 0) : []
  const label = optStr(raw.label), cwd = optStr(raw.cwdFromStep), skip = allowSkip ? optStr(raw.skipIfSameTargetAs) : undefined
  return {
    id: typeof raw.id === 'string' ? raw.id : '', profile: typeof raw.profile === 'string' ? raw.profile : '', mode,
    prompt: typeof raw.prompt === 'string' ? raw.prompt : '', ...(label ? { label } : {}), ...(editMode ? { editMode } : {}),
    ...(caps.length ? { capabilities: caps } : {}), ...(cwd ? { cwdFromStep: cwd } : {}), ...(skip ? { skipIfSameTargetAs: skip } : {}),
  }
}

export function parseEditableSteps(stepsOrParsed: unknown): EditableWorkflowStep[] | null {
  let raw: unknown = stepsOrParsed
  if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { return null } }
  if (!Array.isArray(raw)) return null
  const out: EditableWorkflowStep[] = []
  for (const item of raw) {
    if (!isRec(item)) return null
    if (item.kind === 'agent') {
      const b = parseBranch(item, true); if (!b) return null
      out.push({ kind: 'agent', ...b })
    } else if (item.kind === 'parallel') {
      if (!Array.isArray(item.branches)) return null
      const branches: EditableAgentBranch[] = []
      for (const rawBr of item.branches) { const br = parseBranch(rawBr, false); if (!br) return null; branches.push(br) }
      const label = optStr(item.label)
      out.push({ kind: 'parallel', id: typeof item.id === 'string' ? item.id : '', ...(label ? { label } : {}), branches })
    } else if (item.kind === 'gate') {
      if (item.authorizesSpend !== undefined && typeof item.authorizesSpend !== 'boolean') return null
      const label = optStr(item.label), show = optStr(item.showStepOutput), rw = optStr(item.reworkToStep), cap = rw ? optReworkCap(item.maxReworks) : undefined
      out.push({
        kind: 'gate', id: typeof item.id === 'string' ? item.id : '', question: typeof item.question === 'string' ? item.question : '',
        ...(label ? { label } : {}), ...(show ? { showStepOutput: show } : {}), ...(item.authorizesSpend === true ? { authorizesSpend: true } : {}),
        ...(rw ? { reworkToStep: rw } : {}), ...(cap ? { maxReworks: cap } : {}),
      })
    } else if (item.kind === 'check') {
      const label = optStr(item.label), cwd = optStr(item.cwdFromStep), rw = optStr(item.reworkToStep), cap = rw ? optReworkCap(item.maxReworks) : undefined
      const timeout = typeof item.timeoutSeconds === 'number' && Number.isInteger(item.timeoutSeconds) && item.timeoutSeconds >= 1 && item.timeoutSeconds <= 600 ? item.timeoutSeconds : undefined
      out.push({
        kind: 'check', id: typeof item.id === 'string' ? item.id : '', command: typeof item.command === 'string' ? item.command : '',
        ...(label ? { label } : {}), ...(cwd ? { cwdFromStep: cwd } : {}), ...(timeout ? { timeoutSeconds: timeout } : {}),
        ...(rw ? { reworkToStep: rw } : {}), ...(cap ? { maxReworks: cap } : {}),
      })
    } else return null
  }
  return out
}

function serializeBranch(b: EditableAgentBranch, allowSkip: boolean): Record<string, unknown> {
  const mode: WorkflowAgentMode = b.mode === 'coding' ? 'coding' : 'readonly'
  const caps = (b.capabilities ?? []).filter(c => c.trim().length > 0)
  return {
    id: b.id, ...(b.label?.trim() ? { label: b.label } : {}), profile: b.profile, mode,
    ...(mode === 'coding' && b.editMode ? { editMode: b.editMode } : {}), ...(caps.length ? { capabilities: caps } : {}),
    ...(b.cwdFromStep?.trim() ? { cwdFromStep: b.cwdFromStep.trim() } : {}),
    ...(allowSkip && b.skipIfSameTargetAs?.trim() ? { skipIfSameTargetAs: b.skipIfSameTargetAs.trim() } : {}), prompt: b.prompt,
  }
}

export const serializeEditableSteps = (steps: readonly EditableWorkflowStep[]): string => JSON.stringify(steps.map(s => {
  if (s.kind === 'agent') return { kind: 'agent', ...serializeBranch(s, true) }
  if (s.kind === 'parallel') return { kind: 'parallel', id: s.id, ...(s.label?.trim() ? { label: s.label } : {}), branches: s.branches.map(b => serializeBranch(b, false)) }
  const rw = s.reworkToStep?.trim() ? { reworkToStep: s.reworkToStep.trim(), ...(s.maxReworks ? { maxReworks: Math.min(2, Math.max(1, s.maxReworks)) } : {}) } : {}
  if (s.kind === 'check') {
    return { kind: 'check', id: s.id, ...(s.label?.trim() ? { label: s.label } : {}), ...(s.cwdFromStep?.trim() ? { cwdFromStep: s.cwdFromStep.trim() } : {}), ...(s.timeoutSeconds ? { timeoutSeconds: s.timeoutSeconds } : {}), ...rw, command: s.command }
  }
  return { kind: 'gate', id: s.id, ...(s.label?.trim() ? { label: s.label } : {}), ...(s.showStepOutput?.trim() ? { showStepOutput: s.showStepOutput.trim() } : {}), ...(s.authorizesSpend === true ? { authorizesSpend: true } : {}), ...rw, question: s.question }
}), null, 2)

function cleanBranch(b: EditableAgentBranch, priorAgents: ReadonlySet<string>, allowSkip: boolean): EditableAgentBranch {
  const cwd = b.cwdFromStep && priorAgents.has(b.cwdFromStep) ? b.cwdFromStep : undefined
  const skip = allowSkip && b.skipIfSameTargetAs && priorAgents.has(b.skipIfSameTargetAs) ? b.skipIfSameTargetAs : undefined
  const editMode = b.mode === 'coding' ? b.editMode : undefined
  const { cwdFromStep: _c, skipIfSameTargetAs: _s, editMode: _e, ...rest } = b
  return { ...rest, ...(editMode ? { editMode } : {}), ...(cwd ? { cwdFromStep: cwd } : {}), ...(skip ? { skipIfSameTargetAs: skip } : {}) }
}

export function cleanStepReferences(steps: readonly EditableWorkflowStep[]): EditableWorkflowStep[] {
  const priorAgents = new Set<string>(), priorOutputs = new Set<string>()
  return steps.map(s => {
    const id = s.id.trim()
    if (s.kind === 'agent') { const c = cleanBranch(s, priorAgents, true); if (id) { priorAgents.add(id); priorOutputs.add(id) } return { ...c, kind: 'agent' } }
    if (s.kind === 'parallel') { const br = s.branches.map(b => cleanBranch(b, priorAgents, false)); if (id) priorOutputs.add(id); return { ...s, branches: br } }
    if (s.kind === 'check') {
      const cwd = s.cwdFromStep && priorAgents.has(s.cwdFromStep) ? s.cwdFromStep : undefined
      const rw = s.reworkToStep && priorAgents.has(s.reworkToStep) ? s.reworkToStep : undefined
      if (id) priorOutputs.add(id)
      const { cwdFromStep: _c, reworkToStep: _r, maxReworks: _m, ...rest } = s
      return { ...rest, ...(cwd ? { cwdFromStep: cwd } : {}), ...(rw ? { reworkToStep: rw, ...(s.maxReworks ? { maxReworks: s.maxReworks } : {}) } : {}) }
    }
    const show = s.showStepOutput && priorOutputs.has(s.showStepOutput) ? s.showStepOutput : undefined
    const rw = s.reworkToStep && priorAgents.has(s.reworkToStep) ? s.reworkToStep : undefined
    const { showStepOutput: _sh, reworkToStep: _r, maxReworks: _m, ...rest } = s
    return { ...rest, ...(show ? { showStepOutput: show } : {}), ...(rw ? { reworkToStep: rw, ...(s.maxReworks ? { maxReworks: s.maxReworks } : {}) } : {}) }
  })
}

export function insertWorkflowStep(steps: readonly EditableWorkflowStep[], index: number, kind: WorkflowStepKind): EditableWorkflowStep[] {
  if (steps.length >= 16) return [...steps]
  const at = Math.max(0, Math.min(index, steps.length)), used = new Set(steps.map(s => s.id))
  const prevOut = [...steps.slice(0, at)].reverse().find(s => (s.kind === 'agent' || s.kind === 'parallel') && s.id.trim())?.id
  const prevAgent = [...steps.slice(0, at)].reverse().find(s => s.kind === 'agent' && s.id.trim())?.id
  const step: EditableWorkflowStep = kind === 'agent'
    ? { kind: 'agent', id: nextUniqueId('step', used), label: '新步骤', profile: 'executor', mode: 'readonly', prompt: '{{input}}' }
    : kind === 'parallel'
      ? { kind: 'parallel', id: nextUniqueId('parallel', used), label: '并行会诊', branches: [{ id: 'branch_1', label: '视角 1', profile: 'lead', mode: 'readonly', prompt: '{{input}}' }, { id: 'branch_2', label: '视角 2', profile: 'ideator', mode: 'readonly', prompt: '{{input}}' }] }
      : kind === 'check'
        ? { kind: 'check', id: nextUniqueId('check', used), label: '脚本校验', command: 'pnpm test', ...(prevAgent ? { cwdFromStep: prevAgent, reworkToStep: prevAgent, maxReworks: 1 } : {}) }
        : { kind: 'gate', id: nextUniqueId('gate', used), label: '人工拍板', question: '确认继续执行下游步骤？', ...(prevOut ? { showStepOutput: prevOut } : {}) }
  const next = [...steps]; next.splice(at, 0, step); return cleanStepReferences(next)
}

export function moveWorkflowStep(steps: readonly EditableWorkflowStep[], fromIndex: number, toIndex: number): EditableWorkflowStep[] {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= steps.length || toIndex >= steps.length) return [...steps]
  const next = [...steps], [moved] = next.splice(fromIndex, 1)
  if (!moved) return [...steps]
  next.splice(toIndex, 0, moved); return cleanStepReferences(next)
}

export const removeWorkflowStep = (steps: readonly EditableWorkflowStep[], index: number): EditableWorkflowStep[] =>
  index < 0 || index >= steps.length ? [...steps] : cleanStepReferences(steps.filter((_, i) => i !== index))

export function changeWorkflowStepKind(steps: readonly EditableWorkflowStep[], index: number, nextKind: WorkflowStepKind): EditableWorkflowStep[] {
  const prev = steps[index]; if (!prev || prev.kind === nextKind) return [...steps]
  const lbl = prev.label?.trim() ? { label: prev.label } : {}
  const fromBr = (b?: EditableAgentBranch) => ({
    profile: b?.profile || 'executor', mode: b?.mode ?? 'readonly', ...(b?.mode === 'coding' && b.editMode ? { editMode: b.editMode } : {}),
    ...(b?.capabilities?.length ? { capabilities: b.capabilities } : {}), ...(b?.cwdFromStep ? { cwdFromStep: b.cwdFromStep } : {}), prompt: b?.prompt || '{{input}}',
  })
  const converted: EditableWorkflowStep = nextKind === 'gate'
    ? { kind: 'gate', id: prev.id, ...lbl, question: '确认继续执行下游步骤？' }
    : nextKind === 'check'
      ? { kind: 'check', id: prev.id, ...lbl, command: 'pnpm test' }
      : nextKind === 'parallel'
        ? { kind: 'parallel', id: prev.id, ...lbl, branches: [{ id: 'branch_1', ...(prev.kind === 'agent' ? { ...lbl, ...fromBr(prev) } : { label: '分支 1', profile: 'executor', mode: 'readonly', prompt: '{{input}}' }) }] }
        : { kind: 'agent', id: prev.id, ...lbl, ...(prev.kind === 'parallel' ? fromBr(prev.branches[0]) : { profile: 'executor', mode: 'readonly', prompt: '{{input}}' }) }
  return cleanStepReferences(steps.map((s, i) => (i === index ? converted : s)))
}

export function updateWorkflowStep(steps: readonly EditableWorkflowStep[], index: number, patch: Partial<EditableWorkflowStep>): EditableWorkflowStep[] {
  return steps.map((s, i) => {
    if (i !== index) return s
    const m = { ...s, ...patch, kind: s.kind } as EditableWorkflowStep
    if (m.kind === 'agent' && m.mode !== 'coding' && m.editMode) { const { editMode: _e, ...rest } = m; return rest }
    return m
  })
}

export const addParallelBranch = (steps: readonly EditableWorkflowStep[], stepIndex: number): EditableWorkflowStep[] =>
  steps.map((s, i) => (i !== stepIndex || s.kind !== 'parallel' || s.branches.length >= 5) ? s
    : { ...s, branches: [...s.branches, { id: nextUniqueId('branch', new Set(s.branches.map(b => b.id))), label: `视角 ${s.branches.length + 1}`, profile: 'ideator', mode: 'readonly', prompt: '{{input}}' }] })

export const removeParallelBranch = (steps: readonly EditableWorkflowStep[], stepIndex: number, branchIndex: number): EditableWorkflowStep[] =>
  steps.map((s, i) => (i !== stepIndex || s.kind !== 'parallel' || s.branches.length <= 1) ? s : { ...s, branches: s.branches.filter((_, bi) => bi !== branchIndex) })

export function updateParallelBranch(steps: readonly EditableWorkflowStep[], stepIndex: number, branchIndex: number, patch: Partial<EditableAgentBranch>): EditableWorkflowStep[] {
  return steps.map((s, i) => (i !== stepIndex || s.kind !== 'parallel') ? s : {
    ...s,
    branches: s.branches.map((b, bi) => {
      if (bi !== branchIndex) return b
      const { skipIfSameTargetAs: _ignored, ...m } = { ...b, ...patch }
      if (m.mode !== 'coding' && m.editMode) { const { editMode: _e, ...rest } = m; return rest }
      return m
    }),
  })
}

export const listPrecedingSteps = (steps: readonly EditableWorkflowStep[], beforeIndex: number, kinds: readonly WorkflowStepKind[]) =>
  steps.slice(0, Math.max(0, beforeIndex)).filter(s => kinds.includes(s.kind) && s.id.trim().length > 0)

export function listAvailableTemplateChips(steps: readonly EditableWorkflowStep[], beforeIndex: number): TemplateChip[] {
  const chips: TemplateChip[] = [{ expr: '{{input}}', label: '原始输入' }]
  for (const s of steps.slice(0, Math.max(0, beforeIndex))) {
    const sid = s.id.trim(); if (!sid) continue
    const title = s.label?.trim() || sid
    if (s.kind === 'agent') {
      chips.push({ expr: `{{steps.${sid}.output}}`, label: `${title} 输出`, sourceStepId: sid })
      if (s.mode === 'coding') chips.push({ expr: `{{steps.${sid}.files}}`, label: `${title} 改动文件`, sourceStepId: sid }, { expr: `{{steps.${sid}.diff}}`, label: `${title} Diff`, sourceStepId: sid })
    } else if (s.kind === 'parallel') {
      chips.push({ expr: `{{steps.${sid}.output}}`, label: `${title} 汇总`, sourceStepId: sid })
      for (const b of s.branches) if (b.id.trim()) chips.push({ expr: `{{steps.${sid}.${b.id.trim()}.output}}`, label: `${b.label?.trim() || b.id.trim()} 输出`, sourceStepId: sid })
    } else if (s.kind === 'check') {
      chips.push({ expr: `{{steps.${sid}.output}}`, label: `${title} 校验输出`, sourceStepId: sid })
    } else chips.push({ expr: `{{gate.${sid}.note}}`, label: `${title} 批注`, sourceStepId: sid })
  }
  const target = steps[beforeIndex]
  const targetId = target?.kind === 'agent' ? target.id.trim() : ''
  if (targetId && steps.slice(beforeIndex + 1).some(s => (s.kind === 'gate' || s.kind === 'check') && s.reworkToStep?.trim() === targetId)) {
    chips.push({ expr: '{{rework.feedback}}', label: '打回返工意见' })
  }
  return chips
}

const mapEditableBranch = (b: EditableAgentBranch): WorkflowRailBranchNode => ({
  id: b.id, label: b.label?.trim() || b.id, profile: b.profile, mode: b.mode,
  ...(b.mode === 'coding' && b.editMode ? { editMode: b.editMode } : {}),
  ...(b.capabilities?.length ? { capabilities: b.capabilities } : {}), ...(b.cwdFromStep ? { cwdFromStep: b.cwdFromStep } : {}),
})

export const buildRailNodesFromSteps = (steps: readonly EditableWorkflowStep[]): WorkflowRailNode[] => steps.map((s, index) => {
  const label = s.label?.trim() || s.id
  if (s.kind === 'agent') return { ...mapEditableBranch(s), index, kind: 'agent', label, ...(s.skipIfSameTargetAs ? { skipIfSameTargetAs: s.skipIfSameTargetAs } : {}) }
  if (s.kind === 'parallel') return { index, id: s.id, kind: 'parallel', label, branches: s.branches.map(mapEditableBranch) }
  if (s.kind === 'check') return { index, id: s.id, kind: 'check', label, command: s.command, ...(s.cwdFromStep ? { cwdFromStep: s.cwdFromStep } : {}), ...(s.reworkToStep ? { reworkToStep: s.reworkToStep, maxReworks: s.maxReworks ?? 1 } : {}) }
  return { index, id: s.id, kind: 'gate', label, question: s.question, ...(s.showStepOutput ? { showStepOutput: s.showStepOutput } : {}), ...(s.authorizesSpend === true ? { authorizesSpend: true } : {}), ...(s.reworkToStep ? { reworkToStep: s.reworkToStep, maxReworks: s.maxReworks ?? 1 } : {}) }
})

export const buildRailNodesFromRun = (run: WorkflowRunRecord): WorkflowRailNode[] => run.steps.map((s, index) => ({
  index, id: s.id, kind: s.kind, label: s.label || s.id, status: s.status,
  ...(s.profile ? { profile: s.profile } : {}), ...(s.resolvedProfileId ? { resolvedProfileId: s.resolvedProfileId } : {}),
  ...(s.resolvedFromFallback ? { resolvedFromFallback: true } : {}), ...(s.harness ? { harness: s.harness } : {}),
  ...(s.provider ? { provider: s.provider } : {}), ...(s.model ? { model: s.model } : {}),
  ...(s.command ? { command: s.command } : {}), ...(s.exitCode !== undefined ? { exitCode: s.exitCode } : {}),
  ...(s.reworkToStep ? { reworkToStep: s.reworkToStep } : {}), ...(s.maxReworks !== undefined ? { maxReworks: s.maxReworks } : {}),
  ...(s.reworkCount !== undefined ? { reworkCount: s.reworkCount } : {}),
  ...(s.taskId ? { taskId: s.taskId } : {}), ...(s.rulingId ? { rulingId: s.rulingId } : {}),
  ...(s.gateNote !== undefined ? { gateNote: s.gateNote } : {}), ...(s.skippedReason ? { skippedReason: s.skippedReason } : {}),
  ...(s.collapsedFromStepId ? { collapsedFromStepId: s.collapsedFromStepId } : {}), hasOutput: Boolean(s.output?.trim()), ...(s.error ? { error: s.error } : {}),
  ...(s.branches ? {
    branches: s.branches.map(b => ({
      id: b.id, label: b.label || b.id, profile: b.profile, status: b.status, ...(b.resolvedProfileId ? { resolvedProfileId: b.resolvedProfileId } : {}),
      ...(b.harness ? { harness: b.harness } : {}), ...(b.model ? { model: b.model } : {}), ...(b.taskId ? { taskId: b.taskId } : {}),
      hasOutput: Boolean(b.output?.trim()), ...(b.error ? { error: b.error } : {}),
    })),
  } : {}),
}))

export function pickDefaultRunSelection(run: WorkflowRunRecord): WorkflowSelection | null {
  if (run.steps.length === 0) return null
  const hit = run.steps.find(s => s.status === 'waiting_gate')
    ?? run.steps.find(s => s.status === 'running')
    ?? run.steps.find(s => s.status === 'failed')
    ?? [...run.steps].reverse().find(s => Boolean(s.output?.trim()))
    ?? run.steps[0]
  return hit ? { stepId: hit.id } : null
}
