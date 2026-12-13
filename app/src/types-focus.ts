/** 焦点收件箱、审批作用域授权、追踪事项与多步工作流前端 DTO 契约。 */
import type { WorkerHarnessId } from './types.ts'

export interface WorkflowRecipe {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly builtin?: boolean
  readonly overridden?: boolean
  readonly steps: readonly Record<string, unknown>[]
}

export interface WorkflowBranchRun {
  readonly id: string
  readonly label: string
  readonly profile: string
  readonly resolvedProfileId?: string
  readonly harness?: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly taskId?: string
  readonly status: string
  readonly output?: string
  readonly error?: string
}

export interface WorkflowStepRun {
  readonly id: string
  readonly kind: 'agent' | 'parallel' | 'gate'
  readonly label: string
  readonly status: string
  readonly profile?: string
  readonly resolvedProfileId?: string
  readonly resolvedFromFallback?: boolean
  readonly harness?: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly taskId?: string
  readonly rulingId?: string
  readonly gateNote?: string
  readonly skippedReason?: string
  readonly collapsedFromStepId?: string
  readonly output?: string
  readonly error?: string
  readonly branches?: readonly WorkflowBranchRun[]
}

export interface WorkflowRunRecord {
  readonly id: string
  readonly recipeId: string
  readonly recipeName: string
  readonly input: string
  readonly workspaceId?: string
  readonly status: 'running' | 'waiting_gate' | 'completed' | 'failed' | 'cancelled'
  readonly currentStepIndex: number
  readonly steps: readonly WorkflowStepRun[]
  readonly finalOutput?: string
  readonly error?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly endedAt?: string
}

export type ApprovalGrantScope = 'once' | 'thread' | 'persistent'

export interface ApprovalGrant {
  readonly id: string
  readonly scope: 'thread' | 'persistent'
  readonly grantKey: string
  readonly label: string
  readonly toolName: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly createdAt: string
  readonly lastUsedAt?: string
  readonly hitCount: number
}

export interface WatchItem {
  readonly id: string
  readonly title: string
  readonly kind: 'reminder' | 'thread' | 'url' | 'command'
  readonly status: 'active' | 'triggered' | 'snoozed' | 'done' | 'cancelled'
  readonly urgency: 'now' | 'digest'
  readonly workspaceId?: string
  readonly threadId?: string
  readonly targetUrl?: string
  readonly checkCommand?: string
  readonly onlyWhen?: string
  readonly dueAt?: string
  readonly intervalMs: number
  readonly snoozedUntil?: string
  readonly lastCheckedAt?: string
  readonly lastObservation?: string
  readonly lastTriggeredAt?: string
  readonly lastError?: string
  readonly triggerCount: number
  readonly feedback?: 'useful' | 'not_useful'
  readonly createdAt: string
  readonly updatedAt: string
}

export type ConnectorPresetId = 'github' | 'cloudflare' | 'vercel' | 'custom'
export type ConnectorAuthKind = 'bearer' | 'header' | 'query' | 'basic' | 'key_secret_headers' | 'none'

export interface ConnectorPreset {
  readonly id: ConnectorPresetId
  readonly name: string
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly probePath: string
  readonly defaultHeaders?: Readonly<Record<string, string>>
  readonly docsHint?: string
  readonly tokenHint?: string
  readonly permissionsHint?: string
  readonly authKeyHeaderName?: string
  readonly authSecretHeaderName?: string
}

export interface PublicConnectorView {
  readonly id: string
  readonly name: string
  readonly preset: ConnectorPresetId
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly authQueryParam?: string
  readonly authKeyHeaderName?: string
  readonly authSecretHeaderName?: string
  readonly probePath: string
  readonly allowPrivateHost: boolean
  readonly readOnly: boolean
  readonly enabled: boolean
  readonly secretConfigured: boolean
  readonly secretMasked?: string
  readonly secondaryConfigured?: boolean
  readonly secondaryMasked?: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface UpsertConnectorPayload {
  readonly name?: string
  readonly preset?: ConnectorPresetId
  readonly baseUrl?: string
  readonly authKind?: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly authQueryParam?: string
  readonly authKeyHeaderName?: string
  readonly authSecretHeaderName?: string
  readonly probePath?: string
  readonly allowPrivateHost?: boolean
  readonly readOnly?: boolean
  readonly enabled?: boolean
  readonly secret?: string
  readonly clearSecret?: boolean
  readonly secondarySecret?: string
  readonly clearSecondarySecret?: boolean
}

export interface ConnectorPromptMeta {
  readonly id: string
  readonly name: string
  readonly preset: ConnectorPresetId
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly readOnly?: boolean
  readonly allowPrivateHost?: boolean
  readonly reason?: string
  readonly tokenHint?: string
  readonly permissionsHint?: string
}

export interface ConnectorTestResult {
  readonly ok: boolean
  readonly status?: number
  readonly latencyMs: number
  readonly preview?: string
  readonly error?: string
}

/** S1 冻结验收单与逐条验收报告（确定性命令与独立模型核验严格分开计数）。 */
export interface DiffLineComment {
  readonly id: string
  readonly path: string
  readonly line: number
  readonly side?: 'old' | 'new'
  readonly comment: string
  readonly at: string
  readonly resolved?: boolean
  readonly resolvedAt?: string
}

export interface ReworkCheckpoint {
  readonly ref: string
  readonly at: string
  readonly label: string
}

export type BrowserCheckAssertion =
  | { readonly kind: 'selector_exists'; readonly selector: string }
  | { readonly kind: 'text_contains'; readonly text: string; readonly selector?: string }
  | { readonly kind: 'no_horizontal_overflow' }
  | { readonly kind: 'title_contains'; readonly text: string }

export interface BrowserCheckSpec {
  readonly url: string
  readonly viewport?: { readonly width: number; readonly height: number }
  readonly waitMs?: number
  readonly timeoutMs?: number
  readonly assertions?: readonly BrowserCheckAssertion[]
  readonly captureScreenshot?: boolean
}

export type AcceptanceItemStatus = 'pass' | 'fail' | 'unmeasured' | 'non_discriminative'

export interface AcceptanceItem {
  readonly id: string
  readonly criterion: string
  readonly command?: string
  readonly browserCheck?: BrowserCheckSpec
  readonly required: boolean
}

export interface AcceptanceBaselineProbe {
  readonly command: string
  readonly exitCode: number | null
  readonly discriminative: boolean
  readonly outputTail?: string
}

export interface AcceptanceContract {
  readonly items: readonly AcceptanceItem[]
  readonly commands: readonly string[]
  readonly protectedPaths: readonly string[]
  readonly frozenHashes: Readonly<Record<string, string>>
  readonly frozenHash: string
  readonly frozenAt: string
  readonly maxReworkRounds: number
  readonly baselineProbes?: readonly AcceptanceBaselineProbe[]
}

export interface AcceptanceItemVerdict {
  readonly id: string
  readonly criterion: string
  readonly kind: 'deterministic' | 'rubric'
  readonly status: AcceptanceItemStatus
  readonly command?: string
  readonly browserCheckUrl?: string
  readonly screenshotUrl?: string
  readonly evidence: string
  readonly fixInstruction?: string
}

export interface AcceptanceCounts {
  readonly passed: number
  readonly failed: number
  readonly unmeasured: number
  readonly nonDiscriminative: number
  readonly total: number
}

export type AcceptanceHaltReason = 'passed' | '2-strike' | 'budget_exhausted' | 'unmeasured' | 'tampered'

export interface AcceptanceReport {
  readonly workItemId?: string
  readonly round: number
  readonly maxRounds: number
  readonly overall: 'pass' | 'fail' | 'unmeasured'
  readonly haltedReason?: AcceptanceHaltReason
  readonly deterministic: AcceptanceCounts
  readonly rubric: AcceptanceCounts
  readonly items: readonly AcceptanceItemVerdict[]
  readonly tamperBlockers?: readonly string[]
  readonly failureFingerprints: readonly string[]
  readonly at: string
}

export interface WorkItemRecord {
  readonly id: string
  readonly number: number
  readonly title: string
  readonly doneMeans?: string
  readonly status: 'working' | 'needs_you' | 'ready_to_merge' | 'done' | 'cancelled'
  readonly workspaceId?: string
  readonly taskIds: readonly string[]
  readonly rulingIds: readonly string[]
  readonly primaryWorktreeTaskId?: string
  readonly acceptance?: AcceptanceContract
  readonly latestAcceptanceReport?: AcceptanceReport
  readonly createdAt: string
  readonly updatedAt: string
  readonly closedAt?: string
}
