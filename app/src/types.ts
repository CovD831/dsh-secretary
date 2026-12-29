/** 前端共享 DTO 契约（与后端 HTTP + SSE 真源保持只读投影一致）。 */
import type { ApprovalGrantScope, BlockedPrereqKind, DiffLineComment, ReworkCheckpoint, RulingKind, ThreadBlockedPrereq } from './types-focus.ts'
import type { ConnectorPromptMeta } from './types-connector.ts'
import type { HandoffPackMeta, ThreadRaceMeta, ThreadSwarmMeta } from './types-p1.ts'
import type { AgentProfile, WorkspaceDef } from './types-collab.ts'
export * from './types-focus.ts'
export * from './types-gov.ts'
export * from './types-p1.ts'
export * from './types-collab.ts'

export type TaskDetailTab = 'brief' | 'report' | 'diff' | 'trace'

export type WorkerHarnessId = 'pi' | 'claude' | 'codex' | 'mcode' | 'omp' | 'dsh' | 'opencode' | 'agy' | 'gemini'
export type HarnessProtocol = 'embedded' | 'stream-json' | 'codex-json' | 'acp'
export const WORKER_HARNESS_IDS: readonly WorkerHarnessId[] = ['pi', 'claude', 'codex', 'mcode', 'omp', 'opencode', 'gemini', 'agy', 'dsh']
export type CapabilityId = 'gflow' | 'colab' | 'web' | 'github' | 'cloudflare' | 'ego' | 'desktop'
export type ThreadStatus = 'idle' | 'running' | 'waiting_approval' | 'blocked_prereq' | 'resting' | 'error'
export type ToolCallCategory = 'read' | 'edit' | 'bash' | 'search' | 'web' | 'mcp' | 'other'
export type ToolCallStatus = 'running' | 'completed' | 'failed' | 'canceled'
export type ExternalAppTarget = 'cursor' | 'vscode' | 'zed' | 'terminal' | 'ghostty' | 'finder'

export interface TokenUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly total: number
  readonly billable?: number
}

export interface TurnTelemetrySnapshot {
  readonly model?: string
  readonly durationMs: number
  readonly ttftMs?: number
  readonly tokPerSec?: number
  readonly tokens?: TokenUsage
  readonly costTotal?: number
}

export interface AttachmentRef {
  readonly id: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly url: string
}

export interface QueuedMessage {
  readonly id: string
  readonly text: string
  readonly files?: readonly string[]
  readonly attachments?: readonly AttachmentRef[]
  readonly createdAt: string
}

export interface ThreadSupervisorReport {
  readonly turnId: string
  readonly at: string
  readonly origin: 'boss' | 'secretary' | 'handoff' | 'persistent' | 'swarm' | 'system'
  readonly status: 'completed' | 'error' | 'aborted'
  readonly brief: string
  readonly needsBoss?: boolean
  readonly toolCount?: number
}

export type ThreadPersistentHaltedReason =
  | 'passed'
  | '2-strike'
  | 'max_rounds'
  | 'budget_exhausted'
  | 'deadline'
  | 'tampered'
  | 'unmeasured'
  | 'needs_boss'
  | 'manual_stop'

export interface ThreadRestCondition {
  readonly kind: 'delay' | 'command'
  readonly wakeAt: string
  readonly intervalMs?: number
  readonly checkCommand?: string
  readonly reason: string
  readonly lastCheckedAt?: string
  readonly lastObservation?: string
}

import type { AcceptanceContract, AcceptanceReport } from './types-focus.ts'
export interface ThreadPersistentConfig {
  readonly enabled: boolean
  readonly goal?: string
  readonly maxRounds: number
  readonly maxTokenBudget?: number
  readonly deadlineAt?: string
  readonly round: number
  readonly failedHypotheses?: readonly string[]
  readonly haltedReason?: ThreadPersistentHaltedReason
  readonly failureFingerprints?: readonly string[]
  readonly rest?: ThreadRestCondition
  readonly acceptance?: AcceptanceContract
  readonly latestAcceptanceReport?: AcceptanceReport
}

export interface ThreadRecord {
  readonly id: string
  readonly title: string
  readonly workspaceId?: string
  readonly harness: WorkerHarnessId
  readonly profileId?: string
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
  readonly capabilities?: readonly CapabilityId[]
  readonly strictIsolation?: boolean
  readonly editMode: 'worktree' | 'in-place'
  readonly workDir: string
  readonly branch?: string
  readonly baseBranch?: string
  readonly status: ThreadStatus
  readonly canSteer: boolean
  readonly externalSessionId?: string
  readonly importedFrom?: { readonly provider: 'claude' | 'codex'; readonly sessionId: string; readonly importedAt: string }
  readonly tokens?: TokenUsage
  readonly costTotal?: number
  readonly lastTelemetry?: TurnTelemetrySnapshot
  readonly lastError?: string
  readonly queueHeld?: boolean
  readonly queuedMessages?: readonly QueuedMessage[]
  readonly lastReport?: ThreadSupervisorReport
  readonly persistent?: ThreadPersistentConfig
  readonly blockedPrereq?: ThreadBlockedPrereq
  readonly race?: ThreadRaceMeta
  readonly swarm?: ThreadSwarmMeta
  readonly diffStat?: { readonly additions: number; readonly deletions: number; readonly files: number }
  readonly worktreeMergedAt?: string
  readonly worktreeCleanedAt?: string
  readonly reworkCount?: number
  readonly comments?: readonly DiffLineComment[]
  readonly checkpoints?: readonly ReworkCheckpoint[]
  readonly activeRebase?: { readonly baseBranch: string }
  readonly createdAt: string
  readonly updatedAt: string
  readonly archivedAt?: string
}

export type ThreadTimelineItem =
  | { readonly id: string; readonly kind: 'user_message'; readonly createdAt: string; readonly text: string; readonly origin?: 'boss' | 'secretary' | 'handoff' | 'persistent' | 'swarm' | 'system'; readonly delivery?: 'direct' | 'steer' | 'queue' | 'interrupt'; readonly files?: readonly string[]; readonly attachments?: readonly AttachmentRef[] }
  | { readonly id: string; readonly kind: 'assistant_message'; readonly createdAt: string; readonly updatedAt?: string; readonly text: string; readonly streaming?: boolean; readonly harness?: WorkerHarnessId; readonly model?: string; readonly telemetry?: TurnTelemetrySnapshot }
  | { readonly id: string; readonly kind: 'reasoning'; readonly createdAt: string; readonly text: string; readonly streaming?: boolean; readonly durationMs?: number }
  | { readonly id: string; readonly kind: 'tool_call'; readonly createdAt: string; readonly updatedAt?: string; readonly callId?: string; readonly name: string; readonly category: ToolCallCategory; readonly status: ToolCallStatus; readonly summary?: string; readonly inputPreview?: string; readonly outputPreview?: string; readonly diffPreview?: string; readonly durationMs?: number }
  | { readonly id: string; readonly kind: 'permission_request'; readonly createdAt: string; readonly rulingId: string; readonly toolName: string; readonly question: string; readonly status: 'pending' | 'approved' | 'rejected' | 'cancelled' }
  | { readonly id: string; readonly kind: 'handoff'; readonly createdAt: string; readonly fromHarness: WorkerHarnessId; readonly toHarness: WorkerHarnessId; readonly summary: string; readonly handoffPack?: HandoffPackMeta }
  | { readonly id: string; readonly kind: 'notification'; readonly createdAt: string; readonly level: 'info' | 'warning' | 'error'; readonly message: string }
  | { readonly id: string; readonly kind: 'connector_prompt'; readonly createdAt: string; readonly text: string; readonly prompt: ConnectorPromptMeta }
  | { readonly id: string; readonly kind: 'error'; readonly createdAt: string; readonly message: string }

export type RoleThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

export interface PersonalizationConfig {
  readonly nickname?: string
  readonly occupation?: string
  readonly about?: string
  readonly globalInstructions?: string
  readonly applyToWorkers?: boolean
}

export interface ReviewSettings {
  readonly deliveryMode?: 'auto' | 'always' | 'off'
  readonly advisorMode?: 'off' | 'on-demand' | 'pre-delivery'
  readonly customRules?: string
}

export interface CompactionConfig {
  readonly enabled?: boolean
  readonly reserveTokens?: number
  readonly keepRecentTokens?: number
  readonly cacheWarming?: 'off' | 'streaming' | 'idle'
}

export interface AppSettings {
  readonly approvalMode?: 'always-ask' | 'smart-auto' | 'full-trust'
  readonly briefingMode?: 'auto' | 'receipt'
  readonly maxTaskTokens?: number
  readonly maxConcurrentSubagents?: number
  readonly maxSubagentDepth?: number
  readonly paused?: boolean
  readonly autoMemorize?: boolean
  readonly personalization?: PersonalizationConfig
  readonly review?: ReviewSettings
  readonly compaction?: CompactionConfig
  readonly models?: Record<string, { readonly provider: string; readonly model: string; readonly thinkingLevel?: string } | undefined>
  readonly harnesses?: {
    readonly defaults?: Record<string, WorkerHarnessId | undefined>
    readonly overrides?: Record<string, {
      readonly enabled?: boolean
      readonly command?: string
      readonly extraArgs?: readonly string[]
      readonly providerId?: string
      readonly model?: string
      readonly effort?: string
      readonly strictIsolation?: boolean
      readonly isolatedHome?: string
    } | undefined>
  }
  readonly profiles?: Record<string, AgentProfile>
  readonly workspaces: readonly WorkspaceDef[]
}

export interface FeedEntry {
  readonly id: string
  readonly at: string
  readonly role: 'boss' | 'secretary' | 'system'
  readonly kind: 'message' | 'delivery' | 'ruling' | 'memory'
  readonly text: string
  readonly taskId?: string
  readonly rulingId?: string
  readonly meta?: Record<string, unknown>
}

export interface RulingOption { readonly id: string; readonly label: string; readonly consequence: string; readonly recommended?: boolean }

export interface RulingItem {
  readonly id: string
  readonly kind?: RulingKind
  readonly status: 'pending' | 'resolved' | 'cancelled'
  readonly question: string
  readonly toolName?: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly workItemId?: string
  readonly swarmId?: string
  readonly groupKey?: string
  readonly prereqKind?: BlockedPrereqKind
  readonly assetId?: string
  readonly connectorPrompt?: ConnectorPromptMeta
  readonly sourceTrust?: 'trusted' | 'external_untrusted'
  readonly reason?: string
  readonly inputSummary?: string
  readonly grantKey?: string
  readonly grantLabel?: string
  readonly maxGrantScope?: ApprovalGrantScope
  readonly appliedGrantScope?: ApprovalGrantScope
  readonly options?: readonly RulingOption[]
  readonly decision?: 'approve' | 'reject'
  readonly canRework?: boolean
  readonly createdAt: string
}

export type ResolveRulingFn = (
  id: string,
  decision: 'approve' | 'reject',
  falseBlock?: boolean,
  grantScope?: ApprovalGrantScope,
  selectedOptionId?: string,
  note?: string,
) => Promise<void>

export interface TaskVerifyResult {
  readonly command: string
  readonly exitCode: number | null
  readonly outputTail?: string
}

export interface TaskDelivery {
  readonly summary?: string
  readonly brief?: string
  readonly briefStatus?: 'pending' | 'ready' | 'fallback'
  readonly briefError?: string
  readonly changedFiles?: readonly string[]
  readonly patches?: readonly { readonly path: string; readonly patch: string }[]
  readonly verifyResults?: readonly TaskVerifyResult[]
  readonly durationMs?: number
  readonly tokens?: TokenUsage
  readonly costTotal?: number
  readonly sandboxMode?: string
  readonly diffReview?: { readonly kind: 'allow' | 'deny' | 'unmeasured'; readonly cause?: string; readonly harness: string }
  readonly acceptanceReport?: AcceptanceReport
}

export interface TaskRecord {
  readonly id: string
  readonly title: string
  readonly prompt?: string
  readonly mode: 'readonly' | 'coding'
  readonly status: string
  readonly phase?: string
  readonly harness?: WorkerHarnessId
  readonly workspaceId?: string
  readonly workDir: string
  readonly editMode?: string
  readonly branch?: string
  readonly createdAt: string
  readonly endedAt?: string
  readonly error?: string
  readonly prUrl?: string
  readonly worktreeMergedAt?: string
  readonly worktreeCleanedAt?: string
  readonly delivery?: TaskDelivery
  readonly workItemId?: string
  readonly reworkCount?: number
  readonly comments?: readonly DiffLineComment[]
  readonly checkpoints?: readonly ReworkCheckpoint[]
}

export interface TaskTraceEvent {
  readonly seq: number
  readonly time?: number
  readonly type: string
  readonly data?: Record<string, unknown>
}
