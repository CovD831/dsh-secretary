/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { extractSessionText } from '../memory/index.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { applyRoleModel, applyThinkingTier, initializeRoleModel } from './role-models.ts'
import type { RoleModel } from '../policy.ts'
import { decideMasterReasoningEffort, isDesktopOnlyMode } from './secretary-effort.ts'
import { isSystemFeedNotice } from './tools/secretary-core.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'

/** Read-only projection of one active child subagent belonging to a worker Session. */
export interface TicketSubagentView {
  readonly id: string
  readonly parentSessionId: string
  readonly status: 'running' | 'idle'
  readonly depth: number
  readonly preset?: string
  readonly model?: string
  readonly createdAt?: string
}

/** Process-local streaming projection frame emitted by the master secretary session. */
export interface SecretaryStreamFrame {
  readonly kind: 'start' | 'text' | 'reasoning' | 'tool' | 'end'
  readonly attemptId: string
  readonly revision: number
  readonly delta?: string
  readonly toolName?: string
  readonly outcome?: 'committed' | 'abandoned'
}

/** Per-turn context passed when the master Session finishes idle with plain assistant text. */
export interface MasterTurnIdleMeta {
  readonly expectedBossFeedId?: string
  readonly feedBaselineId?: string
  readonly externalCandidate: boolean
  readonly ticketId?: string
}

const EXTERNAL_REPLY_TOOLS = new Set(['orchestrator_reply'])

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
  /** Optional synchronous getter returning the Epoch-frozen resident M2/M6 memory block for the main Session. */
  secretaryMemorySection?(): string
  /** Optional pre-turn synchronous delta recall updating M6 lifecycle and returning unseen relevant memory text. */
  prepareSecretaryTurnRecall?(query: string): Promise<string>
  /** Optional compaction boundary hook returning a deterministic live-state anchor for the new Epoch. */
  onMasterCompactionEnded?(): Promise<string>
  /** Optional hook triggered when the main Session finishes a run and settles to idle. */
  onMasterSessionIdle?(): void
  /** Optional fallback called when the main Session finishes a turn idle with plain assistant text. */
  onMasterTurnIdleReply?(text: string, meta: MasterTurnIdleMeta): void
  /** Optional hook called when the main Session settles into idle (after any fallback reply). */
  onMasterTurnSettled?(expectedBossFeedId?: string): void
  /** Optional process-local streaming hook called on master assistant text/tool/reasoning chunks. */
  onMasterAssistantStream?(frame: SecretaryStreamFrame): void
  /** Optional count of pending human rulings used by structural effort escalation. */
  pendingRulingCount?(): number
  /** Optional read-only UI stream hook called when a worker subagent is attached, transitions status, or disposes. */
  onSubagentChanged?(ticketId: string): void
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding {
  disposers: (() => void)[]
  toolDisposers?: (() => void)[]
  desktopOnly?: boolean
  restrictDispose?: () => void
  lastAllow?: string
  scope?: Context
  skills?: { revision: number; dispose: () => void }
  subagent?: true
  parentTicketId?: string
}

const SECRETARY_CHINESE_PROTOCOL = `## 中文私人秘书协议
- 老板唯一中文入口，禁亲手改代码/跑命令/排障，执行一律派工作区。
- 普通对话/简短答复直接输出中文正文（结论先行、白话简明，自动流式展示给老板，无需再包 \`secretary_say\`；禁沉默、少用 Markdown 星号等修饰符号）。
- 仅在需要结构化动作时调专用工具：拍板提问调 \`secretary_ask\`（≤3项）、三段证据交接调 \`secretary_handover\`、派活调 \`secretary_dispatch\`、查进度调 \`secretary_status\`；\`orchestrator_deposit_author\` 自定义 \`gate\` 必传 \`rule\`。
- 记纠偏调 \`orchestrator_memory_propose\` 必传 \`trigger_id\` 与原话 \`verbatim_quote\`；查旧事调 \`orchestrator_memory_recall\`（\`include_transcript: true\`），未知直说。
- 非追问禁裸露内部字段、JSON 或工具名。`

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const SOLO_WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent', 'wait_agent']
const TEAM_ONLY_TOOLS = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']
const WORK_TOOLS = [...SOLO_WORK_TOOLS, ...TEAM_ONLY_TOOLS]

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly inFlight = new Map<Agent, Promise<void>>()
  private readonly retryHealth = new RetryHealth()
  private masterTurnText = ''
  private pendingBossFeedId?: string
  private masterTurnFeedBaselineId?: string
  private masterTurnCalledExternalReply = false
  private masterTurnExternalCandidate = false
  private masterTurnTicketId?: string
  private pendingMasterContext: { externalCandidate: boolean; ticketId?: string } = { externalCandidate: false }
  private promptRecalledTurn = false
  private lastMasterEffort?: string
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      const subTicket = this.bindings.get(agent)?.parentTicketId
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
      if (subTicket && !this.host.closing()) this.host.onSubagentChanged?.(subTicket)
      if (agent.id === this.host.masterId) {
        this.masterTurnText = ''; this.pendingBossFeedId = undefined
        this.masterTurnFeedBaselineId = undefined; this.masterTurnCalledExternalReply = false
        this.masterTurnExternalCandidate = false; this.masterTurnTicketId = undefined
        this.pendingMasterContext = { externalCandidate: false }; this.lastMasterEffort = undefined
      }
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
      if (agent.id === this.host.masterId) {
        if (event.type === 'turn/start') {
          this.masterTurnText = ''
          const feed = this.host.store.get(KV.governance.feed) ?? []
          this.masterTurnFeedBaselineId = feed.at(-1)?.id
          const last = [...feed].reverse().find(f => !isSystemFeedNotice(f))
          this.pendingBossFeedId = last?.role === 'boss' ? last.id : undefined
          this.masterTurnCalledExternalReply = false
          this.masterTurnExternalCandidate = this.pendingBossFeedId ? false : this.pendingMasterContext.externalCandidate
          this.masterTurnTicketId = this.pendingMasterContext.ticketId
          this.pendingMasterContext = { externalCandidate: false }
        } else if (event.type === 'turn/end') {
          this.promptRecalledTurn = false
        } else if ((event.type as string) === 'compaction/end') {
          void this.host.onMasterCompactionEnded?.().then(anchor => {
            if (anchor && !this.host.closing() && typeof agent.inject === 'function') {
              agent.inject(freezeMessage({
                id: MessageId(`dsh-superagent:epoch-anchor:${randomUUID().slice(0, 10)}`),
                role: 'user',
                content: [{ type: 'text', text: anchor }],
                source: { kind: 'dsh-superagent', form: 'snapshot', sections: [{ name: 'epoch-state-anchor', text: anchor }] },
              }))
            }
          }).catch(() => undefined)
        } else if (event.type === 'assistant/message' && event.data.interrupted !== true) {
          const content = event.data.message.content
          if (content.some(b => b.type === 'tool-call' && typeof (b as { name?: unknown }).name === 'string' && EXTERNAL_REPLY_TOOLS.has((b as { name: string }).name))) {
            this.masterTurnCalledExternalReply = true
          }
          if (content.some(b => b.type !== 'text' && b.type !== 'reasoning')) {
            this.masterTurnText = ''
          } else {
            this.masterTurnText = content
              .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof (b as { text?: unknown }).text === 'string')
              .map(b => b.text).join('\n').trim()
          }
        }
      }
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      const subTicket = this.bindings.get(agent)?.parentTicketId
        ?? (agent.id !== this.host.masterId && ticketOfSession(agent.id) === undefined ? this.resolveOwnerTicket(agent)?.ticketId : undefined)
      if (subTicket && !this.host.closing()) this.host.onSubagentChanged?.(subTicket)
      if (status === 'idle' && !this.host.closing()) {
        this.retryHealth.clear(agent.id); this.updateModelHealth()
        if (agent.id === this.host.masterId) {
          this.promptRecalledTurn = false
          const text = this.masterTurnText.trim()
          const bossId = this.pendingBossFeedId
          const feedBaselineId = this.masterTurnFeedBaselineId
          const calledExternalReply = this.masterTurnCalledExternalReply
          const externalCandidate = this.masterTurnExternalCandidate
          const ticketId = this.masterTurnTicketId
          this.masterTurnText = ''; this.pendingBossFeedId = undefined
          this.masterTurnFeedBaselineId = undefined; this.masterTurnCalledExternalReply = false
          this.masterTurnExternalCandidate = false; this.masterTurnTicketId = undefined
          if (text && !calledExternalReply) {
            this.host.onMasterTurnIdleReply?.(text, {
              expectedBossFeedId: bossId, feedBaselineId, externalCandidate, ...(ticketId ? { ticketId } : {}),
            })
          }
          this.host.onMasterTurnSettled?.(bossId)
          this.host.onMasterSessionIdle?.()
        }
      }
    })
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker'): Promise<Agent> {
    const ctx = this.ctx
    // Register (or reuse) the workspace up front so restored sessions remain attached to a workspace.
    const workspace = await ctx.workspaceRegistry.create(cwd)
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    await workspace.attachSession?.(id as SessionId)
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model)
    await this.decorate(result.agent)
    const ticket = role === 'worker' ? this.ticketOf(result.agent) : undefined
    ctx.permissionPresets.set(result.agent.session, this.permissionPresetFor(settings, role, ticket))
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  private permissionPresetFor(settings: ReturnType<Store['settings']>, role: 'orchestrator' | 'worker', ticket?: Ticket): string {
    if (role === 'orchestrator') return 'workspace-write'
    const wsId = ticket?.execution?.workspace
    const ws = wsId ? (settings.workspaces ?? []).find(w => w.id === wsId) : undefined
    const mode = ws?.approvalMode ?? settings.executor.approvalMode ?? 'smart-auto'
    return mode === 'full-trust' ? 'danger-full-access' : 'workspace-write'
  }
  /** Applies launch-time adaptive dispatch (`solo | team` tool set, `thinkingTier` model selection, and 3-tier sandbox preset) onto `agent`. */
  async applyWorkerDispatch(agent: Agent, ticket: Ticket): Promise<void> {
    const settings = this.host.store.settings()
    this.ctx.permissionPresets.set(agent.session, this.permissionPresetFor(settings, 'worker', ticket))
    await applyThinkingTier(this.ctx, agent, settings.executor.model, ticket.execution?.thinkingTier)
    const binding = this.bindings.get(agent)
    if (binding && !binding.subagent) {
      const parent = scopeParentOf(agent)
      const pool = ticket.execution?.executionMode === 'solo' ? SOLO_WORK_TOOLS : WORK_TOOLS
      const allow = pool.filter(name => agent.ctx.tools.get(name, parent))
      const keyAllow = JSON.stringify(allow)
      if (binding.lastAllow !== keyAllow) {
        binding.restrictDispose?.()
        binding.restrictDispose = agent.ctx.tools.restrict({ allow })
        binding.lastAllow = keyAllow
      }
    }
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Explicitly applies a newly saved `eval.model` onto the persistent main Session so runtime switches take effect immediately. */
  async switchMasterModel(model: RoleModel): Promise<void> {
    this.lastMasterEffort = model.reasoningEffort
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    await applyRoleModel(this.ctx, resolved.agent, model)
  }
  /** Refreshes own-scope master tools and built-in skills when switching between desktop-only and external-source modes. */
  async refreshMasterTools(): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    const binding = this.bindings.get(resolved.agent)
    if (!binding) return
    const desktopOnly = isDesktopOnlyMode(this.host.store.settings(), this.host.store)
    if (binding.desktopOnly === desktopOnly) return
    for (const dispose of (binding.toolDisposers ?? []).splice(0).reverse()) {
      try { dispose() } catch { /* ignore */ }
    }
    const target = binding.toolDisposers ??= []
    const register = this.registerTool(resolved.agent, target)
    for (const tool of this.host.tools(resolved.agent, undefined)) register(tool.name, tool.description, tool.schema, tool.execute)
    binding.desktopOnly = desktopOnly
    if (binding.scope) {
      binding.skills?.dispose()
      binding.skills = undefined
      this.bindSkills(binding, this.host.prompts.current())
    }
  }
  private observeMasterPrompt(text: string): void {
    let externalCandidate = false
    let ticketId: string | undefined
    const trimmed = text.trimStart()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown> | null
        const kind = parsed && typeof parsed === 'object' && typeof parsed['kind'] === 'string' ? parsed['kind'] : undefined
        if (kind === 'candidate' || kind === 'follow_up') {
          const triggerId = typeof parsed!['trigger_id'] === 'string' ? parsed!['trigger_id'] : undefined
          const trigger = triggerId ? this.host.store.triggers.get(triggerId) : undefined
          if (trigger && trigger.source !== 'secretary-bus') externalCandidate = true
        } else if (parsed && typeof parsed === 'object') {
          const tk = parsed['ticket'] as Record<string, unknown> | undefined
          if (typeof parsed['ticket_id'] === 'string') ticketId = parsed['ticket_id']
          else if (typeof tk?.['ticket_id'] === 'string') ticketId = tk['ticket_id']
          else if (typeof tk?.['id'] === 'string') ticketId = tk['id']
        }
      } catch { /* plain text or partial payload */ }
    }
    this.pendingMasterContext = { externalCandidate, ...(ticketId ? { ticketId } : {}) }
    if (!externalCandidate) this.masterTurnExternalCandidate = false
    if (ticketId) this.masterTurnTicketId = ticketId
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    // Restored sessions after host restart may miss agent/created; re-decorate before delivery if unbound.
    await this.heal(result.agent)
    const isSystemJsonRelay = mode === 'steer' && text.trimStart().startsWith('{')
    if (sessionId === this.host.masterId) {
      if (typeof mode === 'string') this.observeMasterPrompt(text)
      const baseModel = this.host.store.settings().eval.model
      await initializeRoleModel(this.ctx, result.agent, baseModel)
      if (baseModel && typeof mode === 'string') {
        const desired = decideMasterReasoningEffort({
          baseModel,
          text,
          mode,
          pendingRulingCount: this.host.pendingRulingCount?.() ?? 0,
          openTicketCount: this.host.store.tickets.open().length,
          lookupTrigger: id => this.host.store.triggers.get(id),
        })
        const currentEffort = this.lastMasterEffort
          ?? (result.agent.model?.current?.()?.reasoningEffort ? String(result.agent.model.current()?.reasoningEffort) : baseModel.reasoningEffort)
        if (desired && desired !== currentEffort) {
          try {
            await applyRoleModel(this.ctx, result.agent, { provider: baseModel.provider, model: baseModel.model, reasoningEffort: desired })
            this.lastMasterEffort = desired
          } catch { /* ignore when provider model rejects explicit effort */ }
        }
      }
      // 系统 JSON relay 不阻塞 Effects/Assessor 投递通道；其真实推理前仍由 agent/pre-step (step=1) 兜底召回。
      if (!isSystemJsonRelay && this.host.prepareSecretaryTurnRecall && !(await this.agentDelivery.holds(result.agent, key(requestId)))) {
        const delta = await this.host.prepareSecretaryTurnRecall(text).catch(() => '')
        if (delta && typeof result.agent.inject === 'function') {
          result.agent.inject(freezeMessage({
            id: MessageId(`dsh-superagent:recall:${key(requestId)}`),
            role: 'user',
            content: [{ type: 'text', text: delta }],
            source: { kind: 'dsh-superagent', form: 'recall' },
          }))
          this.promptRecalledTurn = true
        }
      }
    }
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** Re-decorates a Session that lost its binding (restored across a restart, or a decoration that failed). Fails closed on error. */
  private async heal(agent: Agent): Promise<void> {
    if (!this.inFlight.has(agent) && this.bindings.has(agent)) return
    if (agent.id !== this.host.masterId && this.ticketOf(agent) === undefined) return
    try { await this.decorate(agent) }
    catch (error: unknown) {
      this.ctx.logger.warn('dsh-superagent could not register its tools on %s: %s', agent.id, String(error))
      throw error
    }
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    await this.heal(resolved.agent)
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, disposers: (() => void)[]): RegisterTool {
    return (name, description, schema, execute) => {
      // Strip non-enumerable Zod 4 symbols (such as `~standard`) so DSH rc.5's lossless-JSON parameter check passes.
      const parameters = JSON.parse(JSON.stringify(z.toJSONSchema(schema))) as Record<string, unknown>
      disposers.push(agent.ctx.tools.register({ name, description, parameters,
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private decorate(agent: Agent): Promise<void> {
    const pending = this.inFlight.get(agent)
    if (pending) return pending
    if (this.bindings.has(agent)) return Promise.resolve()
    const work = this.decorateOnce(agent).catch(error => {
      // Clear partial registrations so a later heal() attempt can decorate cleanly.
      this.release(agent)
      throw error
    }).finally(() => {
      if (this.inFlight.get(agent) === work) this.inFlight.delete(agent)
    })
    this.inFlight.set(agent, work)
    return work
  }
  private async decorateOnce(agent: Agent): Promise<void> {
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      const secretaryHead = master ? `${SECRETARY_CHINESE_PROTOCOL}\n\n` : ''
      const memoryTail = master ? (host.secretaryMemorySection?.() ?? '') : ''
      return `[dsh-superagent prompt revision ${version.revision}]\n${secretaryHead}${composed}${memoryTail}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    const toolTarget = master ? (binding.toolDisposers = []) : binding.disposers
    if (master) binding.desktopOnly = isDesktopOnlyMode(host.store.settings(), host.store)
    const register = this.registerTool(agent, toolTarget)
    for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, tool.execute)
    if (master) {
      // Own-scope `orchestrator_*` tools registered above are exempt from `restrict()`; `allow: []` masks all inherited global tools.
      binding.disposers.push(agent.ctx.tools.restrict({ allow: [] }))
      if (typeof agent.ctx?.on === 'function') {
        let lastReasoningAttempt = ''
        let lastReasoningAt = 0
        binding.disposers.push(agent.ctx.on('agent/assistant-stream', ({ frame }) => {
          const emit = this.host.onMasterAssistantStream
          if (!emit) return
          const attemptId = String(frame.attemptId)
          if (frame.type === 'start') {
            lastReasoningAttempt = attemptId
            lastReasoningAt = 0
            emit({ kind: 'start', attemptId, revision: frame.revision })
          } else if (frame.type === 'chunk') {
            if (frame.chunk.type === 'text-delta' && frame.chunk.text) {
              emit({ kind: 'text', attemptId, revision: frame.revision, delta: frame.chunk.text })
            } else if (frame.chunk.type === 'reasoning-delta') {
              const now = Date.now()
              if (attemptId !== lastReasoningAttempt || now - lastReasoningAt >= 400) {
                lastReasoningAttempt = attemptId
                lastReasoningAt = now
                emit({ kind: 'reasoning', attemptId, revision: frame.revision })
              }
            } else if (frame.chunk.type === 'tool-call-delta' && frame.chunk.name) {
              emit({ kind: 'tool', attemptId, revision: frame.revision, toolName: frame.chunk.name })
            }
          } else if (frame.type === 'end') {
            emit({ kind: 'end', attemptId, revision: frame.revision, outcome: frame.outcome.kind })
          }
        }))
        binding.disposers.push(agent.ctx.on('agent/pre-step', async ({ messages, signal, step }, next) => {
          const decision = await next()
          if (decision.kind === 'reject' || signal.aborted || step !== 1 || decision.messages.length === 0) return decision
          if (this.promptRecalledTurn) { this.promptRecalledTurn = false; return decision }
          const hasRecall = messages.some(m => (m.source as { form?: unknown } | undefined)?.form === 'recall')
            || decision.messages.some(m => (m.source as { form?: unknown } | undefined)?.form === 'recall')
          if (hasRecall || !this.host.prepareSecretaryTurnRecall) return decision
          const latestUser = [...decision.messages].reverse().find(m => m.role === 'user')
          const queryText = latestUser ? extractSessionText(latestUser.content) : ''
          const delta = queryText.trim() ? await this.host.prepareSecretaryTurnRecall(queryText).catch(() => '') : ''
          if (!delta) return decision
          return {
            ...decision,
            messages: [...decision.messages, freezeMessage({
              id: MessageId(`dsh-superagent:prestep-recall:${randomUUID().slice(0, 10)}`),
              role: 'user',
              content: [{ type: 'text', text: delta }],
              source: { kind: 'dsh-superagent', form: 'recall' },
            })],
          }
        }))
      }
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      const { disposers: workDisposers, allowKey } = this.workOnlyWithKey(agent, ticket!.id)
      binding.restrictDispose = workDisposers[0]
      binding.lastAllow = allowKey
      binding.disposers.push(() => { binding.restrictDispose?.(); binding.restrictDispose = undefined }, ...workDisposers.slice(1))
    }
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnlyWithKey(agent: Agent, ticketId: string): { disposers: (() => void)[]; allowKey: string } {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    const ticket = store.tickets.get(ticketId)
    const pool = ticket?.execution?.executionMode === 'solo' ? SOLO_WORK_TOOLS : WORK_TOOLS
    const allow = pool.filter(name => agent.ctx.tools.get(name, parent))
    return {
      allowKey: JSON.stringify(allow),
      disposers: [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(() => {
        const current = store.tickets.get(ticketId)
        return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
      })],
    }
  }
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    return this.workOnlyWithKey(agent, ticketId).disposers
  }
  private resolveOwnerTicket(agent: Agent): { ticketId: string; depth: number } | undefined {
    let parent = agent.session?.header?.parentSession
    for (let depth = 0; parent !== undefined && depth < 8; depth++) {
      const tid = ticketOfSession(parent)
      if (tid !== undefined && this.host.store.tickets.get(tid)) return { ticketId: tid, depth: depth + 1 }
      parent = this.ctx.agents.get(parent)?.session?.header?.parentSession
    }
    return undefined
  }
  /** Returns active child/nested subagent projections belonging to `ticketId`. */
  subagentsFor(ticketId: string): TicketSubagentView[] {
    const reg = this.ctx.agents as { list?(): Agent[]; values?(): Iterable<Agent> } | undefined
    const live = typeof reg?.list === 'function'
      ? reg.list()
      : typeof reg?.values === 'function'
        ? [...reg.values()]
        : [...this.bindings.keys()]
    const out: TicketSubagentView[] = []
    for (const agent of live) {
      if (agent.id === this.host.masterId || ticketOfSession(agent.id) !== undefined) continue
      const owner = this.resolveOwnerTicket(agent)
      if (owner?.ticketId !== ticketId) continue
      const header = agent.session?.header
      const curModel = agent.model?.current?.()
      const modelLabel = curModel?.provider && curModel?.model ? `${curModel.provider}/${curModel.model}` : undefined
      out.push({
        id: agent.id,
        parentSessionId: String(header?.parentSession ?? ''),
        status: agent.status === 'running' ? 'running' : 'idle',
        depth: header?.delegationDepth ?? owner.depth,
        ...(header?.agentPreset ? { preset: header.agentPreset } : {}),
        ...(modelLabel ? { model: modelLabel } : {}),
        ...(typeof header?.createdAt === 'number' ? { createdAt: new Date(header.createdAt).toISOString() } : {}),
      })
    }
    return out.sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id))
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    const owner = this.resolveOwnerTicket(agent)
    if (!owner) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, owner.ticketId), subagent: true, parentTicketId: owner.ticketId })
    if (!this.host.closing()) this.host.onSubagentChanged?.(owner.ticketId)
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of [...(binding.toolDisposers ?? []).splice(0).reverse(), ...binding.disposers.splice(0).reverse()]) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
