/** 声明式可沉淀多步工作流（Workflow Recipe）与运行实例契约。 */
import { z } from 'zod'
import { CapabilityIdSchema } from '../../policy.ts'
import type { WorkerHarnessId } from '../cli-adapters/types.ts'

export const WORKFLOW_ID_RE = /^[a-z][a-z0-9-]{0,47}$/
export const MAX_WORKFLOW_STEP_REWORKS = 2
const STEP_ID_RE = /^[a-z][a-z0-9_-]{0,40}$/i

export const WorkflowAgentBranchSchema = z.object({
  id: z.string().regex(STEP_ID_RE, '步骤/分支 id 仅允许字母开头与字母数字下划线连字符'),
  label: z.string().trim().min(1).max(80).optional(),
  profile: z.string().trim().min(1).max(60),
  mode: z.enum(['readonly', 'coding']).default('readonly'),
  prompt: z.string().trim().min(1).max(8000),
  editMode: z.enum(['worktree', 'in-place']).optional(),
  capabilities: z.array(CapabilityIdSchema).optional(),
  cwdFromStep: z.string().regex(STEP_ID_RE).optional(),
  skipIfSameTargetAs: z.string().trim().min(1).max(40).optional(),
})
export type WorkflowAgentBranch = z.infer<typeof WorkflowAgentBranchSchema>

export const WorkflowCheckStepSchema = z.object({
  kind: z.literal('check'),
  id: z.string().regex(STEP_ID_RE, '步骤/分支 id 仅允许字母开头与字母数字下划线连字符'),
  label: z.string().trim().min(1).max(80).optional(),
  command: z.string().trim().min(1).max(2000),
  cwdFromStep: z.string().regex(STEP_ID_RE).optional(),
  timeoutSeconds: z.number().int().min(1).max(600).optional(),
  reworkToStep: z.string().regex(STEP_ID_RE).optional(),
  maxReworks: z.number().int().min(1).max(MAX_WORKFLOW_STEP_REWORKS).optional(),
})
export type WorkflowCheckStep = z.infer<typeof WorkflowCheckStepSchema>

export const WorkflowStepSchema = z.discriminatedUnion('kind', [
  WorkflowAgentBranchSchema.extend({ kind: z.literal('agent') }),
  z.object({
    kind: z.literal('parallel'),
    id: z.string().regex(STEP_ID_RE),
    label: z.string().trim().min(1).max(80).optional(),
    branches: z.array(WorkflowAgentBranchSchema).min(1).max(5),
  }),
  z.object({
    kind: z.literal('gate'),
    id: z.string().regex(STEP_ID_RE),
    label: z.string().trim().min(1).max(80).optional(),
    question: z.string().trim().min(1).max(400),
    showStepOutput: z.string().trim().min(1).max(40).optional(),
    authorizesSpend: z.boolean().optional(),
    reworkToStep: z.string().regex(STEP_ID_RE).optional(),
    maxReworks: z.number().int().min(1).max(MAX_WORKFLOW_STEP_REWORKS).optional(),
  }),
  WorkflowCheckStepSchema,
])
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>

export const WorkflowRecipeSchema = z.object({
  id: z.string().regex(WORKFLOW_ID_RE, '工作流 id 仅允许小写字母开头与小写字母/数字/连字符（最长 48 位）'),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).default(''),
  enabled: z.boolean().optional(),
  draftedBy: z.enum(['boss', 'agent']).optional(),
  steps: z.array(WorkflowStepSchema).min(1).max(16),
}).superRefine((recipe, ctx) => {
  const priorAgents = new Set<string>()
  recipe.steps.forEach((step, idx) => {
    if ((step.kind === 'check' || step.kind === 'gate') && step.reworkToStep && !priorAgents.has(step.reworkToStep)) {
      ctx.addIssue({ code: 'custom', path: ['steps', idx, 'reworkToStep'], message: 'reworkToStep 必须指向前置的 agent 步骤' })
    }
    if (step.kind === 'agent') priorAgents.add(step.id)
  })
})
export type WorkflowRecipeInput = z.infer<typeof WorkflowRecipeSchema>

export interface WorkflowRecipe extends WorkflowRecipeInput {
  readonly builtin?: boolean
  readonly overridden?: boolean
  readonly filePath?: string
}

export type WorkflowRunStatus = 'running' | 'waiting_gate' | 'completed' | 'failed' | 'cancelled'
export type WorkflowStepRunStatus = 'pending' | 'running' | 'waiting_gate' | 'completed' | 'skipped' | 'failed' | 'cancelled'

export interface WorkflowBranchRun {
  readonly id: string
  readonly label: string
  readonly profile: string
  readonly resolvedProfileId?: string
  readonly harness?: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly targetKey?: string
  readonly taskId?: string
  readonly status: WorkflowStepRunStatus
  readonly output?: string
  readonly error?: string
}

export interface WorkflowStepRun {
  readonly id: string
  readonly kind: 'agent' | 'parallel' | 'gate' | 'check'
  readonly label: string
  readonly status: WorkflowStepRunStatus
  readonly profile?: string
  readonly resolvedProfileId?: string
  readonly resolvedFromFallback?: boolean
  readonly harness?: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly targetKey?: string
  readonly taskId?: string
  readonly rulingId?: string
  readonly gateNote?: string
  readonly skippedReason?: string
  readonly collapsedFromStepId?: string
  readonly command?: string
  readonly exitCode?: number | null
  readonly reworkToStep?: string
  readonly maxReworks?: number
  readonly reworkCount?: number
  readonly output?: string
  readonly error?: string
  readonly branches?: readonly WorkflowBranchRun[]
  readonly startedAt?: string
  readonly endedAt?: string
}

export interface WorkflowRunRecord {
  readonly id: string
  readonly recipeId: string
  readonly recipeName: string
  readonly input: string
  readonly workspaceId?: string
  readonly cwd?: string
  readonly status: WorkflowRunStatus
  readonly currentStepIndex: number
  readonly steps: readonly WorkflowStepRun[]
  readonly finalOutput?: string
  readonly error?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly endedAt?: string
}

export interface StartWorkflowRunInput {
  readonly recipeId: string
  readonly input: string
  readonly workspaceId?: string
  readonly cwd?: string
}

export function formatTaskDiffForWorkflow(
  delivery?: { readonly changedFiles?: readonly string[]; readonly patches?: readonly { readonly path: string; readonly patch: string }[] },
  maxDiffChars = 12_000,
): { readonly filesText: string; readonly diffText: string } {
  const files = delivery?.changedFiles ?? []
  const filesText = files.length ? files.join('\n') : '（无代码文件改动）'
  const rawDiff = (delivery?.patches ?? []).map(p => p.patch.trim()).filter(Boolean).join('\n\n')
  if (!rawDiff) return { filesText, diffText: '（无可用 git diff，请直接在当前 worktree 中读取改动文件）' }
  const diffText = rawDiff.length <= maxDiffChars ? rawDiff : `${rawDiff.slice(0, maxDiffChars)}\n…(diff 已截断，请在当前 worktree 读取完整文件)`
  return { filesText, diffText }
}

export function interpolateWorkflowTemplate(
  template: string,
  ctx: {
    readonly input: string
    readonly stepOutputs: ReadonlyMap<string, string>
    readonly branchOutputs: ReadonlyMap<string, string>
    readonly gateNotes: ReadonlyMap<string, string>
    readonly stepFiles?: ReadonlyMap<string, string>
    readonly stepDiffs?: ReadonlyMap<string, string>
    readonly reworkFeedback?: string
  },
): string {
  return template.replace(/\{\{\s*([a-z0-9_.-]+)\s*\}\}/gi, (_m, expr: string) => {
    const key = expr.trim()
    if (key === 'input') return ctx.input
    if (key === 'rework.feedback') return ctx.reworkFeedback ?? ''
    const parts = key.split('.')
    if (parts[0] === 'steps' && parts.length === 3) {
      if (parts[2] === 'output') return ctx.stepOutputs.get(parts[1]!) ?? ''
      if (parts[2] === 'files') return ctx.stepFiles?.get(parts[1]!) ?? '（无代码文件改动）'
      if (parts[2] === 'diff') return ctx.stepDiffs?.get(parts[1]!) ?? '（无可用 git diff）'
    }
    if (parts[0] === 'steps' && parts.length === 4 && parts[3] === 'output') return ctx.branchOutputs.get(`${parts[1]!}.${parts[2]!}`) ?? ''
    if (parts[0] === 'gate' && parts.length === 3 && parts[2] === 'note') return ctx.gateNotes.get(parts[1]!) ?? '（无补充意见）'
    return ''
  })
}

export function createInitialStepRuns(recipe: WorkflowRecipe): WorkflowStepRun[] {
  return recipe.steps.map(s => ({
    id: s.id,
    kind: s.kind,
    label: s.label ?? s.id,
    status: 'pending',
    ...(s.kind === 'agent' ? { profile: s.profile } : {}),
    ...(s.kind === 'check' ? { command: s.command } : {}),
    ...((s.kind === 'check' || s.kind === 'gate') && s.reworkToStep ? { reworkToStep: s.reworkToStep, maxReworks: s.maxReworks ?? 1 } : {}),
    ...(s.kind === 'parallel' ? {
      branches: s.branches.map(b => ({ id: b.id, label: b.label ?? b.id, profile: b.profile, status: 'pending' as const })),
    } : {}),
  }))
}
