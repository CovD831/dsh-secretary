/** 存储卫生巡检、外部 Harness 清理与归属门禁类型契约。 */
import type { GitRepoLock } from '../spine/git-sink.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'

export type StorageCategory =
  | 'memory-git'
  | 'sqlite'
  | 'sessions'
  | 'orphan-state'
  | 'worktrees'
  | 'external-harness'

export type ExternalHarnessHygieneTarget = 'claude' | 'codex' | 'antigravity'

export type HygieneProvenance = 'managed' | 'external'

export type HygieneReclaimability = 'safe' | 'confirm' | 'blocked'

export interface HygieneCandidateItem {
  readonly id: string
  readonly category: StorageCategory
  readonly provenance: HygieneProvenance
  readonly target: string
  readonly path: string
  readonly sizeBytes: number
  readonly updatedAt: string
  readonly safeAuto: boolean
  readonly reason: string
  readonly harness?: ExternalHarnessHygieneTarget
  readonly sessionId?: string
  readonly branch?: string
  readonly dirty?: boolean
  readonly mergedIntoBase?: boolean
  readonly reclaimability?: HygieneReclaimability
}

export interface StorageCategorySummary {
  readonly category: StorageCategory
  readonly totalBytes: number
  readonly reclaimableBytes: number
  readonly externalBytes: number
  readonly itemCount: number
  readonly looseObjects?: number
}

export interface WorktreeHygieneResult {
  readonly removedIds: readonly string[]
  readonly skippedIds: readonly string[]
  readonly reclaimedBytes: number
  readonly errors: readonly string[]
}

export interface StorageScanOptions {
  readonly stateDir: string
  readonly homeDir?: string
  readonly now?: Date
  readonly retentionDays?: number
  readonly managedExternalRetentionDays?: number
  readonly externalStaleDays?: number
  readonly store?: StateStore
  readonly activeSecretarySessionFile?: string
  readonly activeTaskIds?: ReadonlySet<string>
  readonly activeThreadIds?: ReadonlySet<string>
  readonly existingThreadIds?: ReadonlySet<string>
  readonly existingTaskIds?: ReadonlySet<string>
  readonly namedWorkspaceIds?: ReadonlySet<string>
  readonly namedWorkspaceRepos?: ReadonlySet<string>
  readonly referencedAttachmentIds?: ReadonlySet<string>
  readonly ownedSettledSessionIds?: ReadonlySet<string>
  readonly activeSessionIds?: ReadonlySet<string>
  readonly importedSessionIds?: ReadonlySet<string>
  readonly inspectWorktrees?: () => Promise<readonly HygieneCandidateItem[]> | readonly HygieneCandidateItem[]
}

export interface StorageScanReport {
  readonly generatedAt: string
  readonly stateDir: string
  readonly totalBytes: number
  readonly reclaimableBytes: number
  readonly externalBytes: number
  readonly memoryLooseObjects: number
  readonly sqliteBytes: number
  readonly sqliteWalBytes: number
  readonly categories: readonly StorageCategorySummary[]
  readonly items: readonly HygieneCandidateItem[]
}

export interface StorageCleanInput extends StorageScanOptions {
  readonly dryRun?: boolean
  readonly categories?: readonly StorageCategory[]
  readonly ids?: readonly string[]
  readonly includeExternal?: boolean
  readonly confirmExternal?: boolean
  readonly packMemoryGit?: boolean
  readonly vacuumSqlite?: boolean
  readonly appender?: SpineAppender
  readonly memoryGitLock?: GitRepoLock
  readonly actorKind?: 'human' | 'system'
  readonly actorRef?: string
  readonly cleanWorktrees?: (
    items: readonly HygieneCandidateItem[],
    dryRun: boolean,
  ) => Promise<WorktreeHygieneResult> | WorktreeHygieneResult
}

export interface StorageCleanResult {
  readonly dryRun: boolean
  readonly executedAt: string
  readonly reclaimedBytes: number
  readonly removedIds: readonly string[]
  readonly skippedIds: readonly string[]
  readonly memoryGitPacked: boolean
  readonly memoryLooseObjectsBefore: number
  readonly memoryLooseObjectsAfter: number
  readonly sqliteCheckpointed: boolean
  readonly sqliteVacuumed: boolean
  readonly errors: readonly string[]
  readonly reportBefore: StorageScanReport
}
