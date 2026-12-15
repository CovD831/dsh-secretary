/** 直连线程持续推进与零功耗休眠控制器：基线冻结、Seatbelt 探测唤醒、反遗忘检查点、2-Strike 熔断。 */
import { randomUUID } from 'node:crypto'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import type { Settings } from '../../policy.ts'
import type { SpineAppender } from '../../spine/types.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import type { IsolatedDiffReviewer } from '../isolated-verifier.ts'
import type { PrecheckCommandResult } from '../patrol-scheduler.ts'
import type { ProviderManager } from '../providers.ts'
import { validateReadonlyWatchCommand } from '../watch-probes.ts'
import type { AcceptanceInput, AcceptanceReport } from '../work-item-acceptance.ts'
import {
  buildConfiguredPersistentState, buildPersistentCheckpointPrompt, buildPersistentPromptHeader, buildPersistentWakePrompt,
  buildRestCondition, decidePersistentSettlement, executeThreadAcceptance, hasGoalDoneTag, parseNeedsBossTag, parseRestTag,
  probeRestCommand, resolveFrozenAcceptance, resolveVerifyContract, summarizeFailedRound,
  type ParsedRestRequest, type PersistentRestToolHost,
} from './persistent-helpers.ts'
import type {
  DirectTurnOutcome, SendMessageInput, SendMessageOutcome, ThreadPersistentConfig,
  ThreadPersistentHaltedReason, ThreadRecord, ThreadTimelineItem, ThreadTurnOrigin,
} from './types.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const DEFAULT_REST_TICK_MS = 15_000
const HALTED_REPORT_REASONS = new Set(['passed', '2-strike', 'budget_exhausted', 'tampered', 'unmeasured'])

export interface ConfigurePersistentInput {
  readonly enabled: boolean; readonly goal?: string; readonly commands?: readonly string[]
  readonly protectedPaths?: readonly string[]; readonly items?: AcceptanceInput['items']
  readonly maxRounds?: number; readonly maxTokenBudget?: number; readonly deadlineMinutes?: number
}

export interface PersistentThreadControllerDeps {
  readonly stateDir: string; readonly appender: SpineAppender; readonly bus: RuntimeEventBus
  readonly getSettings: () => Settings; readonly providers?: ProviderManager
  readonly getThread: (id: string) => ThreadRecord | undefined; readonly listThreads: () => readonly ThreadRecord[]
  readonly emitUpdated: (rec: ThreadRecord) => ThreadRecord
  readonly appendAndEmit: (threadId: string, item: ThreadTimelineItem) => ThreadTimelineItem
  readonly sendMessage: (threadId: string, input: SendMessageInput) => Promise<SendMessageOutcome>
  readonly runCheckCommand?: (input: { readonly command: string; readonly cwd: string; readonly signal: AbortSignal; readonly timeoutMs: number }) => Promise<PrecheckCommandResult>
  readonly acceptanceOps?: BashOperations; readonly runDiffReview?: IsolatedDiffReviewer
  readonly restTickIntervalMs?: number; readonly now?: () => Date
}

export class PersistentThreadController implements PersistentRestToolHost {
  private readonly now: () => Date
  private readonly pendingRest = new Map<string, ParsedRestRequest>()
  private readonly verifyCtrls = new Map<string, { readonly ctrl: AbortController; readonly epoch: number }>()
  private epochSeq = 0
  private timer: ReturnType<typeof setInterval> | undefined
  private tickInflight: Promise<void> | undefined
  private closed = false

  constructor(private readonly deps: PersistentThreadControllerDeps) {
    this.now = deps.now ?? (() => new Date())
    this.syncRestTimer()
  }

  hasThread(threadId: string): boolean { return Boolean(this.deps.getThread(threadId)) }

  requestRestFromTool(threadId: string, req: ParsedRestRequest): { readonly ok: boolean; readonly message: string } {
    const th = this.deps.getThread(threadId)
    if (!th) return { ok: false, message: '未找到线程' }
    if (!th.persistent?.enabled) return { ok: false, message: '当前线程未开启持续模式' }
    if (req.checkCommand?.trim()) {
      try { validateReadonlyWatchCommand(req.checkCommand, th.workDir) } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    }
    this.pendingRest.set(threadId, req)
    return { ok: true, message: '已登记休眠请求，请立即结束本轮回复，系统将在收口后进入零 Token 休眠态。' }
  }

  private syncRestTimer(): void {
    const anyResting = !this.closed && this.deps.listThreads().some(t => t.status === 'resting')
    if (anyResting && !this.timer) {
      this.timer = setInterval(() => { void this.tickResting().catch(() => undefined) }, this.deps.restTickIntervalMs ?? DEFAULT_REST_TICK_MS)
      this.timer.unref?.()
    } else if (!anyResting && this.timer) { clearInterval(this.timer); this.timer = undefined }
  }

  private abortVerification(threadId: string): void {
    this.epochSeq += 1
    const entry = this.verifyCtrls.get(threadId)
    if (entry) { entry.ctrl.abort(); this.verifyCtrls.delete(threadId) }
  }

  private appendNotice(threadId: string, level: 'info' | 'warning' | 'error', message: string): void {
    this.deps.appendAndEmit(threadId, { id: `nt-${randomUUID().slice(0, 8)}`, kind: 'notification', createdAt: this.now().toISOString(), level, message })
  }

  private appendSpine(threadId: string, type: `${string}.${string}`, payload: Record<string, unknown>): void {
    this.deps.appender.append({
      id: `pth:${threadId}:${type}:${randomUUID().slice(0, 8)}`, at: this.now().toISOString(),
      stream: `thread:${threadId}`, type, source: { kind: 'system', ref: 'persistent-threads' }, evidence: [], taint: 'trusted', payload,
    })
  }

  async configure(threadId: string, input: ConfigurePersistentInput): Promise<ThreadRecord> {
    const cur = this.deps.getThread(threadId)
    if (!cur) throw httpErr(404, `未找到线程: ${threadId}`)
    this.abortVerification(threadId); this.pendingRest.delete(threadId)
    const ws = this.deps.getSettings().workspaces.find(w => w.id === cur.workspaceId)
    const acceptance = await resolveFrozenAcceptance({
      stateDir: this.deps.stateDir, thread: cur, enabled: input.enabled, prev: cur.persistent?.acceptance,
      commands: input.commands, protectedPaths: input.protectedPaths, items: input.items,
      verifyCommandsFallback: ws?.verifyCommands, ops: this.deps.acceptanceOps, now: this.now,
    })
    const { config, nextStatus } = buildConfiguredPersistentState({
      enabled: input.enabled, prev: cur.persistent, status: cur.status, goal: input.goal,
      maxRounds: input.maxRounds, maxTokenBudget: input.maxTokenBudget, deadlineMinutes: input.deadlineMinutes,
      acceptance, nowMs: this.now().getTime(),
    })
    const saved = this.deps.emitUpdated({ ...cur, status: nextStatus, persistent: config })
    this.appendSpine(cur.id, 'thread.persistent_configured', { threadId: cur.id, enabled: input.enabled, maxRounds: config.maxRounds, hasAcceptance: Boolean(acceptance) })
    this.syncRestTimer()
    return saved
  }

  private runVerify(cur: ThreadRecord, contract: NonNullable<ThreadPersistentConfig['acceptance']>, round: number, maxRounds: number, assistantText?: string, signal?: AbortSignal) {
    return executeThreadAcceptance({
      stateDir: this.deps.stateDir, thread: cur, contract, round, maxRounds, goal: cur.persistent?.goal,
      assistantText, signal, ops: this.deps.acceptanceOps, getSettings: this.deps.getSettings, providers: this.deps.providers,
      appender: this.deps.appender, runDiffReview: this.deps.runDiffReview, now: this.now,
      onRestored: r => this.appendNotice(cur.id, 'warning', `检测到受保护验收路径被修改，已从冻结快照还原：${r.join(', ')}`),
    })
  }

  async verifyNow(threadId: string): Promise<{ readonly thread: ThreadRecord; readonly report: AcceptanceReport }> {
    const cur = this.deps.getThread(threadId)
    if (!cur) throw httpErr(404, `未找到线程: ${threadId}`)
    const ws = this.deps.getSettings().workspaces.find(w => w.id === cur.workspaceId)
    const contract = await resolveVerifyContract({ stateDir: this.deps.stateDir, thread: cur, verifyCommandsFallback: ws?.verifyCommands, ops: this.deps.acceptanceOps, now: this.now })
    if (!contract) throw httpErr(400, '该线程尚未配置验收契约或验证命令')
    const maxRounds = cur.persistent?.maxRounds ?? 6
    const report = await this.runVerify(cur, contract, Math.max(1, cur.persistent?.round ?? 0), maxRounds)
    const baseCfg: ThreadPersistentConfig = cur.persistent ?? { enabled: false, maxRounds, round: 0, acceptance: contract }
    const saved = this.deps.emitUpdated({ ...cur, persistent: { ...baseCfg, acceptance: contract, latestAcceptanceReport: report } })
    this.appendSpine(cur.id, 'thread.persistent_verified', { threadId: cur.id, overall: report.overall, round: report.round })
    return { thread: saved, report }
  }

  async wake(threadId: string, reason = '人工立即唤醒', manual = true): Promise<ThreadRecord> {
    const cur = this.deps.getThread(threadId)
    if (!cur) throw httpErr(404, `未找到线程: ${threadId}`)
    if (cur.status === 'running' || cur.status === 'waiting_approval') throw httpErr(409, '线程正在运行中，无需唤醒')
    if (cur.status !== 'resting' && !cur.persistent?.rest) throw httpErr(409, '线程当前未处于休眠状态')
    const restReason = cur.persistent?.rest?.reason ?? '等待外部条件'
    const nextCfg = cur.persistent ? (() => { const { rest: _r, ...rest } = cur.persistent; return rest })() : undefined
    this.appendNotice(cur.id, 'info', `已从休眠中唤醒：${reason}`)
    this.appendSpine(cur.id, 'thread.woken', { threadId: cur.id, reason, manual })
    const saved = this.deps.emitUpdated({ ...cur, status: 'idle', ...(nextCfg ? { persistent: nextCfg } : {}) })
    this.syncRestTimer()
    if (nextCfg?.enabled) {
      await this.deps.sendMessage(cur.id, { text: buildPersistentWakePrompt(reason, restReason, nextCfg.goal), delivery: 'auto', origin: 'persistent' })
      return this.deps.getThread(cur.id) ?? saved
    }
    return saved
  }

  prepareTurn(rec: ThreadRecord, text: string, _origin: ThreadTurnOrigin): { readonly rec: ThreadRecord; readonly prompt: string } {
    this.abortVerification(rec.id); this.pendingRest.delete(rec.id)
    let nextRec = rec
    if (rec.persistent?.rest) {
      const { rest: _r, ...restCfg } = rec.persistent
      nextRec = { ...rec, persistent: restCfg }
      queueMicrotask(() => this.syncRestTimer())
    }
    return { rec: nextRec, prompt: nextRec.persistent?.enabled ? `${buildPersistentPromptHeader(nextRec.persistent)}\n\n${text}` : text }
  }

  handleAbort(rec: ThreadRecord): ThreadRecord | undefined {
    this.abortVerification(rec.id); this.pendingRest.delete(rec.id)
    if (rec.status !== 'resting' && !rec.persistent?.enabled && !rec.persistent?.rest) return undefined
    const nextCfg = rec.persistent ? (() => {
      const { rest: _r, ...rest } = rec.persistent
      return rest.enabled ? { ...rest, enabled: false, haltedReason: 'manual_stop' as const } : rest
    })() : undefined
    queueMicrotask(() => this.syncRestTimer())
    return { ...rec, ...(nextCfg ? { persistent: nextCfg } : {}) }
  }

  private haltThread(
    cur: ThreadRecord, reason: ThreadPersistentHaltedReason, summary: string,
    outcome: DirectTurnOutcome, report?: AcceptanceReport, needsBoss = false,
  ): ThreadRecord {
    const { rest: _r, ...restCfg } = cur.persistent!
    const nextReport = report && HALTED_REPORT_REASONS.has(reason) ? { ...report, haltedReason: reason as AcceptanceReport['haltedReason'] } : report
    const saved = this.deps.emitUpdated({
      ...cur,
      ...(needsBoss ? { lastReport: { turnId: outcome.turnId, at: this.now().toISOString(), origin: outcome.origin, status: 'completed', brief: summary, needsBoss: true } } : {}),
      persistent: { ...restCfg, enabled: false, haltedReason: reason, ...(nextReport ? { latestAcceptanceReport: nextReport, failureFingerprints: reason === 'passed' ? [] : nextReport.failureFingerprints } : {}) },
    })
    this.appendNotice(cur.id, reason === 'passed' ? 'info' : 'warning', summary)
    this.appendSpine(cur.id, 'thread.persistent_halted', { threadId: cur.id, reason, round: restCfg.round, ...(report ? { overall: report.overall } : {}) })
    this.syncRestTimer()
    return saved
  }

  private async advanceRound(cur: ThreadRecord, note?: string, report?: AcceptanceReport): Promise<void> {
    const nextRound = cur.persistent!.round + 1
    const failedHypotheses = [...(cur.persistent!.failedHypotheses ?? []), summarizeFailedRound(nextRound, report, note)].slice(-5)
    this.deps.emitUpdated({
      ...cur,
      persistent: {
        ...cur.persistent!, round: nextRound, failedHypotheses,
        ...(report ? { failureFingerprints: report.failureFingerprints, latestAcceptanceReport: report } : {}),
      },
    })
    await this.deps.sendMessage(cur.id, {
      text: buildPersistentCheckpointPrompt({ round: nextRound, maxRounds: cur.persistent!.maxRounds, goal: cur.persistent!.goal, failedHypotheses, report }),
      delivery: 'auto', origin: 'persistent',
    })
  }

  async onTurnEnded(settled: ThreadRecord, outcome: DirectTurnOutcome): Promise<void> {
    const toolRest = this.pendingRest.get(settled.id); this.pendingRest.delete(settled.id)
    if (this.closed || outcome.aborted || outcome.error) return
    const cur = this.deps.getThread(settled.id)
    if (!cur?.persistent?.enabled || cur.status === 'running' || cur.status === 'waiting_approval') return
    const restReq = toolRest ?? parseRestTag(outcome.assistantText)
    if (restReq) {
      let rest
      try { rest = buildRestCondition(restReq, cur.workDir, this.now().getTime()) } catch (err) {
        this.haltThread(cur, 'needs_boss', `休眠探针命令被拦截：${err instanceof Error ? err.message : String(err)}`, outcome, undefined, true); return
      }
      this.deps.emitUpdated({ ...cur, status: 'resting', persistent: { ...cur.persistent, rest } })
      this.appendNotice(cur.id, 'info', `线程进入零 Token 休眠（${rest.reason}），唤醒时间：${rest.wakeAt}${rest.checkCommand ? `，检测命令：${rest.checkCommand}` : ''}`)
      this.appendSpine(cur.id, 'thread.resting', { threadId: cur.id, kind: rest.kind, wakeAt: rest.wakeAt, reason: rest.reason })
      this.syncRestTimer(); return
    }
    const needsBossReason = parseNeedsBossTag(outcome.assistantText)
    if (needsBossReason) { this.haltThread(cur, 'needs_boss', needsBossReason, outcome, undefined, true); return }
    if (cur.persistent.deadlineAt && this.now().getTime() >= Date.parse(cur.persistent.deadlineAt)) {
      this.haltThread(cur, 'deadline', '已到达持续模式截止时间，自动停机', outcome, undefined, true); return
    }
    if (cur.persistent.maxTokenBudget && (cur.tokens?.total ?? 0) >= cur.persistent.maxTokenBudget) {
      this.haltThread(cur, 'budget_exhausted', `Token 消耗 (${cur.tokens?.total ?? 0}) 已达预算上限 (${cur.persistent.maxTokenBudget})`, outcome, undefined, true); return
    }
    if (cur.persistent.round >= cur.persistent.maxRounds) { this.haltThread(cur, 'max_rounds', `已达最大推进轮次 (${cur.persistent.maxRounds})`, outcome, undefined, true); return }
    if (!cur.persistent.acceptance) {
      if (hasGoalDoneTag(outcome.assistantText)) { this.haltThread(cur, 'passed', '目标已完成（模型确认 <dsh-goal-done />）', outcome); return }
      if (cur.persistent.round + 1 >= cur.persistent.maxRounds) { this.haltThread(cur, 'max_rounds', `已达最大轮次 (${cur.persistent.maxRounds}) 仍未完成目标`, outcome, undefined, true); return }
      await this.advanceRound(cur, '尚未输出 <dsh-goal-done />'); return
    }
    const ctrl = new AbortController(), epoch = ++this.epochSeq
    this.verifyCtrls.set(cur.id, { ctrl, epoch })
    try {
      const report = await this.runVerify(cur, cur.persistent.acceptance, cur.persistent.round + 1, cur.persistent.maxRounds, outcome.assistantText, ctrl.signal)
      if (this.closed || ctrl.signal.aborted || this.verifyCtrls.get(cur.id)?.epoch !== epoch) return
      const fresh = this.deps.getThread(cur.id)
      if (!fresh?.persistent?.enabled || fresh.status === 'running' || fresh.status === 'waiting_approval') return
      const decision = decidePersistentSettlement(report, fresh.persistent)
      if (decision.kind === 'halt') { this.haltThread(fresh, decision.reason, decision.summary, outcome, report, decision.needsBoss); return }
      await this.advanceRound(fresh, undefined, report)
    } finally { if (this.verifyCtrls.get(cur.id)?.epoch === epoch) this.verifyCtrls.delete(cur.id) }
  }

  async tickResting(signal?: AbortSignal): Promise<void> {
    if (this.closed) return
    if (this.tickInflight) return this.tickInflight
    const run = this.runRestTick(signal).finally(() => { if (this.tickInflight === run) this.tickInflight = undefined })
    return (this.tickInflight = run)
  }

  private async runRestTick(signal?: AbortSignal): Promise<void> {
    const resting = this.deps.listThreads().filter(t => t.status === 'resting')
    if (!resting.length) { this.syncRestTimer(); return }
    for (const th of resting) {
      if (this.closed || signal?.aborted) break
      const rest = th.persistent?.rest
      if (!rest) { this.deps.emitUpdated({ ...th, status: 'idle' }); continue }
      const nowMs = this.now().getTime(), nowIso = new Date(nowMs).toISOString()
      if (nowMs >= Date.parse(rest.wakeAt)) { await this.wake(th.id, `已到达预定唤醒时间 (${rest.wakeAt})`, false); continue }
      if (rest.kind !== 'command' || !rest.checkCommand) continue
      const probe = await probeRestCommand({ command: rest.checkCommand, cwd: th.workDir, stateDir: this.deps.stateDir, signal, runCheckCommand: this.deps.runCheckCommand })
      const fresh = this.deps.getThread(th.id)
      if (!fresh || fresh.status !== 'resting' || !fresh.persistent?.rest) continue
      if (probe.status === 'invalid') {
        const { rest: _r, ...cfg } = fresh.persistent
        this.deps.emitUpdated({ ...fresh, status: 'idle', persistent: { ...cfg, enabled: false, haltedReason: 'needs_boss' } })
        this.appendNotice(fresh.id, 'error', `休眠检测命令违规已中止：${probe.observation}`)
      } else if (probe.status === 'wake') await this.wake(fresh.id, probe.observation, false)
      else this.deps.emitUpdated({ ...fresh, persistent: { ...fresh.persistent, rest: { ...fresh.persistent.rest, lastCheckedAt: nowIso, lastObservation: probe.observation } } })
    }
    this.syncRestTimer()
  }

  close(): void {
    this.closed = true
    if (this.timer) { clearInterval(this.timer); this.timer = undefined }
    for (const e of this.verifyCtrls.values()) e.ctrl.abort()
    this.verifyCtrls.clear(); this.pendingRest.clear()
  }
}
