/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, waitsForPerson, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { runHostPlanReview } from '../executor/adversarial-review.ts'
import { PreExecuteCompletionGuard } from '../executor/pre-execute-gates.ts'
import { RuntimeGuard } from '../executor/runtime-guard.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import { OfficeServer } from './office-server.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { GovernanceRuntime } from './governance.ts'
import type { FeishuCardIngestResult } from './governance-ruling.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { appendSecretaryFeed, isSystemFeedNotice } from './tools/secretary-core.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly governance: GovernanceRuntime
  readonly guard: RuntimeGuard
  readonly completionGuard: PreExecuteCompletionGuard
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private secretaryMemoryBlock = ''
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private officeServer?: OfficeServer
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const governance = this.governance = new GovernanceRuntime({
        store, stateDir: machine.stateDir, onError: report, masterId, context: ctx, persistence: ctx.sessionPersistence,
        onRulingQueued: item => { this.officeServer?.broadcast({ type: 'ruling.queued', data: item }) },
        onSpineAppended: (ref, draft) => {
          this.officeServer?.broadcast({ type: 'spine', data: { seq: ref.seq, id: ref.id, type: draft.type, stream: draft.stream } })
        },
        onRulingDecided: item => {
          this.officeServer?.broadcast({ type: 'ruling.decided', data: item })
          if (this.closing()) return
          const summary = `老板已拍板 (${item.decision})${item.selectedOptionId ? ` [选项: ${item.selectedOptionId}]` : ''}${item.note ? ` 附言: ${item.note}` : ''}`
          if (item.ticketId && item.kind !== 'dsh_approval') {
            const tk = store.tickets.get(item.ticketId)
            if (tk && !tk.ended) {
              if (item.decision === 'approve' && item.escalationType === 'unknown_side_effect') {
                this.quietly(() => { this.engine.note(tk.id, `人工确认外部副作用后继续: ${summary}`); this.engine.retryTicket(tk.id) })
              } else if (item.decision === 'approve' && item.escalationType === 'gate_escalation' && item.toolName === 'verify.diff-review' && item.callId) {
                const prev = store.get(KV.governance.reviewWaivers) ?? {}
                const bounded = Object.fromEntries(Object.entries(prev).filter(([k]) => k !== tk.id).slice(-499))
                bounded[tk.id] = item.callId
                store.set(KV.governance.reviewWaivers, bounded)
                this.quietly(() => {
                  if (waitsForPerson(tk)) this.engine.retryTicket(tk.id)
                  this.engine.note(tk.id, `老板已豁免本次独立对抗复核 (${item.callId})：${summary}`)
                })
              } else if ((item.decision === 'reject' || item.decision === 'revise') && item.escalationType === 'gate_escalation' && item.toolName === 'verify.diff-review') {
                const waivers = { ...(store.get(KV.governance.reviewWaivers) ?? {}) }
                if (tk.id in waivers) { delete waivers[tk.id]; store.set(KV.governance.reviewWaivers, waivers) }
                this.completionGuard?.resetDiffReviewRounds(tk.id)
                this.quietly(() => {
                  if (waitsForPerson(tk)) this.engine.retryTicket(tk.id)
                  this.engine.note(tk.id, `老板驳回放行并要求按独立复核意见继续修复（已重置复核计数）：${summary}`)
                })
              } else if (item.decision === 'reject' && (item.escalationType === 'unknown_side_effect' || item.escalationType === 'runaway_breaker')) {
                this.quietly(() => { this.engine.stopTicket(tk.id, summary) })
              } else {
                this.quietly(() => { this.engine.note(tk.id, summary) })
              }
              this.passes.request()
            }
          }
          this.sessions?.relay(`ruling-decided:${item.id}`, JSON.stringify({
            kind: 'ruling_decided', ruling_kind: item.kind, ruling_id: item.id, decision: item.decision,
            ...(item.ticketId ? { ticket_id: item.ticketId } : {}),
            ...(item.selectedOptionId ? { option_id: item.selectedOptionId } : {}),
            ...(item.note ? { note: item.note } : {}),
          }))
        },
      })
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent),
        secretaryMemorySection: () => governance.epochInjector.residentSection() || governance.secretaryMemoryCache || this.secretaryMemoryBlock,
        prepareSecretaryTurnRecall: async query => {
          const delta = await governance.epochInjector.prepareTurnDelta(query)
          return delta.text
        },
        onMasterCompactionEnded: async () => {
          const res = await governance.epochInjector.onCompactionEnded({
            openTickets: store.tickets.open().map(t => ({
              id: t.id, title: t.title, stage: t.assignments.at(-1)?.state ?? 'open',
              ...(t.execution?.workspace ? { workspace: t.execution.workspace } : {}),
            })),
            pendingRulings: governance.rulings.list('pending').map(r => ({ id: r.id, question: r.question, kind: r.kind })),
            workspaces: governance.workspaces.list().map(w => ({ id: w.id, baseBranch: w.baseBranch })),
          })
          governance.secretaryMemoryCache = res.residentText
          this.secretaryMemoryBlock = res.residentText
          void governance.dreamer.onCompactionEnded(masterId).catch(report)
          return res.anchorText
        },
        onMasterSessionIdle: () => { void governance.dreamer.onSessionIdle(masterId).catch(report) },
        onMasterTurnIdleReply: (text, meta) => {
          const feed = store.get(KV.governance.feed) ?? []
          const startIdx = meta.feedBaselineId ? feed.findIndex(f => f.id === meta.feedBaselineId) : -1
          const turnEntries = startIdx >= 0 ? feed.slice(startIdx + 1) : (meta.feedBaselineId ? [] : feed)
          if (turnEntries.some(f => f.role === 'secretary' && (f.kind === 'say' || f.kind === 'ask' || f.kind === 'handover'))) return
          const bossEntry = meta.expectedBossFeedId ? feed.find(f => f.id === meta.expectedBossFeedId && f.role === 'boss') : undefined
          if (!bossEntry && meta.externalCandidate) return
          const dispatchTicketId = [...turnEntries].reverse().find(f => f.kind === 'dispatch' && f.ticketId)?.ticketId
          const ticketId = meta.ticketId ?? dispatchTicketId
          const triggerId = bossEntry?.triggerId
          const clipped = text.length > 1200 ? `${text.slice(0, 1197)}…` : text
          const id = `say-fallback-${randomUUID().slice(0, 10)}`
          const at = governance.nowDate().toISOString()
          store.atomic(() => {
            const sourceRef = governance.appender.append({
              id: `secretary:say:${id}`, at, stream: 'secretary:dialog', type: 'secretary.say',
              source: { kind: 'secretary', ref: 'assistant_fallback' }, evidence: [], taint: 'untrusted',
              payload: { text: clipped, expression: 'neutral', ...(ticketId ? { ticketId } : {}) },
            })
            appendSecretaryFeed(store, {
              id, at, role: 'secretary', kind: 'say', text: clipped, expression: 'neutral', sourceRef,
              ...(triggerId ? { triggerId } : {}),
              ...(ticketId ? { ticketId } : {}),
            })
          })
          const trig = triggerId ? store.triggers.get(triggerId) : undefined
          if (trig?.channel && trig.channel.source !== 'secretary-bus') {
            const outText = clipped.length > 400 ? `${clipped.slice(0, 397)}…` : clipped
            this.outbox.send({ id: `sec-out:${id}`, channel: trig.channel, text: outText, kind: 'notice' })
          }
        },
        pendingRulingCount: () => governance.rulings.list('pending').length,
        onMasterAssistantStream: frame => { this.officeServer?.broadcast({ type: 'secretary.stream', data: frame }) },
        onMasterTurnSettled: turnBossFeedId => {
          const feed = (store.get(KV.governance.feed) ?? []).slice(-30)
          const turnBossIdx = turnBossFeedId ? feed.findIndex(f => f.id === turnBossFeedId) : -1
          for (let i = 0; i < feed.length; i++) {
            const boss = feed[i]!
            if (boss.role !== 'boss' || boss.kind !== 'boss_message' || !boss.triggerId) continue
            const replied = feed.some((s, j) => {
              if (s.role !== 'secretary' || isSystemFeedNotice(s)) return false
              if (s.triggerId) return s.triggerId === boss.triggerId
              return j > i && (turnBossIdx < 0 || i <= turnBossIdx)
            })
            if (!replied) continue
            const trig = store.triggers.get(boss.triggerId)
            if (trig?.source !== 'secretary-bus' || store.triggers.disposition(boss.triggerId)?.decisionId) continue
            this.quietly(() => {
              try { this.engine.decide(boss.triggerId!, { kind: 'ignore', reason: 'Handled directly in secretary chat' }) }
              catch { /* ignore if already settled */ }
            })
          }
        },
        onSubagentChanged: ticketId => {
          this.officeServer?.broadcast({ type: 'subagent', data: { ticketId } })
        } })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger),
        prepareCapsule: input => governance.prepareLaunchCapsule({ ...input, runPlanReview: req => runHostPlanReview(ctx, store.settings(), req) }),
        onCapsuleError: (ticket, assignment, error) => governance.recordCapsuleUnmeasured(ticket, assignment, error),
        spineAppender: governance.appender,
        evaluateDispatch: (ticket, ws) => governance.evaluateTicketDispatch('local-write', ws, ticket.id),
        onUnknownSideEffect: (ticket, assignment) => {
          void governance.rulings.enqueue({
            kind: 'system_escalation',
            escalationType: 'unknown_side_effect',
            ticketId: ticket.id,
            ...(ticket.execution?.workspace ? { workspace: ticket.execution.workspace } : {}),
            question: `工单「${ticket.title}」(Assignment ${assignment.id}) 在宿主重启前执行过外部副作用（${(ticket.execution?.externalSideEffects ?? []).join(', ')}），请确认外部结果后再决定重跑或停止。`,
            options: [
              { id: 'resume', label: '确认未重复并继续', consequence: '追加说明并开启新 Assignment 恢复执行', recommended: false },
              { id: 'stop', label: '停止工单防重发', consequence: '安全终止工单，不再自动重放副作用', recommended: true },
            ],
          })
        } })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused(),
        evaluateOutbound: message => governance.evaluateOutbound(message) })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          this.officeServer?.broadcast({ type: 'domain', data: event })
          governance.recordDomainEvent(event)
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended) void governance.onTicketEnded(ended)
          if (ended && setup.configured() && setup.deployment.repository) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
        receive: trigger => passes.receive(trigger), handleCardAction: raw => runtime.handleFeishuCardCallback(raw) }
      this.guard = new RuntimeGuard({
        context: ctx, store, get engine() { return runtime.engine }, appender: governance.appender,
        rulings: governance.rulings, relayToMaster: (id, text) => sessions.relay(id, text),
      })
      this.completionGuard = new PreExecuteCompletionGuard({
        context: ctx, store, registry: governance.registry, appender: governance.appender, memoryDir: governance.memoryDir, autoInstall: false,
        onReviewEscalated: info => {
          void governance.rulings.enqueue({
            id: `diff-rev-esc:${info.ticketId}:${info.escalationCycle}:${info.revision}`,
            kind: 'system_escalation',
            escalationType: 'gate_escalation',
            ticketId: info.ticketId,
            toolName: 'verify.diff-review',
            callId: info.revision,
            question: `工单 ${info.ticketId} 的独立对抗 diff 复核连续 ${info.rejectedRounds} 轮发现阻断问题，请决定豁免当前修订或驳回要求继续修改：${info.reason}`,
            options: [
              { id: 'approve', label: '豁免当前版本放行', consequence: `允许版本 ${info.revision} 跳过 verify.diff-review 完成提交`, recommended: false },
              { id: 'reject', label: '驳回并继续修复', consequence: '要求 worker 按审查意见修改代码后重新验收', recommended: true },
            ],
          })
        },
      })
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, governance, outbox,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => this.quietly(run) }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Authorizes and ingests a Feishu card ruling callback into M0, M2/M3/M6 memory, or deposit drafts. */
  handleFeishuCardCallback(raw: unknown, options: { workspace?: string; point?: string; intent?: string } = {}): Promise<FeishuCardIngestResult> {
    return this.governance.handleFeishuCardCallback(raw, {
      isAllowedOperator: openId => Boolean(allowedSender(this.store.settings(), { source: 'feishu', id: openId })), ...options,
    })
  }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private quietly<T>(run: () => T): T {
    this.quiet++
    try { return run() } finally { this.quiet-- }
  }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    await this.governance.recover()
    if (this.closing()) return
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    const host = this.httpHost()
    this.disposers.push(registerHttp(this.ctx, host))
    this.officeServer = new OfficeServer({ host, onError: err => this.ctx.logger.warn('office-server: %s', String(err)) })
    const rawPort = this.machine.officePort
    const officePort = typeof rawPort === 'number' ? rawPort : rawPort?.get?.() ?? 0
    if (officePort > 0) {
      try { await this.officeServer.start(officePort) }
      catch (err) { this.ctx.logger.warn('office-server start skipped: %s', String(err)) }
    }
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    this.guard.install()
    this.completionGuard.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, governance, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { context: this.ctx, store, sources, prompts, sessions, settings, engine, executor, governance, persistence: this.ctx.sessionPersistence, health, machine, masterId, ready, sourceLinks,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.completionGuard.dispose()
      this.guard.dispose()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.officeServer?.close().catch(error => { this.ctx.logger.warn('office-server close failed: %s', String(error)) })
      await this.ctx.sessionPersistence.flush()
    } finally {
      await this.governance.shutdown().catch(error => { this.ctx.logger.warn('dsh-superagent governance flush failed: %s', String(error)) })
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
