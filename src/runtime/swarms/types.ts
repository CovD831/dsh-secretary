/** 原生内置蜂群引擎核心契约：蜂群状态、成员角色、#seq 共享看板帖子与跨 Harness 控制面类型。 */
import type { Settings } from '../../policy.ts'
import type { SpineAppender } from '../../spine/types.ts'
import type { StateStore } from '../../storage/state-store.ts'
import type { WorkerHarnessId } from '../cli-adapters/types.ts'
import type { DirectThreadManager } from '../direct-threads/manager.ts'
import type { SwarmMemberRole, ThreadSwarmMeta } from '../direct-threads/types.ts'
import type { RuntimeEventBus } from '../event-bus.ts'

export type { SwarmMemberRole, ThreadSwarmMeta } from '../direct-threads/types.ts'

export type SwarmStatus = 'active' | 'paused' | 'completed'
export type SwarmMemberState = 'waiting' | 'working' | 'killed'

export interface SwarmRecord {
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
}

export interface SwarmMember {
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
  readonly pendingWake?: boolean
  readonly stallNudges?: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly killedAt?: string
}

export type SwarmMemberView = SwarmMember

export interface SwarmPost {
  readonly seq: number
  readonly swarmId: string
  readonly channel: string
  readonly sender: string
  readonly text: string
  readonly mentions: readonly string[]
  readonly isDone?: boolean
  readonly isStatus?: boolean
  readonly isStall?: boolean
  readonly createdAt: string
}

export type SwarmPostView = SwarmPost

export interface SwarmSummaryView extends SwarmRecord {
  readonly members: readonly SwarmMember[]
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

export interface UpdateSwarmStatusInput {
  readonly action: 'pause' | 'resume' | 'complete'
  readonly summary?: string
  readonly cleanupWorktrees?: boolean
}

export interface SwarmFeedInput {
  readonly id: string
  readonly at: string
  readonly role: 'boss' | 'secretary' | 'system'
  readonly kind: 'message' | 'delivery' | 'ruling' | 'memory'
  readonly text: string
  readonly meta?: Record<string, unknown>
}

export interface SwarmOrchestratorDeps {
  readonly store: StateStore
  readonly appender: SpineAppender
  readonly bus: RuntimeEventBus
  readonly getSettings: () => Settings
  readonly threads: DirectThreadManager
  readonly appendFeed: (entry: SwarmFeedInput) => unknown
  readonly stallThresholdMs?: number
  readonly now?: () => Date
}
