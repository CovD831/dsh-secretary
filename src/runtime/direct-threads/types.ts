/** Direct Thread 统一时间线与长会话驱动契约（对标 Paseo AgentTimelineItem & Queue/Steer 状态机）。 */
import type { CapabilityId } from '../../policy.ts'
import type { WorkerHarnessId } from '../cli-adapters/types.ts'
import type { BlockedPrereqKind } from '../rulings.ts'
import type { AcceptanceContract, AcceptanceReport } from '../work-item-acceptance.ts'
import type { TurnTelemetrySnapshot } from '../turn-telemetry.ts'
import type { DiffLineComment, ReworkCheckpoint, TaskTokenUsage } from '../worker-guard.ts'

export type ThreadStatus = 'idle' | 'running' | 'waiting_approval' | 'blocked_prereq' | 'resting' | 'error'
export type ThreadEditMode = 'worktree' | 'in-place'
export type ThreadDeliveryMode = 'auto' | 'steer' | 'queue' | 'interrupt'
export type ThreadTurnOrigin = 'boss' | 'secretary' | 'handoff' | 'persistent' | 'swarm' | 'system'
export interface ThreadBlockedPrereq { readonly kind: BlockedPrereqKind; readonly assetId?: string; readonly message: string; readonly rulingId?: string }
export type SwarmMemberRole = 'author' | 'reviewer' | 'integrator' | 'worker'
export interface ThreadSwarmMeta { readonly swarmId: string; readonly memberName: string; readonly role: SwarmMemberRole }
export type ThreadPersistentHaltedReason =
  | 'passed' | '2-strike' | 'max_rounds' | 'budget_exhausted'
  | 'deadline' | 'tampered' | 'unmeasured' | 'needs_boss' | 'manual_stop'

export interface ThreadRestCondition {
  readonly kind: 'delay' | 'command'
  readonly wakeAt: string
  readonly intervalMs?: number
  readonly checkCommand?: string
  readonly reason: string
  readonly lastCheckedAt?: string
  readonly lastObservation?: string
}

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
export type ToolCallCategory = 'read' | 'edit' | 'bash' | 'search' | 'web' | 'mcp' | 'other'
export type ToolCallStatus = 'running' | 'completed' | 'failed' | 'canceled'

export interface ThreadSupervisorReport {
  readonly turnId: string
  readonly at: string
  readonly origin: ThreadTurnOrigin
  readonly status: 'completed' | 'error' | 'aborted'
  readonly brief: string
  readonly needsBoss?: boolean
  readonly toolCount?: number
}

export interface DirectTurnOutcome {
  readonly turnId: string
  readonly origin: ThreadTurnOrigin
  readonly prompt: string
  readonly assistantText: string
  readonly toolSummaries: readonly string[]
  readonly error?: string
  readonly aborted?: boolean
  readonly endedAt: string
}

export interface ThreadAttachmentRef {
  readonly id: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly url: string
}

export interface QueuedThreadMessage {
  readonly id: string
  readonly text: string
  readonly origin?: ThreadTurnOrigin
  readonly files?: readonly string[]
  readonly attachments?: readonly ThreadAttachmentRef[]
  readonly createdAt: string
  readonly held?: boolean
}

export interface ThreadRaceMeta {
  readonly raceId: string
  readonly label: string
  readonly prompt: string
  readonly peerThreadIds: readonly string[]
  readonly outcome?: 'running' | 'winner' | 'discarded'
}

export interface HandoffPackMeta {
  readonly changedFiles: readonly string[]
  readonly additions: number
  readonly deletions: number
  readonly failedItems?: readonly string[]
}

export interface ThreadRecord {
  readonly id: string
  readonly title: string
  readonly workspaceId?: string
  readonly spaceKind?: 'workspace' | 'general'
  readonly harness: WorkerHarnessId
  readonly profileId?: string
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
  readonly capabilities?: readonly CapabilityId[]
  readonly strictIsolation?: boolean
  readonly editMode: ThreadEditMode
  readonly workDir: string
  readonly branch?: string
  readonly baseBranch?: string
  readonly status: ThreadStatus
  readonly canSteer: boolean
  readonly sessionId?: string
  readonly sessionFile?: string
  readonly externalSessionId?: string
  readonly importedFrom?: { readonly provider: 'claude' | 'codex'; readonly sessionId: string; readonly importedAt: string }
  readonly activePgid?: number
  readonly activePgidIdentity?: { readonly lstart: string; readonly comm: string }
  readonly tokens?: TaskTokenUsage
  readonly costTotal?: number
  readonly lastTelemetry?: TurnTelemetrySnapshot
  readonly lastError?: string
  readonly queueHeld?: boolean
  readonly queuedMessages?: readonly QueuedThreadMessage[]
  readonly lastReport?: ThreadSupervisorReport
  readonly persistent?: ThreadPersistentConfig
  readonly blockedPrereq?: ThreadBlockedPrereq
  readonly headless?: boolean
  readonly race?: ThreadRaceMeta
  readonly swarm?: ThreadSwarmMeta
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

export interface UserMessageItem {
  readonly id: string
  readonly kind: 'user_message'
  readonly createdAt: string
  readonly text: string
  readonly origin?: ThreadTurnOrigin
  readonly delivery?: 'direct' | 'steer' | 'queue' | 'interrupt'
  readonly files?: readonly string[]
  readonly attachments?: readonly ThreadAttachmentRef[]
}

export interface AssistantMessageItem {
  readonly id: string
  readonly kind: 'assistant_message'
  readonly createdAt: string
  readonly updatedAt?: string
  readonly text: string
  readonly streaming?: boolean
  readonly harness?: WorkerHarnessId
  readonly model?: string
  readonly telemetry?: TurnTelemetrySnapshot
}

export interface ReasoningItem {
  readonly id: string
  readonly kind: 'reasoning'
  readonly createdAt: string
  readonly text: string
  readonly streaming?: boolean
  readonly durationMs?: number
}

export interface ToolCallItem {
  readonly id: string
  readonly kind: 'tool_call'
  readonly createdAt: string
  readonly updatedAt?: string
  readonly callId?: string
  readonly name: string
  readonly category: ToolCallCategory
  readonly status: ToolCallStatus
  readonly summary?: string
  readonly inputPreview?: string
  readonly outputPreview?: string
  readonly diffPreview?: string
  readonly durationMs?: number
}

export interface PermissionRequestItem {
  readonly id: string
  readonly kind: 'permission_request'
  readonly createdAt: string
  readonly rulingId: string
  readonly toolName: string
  readonly question: string
  readonly status: 'pending' | 'approved' | 'rejected' | 'cancelled'
}

export interface HandoffItem {
  readonly id: string
  readonly kind: 'handoff'
  readonly createdAt: string
  readonly fromHarness: WorkerHarnessId
  readonly toHarness: WorkerHarnessId
  readonly summary: string
  readonly handoffPack?: HandoffPackMeta
}

export interface NotificationItem {
  readonly id: string
  readonly kind: 'notification'
  readonly createdAt: string
  readonly level: 'info' | 'warning' | 'error'
  readonly message: string
}

export interface ConnectorPromptItem {
  readonly id: string
  readonly kind: 'connector_prompt'
  readonly createdAt: string
  readonly text: string
  readonly prompt: Record<string, unknown>
}

export interface ErrorItem {
  readonly id: string
  readonly kind: 'error'
  readonly createdAt: string
  readonly message: string
}

export type ThreadTimelineItem =
  | UserMessageItem
  | AssistantMessageItem
  | ReasoningItem
  | ToolCallItem
  | PermissionRequestItem
  | HandoffItem
  | NotificationItem
  | ConnectorPromptItem
  | ErrorItem

export interface StoredTimelineRow {
  readonly seq: number
  readonly threadId: string
  readonly item: ThreadTimelineItem
}

export interface DirectTurnInput {
  readonly prompt: string
  readonly files?: readonly string[]
  readonly attachments?: readonly { readonly id: string; readonly path: string; readonly mimeType: string; readonly name: string }[]
}

export interface DirectTurnCallbacks {
  readonly onSessionMeta: (meta: { readonly sessionId?: string; readonly sessionFile?: string; readonly externalSessionId?: string; readonly provider?: string; readonly model?: string }) => void
  readonly onPgid?: (pgid: number | null) => void
  readonly onAssistantDelta: (delta: string) => void
  readonly onAssistantMessageEnd?: () => void
  readonly onAssistantRetryReset?: () => void
  readonly onReasoningDelta: (delta: string) => void
  readonly onToolStart: (tool: { readonly callId: string; readonly name: string; readonly category: ToolCallCategory; readonly summary?: string; readonly inputPreview?: string }) => void
  readonly onToolEnd: (tool: { readonly callId: string; readonly name: string; readonly status: ToolCallStatus; readonly outputPreview?: string; readonly diffPreview?: string; readonly durationMs?: number }) => void
  readonly onUsage: (tokens: TaskTokenUsage, costTotal?: number) => void
  readonly onWaitingApproval?: (waiting: boolean) => void
}

export interface DirectTurnResult {
  readonly aborted?: boolean
  readonly error?: string
  readonly assistantText: string
  readonly tokens?: TaskTokenUsage
  readonly costTotal?: number
}

export interface DirectSessionDriver {
  readonly harness: WorkerHarnessId
  readonly canSteer: boolean
  isBusy(): boolean
  sendTurn(input: DirectTurnInput, callbacks: DirectTurnCallbacks): Promise<DirectTurnResult>
  steer?(text: string): Promise<boolean>
  compact?(): Promise<{ readonly ok: boolean; readonly summary?: string }>
  abort(): Promise<boolean>
  dispose(): Promise<void>
}

export function stripProviderModelPrefix(model?: string, providerId?: string): string | undefined {
  const m = model?.trim()
  if (!m) return undefined
  const p = providerId?.trim()
  return p && m.startsWith(`${p}/`) ? (m.slice(p.length + 1).trim() || undefined) : m
}

export interface CreateThreadInput {
  readonly title?: string; readonly promptHint?: string; readonly workspaceId?: string; readonly spaceKind?: 'workspace' | 'general'; readonly profileId?: string; readonly harness?: WorkerHarnessId
  readonly provider?: string; readonly model?: string; readonly effort?: string
  readonly capabilities?: readonly CapabilityId[]; readonly strictIsolation?: boolean; readonly headless?: boolean
  readonly editMode?: ThreadEditMode; readonly cwd?: string; readonly race?: ThreadRaceMeta; readonly swarm?: ThreadSwarmMeta
  readonly deferPrepare?: boolean
}

export interface SendMessageInput {
  readonly text: string; readonly delivery?: ThreadDeliveryMode; readonly origin?: ThreadTurnOrigin
  readonly files?: readonly string[]; readonly attachmentIds?: readonly string[]
}

export interface SendMessageOutcome {
  readonly ok: true; readonly threadId: string; readonly appliedDelivery: 'direct' | 'steer' | 'queue' | 'interrupt'
  readonly item?: ThreadTimelineItem; readonly queued?: QueuedThreadMessage; readonly note?: string
}

export function classifyToolCategory(toolName: string): ToolCallCategory {
  const n = toolName.toLowerCase()
  if (n.startsWith('connector_') || n.includes('web_') || n.includes('fetch') || n.includes('browser')) return 'web'
  if (/^(read|view|cat|get_file|read_file|list_dir|ls)$/.test(n) || n.includes('read')) return 'read'
  if (/^(edit|write|multiedit|notebookedit|patch|apply_patch|replace|create_file|write_file)$/.test(n) || n.includes('edit') || n.includes('write')) return 'edit'
  if (/^(bash|shell|exec|run_command|terminal)$/.test(n) || n.includes('bash') || n.includes('shell') || n.includes('cmd')) return 'bash'
  if (/^(grep|glob|find|search|ripgrep|list_files)$/.test(n) || n.includes('grep') || n.includes('glob') || n.includes('search')) return 'search'
  if (n.startsWith('mcp__') || n.includes('mcp')) return 'mcp'
  return 'other'
}
