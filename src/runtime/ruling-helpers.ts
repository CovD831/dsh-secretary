/** 裁决队列共享类型与记录构造辅助（支持四类一等裁决、同类分组键与无头模式阻断卡）。 */
import { randomUUID } from 'node:crypto'
import { redactValue } from '../spine/redact.ts'
import type { ApprovalGrantScope } from './approval-grants.ts'
import type { ConnectorAuthKind, ConnectorKind, ConnectorPresetId } from './connectors/presets.ts'

export type RulingKind = 'tool_approval' | 'secretary_ask' | 'blocked_prereq' | 'proposal'
export type BlockedPrereqKind = 'missing_key' | 'auth_expired' | 'budget_exhausted' | 'rate_limited'
export type RulingDecision = 'approve' | 'reject'

export interface RulingConnectorPromptMeta {
  readonly id: string; readonly name: string; readonly kind?: ConnectorKind; readonly preset?: ConnectorPresetId
  readonly baseUrl?: string; readonly authKind?: ConnectorAuthKind; readonly probePath?: string
  readonly readOnly?: boolean; readonly allowPrivateHost?: boolean; readonly reason?: string
  readonly tokenHint?: string; readonly permissionsHint?: string; readonly sshHost?: string; readonly sshPort?: number
  readonly sshUser?: string; readonly sshAuthType?: 'private_key' | 'password'; readonly envVarName?: string
  readonly tokenFormat?: 'token' | 'json'; readonly serviceHint?: string
}

export interface RulingOption {
  readonly id: string; readonly label: string; readonly consequence: string; readonly recommended?: boolean
}

export interface RulingRecord {
  readonly id: string
  readonly kind: RulingKind
  readonly status: 'pending' | 'resolved' | 'cancelled'
  readonly question: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly workItemId?: string
  readonly swarmId?: string
  readonly groupKey?: string
  readonly toolName?: string
  readonly callId?: string
  readonly rawScore?: number
  readonly reason?: string
  readonly inputSummary?: string
  readonly grantKey?: string
  readonly grantLabel?: string
  readonly maxGrantScope?: ApprovalGrantScope
  readonly appliedGrantScope?: ApprovalGrantScope
  readonly prereqKind?: BlockedPrereqKind
  readonly assetId?: string
  readonly connectorPrompt?: RulingConnectorPromptMeta
  readonly sourceTrust?: 'trusted' | 'external_untrusted'
  readonly headlessSuspended?: boolean
  readonly canRework?: boolean
  readonly options?: readonly RulingOption[]
  readonly createdAt: string
  readonly decidedAt?: string
  readonly decision?: RulingDecision
  readonly selectedOptionId?: string
  readonly note?: string
  readonly falseBlock?: boolean
}

export interface RulingResolution {
  readonly decision: RulingDecision
  readonly selectedOptionId?: string
  readonly note?: string
  readonly cancelled?: boolean
}

export interface RequestApprovalInput {
  readonly question: string; readonly taskId?: string; readonly workspaceId?: string
  readonly workItemId?: string; readonly swarmId?: string; readonly groupKey?: string
  readonly toolName: string; readonly callId?: string; readonly rawScore?: number
  readonly reason?: string; readonly inputSummary?: string; readonly grantKey?: string
  readonly grantLabel?: string; readonly maxGrantScope?: ApprovalGrantScope
  readonly canRework?: boolean; readonly signal?: AbortSignal
}

export interface EnqueueBlockedPrereqInput {
  readonly prereqKind: BlockedPrereqKind
  readonly question: string
  readonly assetId?: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly reason?: string
  readonly inputSummary?: string
  readonly connectorPrompt?: RulingConnectorPromptMeta
}

export interface EnqueueProposalInput {
  readonly question: string
  readonly inputSummary?: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly assetId?: string
  readonly sourceTrust?: 'trusted' | 'external_untrusted'
  readonly options?: readonly RulingOption[]
}

export interface EnqueueHeadlessHoldInput {
  readonly toolName: string
  readonly question: string
  readonly reason: string
  readonly inputSummary?: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly assetId?: string
  readonly rawScore?: number
}

export interface ResolveRulingInput {
  readonly decision: RulingDecision
  readonly selectedOptionId?: string
  readonly note?: string
  readonly falseBlock?: boolean
  readonly grantScope?: ApprovalGrantScope
}

const MAX_INPUT_SUMMARY_CHARS = 240

export function sanitizeInputSummary(raw?: string): string | undefined {
  if (!raw) return undefined
  const scrubbed = String(redactValue(raw).value).replace(/\s+/g, ' ').trim()
  if (!scrubbed) return undefined
  return scrubbed.length <= MAX_INPUT_SUMMARY_CHARS ? scrubbed : `${scrubbed.slice(0, MAX_INPUT_SUMMARY_CHARS - 1)}…`
}

export function computeRulingGroupKey(r: Pick<RulingRecord, 'groupKey' | 'workItemId' | 'swarmId' | 'taskId' | 'workspaceId' | 'grantKey' | 'toolName'>): string {
  if (r.groupKey) return r.groupKey
  const scope = r.workItemId || r.swarmId || r.taskId || r.workspaceId || 'global'
  const tool = r.grantKey || r.toolName || 'tool'
  return `${scope}::${tool}`
}

export function buildToolApprovalRecord(input: RequestApprovalInput, createdAt: string): RulingRecord {
  const id = `rl-${randomUUID().slice(0, 10)}`
  const inputSummary = sanitizeInputSummary(input.inputSummary)
  const groupKey = computeRulingGroupKey(input)
  return {
    id, kind: 'tool_approval', status: 'pending', question: input.question, groupKey,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.workItemId ? { workItemId: input.workItemId } : {}),
    ...(input.swarmId ? { swarmId: input.swarmId } : {}),
    toolName: input.toolName,
    ...(input.callId ? { callId: input.callId } : {}),
    ...(input.rawScore !== undefined ? { rawScore: input.rawScore } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(inputSummary ? { inputSummary } : {}),
    ...(input.grantKey ? { grantKey: input.grantKey } : {}),
    ...(input.grantLabel ? { grantLabel: input.grantLabel } : {}),
    ...(input.maxGrantScope ? { maxGrantScope: input.maxGrantScope } : {}),
    ...(input.canRework ? { canRework: true } : {}),
    options: input.toolName === 'workflow.gate'
      ? [
          { id: 'approve', label: '拍板通过', consequence: '确认当前阶段产出并推进下一步', recommended: true },
          { id: 'reject', label: input.canRework ? '打回修改' : '中止流程', consequence: input.canRework ? '退回上一步按意见返修' : '中止当前工作流运行', recommended: false },
        ]
      : [
          { id: 'approve', label: '允许本次', consequence: `放行 ${input.toolName} 执行`, recommended: false },
          { id: 'reject', label: '拒绝拦截', consequence: '阻止该动作并通知执行器改道', recommended: true },
        ],
    createdAt,
  }
}

export function buildPrereqRecord(input: EnqueueBlockedPrereqInput, createdAt: string): RulingRecord {
  const inputSummary = sanitizeInputSummary(input.inputSummary)
  return {
    id: `rl-${randomUUID().slice(0, 10)}`,
    kind: 'blocked_prereq',
    status: 'pending',
    prereqKind: input.prereqKind,
    question: input.question,
    ...(input.assetId ? { assetId: input.assetId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(inputSummary ? { inputSummary } : {}),
    ...(input.connectorPrompt ? { connectorPrompt: redactValue(input.connectorPrompt).value as RulingConnectorPromptMeta } : {}),
    groupKey: `prereq::${input.prereqKind}::${input.assetId || input.taskId || 'global'}`,
    createdAt,
  }
}

export function buildProposalRecord(input: EnqueueProposalInput, createdAt: string): RulingRecord {
  const inputSummary = sanitizeInputSummary(input.inputSummary)
  return {
    id: `rl-${randomUUID().slice(0, 10)}`,
    kind: 'proposal',
    status: 'pending',
    question: input.question,
    sourceTrust: input.sourceTrust ?? 'trusted',
    ...(input.assetId ? { assetId: input.assetId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(inputSummary ? { inputSummary } : {}),
    ...(input.options?.length ? { options: input.options } : {}),
    createdAt,
  }
}

export function buildHeadlessHoldRecord(input: EnqueueHeadlessHoldInput, createdAt: string): RulingRecord {
  const inputSummary = sanitizeInputSummary(input.inputSummary)
  return {
    id: `rl-${randomUUID().slice(0, 10)}`,
    kind: 'tool_approval',
    status: 'pending',
    question: input.question,
    toolName: input.toolName,
    reason: input.reason,
    headlessSuspended: true,
    maxGrantScope: 'once',
    rawScore: input.rawScore ?? 0.92,
    ...(input.assetId ? { assetId: input.assetId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(inputSummary ? { inputSummary } : {}),
    groupKey: computeRulingGroupKey({ taskId: input.taskId, workspaceId: input.workspaceId, toolName: input.toolName }),
    options: [
      { id: 'approve', label: '人工放行', consequence: `确认并允许 ${input.toolName}`, recommended: false },
      { id: 'reject', label: '保持拦截', consequence: '继续阻止该无头写入动作', recommended: true },
    ],
    createdAt,
  }
}
