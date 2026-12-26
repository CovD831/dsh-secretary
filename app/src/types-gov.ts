/** 治理面 DTO 契约：护栏模块、在线账本/回放/RSI 提案、长期记忆与 Git 回滚、联网检索、巡检与温度校准。 */
export type ModuleStage = 'shadow' | 'observe' | 'active' | 'enforce' | 'disabled'
export type ModuleRuntimeCapability = 'executable' | 'playbook' | 'host_scope_only'

export interface LoadedModuleInfo {
  readonly id: string
  readonly name: string
  readonly kind: 'markdown' | 'ts' | 'sidecar' | 'deposit'
  readonly stage: ModuleStage
  readonly path: string
  readonly hooks: readonly string[]
  readonly description?: string
  readonly hasCases: boolean
  readonly builtin?: boolean
  readonly runtimeCapability?: ModuleRuntimeCapability
  readonly runtimeNote?: string
  readonly error?: string
}

export interface ModuleInspectResult {
  readonly info: LoadedModuleInfo
  readonly rule?: Record<string, unknown>
  readonly playbook?: { readonly summary?: string; readonly steps?: readonly string[] }
  readonly sections?: Readonly<Record<string, string>>
  readonly casesCount?: number
  readonly markdownBody?: string
  readonly sidecar?: Record<string, unknown>
}

export interface GuardDraftPrefill {
  readonly id?: string
  readonly name?: string
  readonly intent?: string
  readonly stage?: ModuleStage
  readonly ruleType?: 'path_rules' | 'command_check'
  readonly rule?: Record<string, unknown>
  readonly forbiddenGlobs?: readonly string[]
  readonly allowedPrefixes?: readonly string[]
  readonly requiredCommands?: readonly string[]
  readonly forbidPatterns?: readonly string[]
  readonly mustAllowSamples?: readonly string[]
  readonly mustBlockSamples?: readonly string[]
  readonly repairHint?: string
}

export interface PlaybookDraftPrefill {
  readonly id?: string
  readonly name?: string
  readonly description?: string
  readonly stage?: ModuleStage
  readonly content?: string
}

export interface ModuleLedgerRow {
  readonly moduleId: string
  readonly triggers: number
  readonly effectCount: number
  readonly denyCount: number
  readonly wouldBlockCount: number
  readonly bossRejectCount: number
  readonly unmeasuredCount: number
  readonly totalDurationMs: number
  readonly avgDurationMs: number
  readonly recommendation: 'keep' | 'watch' | 'prune_candidate'
  readonly reasons: readonly string[]
}

export interface ModuleLedgerReport {
  readonly generatedAt: string
  readonly totalEventsScanned: number
  readonly items: readonly ModuleLedgerRow[]
}

export interface EvalProposalItem {
  readonly kind: 'promote_module' | 'deposit_candidate'
  readonly moduleId?: string
  readonly currentStage?: string
  readonly suggestedStage?: ModuleStage
  readonly key?: string
  readonly rootKind?: string
  readonly category?: string
  readonly evidenceCount?: number
  readonly tier?: string
  readonly loci?: readonly string[]
  readonly sharedLoci?: readonly string[]
  readonly sampleReasons?: readonly string[]
  readonly summary: string
}

export interface EvalProposalsResponse {
  readonly totalM0Events: number
  readonly proposals: readonly EvalProposalItem[]
}

export interface PairedReplayCaseOutcome {
  readonly caseId: string
  readonly expected: 'clean' | 'defect'
  readonly baselineVerdict: string
  readonly candidateVerdict: string
  readonly scoreDelta: number
  readonly latencyDeltaMs: number
}

export interface PairedReplayReport {
  readonly moduleId: string
  readonly totalCases: number
  readonly catchGain: number
  readonly falseBlockDelta: number
  readonly unmeasuredDelta: number
  readonly latencyDeltaMs: number
  readonly verdict: 'promote_candidate' | 'reject_regression' | 'unmeasured'
  readonly reason: string
  readonly cases: readonly PairedReplayCaseOutcome[]
}

export interface EvalCaseSummary {
  readonly id: string
  readonly family: string
  readonly expected: 'clean' | 'defect'
}

export interface SopDraftItem {
  readonly id: string
  readonly name?: string
  readonly intent?: string
  readonly rubricBody?: string
  readonly rule?: Record<string, unknown>
}

export interface SopDraftsResponse {
  readonly scannedEvents?: number
  readonly scannedSessions?: number
  readonly drafts: readonly SopDraftItem[]
}

export interface CalibrationStatus {
  readonly currentScaler?: { readonly fitted?: boolean; readonly temperature?: number } | null
  readonly eceReport?: { readonly state?: string; readonly ece?: number; readonly rawEce?: number; readonly reason?: string } | null
  readonly labeledCount?: number
  readonly cleanCount?: number
  readonly defectCount?: number
  readonly minSamples?: number
}

export interface MemoryFactView {
  readonly id: string
  readonly layer: string
  readonly statement: string
  readonly scope?: string
  readonly pagePath?: string
  readonly observedAt?: string
  readonly resident?: boolean
  readonly verbatimQuote?: string
  readonly invalidatedBy?: string
  readonly invalidationReason?: string
}

export interface MemoryAttentionItem {
  readonly id: string
  readonly status: string
  readonly kind?: string
  readonly question?: string
  readonly proposedStatement?: string
  readonly summary?: string
  readonly statement?: string
}

export interface MemoryDreamerStatus {
  readonly running: boolean
  readonly lastReport?: { readonly status: string; readonly extracted: number; readonly accepted: number }
}

export interface MemoryListResponse {
  readonly entries: readonly MemoryFactView[]
  readonly attention: readonly MemoryAttentionItem[]
  readonly dreamer?: MemoryDreamerStatus
  readonly memoryDir?: string
}

export interface MemoryBelievabilityMetrics {
  readonly repeatQuestionRate?: number | null
  readonly repeatQuestions?: number
  readonly totalQuestions?: number
  readonly windowDays?: number
  readonly falseRecallCount?: number
  readonly weeklyCorrectedMemories?: number
}

export interface MemoryCommitInfo {
  readonly hash: string
  readonly shortHash: string
  readonly at: string
  readonly subject: string
  readonly files: readonly string[]
  readonly revertable: boolean
}

export interface MemoryRecallResponse {
  readonly text: string
  readonly entries: readonly MemoryFactView[]
  readonly residentEntries?: readonly MemoryFactView[]
  readonly triggeredEntries?: readonly MemoryFactView[]
  readonly retrievedEntries?: readonly MemoryFactView[]
  readonly transcriptHits?: readonly unknown[]
}

export interface WebSearchConfigView {
  readonly enabled: boolean
  readonly provider: string
  readonly baseUrl?: string
  readonly keyConfigured?: boolean
  readonly keyMasked?: string
}

export interface PatrolJobView {
  readonly id?: string
  readonly jobId?: string
  readonly name?: string
  readonly kind?: string
  readonly workspaceId?: string
  readonly precheckCommand?: string
  readonly lastPrecheckResult?: string
  readonly lastSummary?: string
  readonly lastError?: string
  readonly runCount?: number
  readonly triggerCount?: number
  readonly triggeredCount?: number
}

export interface PatrolStatusView {
  readonly paused?: boolean
  readonly jobs: readonly PatrolJobView[]
  readonly customJobs?: readonly { readonly id: string; readonly name: string; readonly workspaceId: string; readonly precheckCommand: string; readonly action?: string }[]
}

export interface ProviderPreset {
  readonly id: string
  readonly name: string
  readonly api: string
  readonly baseUrl: string
}

import type { BrowserCheckAssertion } from './types-focus.ts'

export type DoctorTier = 'static' | 'connect'
export type DoctorStatus = 'ok' | 'warn' | 'fail'

export interface DoctorCheckItem {
  readonly id: string
  readonly tier: DoctorTier
  readonly status: DoctorStatus
  readonly detail: string
  readonly fixHint?: string
}

export interface DoctorReport {
  readonly ok: boolean
  readonly tier: DoctorTier
  readonly checkedAt: string
  readonly summary: { readonly ok: number; readonly warn: number; readonly fail: number }
  readonly checks: readonly DoctorCheckItem[]
}

export interface BrowserCheckAssertionResult {
  readonly assertion: BrowserCheckAssertion
  readonly passed: boolean
  readonly detail: string
}

export interface BrowserCheckAnnotatedBox {
  readonly index: number
  readonly selector: string
  readonly label: string
  readonly passed: boolean
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
}

export interface BrowserCheckEvidenceMeta {
  readonly env: string
  readonly sha?: string
  readonly viewport: string
  readonly capturedAt: string
}

export interface BrowserCheckResult {
  readonly status: 'pass' | 'fail' | 'unmeasured'
  readonly url: string
  readonly httpStatus?: number
  readonly consoleErrors: readonly string[]
  readonly pageErrors: readonly string[]
  readonly failedRequests: readonly { readonly url: string; readonly status: number }[]
  readonly assertionResults: readonly BrowserCheckAssertionResult[]
  readonly screenshotFile?: string
  readonly annotated?: boolean
  readonly annotatedBoxes?: readonly BrowserCheckAnnotatedBox[]
  readonly evidenceMeta?: BrowserCheckEvidenceMeta
  readonly durationMs: number
  readonly reason?: string
}

export interface BrowserCheckResponse {
  readonly result: BrowserCheckResult
  readonly screenshotUrl?: string
}

export type StorageCategory = 'memory-git' | 'sqlite' | 'sessions' | 'orphan-state' | 'worktrees' | 'external-harness'

export interface HygieneCandidateItem {
  readonly id: string; readonly category: StorageCategory; readonly provenance: 'managed' | 'external'
  readonly target: string; readonly path: string; readonly sizeBytes: number; readonly updatedAt: string
  readonly safeAuto: boolean; readonly reason: string; readonly harness?: 'claude' | 'codex' | 'antigravity'
  readonly sessionId?: string; readonly branch?: string; readonly dirty?: boolean
  readonly mergedIntoBase?: boolean; readonly reclaimability?: 'safe' | 'confirm' | 'blocked'
}

export interface StorageCategorySummary {
  readonly category: StorageCategory; readonly totalBytes: number; readonly reclaimableBytes: number
  readonly externalBytes: number; readonly itemCount: number; readonly looseObjects?: number
}

export interface StorageScanReport {
  readonly generatedAt: string; readonly stateDir: string; readonly totalBytes: number
  readonly reclaimableBytes: number; readonly externalBytes: number; readonly memoryLooseObjects: number
  readonly sqliteBytes: number; readonly sqliteWalBytes: number
  readonly categories: readonly StorageCategorySummary[]; readonly items: readonly HygieneCandidateItem[]
}

export interface StorageCleanResult {
  readonly dryRun: boolean; readonly executedAt: string; readonly reclaimedBytes: number
  readonly removedIds: readonly string[]; readonly skippedIds: readonly string[]
  readonly memoryGitPacked: boolean; readonly memoryLooseObjectsBefore: number; readonly memoryLooseObjectsAfter: number
  readonly sqliteCheckpointed: boolean; readonly sqliteVacuumed: boolean
  readonly errors: readonly string[]; readonly reportBefore: StorageScanReport
}
