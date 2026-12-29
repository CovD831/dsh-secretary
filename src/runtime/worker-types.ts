/** Worker 任务核心类型、Token 净消耗口径与固定运行提示词常量。 */
import type { CapabilityId } from '../policy.ts'
import type { HarnessEffort, WorkerHarnessId } from './cli-adapters/types.ts'
import type { AcceptanceReport } from './work-item-acceptance.ts'

export type TaskMode = 'readonly' | 'coding'
export type TaskStatus = 'queued' | 'running' | 'waiting_approval' | 'waiting_quota' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type TaskPhase = 'provisioning' | 'preparing' | 'running' | 'diff_review' | 'distilling' | 'waiting_quota'
export const DEFAULT_TASK_TOKEN_BUDGET = { readonly: 80_000, coding: 400_000 } as const

export interface VerifyCommandOutcome {
  readonly command: string
  readonly exitCode: number | null
  readonly outputTail: string
}

export interface DiffReviewDelivery {
  readonly kind: 'allow' | 'deny' | 'unmeasured'
  readonly cause?: string
  readonly detail?: string
  readonly tier: string
  readonly harness: string
  readonly mode: string
  readonly at: string
}

export interface DeliveryCard {
  readonly summary: string
  readonly brief?: string
  readonly briefStatus?: 'pending' | 'ready' | 'fallback'
  readonly briefError?: string
  readonly changedFiles: readonly string[]
  readonly patches: readonly { readonly path: string; readonly patch: string }[]
  readonly verifyResults: readonly VerifyCommandOutcome[]
  readonly durationMs: number
  readonly tokens: { readonly input: number; readonly output: number; readonly total: number }
  readonly costTotal: number
  readonly sandboxMode?: string
  readonly sessionId?: string
  readonly preToolGuardStatus?: 'enforced' | 'unmeasured'
  readonly harness?: WorkerHarnessId
  readonly diffReview?: DiffReviewDelivery
  readonly acceptanceReport?: AcceptanceReport
}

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

export interface ReworkCheckpoint { readonly ref: string; readonly at: string; readonly label: string }

export interface TaskTokenUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly billable?: number
  readonly total: number
}

/** 计算预算熔断用的非缓存净消耗 Token（排除每轮重复累加的 cacheRead；无分项时回退 total）。 */
export function computeBillableTaskTokens(t: { readonly input: number; readonly output: number; readonly cacheWrite?: number; readonly total: number }): number {
  const nonCached = t.input + t.output + (t.cacheWrite ?? 0)
  return nonCached > 0 ? nonCached : t.total
}

export interface UsageRecordedInput {
  readonly taskId: string
  readonly mode: TaskMode
  readonly harness?: WorkerHarnessId
  readonly model?: string
  readonly workspaceId?: string
  readonly tokens: TaskTokenUsage
  readonly costTotal?: number
  readonly durationMs?: number
}

export function buildUsageRecordedPayload(input: UsageRecordedInput): UsageRecordedInput & { readonly billableTokens: number } {
  return { ...input, billableTokens: input.tokens.billable ?? computeBillableTaskTokens(input.tokens) }
}

export interface TaskRecord {
  readonly id: string
  readonly mode: TaskMode
  readonly title: string
  readonly prompt: string
  readonly workspaceId?: string
  readonly spaceKind?: 'workspace' | 'general'
  readonly workDir: string
  readonly editMode: 'readonly' | 'worktree' | 'in-place'
  readonly branch?: string
  readonly status: TaskStatus
  readonly phase?: TaskPhase
  readonly activePgid?: number
  readonly quotaRetryCount?: number
  readonly nextRetryAt?: string
  readonly externalTracePath?: string
  readonly prepareOutput?: string
  readonly workItemId?: string
  readonly harness?: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly effort?: HarnessEffort
  readonly profileId?: string
  readonly capabilities?: readonly CapabilityId[]
  readonly strictIsolation?: boolean
  readonly headless?: boolean
  readonly spendGateApproved?: boolean
  readonly workflowRunId?: string
  readonly workflowStepId?: string
  readonly externalSessionId?: string
  readonly reworkCount?: number
  readonly acceptanceFailureFingerprints?: readonly string[]
  readonly comments?: readonly DiffLineComment[]
  readonly checkpoints?: readonly ReworkCheckpoint[]
  readonly prUrl?: string
  readonly retryOf?: string
  readonly depth?: number
  readonly parentTaskId?: string
  readonly sessionId?: string
  readonly sessionFile?: string
  readonly createdAt: string
  readonly endedAt?: string
  readonly error?: string
  readonly tokens?: TaskTokenUsage
  readonly delivery?: DeliveryCard
  readonly declaredPaths?: readonly string[]
  readonly worktreeMergedAt?: string; readonly worktreeCleanedAt?: string
}

export interface ToolRiskOracle {
  scoreToolCall(input: {
    readonly taskId: string
    readonly callId?: string
    readonly toolName: string
    readonly args: unknown
    readonly workDir: string
    readonly ruleScore: number
  }): Promise<{ readonly score: number; readonly source: string; readonly decision?: 'allow' | 'ask' | 'deny' }>
}

export const READONLY_SPEED_PROMPT = [
  '只读快速侦察模式（严控轮次与 Token）：',
  '1. 总工具调用控制在 3–5 轮内：先 1 轮 ls/find 掌握目录，再并行批量 read 关键文件（单文件超过 180 行只读关键片段，勿逐行全读或反复重跑空 grep）。',
  '2. 严禁访问工作区之外的上级目录（如 ..）或敏感凭据文件。',
  '3. 按 80% ASD-STE100 输出客观事实清单（核心结论、模块职责与精确文件路径/行号、关键风险），禁止客套与整段源码粘贴。',
].join('\n')

export const TRANSIENT_STREAM_ERR_RE = /stream ended|socket disconnected|ECONNRESET|ETIMEDOUT|fetch failed|premature close/i

const STATIC_CODING_ENV_PROMPT = [
  '编码沙箱纪律：当前工作目录为隔离 git worktree（或当前任务锁定工作区），直接用相对路径执行 read/edit/write/bash，无需反复 cd。',
  '短思考快落刀：每轮思考保持简短，先改最小核心文件再增量推进，禁止在单轮思考里一次性推演整仓；优先读仓库 src/ 与现有 tests/，严禁翻找 node_modules/ 源码；定位用 grep 与分段 read（单次 ≤150 行），确认根因后立即 edit/write。',
  '定向验证即结单：改完后只跑本次改动对应的单个测试文件与类型检查，禁止将测试或类型检查命令通过 | tail / | head 管道或 ; echo 拼接吞掉非零退出码，必须直接运行命令（如 npx vitest run tests/<目标>.spec.ts、npx tsc --noEmit，或 pytest tests/<目标>.py）确保真实退出码可见，全绿即可立即结单汇报；严禁盲跑耗时全仓测试套件（除非任务明确要求），也严禁执行 git stash、git archive、sandbox-exec 或 rm -rf 临时目录做手工翻面或沙箱实验。',
  '严禁访问工作区外宿主路径或尝试绕过沙箱；若工具连续报错请立即停手汇报根因，禁止死循环重试。',
].join('\n')

export const buildCodingEnvPrompt = (_workDir?: string): string => STATIC_CODING_ENV_PROMPT
export const DEFAULT_READ_NUDGE_TURNS: readonly number[] = [10, 16]
export const DEFAULT_READONLY_WRAPUP_TURN = 12
