/** P1 Orca 对标 DTO 契约：右栏只读 GitHub Issues/PR & CI 面板 + 飞书/Telegram/Webhook 轻量推送通知 + 多执行器赛马。 */
import type { AcceptanceReport, MergePreflight, StructuredDiff, ThreadRecord, WorkerHarnessId } from './types.ts'

export interface GitHubIssueItem {
  readonly number: number
  readonly title: string
  readonly state: string
  readonly htmlUrl: string
  readonly author: string
  readonly labels: readonly string[]
  readonly updatedAt: string
  readonly bodyPreview: string
}

export interface GitHubCheckItem {
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly detailsUrl?: string
}

export interface GitHubPrItem {
  readonly number: number
  readonly title: string
  readonly state: string
  readonly draft: boolean
  readonly headRef: string
  readonly baseRef: string
  readonly headSha: string
  readonly htmlUrl: string
  readonly author: string
  readonly updatedAt: string
  readonly checkStatus: 'success' | 'failure' | 'pending' | 'unknown'
  readonly checks: readonly GitHubCheckItem[]
}

export interface GitHubWorkspaceOverview {
  readonly ok: boolean
  readonly source: 'connector' | 'gh' | 'none'
  readonly repo?: string
  readonly issues: readonly GitHubIssueItem[]
  readonly prs: readonly GitHubPrItem[]
  readonly reason?: string
  readonly fetchedAt: string
}

export type NotificationChannelKind = 'feishu' | 'telegram' | 'generic'
export type NotificationEventKind = 'ruling_queued' | 'acceptance_halted' | 'thread_needs_boss' | 'watch_triggered'

export interface PublicNotificationChannel {
  readonly id: string
  readonly name: string
  readonly kind: NotificationChannelKind
  readonly enabled: boolean
  readonly allowPrivateHost: boolean
  readonly events: readonly NotificationEventKind[]
  readonly chatId?: string
  readonly urlConfigured: boolean
  readonly urlMasked?: string
  readonly secretConfigured: boolean
  readonly lastSentAt?: string
  readonly lastError?: string
}

export interface NotificationDeliveryLog {
  readonly id: string
  readonly channelId: string
  readonly channelName: string
  readonly event: NotificationEventKind | 'test'
  readonly title: string
  readonly ok: boolean
  readonly status?: number
  readonly error?: string
  readonly latencyMs: number
  readonly at: string
}

export interface UpsertNotificationPayload {
  readonly name?: string
  readonly kind: NotificationChannelKind
  readonly enabled?: boolean
  readonly allowPrivateHost?: boolean
  readonly events: readonly NotificationEventKind[]
  readonly webhookUrl?: string
  readonly secret?: string
  readonly clearSecret?: boolean
  readonly chatId?: string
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

export interface RaceContenderInput {
  readonly harness: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly profileId?: string
  readonly effort?: string
  readonly label?: string
}

export interface StartRaceInput {
  readonly workspaceId: string
  readonly prompt: string
  readonly title?: string
  readonly files?: readonly string[]
  readonly attachmentIds?: readonly string[]
  readonly persistent?: {
    readonly enabled?: boolean
    readonly goal?: string
    readonly commands?: readonly string[]
    readonly protectedPaths?: readonly string[]
    readonly maxRounds?: number
  }
  readonly contenders: readonly RaceContenderInput[]
}

export interface RaceContenderComparison {
  readonly thread: ThreadRecord
  readonly diff: StructuredDiff
  readonly preflight: MergePreflight | null
  readonly acceptanceReport?: AcceptanceReport
}

export interface RaceCompareResponse {
  readonly raceId: string
  readonly prompt: string
  readonly contenders: readonly RaceContenderComparison[]
}

export interface PickRaceOutcome {
  readonly ok: boolean
  readonly raceId: string
  readonly winnerThreadId: string
  readonly merged?: { readonly branch: string; readonly baseBranch: string; readonly mergedCommit: string }
  readonly discardedThreadIds: readonly string[]
}

export type SwarmMemberRole = 'author' | 'reviewer' | 'integrator' | 'worker'
export type SwarmStatus = 'active' | 'paused' | 'completed'
export type SwarmMemberState = 'waiting' | 'working' | 'killed'

export interface ThreadSwarmMeta {
  readonly swarmId: string
  readonly memberName: string
  readonly role: SwarmMemberRole
}

export interface SwarmMemberView {
  readonly swarmId: string
  readonly name: string
  readonly role: SwarmMemberRole
  readonly threadId: string
  readonly harness: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly editMode: 'worktree' | 'in-place'
  readonly branch?: string
  readonly state: SwarmMemberState
  readonly lastReadSeq: number
  readonly lastPostSeq?: number
  readonly brief: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly killedAt?: string
}

export interface SwarmPostView {
  readonly seq: number
  readonly swarmId: string
  readonly channel: string
  readonly sender: string
  readonly text: string
  readonly mentions: readonly string[]
  readonly isDone?: boolean
  readonly isStall?: boolean
  readonly createdAt: string
}

export interface SwarmSummaryView {
  readonly id: string
  readonly title: string
  readonly workspaceId: string
  readonly goal?: string
  readonly status: SwarmStatus
  readonly headSeq: number
  readonly autoTurnsSinceHuman: number
  readonly maxAutoTurns: number
  readonly completedSummary?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly members: readonly SwarmMemberView[]
  readonly workingCount: number
  readonly waitingCount: number
}

export interface CreateSwarmMemberInput {
  readonly name: string
  readonly role?: SwarmMemberRole
  readonly harness: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly editMode?: 'worktree' | 'in-place'
  readonly brief: string
  readonly wakeOnStart?: boolean
}

export interface CreateSwarmInput {
  readonly title: string
  readonly workspaceId: string
  readonly goal?: string
  readonly maxAutoTurns?: number
  readonly members: readonly CreateSwarmMemberInput[]
}

export interface MobileReachableEndpoint {
  readonly kind: 'tailscale' | 'lan'
  readonly ip: string
  readonly iface: string
  readonly origin: string
  readonly recommended: boolean
}

export interface MobileDeviceView {
  readonly id: string
  readonly name: string
  readonly lastIp: string
  readonly userAgent: string
  readonly pairedAt: string
  readonly lastSeenAt: string
}

export interface ActivePairingView {
  readonly expiresAt: string
  readonly pin: string
  readonly pairUrl: string
  readonly qrSvgDataUrl: string
}

export interface MobileStatusView {
  readonly enabled: boolean
  readonly bindHost: '127.0.0.1' | '0.0.0.0'
  readonly port: number
  readonly endpoints: readonly MobileReachableEndpoint[]
  readonly devices: readonly MobileDeviceView[]
  readonly activePairing: ActivePairingView | null
}

export interface MobileAuthCheckView {
  readonly ok: true
  readonly isLoopback: boolean
  readonly mobileEnabled: boolean
  readonly authenticated: boolean
  readonly deviceId?: string
  readonly deviceName?: string
}
