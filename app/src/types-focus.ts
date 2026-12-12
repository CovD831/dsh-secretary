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
