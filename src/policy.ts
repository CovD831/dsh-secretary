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

export const CapabilityIdSchema = z.enum(['gflow', 'colab', 'web', 'github', 'cloudflare', 'ego', 'desktop'])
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

export const RoleFallbackSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
})

export const RoleModelSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']).optional(),
  fallback: RoleFallbackSchema.optional(),
})
export type RoleModel = z.infer<typeof RoleModelSchema>

export const WorkspaceKindSchema = z.enum(['git', 'space'])
export type WorkspaceKind = z.infer<typeof WorkspaceKindSchema>

export const WorkspaceDefSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/).refine(id => id !== 'general', 'Workspace id "general" is reserved'),
  kind: WorkspaceKindSchema.optional(),
  description: z.string().trim().max(200).optional(),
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
  maxConcurrentCoding: z.number().int().min(1).max(16).optional(),
}).superRefine((ws, ctx) => {
  if (ws.kind === 'space') {
    if (ws.editMode === 'worktree') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['editMode'], message: 'Non-git space cannot use worktree editMode' })
    }
    if (/^(?:tk|th)-/.test(ws.id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['id'], message: 'Space id cannot start with tk- or th-' })
    }
  }
})

export const PersonalizationConfigSchema = z.object({
  nickname: z.string().trim().max(80).optional(),
  occupation: z.string().trim().max(120).optional(),
  about: z.string().max(4000).optional(),
  globalInstructions: z.string().max(16384).refine(s => Buffer.byteLength(s, 'utf8') <= 16384, 'globalInstructions exceeds 16384 UTF-8 bytes').optional(),
  applyToWorkers: z.boolean().default(true),
})
export type PersonalizationConfig = z.infer<typeof PersonalizationConfigSchema>

export const ReviewSettingsSchema = z.object({
  deliveryMode: z.enum(['auto', 'always', 'off']).default('auto'),
  advisorMode: z.enum(['off', 'on-demand', 'pre-delivery']).default('off'),
  customRules: z.string().max(8192).refine(s => Buffer.byteLength(s, 'utf8') <= 8192, 'customRules exceeds 8192 UTF-8 bytes').optional(),
})
export type ReviewSettings = z.infer<typeof ReviewSettingsSchema>

export const CompactionConfigSchema = z.object({
  enabled: z.boolean().default(true),
  reserveTokens: z.number().int().min(1024).max(200000).optional(),
  keepRecentTokens: z.number().int().min(1024).max(200000).optional(),
  cacheWarming: z.enum(['off', 'streaming', 'idle']).default('off'),
})
export type CompactionConfig = z.infer<typeof CompactionConfigSchema>

export const SettingsSchema = z.object({
  paused: z.boolean().default(false),
  autoMemorize: z.boolean().default(true).optional(),
  approvalMode: ApprovalModeSchema.default('smart-auto'),
  briefingMode: BriefingModeSchema.default('auto'),
  maxTaskTokens: z.preprocess(
    v => (v === null || v === 0 ? undefined : v),
    z.number().int().positive().optional(),
  ),
  maxConcurrentSubagents: z.preprocess(
    v => (v === null || v === '' ? undefined : v),
    z.number().int().min(1).max(16).optional(),
  ),
  maxSubagentDepth: z.preprocess(
    v => (v === null || v === '' ? undefined : v),
    z.number().int().min(0).max(3).optional(),
  ),
  personalization: PersonalizationConfigSchema.optional(),
  review: ReviewSettingsSchema.optional(),
  compaction: CompactionConfigSchema.optional(),
  models: z.object({
    secretary: RoleModelSchema.optional(),
    planner: RoleModelSchema.optional(),
    fastWorker: RoleModelSchema.optional(),
    codingWorker: RoleModelSchema.optional(),
    reviewer: RoleModelSchema.optional(),
    dreamer: RoleModelSchema.optional(),
  }).default({}),
  harnesses: z.object({
    defaults: z.object({
      readonly: WorkerHarnessIdSchema.optional(),
      coding: WorkerHarnessIdSchema.optional(),
      diffReview: WorkerHarnessIdSchema.optional(),
      planner: WorkerHarnessIdSchema.optional(),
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
