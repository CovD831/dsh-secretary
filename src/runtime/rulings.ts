/** 统一待裁审批与队列管理器：支持四类一等裁决、同类批处理、falseBlock 闭环、waiter 跨重启保留与 M0 落账。 */
import { randomUUID } from 'node:crypto'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import { ApprovalGrantStore, type ApprovalGrantScope } from './approval-grants.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import {
  buildHeadlessHoldRecord, buildPrereqRecord, buildProposalRecord, buildToolApprovalRecord,
  computeRulingGroupKey, type BlockedPrereqKind, type EnqueueBlockedPrereqInput,
  type EnqueueHeadlessHoldInput, type EnqueueProposalInput, type RequestApprovalInput,
  type ResolveRulingInput, type RulingDecision, type RulingKind, type RulingOption,
  type RulingRecord, type RulingResolution,
} from './ruling-helpers.ts'

export type {
  BlockedPrereqKind, EnqueueBlockedPrereqInput, EnqueueHeadlessHoldInput, EnqueueProposalInput,
  RequestApprovalInput, ResolveRulingInput, RulingConnectorPromptMeta, RulingDecision, RulingKind,
  RulingOption, RulingRecord, RulingResolution,
} from './ruling-helpers.ts'
export { computeRulingGroupKey } from './ruling-helpers.ts'

const KV_RULINGS = 'v3-rulings'

export type RulingResolvedListener = (rec: RulingRecord, meta: { readonly hadWaiter: boolean }) => void

export class RulingManager {
  readonly grants: ApprovalGrantStore
  private readonly waiters = new Map<string, (res: RulingResolution) => void>()
  private readonly resolvedListeners = new Set<RulingResolvedListener>()

  constructor(
    private readonly store: StateStore,
    private readonly appender: SpineAppender,
    private readonly bus: RuntimeEventBus,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.grants = new ApprovalGrantStore(store, appender, bus, now)
  }

  private load(): RulingRecord[] { return this.store.getRaw<RulingRecord[]>(KV_RULINGS) ?? [] }

  private save(items: readonly RulingRecord[]): void {
    this.store.setRaw(KV_RULINGS, items.length > 300 ? items.slice(items.length - 300) : items)
  }

  list(filter?: { readonly status?: RulingRecord['status'] }): RulingRecord[] {
    const items = this.load()
    return filter?.status ? items.filter(i => i.status === filter.status) : items
  }

  get(id: string): RulingRecord | undefined { return this.load().find(i => i.id === id) }
  hasActiveWaiter(id: string): boolean { return this.waiters.has(id) }

  onResolved(fn: RulingResolvedListener): () => void {
    this.resolvedListeners.add(fn)
    return () => { this.resolvedListeners.delete(fn) }
  }

  /** 服务重启清理孤儿一次性工具审批；永久保留 blocked_prereq、proposal、secretary_ask 与无头挂起卡。 */
  reconcileStaleOnBoot(): number {
    const items = this.load()
    const decidedAt = this.now().toISOString()
    let changed = 0
    const next = items.map(r => {
      if (r.status === 'pending' && r.kind === 'tool_approval' && !r.headlessSuspended && !this.waiters.has(r.id)) {
        changed += 1
        return { ...r, status: 'cancelled' as const, decidedAt, note: r.note ?? '服务重启，原审批已失效' }
      }
      return r
    })
    if (changed > 0) this.save(next)
    return changed
  }

  private appendAndEmitQueued(item: RulingRecord, sourceKind: 'system' | 'secretary', sourceRef: string): RulingRecord {
    this.save([...this.load(), item])
    this.appender.append({
      id: `ruling:queued:${item.id}`,
      at: item.createdAt,
      stream: item.taskId ? `ticket:${item.taskId}` : 'ruling:global',
      type: 'ruling.queued',
      source: { kind: sourceKind, ref: sourceRef },
      evidence: [],
      taint: item.sourceTrust === 'external_untrusted' ? 'untrusted' : 'trusted',
      payload: {
        rulingId: item.id, kind: item.kind, question: item.question,
        ...(item.toolName ? { toolName: item.toolName } : {}),
        ...(item.callId ? { callId: item.callId } : {}),
        ...(item.taskId ? { ticketId: item.taskId } : {}),
        ...(item.rawScore !== undefined ? { rawScore: item.rawScore } : {}),
        ...(item.inputSummary ? { inputSummary: item.inputSummary } : {}),
        ...(item.prereqKind ? { prereqKind: item.prereqKind } : {}),
        ...(item.assetId ? { assetId: item.assetId } : {}),
        ...(item.sourceTrust ? { sourceTrust: item.sourceTrust } : {}),
      },
    })
    this.bus.emit('ruling.queued', item, item.createdAt)
    return item
  }

  async requestApproval(input: RequestApprovalInput): Promise<RulingResolution> {
    if (input.signal?.aborted) return { decision: 'reject', cancelled: true, note: 'aborted' }
    const item = this.appendAndEmitQueued(buildToolApprovalRecord(input, this.now().toISOString()), 'system', 'ruling-manager')
    return this.waitForResolution(item.id, input.signal, true)
  }

  waitForResolution(id: string, signal?: AbortSignal, cancelOnAbort = false): Promise<RulingResolution> {
    const cur = this.get(id)
    if (!cur) return Promise.resolve({ decision: 'reject', cancelled: true, note: 'not_found' })
    if (cur.status === 'resolved') {
      return Promise.resolve({
        decision: cur.decision ?? 'reject',
        ...(cur.selectedOptionId ? { selectedOptionId: cur.selectedOptionId } : {}),
        ...(cur.note ? { note: cur.note } : {}),
      })
    }
    if (cur.status === 'cancelled') return Promise.resolve({ decision: 'reject', cancelled: true, note: cur.note })
    if (signal?.aborted) {
      if (cancelOnAbort) this.cancel(id, '任务已取消')
      return Promise.resolve({ decision: 'reject', cancelled: true, note: 'waiter_detached' })
    }
    return new Promise<RulingResolution>(resolveWait => {
      const done = (res: RulingResolution) => {
        this.waiters.delete(id)
        signal?.removeEventListener('abort', onAbort)
        resolveWait(res)
      }
      const onAbort = () => {
        if (cancelOnAbort) this.cancel(id, '任务已取消')
        done({ decision: 'reject', cancelled: true, note: cancelOnAbort ? '任务已取消' : 'waiter_detached' })
      }
      this.waiters.set(id, done)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  enqueueQuestion(input: { readonly question: string; readonly options: readonly RulingOption[]; readonly taskId?: string; readonly workspaceId?: string }): RulingRecord {
    const item: RulingRecord = {
      id: `rl-${randomUUID().slice(0, 10)}`, kind: 'secretary_ask', status: 'pending',
      question: input.question, options: input.options,
      ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      createdAt: this.now().toISOString(),
    }
    return this.appendAndEmitQueued(item, 'secretary', 'secretary')
  }

  enqueueBlockedPrereq(input: EnqueueBlockedPrereqInput): RulingRecord {
    const existing = this.load().find(r =>
      r.status === 'pending' && r.kind === 'blocked_prereq' && r.prereqKind === input.prereqKind
      && (r.taskId ?? '') === (input.taskId ?? '') && (r.assetId ?? '') === (input.assetId ?? ''),
    )
    if (existing) return existing
    return this.appendAndEmitQueued(buildPrereqRecord(input, this.now().toISOString()), 'system', 'prereq-gate')
  }

  enqueueProposal(input: EnqueueProposalInput): RulingRecord {
    return this.appendAndEmitQueued(buildProposalRecord(input, this.now().toISOString()), 'system', input.sourceTrust === 'external_untrusted' ? 'external-agent' : 'proposal-engine')
  }

  enqueueHeadlessHold(input: EnqueueHeadlessHoldInput): RulingRecord {
    const existing = this.load().find(r =>
      r.status === 'pending' && r.headlessSuspended && r.toolName === input.toolName
      && (r.taskId ?? '') === (input.taskId ?? '') && (r.assetId ?? '') === (input.assetId ?? ''),
    )
    if (existing) return existing
    return this.appendAndEmitQueued(buildHeadlessHoldRecord(input, this.now().toISOString()), 'system', 'headless-guard')
  }

  resolve(id: string, input: ResolveRulingInput): RulingRecord {
    const items = this.load(), idx = items.findIndex(i => i.id === id)
    if (idx < 0) throw new Error(`未找到待裁项: ${id}`)
    const cur = items[idx]!
    if (cur.status !== 'pending') return cur
    const decidedAt = this.now().toISOString()
    let appliedGrantScope: ApprovalGrantScope | undefined
    if (input.decision === 'approve' && cur.kind === 'tool_approval' && !cur.headlessSuspended && input.grantScope && input.grantScope !== 'once') {
      const created = this.grants.grant({
        requestedScope: input.grantScope, maxScope: cur.maxGrantScope ?? 'once',
        ...(cur.grantKey ? { grantKey: cur.grantKey } : {}),
        label: cur.grantLabel ?? cur.toolName ?? cur.question.slice(0, 40),
        toolName: cur.toolName ?? 'tool',
        ...(cur.taskId ? { taskId: cur.taskId } : {}), ...(cur.workspaceId ? { workspaceId: cur.workspaceId } : {}),
        rulingId: id,
      })
      appliedGrantScope = created?.scope ?? 'once'
    }
    const updated: RulingRecord = {
      ...cur, status: 'resolved', decidedAt, decision: input.decision,
      ...(input.selectedOptionId ? { selectedOptionId: input.selectedOptionId } : {}),
      ...(input.note ? { note: input.note } : {}),
      ...(input.falseBlock === true ? { falseBlock: true } : {}),
      ...(appliedGrantScope ? { appliedGrantScope } : {}),
    }
    items[idx] = updated
    this.save(items)
    this.appender.append({
      id: `ruling:decided:${id}`, at: decidedAt,
      stream: cur.taskId ? `ticket:${cur.taskId}` : 'ruling:global', type: 'ruling.decided',
      source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted',
      payload: {
        rulingId: id, kind: cur.kind, decision: input.decision,
        ...(cur.taskId ? { ticketId: cur.taskId } : {}), ...(cur.callId ? { callId: cur.callId } : {}),
        ...(cur.toolName ? { toolName: cur.toolName } : {}),
        ...(cur.rawScore !== undefined ? { rawScore: cur.rawScore } : {}),
        ...(input.selectedOptionId ? { selectedOptionId: input.selectedOptionId } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(input.falseBlock === true ? { falseBlock: true } : {}),
      },
    })
    this.bus.emit('ruling.decided', updated, decidedAt)
    const waiter = this.waiters.get(id)
    const hadWaiter = Boolean(waiter)
    waiter?.({
      decision: input.decision,
      ...(input.selectedOptionId ? { selectedOptionId: input.selectedOptionId } : {}),
      ...(input.note ? { note: input.note } : {}),
    })
    for (const fn of this.resolvedListeners) fn(updated, { hadWaiter })
    return updated
  }

  resolveBatch(
    selector: { readonly ids?: readonly string[]; readonly groupKey?: string },
    input: ResolveRulingInput,
  ): { readonly resolved: readonly RulingRecord[]; readonly skipped: readonly string[] } {
    const resolved: RulingRecord[] = [], skipped: string[] = []
    const targetIds = selector.ids?.length
      ? [...selector.ids]
      : (selector.groupKey
          ? this.load().filter(r => r.status === 'pending' && computeRulingGroupKey(r) === selector.groupKey).map(r => r.id)
          : [])
    for (const id of targetIds) {
      const cur = this.get(id)
      if (!cur || cur.status !== 'pending') { skipped.push(id); continue }
      resolved.push(this.resolve(id, input))
    }
    return { resolved, skipped }
  }

  cancel(id: string, note = 'cancelled'): void {
    const items = this.load(), idx = items.findIndex(i => i.id === id)
    if (idx < 0 || items[idx]!.status !== 'pending') return
    const updated: RulingRecord = { ...items[idx]!, status: 'cancelled', decidedAt: this.now().toISOString(), note }
    items[idx] = updated
    this.save(items)
    this.bus.emit('ruling.cancelled', updated)
    this.waiters.get(id)?.({ decision: 'reject', cancelled: true, note })
  }

  dispose(): void {
    for (const [id, wake] of [...this.waiters]) {
      const cur = this.get(id)
      const isPersistent = !cur || cur.kind !== 'tool_approval' || Boolean(cur.headlessSuspended)
      if (!isPersistent) this.cancel(id, '服务关闭')
      else wake({ decision: 'reject', cancelled: true, note: 'waiter_detached' })
    }
    this.waiters.clear()
  }
}
