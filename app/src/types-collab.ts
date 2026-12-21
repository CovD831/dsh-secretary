/** 工作区、配置探测、Diff 统计与记忆注意力等相关共享 DTO 契约。 */
import type { MemoryAttentionItem } from './types-gov.ts'
import type { CapabilityId, HarnessProtocol, WorkerHarnessId } from './types.ts'

export interface ImportableSession {
  readonly provider: 'claude' | 'codex'
  readonly sessionId: string
  readonly cwd?: string
  readonly workspaceId?: string
  readonly title: string
  readonly model?: string
  readonly gitBranch?: string
  readonly updatedAt: string
  readonly messageCount: number
}

export interface WorkspaceDef {
  readonly id: string
  readonly repository: string
  readonly baseBranch: string
  readonly branchPrefix?: string
  readonly editMode?: 'worktree' | 'in-place'
  readonly approvalMode?: 'always-ask' | 'smart-auto' | 'full-trust'
  readonly prepare?: string
  readonly cowPaths?: readonly string[]
  readonly verifyCommands?: readonly string[]
  readonly maxConcurrentCoding?: number
}

export interface ProviderSummary {
  readonly id: string
  readonly name?: string
  readonly api?: string
  readonly baseUrl?: string
  readonly keyConfigured?: boolean
  readonly keyMasked?: string
  readonly models: readonly { readonly id: string; readonly name?: string }[]
}

export type HarnessReadiness = 'ready' | 'needs_auth' | 'uninstalled' | 'disabled'
export type HarnessAuthSource = 'native' | 'byok' | 'none'

export interface HarnessProbe {
  readonly id: WorkerHarnessId
  readonly label: string
  readonly protocol?: HarnessProtocol
  readonly available: boolean
  readonly version?: string
  readonly reason?: string
  readonly readiness?: HarnessReadiness
  readonly authSource?: HarnessAuthSource
  readonly authHint?: string
  readonly installHint?: string
  readonly detectedConfig?: { readonly model?: string; readonly baseUrl?: string; readonly effort?: string; readonly availableModels?: readonly string[]; readonly source?: string }
}

export interface HarnessHandshakeResult {
  readonly ok: boolean
  readonly harness: WorkerHarnessId
  readonly status: 'ok' | 'needs_auth' | 'unreachable' | 'uninstalled' | 'error'
  readonly protocol: HarnessProtocol
  readonly latencyMs: number
  readonly authSource: HarnessAuthSource
  readonly summary: string
  readonly detail?: string
  readonly version?: string
  readonly resolvedModel?: string
}

export interface AgentProfile {
  readonly label?: string
  readonly harness: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  readonly capabilities?: readonly CapabilityId[]
  readonly strictIsolation?: boolean
  readonly fallbackProfile?: string
}

export interface GatewayDiscovery {
  readonly ok: boolean
  readonly kind: 'magpie' | 'custom'
  readonly origin: string
  readonly apiBaseUrl: string
  readonly reachable: boolean
  readonly source: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
  readonly error?: string
}

export interface StructuredDiffFile {
  readonly path: string
  readonly status: 'A' | 'M' | 'D' | 'R'
  readonly additions: number
  readonly deletions: number
  readonly patch: string
  readonly truncated: boolean
  readonly previousPath?: string
}

export interface StructuredDiff {
  readonly forkPoint: string | null
  readonly baseBranch: string | null
  readonly totalAdditions: number
  readonly totalDeletions: number
  readonly files: readonly StructuredDiffFile[]
}

export interface MergePreflight {
  readonly ok: boolean
  readonly canMerge: boolean
  readonly curBranch: string
  readonly baseBranch: string
  readonly mainDirty: boolean
  readonly ahead: number
  readonly behind: number
  readonly conflicts: readonly string[]
  readonly blockers: readonly string[]
}

export interface RecalledMemorySummary {
  readonly id: string
  readonly layer: string
  readonly statement: string
  readonly source: 'triggered' | 'retrieved'
}

export type MemoryAttentionKind = 'ruling' | 'conflict' | 'verification' | 'deposit-proposal'

export interface MemoryAttentionView extends MemoryAttentionItem {
  readonly kind?: MemoryAttentionKind | string
  readonly question?: string
  readonly updatedAt?: string
}
