/** v3 后端配置契约（工作区、角色模型路由、审批与编辑隔离策略）。 */
import { isAbsolute } from 'node:path'
import { z } from 'zod'

export const ApprovalModeSchema = z.enum(['always-ask', 'smart-auto', 'full-trust'])
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>

export const BriefingModeSchema = z.enum(['receipt', 'auto'])
export type BriefingMode = z.infer<typeof BriefingModeSchema>

export const EditModeSchema = z.enum(['worktree', 'in-place'])
export type EditMode = z.infer<typeof EditModeSchema>

export const IsolationTierSchema = z.enum(['I1', 'I2', 'I3', 'I4', 'I5'])

export const WorkerHarnessIdSchema = z.enum(['pi', 'claude', 'codex', 'mcode', 'omp', 'dsh', 'opencode', 'agy', 'gemini'])

export const HarnessEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])

export const CapabilityIdSchema = z.enum(['gflow', 'colab', 'web', 'github', 'cloudflare'])
export type CapabilityId = z.infer<typeof CapabilityIdSchema>

export const CliHarnessOverrideSchema = z.object({
  command: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  effort: HarnessEffortSchema.optional(),
  providerId: z.string().trim().min(1).optional(),
  extraArgs: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  strictIsolation: z.boolean().optional(),
  isolatedHome: z.string().trim().min(1).optional(),
})

export const AgentProfileSchema = z.object({
  label: z.string().trim().min(1).optional(),
  harness: WorkerHarnessIdSchema,
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  effort: HarnessEffortSchema.optional(),
  capabilities: z.array(CapabilityIdSchema).optional(),
  strictIsolation: z.boolean().optional(),
  fallbackProfile: z.string().trim().min(1).optional(),
})
export type AgentProfile = z.infer<typeof AgentProfileSchema>

export const RoleModelSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']).optional(),
})
export type RoleModel = z.infer<typeof RoleModelSchema>

export const WorkspaceDefSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  repository: z.string().min(1).refine(p => isAbsolute(p), 'Workspace repository must be an absolute path'),
  source: z.string().optional(),
  baseBranch: z.string().min(1).default('main'),
  branchPrefix: z.string().min(1).default('sec/'),
  isolation: IsolationTierSchema.default('I2'),
  prepare: z.string().optional(),
  approvalMode: ApprovalModeSchema.optional(),
  editMode: EditModeSchema.optional(),
  cowPaths: z.array(z.string().min(1)).optional(),
  verifyCommands: z.array(z.string().min(1)).optional(),
  maxConcurrentCoding: z.number().int().min(1).max(4).optional(),
})

export const SettingsSchema = z.object({
  paused: z.boolean().default(false),
  approvalMode: ApprovalModeSchema.default('smart-auto'),
  briefingMode: BriefingModeSchema.default('auto'),
  maxTaskTokens: z.preprocess(
    v => (v === null || v === 0 ? undefined : v),
    z.number().int().positive().optional(),
  ),
  models: z.object({
    secretary: RoleModelSchema.optional(),
    fastWorker: RoleModelSchema.optional(),
    codingWorker: RoleModelSchema.optional(),
    dreamer: RoleModelSchema.optional(),
  }).default({}),
  harnesses: z.object({
    defaults: z.object({
      readonly: WorkerHarnessIdSchema.optional(),
      coding: WorkerHarnessIdSchema.optional(),
      diffReview: WorkerHarnessIdSchema.optional(),
    }).optional(),
    overrides: z.record(z.string(), CliHarnessOverrideSchema).optional(),
  }).optional(),
  profiles: z.record(z.string(), AgentProfileSchema).optional(),
  workspaces: z.array(WorkspaceDefSchema).default([]).superRefine((list, ctx) => {
    const seen = new Set<string>()
    for (const item of list) {
      if (seen.has(item.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate workspace IDs: ${item.id}` })
      }
      seen.add(item.id)
    }
  }),
})

export type Settings = z.infer<typeof SettingsSchema>

export function migrateStoredSettings(
  raw: unknown,
  opts: { readonly alreadyMigrated: boolean; readonly explicitInitialBriefingMode?: BriefingMode },
): { readonly settings: Settings; readonly didMigrateBriefingAuto: boolean } {
  if (
    !opts.alreadyMigrated
    && !opts.explicitInitialBriefingMode
    && typeof raw === 'object'
    && raw !== null
    && !Array.isArray(raw)
    && (raw as Record<string, unknown>).briefingMode === 'receipt'
  ) {
    const upgraded = { ...(raw as Record<string, unknown>), briefingMode: 'auto' as const }
    return { settings: SettingsSchema.parse(upgraded), didMigrateBriefingAuto: true }
  }
  return { settings: SettingsSchema.parse(raw ?? {}), didMigrateBriefingAuto: false }
}
