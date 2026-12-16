/** Shared domain primitives across spine, judgement, memory, workspaces, and RSI. */
import type { DeclarativeRule, DepositManifest, MandateBinding, ParamSpec, PlaybookSpec, Stage, UnmeasuredCause, Verdict } from '../judgement/types.ts'

export interface ActorRef { source: string; id: string }

/** Normalizes valid timestamps to `Date#toISOString` form; unparseable strings pass through unchanged. */
export function isoTime(value: string): string {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : value
}

export type Strength = 'explicit' | 'inferred'
export type DecisionKind = 'ignore' | 'accept' | 'reopen' | 'stop' | 'unavailable'
export type TicketEndBy = 'executor' | 'human'
export type TicketOutcome = 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'

export interface Follow { thread: string; own: boolean; closed?: { at: string; outcome: 'merged' | 'closed' } }

export interface Execution {
  name: string
  directory: string
  assignment: string
  workspace?: string
  dispatchKey?: string
  verifyCommands?: string[]
  taskType?: 'feature' | 'bugfix' | 'refactor' | 'docs'
  executionMode?: 'solo' | 'team'
  thinkingTier?: 'low' | 'medium' | 'high'
  externalSideEffects?: string[]
}

export interface Ticket {
  id: string
  ended?: { at: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string }
  follows?: Follow[]
  execution?: Execution
}

export interface DomainEvents {
  'trigger.received': { triggerId: string; threads: string[] }
  'eval.started': { evalId: string; threadKey: string; triggerIds: string[]; strength: Strength }
  'decision.recorded': { decisionId: string; kind: DecisionKind; threadKey: string }
  'ticket.created': { ticketId: string; decisionId: string; strength: Strength }
  'ticket.resumed': { ticketId: string; triggerId: string }
  'ticket.ended': { ticketId: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string }
  'assignment.started': { ticketId: string; assignmentId: string }
  'assignment.ended': { ticketId: string; assignmentId: string; reason: string }
  'thread.subscribed': { threadKey: string; ticketId: string }
  'thread.unsubscribed': { threadKey: string; ticketId: string; by: 'person' | 'executor'; reason?: string }
  'trigger.requeued': { triggerId: string }
  'trigger.followup': { triggerId: string }
  'policy.changed': { from: string; to: string }
}
export type DomainEvent = { [K in keyof DomainEvents]: { type: K; at: string; data: DomainEvents[K] } }[keyof DomainEvents]

export type DepositKind = DepositManifest['kind']
export type MandateCeiling = 'L0' | 'L1' | 'L2' | 'L3'

export interface DepositFixtureCase {
  readonly name: string
  readonly expected: Verdict['kind']
  readonly ctx: unknown
  readonly expectedCause?: UnmeasuredCause
  readonly note?: string
}

export interface DepositTriggerDraft {
  readonly on: string
  readonly workspace?: string
  readonly globs?: readonly string[]
  readonly mode: 'always' | 'on-event' | 'scheduled-sweep'
  readonly signal?: string
  readonly match?: Readonly<Record<string, unknown>>
}

export interface DepositDraft {
  readonly id: string
  readonly name: string
  readonly version: number
  readonly author: string
  readonly scope: 'private' | `workspace:${string}` | 'public'
  readonly kind: DepositKind
  readonly level: 'object' | 'meta'
  readonly point: string
  readonly trigger: DepositTriggerDraft
  readonly requires: readonly string[]
  readonly params: Readonly<Record<string, ParamSpec>>
  readonly exceptions: readonly string[]
  readonly repairHint: string
  readonly intent: string
  readonly rubricBody: string
  readonly enforce?: boolean
  readonly stage?: Stage
  readonly mandateCeiling?: MandateCeiling
  readonly actionClass: 'observe' | 'block' | 'side-effecting'
  readonly mandateRef?: string
  readonly action?: { readonly name: string; readonly params?: unknown }
  readonly origin: { readonly kind: 'user-authored' | 'friction-mined' | 'forked'; readonly refs?: readonly string[] }
  readonly cases: readonly DepositFixtureCase[]
  readonly unansweredSlots?: readonly string[]
  readonly playbook?: PlaybookSpec
  readonly rule?: DeclarativeRule
  readonly measures?: string
  readonly mandate?: MandateBinding
}
