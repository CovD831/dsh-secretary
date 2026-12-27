/** 统一待裁审批与提问队列：挂起后台 Worker 越界动作、推送主会话决策卡并自动回填 M0 天然标签。 */
import { randomUUID } from 'node:crypto'
import { redactValue } from '../spine/redact.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import { ApprovalGrantStore, type ApprovalGrantScope } from './approval-grants.ts'
import type { RuntimeEventBus } from './event-bus.ts'

export type RulingKind = 'tool_approval' | 'secretary_ask'
export type RulingDecision = 'approve' | 'reject'

export interface RulingOption {
  readonly id: string
  readonly label: string
  readonly consequence: string
  readonly recommended?: boolean
}

export interface RulingRecord {
  readonly id: string
  readonly kind: RulingKind
  readonly status: 'pending' | 'resolved' | 'cancelled'
  readonly question: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly toolName?: string
  readonly callId?: string
  readonly rawScore?: number
  readonly reason?: string
  readonly inputSummary?: string
  readonly grantKey?: string
  readonly grantLabel?: string
  readonly maxGrantScope?: ApprovalGrantScope
  readonly appliedGrantScope?: ApprovalGrantScope
  readonly canRework?: boolean
  readonly options?: readonly RulingOption[]
  readonly createdAt: string
  readonly decidedAt?: string
  readonly decision?: RulingDecision
  readonly selectedOptionId?: string
  readonly note?: string
  readonly falseBlock?: boolean
}

export interface RulingResolution {
  readonly decision: RulingDecision
  readonly selectedOptionId?: string
  readonly note?: string
  readonly cancelled?: boolean
}

export interface RequestApprovalInput {
  readonly question: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly toolName: string
  readonly callId?: string
  readonly rawScore?: number
  readonly reason?: string
  readonly inputSummary?: string
  readonly grantKey?: string
  readonly grantLabel?: string
  readonly maxGrantScope?: ApprovalGrantScope
  readonly canRework?: boolean
  readonly signal?: AbortSignal
}

const KV_RULINGS = 'v3-rulings'
const MAX_INPUT_SUMMARY_CHARS = 240

function sanitizeInputSummary(raw?: string): string | undefined {
  if (!raw) return undefined
  const scrubbed = String(redactValue(raw).value).replace(/\s+/g, ' ').trim()
  if (!scrubbed) return undefined
  return scrubbed.length <= MAX_INPUT_SUMMARY_CHARS ? scrubbed : `${scrubbed.slice(0, MAX_INPUT_SUMMARY_CHARS - 1)}…`
}

export class RulingManager {
  readonly grants: ApprovalGrantStore
  private readonly waiters = new Map<string, (res: RulingResolution) => void>()

  constructor(
    private readonly store: StateStore,
    private readonly appender: SpineAppender,
    private readonly bus: RuntimeEventBus,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.grants = new ApprovalGrantStore(store, appender, bus, now)
  }

  private load(): RulingRecord[] {
    return this.store.getRaw<RulingRecord[]>(KV_RULINGS) ?? []
  }

  private save(items: readonly RulingRecord[]): void {
    const trimmed = items.length > 300 ? items.slice(items.length - 300) : items
    this.store.setRaw(KV_RULINGS, trimmed)
  }

  list(filter?: { readonly status?: RulingRecord['status'] }): RulingRecord[] {
    const items = this.load()
    return filter?.status ? items.filter(i => i.status === filter.status) : items
  }

  get(id: string): RulingRecord | undefined {
    return this.load().find(i => i.id === id)
  }

  /** 服务重启后清理孤儿挂起的工具审批（原 Worker 已退出），保留秘书提问卡待老板继续答复。 */
  reconcileStaleOnBoot(): number {
    const items = this.load()
    const decidedAt = this.now().toISOString()
    let changed = 0
    const next = items.map(r => {
      if (r.status === 'pending' && r.kind === 'tool_approval' && !this.waiters.has(r.id)) {
        changed += 1
        return { ...r, status: 'cancelled' as const, decidedAt, note: r.note ?? '服务重启，原审批已失效' }
      }
      return r
    })
    if (changed > 0) this.save(next)
    return changed
  }

  /** 挂起式工具审批：推入队列并等待老板通过 API/CLI 拍板，支持 AbortSignal 取消。 */
  async requestApproval(input: RequestApprovalInput): Promise<RulingResolution> {
    if (input.signal?.aborted) return { decision: 'reject', cancelled: true, note: 'aborted' }
    const id = `rl-${randomUUID().slice(0, 10)}`
    const createdAt = this.now().toISOString()
    const inputSummary = sanitizeInputSummary(input.inputSummary)
    const item: RulingRecord = {
      id,
      kind: 'tool_approval',
      status: 'pending',
      question: input.question,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      toolName: input.toolName,
      ...(input.callId ? { callId: input.callId } : {}),
      ...(input.rawScore !== undefined ? { rawScore: input.rawScore } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      ...(inputSummary ? { inputSummary } : {}),
      ...(input.grantKey ? { grantKey: input.grantKey } : {}),
      ...(input.grantLabel ? { grantLabel: input.grantLabel } : {}),
      ...(input.maxGrantScope ? { maxGrantScope: input.maxGrantScope } : {}),
      ...(input.canRework ? { canRework: true } : {}),
      options: input.toolName === 'workflow.gate'
        ? [
            { id: 'approve', label: '拍板通过', consequence: '确认当前阶段产出并推进下一步', recommended: true },
            { id: 'reject', label: input.canRework ? '打回修改' : '中止流程', consequence: input.canRework ? '退回上一步按意见返修' : '中止当前工作流运行', recommended: false },
          ]
        : [
            { id: 'approve', label: '允许本次', consequence: `放行 ${input.toolName} 执行`, recommended: false },
            { id: 'reject', label: '拒绝拦截', consequence: '阻止该动作并通知执行器改道', recommended: true },
          ],
      createdAt,
    }
    this.save([...this.load(), item])
    this.appender.append({
      id: `ruling:queued:${id}`,
      at: createdAt,
      stream: input.taskId ? `ticket:${input.taskId}` : 'ruling:global',
      type: 'ruling.queued',
      source: { kind: 'system', ref: 'ruling-manager' },
      evidence: [],
      taint: 'trusted',
      payload: {
        rulingId: id,
        kind: item.kind,
        toolName: item.toolName,
        ...(item.callId ? { callId: item.callId } : {}),
        ...(item.taskId ? { ticketId: item.taskId } : {}),
        ...(item.rawScore !== undefined ? { rawScore: item.rawScore } : {}),
        ...(inputSummary ? { inputSummary } : {}),
      },
    })
    this.bus.emit('ruling.queued', item, createdAt)

    return new Promise<RulingResolution>(resolveWait => {
      const done = (res: RulingResolution) => {
        this.waiters.delete(id)
        input.signal?.removeEventListener('abort', onAbort)
        resolveWait(res)
      }
      const onAbort = () => {
        this.cancel(id, '任务已取消')
        done({ decision: 'reject', cancelled: true, note: '任务已取消' })
      }
      this.waiters.set(id, done)
      input.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** 非阻塞结构化提问（秘书向老板发决策卡）。 */
  enqueueQuestion(input: {
    readonly question: string
    readonly options: readonly RulingOption[]
    readonly taskId?: string
    readonly workspaceId?: string
  }): RulingRecord {
    const id = `rl-${randomUUID().slice(0, 10)}`
    const createdAt = this.now().toISOString()
    const item: RulingRecord = {
      id,
      kind: 'secretary_ask',
      status: 'pending',
      question: input.question,
      options: input.options,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      createdAt,
    }
    this.save([...this.load(), item])
    this.appender.append({
      id: `ruling:queued:${id}`,
      at: createdAt,
      stream: input.taskId ? `ticket:${input.taskId}` : 'ruling:global',
      type: 'ruling.queued',
      source: { kind: 'secretary', ref: 'secretary' },
      evidence: [],
      taint: 'trusted',
      payload: { rulingId: id, kind: item.kind, question: item.question },
    })
    this.bus.emit('ruling.queued', item, createdAt)
    return item
  }

  /** 老板拍板：更新状态、落盘 M0 天然标签（L7）并唤醒挂起中的 Worker。 */
  resolve(id: string, input: {
    readonly decision: RulingDecision
    readonly selectedOptionId?: string
    readonly note?: string
    readonly falseBlock?: boolean
    readonly grantScope?: ApprovalGrantScope
  }): RulingRecord {
    const items = this.load()
    const idx = items.findIndex(i => i.id === id)
    if (idx < 0) throw new Error(`未找到待裁项: ${id}`)
    const cur = items[idx]!
    if (cur.status !== 'pending') return cur
    const decidedAt = this.now().toISOString()
    let appliedGrantScope: ApprovalGrantScope | undefined
    if (input.decision === 'approve' && cur.kind === 'tool_approval' && input.grantScope && input.grantScope !== 'once') {
      const created = this.grants.grant({
        requestedScope: input.grantScope,
        maxScope: cur.maxGrantScope ?? 'once',
        ...(cur.grantKey ? { grantKey: cur.grantKey } : {}),
        label: cur.grantLabel ?? cur.toolName ?? cur.question.slice(0, 40),
        toolName: cur.toolName ?? 'tool',
        ...(cur.taskId ? { taskId: cur.taskId } : {}),
        ...(cur.workspaceId ? { workspaceId: cur.workspaceId } : {}),
        rulingId: id,
      })
      appliedGrantScope = created?.scope ?? 'once'
    }
    const updated: RulingRecord = {
      ...cur,
      status: 'resolved',
      decidedAt,
      decision: input.decision,
      ...(input.selectedOptionId ? { selectedOptionId: input.selectedOptionId } : {}),
      ...(input.note ? { note: input.note } : {}),
      ...(input.falseBlock === true ? { falseBlock: true } : {}),
      ...(appliedGrantScope ? { appliedGrantScope } : {}),
    }
    items[idx] = updated
    this.save(items)
    this.appender.append({
      id: `ruling:decided:${id}`,
      at: decidedAt,
      stream: cur.taskId ? `ticket:${cur.taskId}` : 'ruling:global',
      type: 'ruling.decided',
      source: { kind: 'human', ref: 'boss' },
      evidence: [],
      taint: 'trusted',
      payload: {
        rulingId: id,
        kind: cur.kind,
        decision: input.decision,
        ...(cur.taskId ? { ticketId: cur.taskId } : {}),
        ...(cur.callId ? { callId: cur.callId } : {}),
        ...(cur.toolName ? { toolName: cur.toolName } : {}),
        ...(cur.rawScore !== undefined ? { rawScore: cur.rawScore } : {}),
        ...(input.selectedOptionId ? { selectedOptionId: input.selectedOptionId } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(input.falseBlock === true ? { falseBlock: true } : {}),
      },
    })
    this.bus.emit('ruling.decided', updated, decidedAt)
    this.waiters.get(id)?.({
      decision: input.decision,
      ...(input.selectedOptionId ? { selectedOptionId: input.selectedOptionId } : {}),
      ...(input.note ? { note: input.note } : {}),
    })
    return updated
  }

  cancel(id: string, note = 'cancelled'): void {
    const items = this.load()
    const idx = items.findIndex(i => i.id === id)
    if (idx < 0 || items[idx]!.status !== 'pending') return
    const updated: RulingRecord = { ...items[idx]!, status: 'cancelled', decidedAt: this.now().toISOString(), note }
    items[idx] = updated
    this.save(items)
    this.bus.emit('ruling.cancelled', updated)
  }

  dispose(): void {
    for (const [id, wake] of [...this.waiters]) {
      this.cancel(id, '服务关闭')
      wake({ decision: 'reject', cancelled: true, note: '服务关闭' })
    }
    this.waiters.clear()
  }
}
