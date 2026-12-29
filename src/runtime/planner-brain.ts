/** 总秘深谋规划大脑控制器：独立长推理只读双会话（agy ACP / claude readOnly -> Pi Flagship 无缝回退）+ 单向摘要交付快答。 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type AgentSession, type InlineExtension, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { createPlannerMemoryPolicy, EpochMemoryInjector, type MemoryDreamer, type MemoryFtsIndex, type MemoryWriter } from '../memory/index.ts'
import type { Settings } from '../policy.ts'
import type { GitRepoLock, SpineAppender } from '../spine/index.ts'
import type { StateStore } from '../storage/state-store.ts'
import { createTraceRecorderExtension } from '../trace/index.ts'
import { formatCompactAssetsSnapshot, type AssetsSummaryResponse } from './assets-summary.ts'
import type { ConnectorGateway, ConnectorProxyServer } from './connectors/index.ts'
import { AcpDirectDriver } from './direct-threads/acp-driver.ts'
import { ClaudeDirectDriver } from './direct-threads/claude-driver.ts'
import type { DirectSessionDriver } from './direct-threads/types.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { buildPlannerPiTools, buildPlannerThreadRecord, extractPlannerConclusion, PLANNER_SYSTEM, resolvePlannerEngine, resolvePlannerWorkDir, type BrainMode, type BrainStateSnapshot, type PlannerEngine, type PlannerEscalationRequest } from './planner-brain-helpers.ts'
import { isRoleFallbackError } from './provider-role-resolver.ts'
import type { ProviderManager } from './providers.ts'
import type { RulingManager } from './rulings.ts'
import { buildStaticSecretaryAppendPrompt, createSecretaryMemoryExtension, executeSecretarySteer, runBossChatWithQueueDrain } from './secretary-context.ts'
import { buildSecretaryErrorFeedEntry, type PreparedSecretaryTurn } from './secretary-chat-context.ts'
import type { FeedEntry } from './secretary-host.ts'
import { buildPiSessionSettings, formatPersonalizationPrompt } from './settings-runtime.ts'
import type { SkillRegistry } from './skill-registry.ts'
import { startSecretaryTurnTelemetry } from './turn-telemetry.ts'

export type { BrainMode, BrainStateSnapshot, PlannerEngine, PlannerEscalationRequest } from './planner-brain-helpers.ts'

const KV_PLANNER_SESSION = 'v3-planner-session'

export interface PlannerExternalDeps {
  readonly connectors?: ConnectorGateway
  readonly connectorProxy?: ConnectorProxyServer
  readonly skills?: SkillRegistry
  readonly getAssetsSummary?: () => AssetsSummaryResponse
}

export interface PlannerBrainDeps {
  readonly stateDir: string; readonly memoryDir: string; readonly sessionsDir: string
  readonly store: StateStore; readonly bus: RuntimeEventBus; readonly gitLock: GitRepoLock
  readonly appender: SpineAppender; readonly providers: ProviderManager; readonly memory: MemoryWriter
  readonly ftsIndex: MemoryFtsIndex; readonly dreamer: MemoryDreamer; readonly rulings: RulingManager
  readonly getSettings: () => Settings; readonly appendFeed: (entry: FeedEntry) => FeedEntry
  readonly emitDreamIfUpdated: (p: Promise<{ trigger: string; accepted: number; conflicted: number }>) => void
  readonly now: () => Date; readonly isClosed: () => boolean; readonly isBossBusy: () => boolean
  readonly preemptBriefing: () => Promise<void>; readonly onBriefingResumed?: () => void
  readonly getExtraWebTools?: () => readonly ToolDefinition[]
  readonly getExtraExtensions?: (ctx: { readonly mode: 'secretary'; readonly workDir: string }) => readonly InlineExtension[]
  readonly homeDir?: string
}

export class PlannerBrainController {
  private readonly injector: EpochMemoryInjector
  private extDeps: PlannerExternalDeps = {}
  private activeMode: BrainMode = 'fast'
  private planTopic?: string
  private planWorkspaceId?: string
  private activeEngine?: PlannerEngine
  private busy = false
  private aborted = false
  private lastBossText = ''
  private activeTurnId?: string
  private pendingConclusion?: string
  private pendingEscalation?: PlannerEscalationRequest
  private escalationPromise?: Promise<void>
  private pendingFollowUps: string[] = []
  private piSession?: AgentSession; private piSessionManager?: SessionManager; private piSettings?: SettingsManager; private piModelKey = ''
  private extDriver?: DirectSessionDriver; private extKey = ''; private extPrimed = false; private pendingDispose?: Promise<void>

  constructor(private readonly deps: PlannerBrainDeps) {
    this.injector = new EpochMemoryInjector({
      memoryDir: deps.memoryDir, memoryRepoLock: deps.gitLock, policy: createPlannerMemoryPolicy('secretary-planner'),
      ftsIndex: deps.ftsIndex, memory: deps.memory, appender: deps.appender, now: deps.now,
    })
  }

  configure(deps: PlannerExternalDeps): void { this.extDeps = deps }
  isBusy(): boolean { return this.busy }
  isBriefingSuspended(): boolean { return this.activeMode === 'plan' || this.busy || Boolean(this.pendingEscalation) }
  markResidentDirty(ids?: readonly string[]): void { this.injector.markResidentDirty(ids) }
  invalidateMemoryEntry(id: string): void { this.injector.invalidateEntry(id) }
  queueEscalation(req: PlannerEscalationRequest): void { this.pendingEscalation = req }
  takePendingEscalation(): PlannerEscalationRequest | undefined { const r = this.pendingEscalation; this.pendingEscalation = undefined; return r }
  waitForEscalation(): Promise<void> { return this.escalationPromise ?? Promise.resolve() }

  getState(): BrainStateSnapshot {
    return { activeMode: this.activeMode, ...(this.planTopic ? { planTopic: this.planTopic } : {}), ...(this.activeEngine ? { activeEngine: this.activeEngine } : {}), busy: this.busy }
  }

  getAssetsSnapshot(): string {
    const sum = this.extDeps.getAssetsSummary?.()
    return sum ? formatCompactAssetsSnapshot(sum) : ''
  }

  consumeConclusionForFast(): string {
    const out = this.pendingConclusion ?? ''
    this.pendingConclusion = undefined
    return out
  }

  setMode(mode: BrainMode, opts?: { readonly topic?: string; readonly workspaceId?: string; readonly newTopic?: boolean }): BrainStateSnapshot {
    const prevMode = this.activeMode
    this.activeMode = mode
    if (opts?.topic !== undefined) this.planTopic = opts.topic.trim() || undefined
    if (opts?.workspaceId !== undefined) this.planWorkspaceId = opts.workspaceId.trim() || undefined
    if (opts?.newTopic) {
      this.pendingConclusion = undefined
      this.pendingDispose = this.disposeSessions().catch(() => undefined)
    }
    this.deps.bus.emit('brain.mode_changed', this.getState())
    if (prevMode === 'plan' && mode === 'fast') this.deps.onBriefingResumed?.()
    return this.getState()
  }

  getActiveTools(): string[] {
    if (this.piSession) return this.piSession.getActiveToolNames()
    if (this.extDriver) return ['ws_tree', 'ws_read', 'ws_grep', 'git_readonly', 'asset_list', 'connector_read', 'memory_recall', 'skill_read', 'ask_boss']
    return []
  }

  private async ensurePiSession(): Promise<AgentSession> {
    const settings = this.deps.getSettings()
    const resolved = this.deps.providers.resolveRoleModel('planner', settings) ?? this.deps.providers.resolveRoleModel('secretary', settings)
    if (!resolved) throw Object.assign(new Error('尚未配置可用模型，请先添加模型接口'), { statusCode: 400 })
    const modelKey = `${resolved.model.provider}/${resolved.model.id}@${resolved.model.api}:${resolved.model.baseUrl ?? ''}#${this.deps.providers.getRevision()}`
    if (this.piSession) {
      if (this.piModelKey !== modelKey) { await this.piSession.setModel(resolved.model); this.piModelKey = modelKey }
      return this.piSession
    }
    const agentDir = join(this.deps.stateDir, 'agent-planner')
    mkdirSync(agentDir, { recursive: true })
    const piSettings = this.piSettings = SettingsManager.inMemory(buildPiSessionSettings(settings, 'secretary'))
    if (this.injector.isResidentDirty) await this.injector.refreshResidentCache().catch(() => undefined)
    const getPers = () => formatPersonalizationPrompt(this.deps.getSettings(), 'secretary')
    const initAssets = this.getAssetsSnapshot(), initPers = getPers(), initRes = this.injector.residentSection()
    const staticAppend = buildStaticSecretaryAppendPrompt(settings.workspaces, initRes, initPers, initAssets)
    const memoryHook = createSecretaryMemoryExtension({
      epochInjector: this.injector, store: this.deps.store,
      tasks: { get: () => undefined, list: () => [] }, rulings: this.deps.rulings,
      waitForPendingDistill: async () => undefined, now: this.deps.now,
      getWorkspaces: () => this.deps.getSettings().workspaces, getSessionId: () => this.piSessionManager?.getSessionId(),
      getPersonalization: getPers, initialPersonalization: initPers,
      onCompactionDream: sid => { if (!this.deps.isClosed()) this.deps.emitDreamIfUpdated(this.deps.dreamer.onCompactionEnded(sid)) },
      initialResidentSection: initRes,
    })
    const extraExts = this.deps.getExtraExtensions?.({ mode: 'secretary', workDir: this.deps.stateDir }) ?? []
    const loader = new DefaultResourceLoader({
      cwd: this.deps.stateDir, agentDir, settingsManager: piSettings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPrompt: PLANNER_SYSTEM, appendSystemPrompt: staticAppend, extensionFactories: [createTraceRecorderExtension({ appender: this.deps.appender, streamId: 'session:planner' }), memoryHook, ...extraExts],
    })
    await loader.reload()
    const tools = buildPlannerPiTools({
      stateDir: this.deps.stateDir, memoryDir: this.deps.memoryDir, ftsIndex: this.deps.ftsIndex, rulings: this.deps.rulings,
      getSettings: this.deps.getSettings, connectors: this.extDeps.connectors, skills: this.extDeps.skills,
      getAssetsSummary: this.extDeps.getAssetsSummary, extraWebTools: this.deps.getExtraWebTools?.(),
      appendFeed: e => this.deps.appendFeed(e), now: this.deps.now,
      getActiveWorkDir: () => resolvePlannerWorkDir(this.deps.getSettings(), this.planWorkspaceId, this.deps.stateDir).workDir,
    })
    const saved = this.deps.store.getRaw<{ sessionFile?: string }>(KV_PLANNER_SESSION)?.sessionFile
    const sm = saved && existsSync(saved) ? SessionManager.open(saved, this.deps.sessionsDir) : SessionManager.create(this.deps.stateDir, this.deps.sessionsDir)
    const activeFile = sm.getSessionFile(); if (activeFile) this.deps.store.setRaw(KV_PLANNER_SESSION, { sessionFile: activeFile })
    const { session } = await createAgentSession({
      cwd: this.deps.stateDir, agentDir, modelRuntime: this.deps.providers.runtime, model: resolved.model,
      thinkingLevel: resolved.roleConfig?.thinkingLevel ?? 'high', noTools: 'builtin', customTools: tools, resourceLoader: loader, sessionManager: sm, settingsManager: piSettings,
    })
    this.piSession = session; this.piSessionManager = sm; this.piModelKey = modelKey
    return session
  }

  private async ensureExternalDriver(engine: 'agy' | 'claude', wsId?: string): Promise<DirectSessionDriver> {
    const settings = this.deps.getSettings(), loc = resolvePlannerWorkDir(settings, wsId, this.deps.stateDir)
    const key = `${engine}:${loc.workDir}`
    if (this.extDriver && this.extKey === key) return this.extDriver
    if (this.extDriver) { await this.extDriver.dispose().catch(() => undefined); this.extDriver = undefined }
    const thread = buildPlannerThreadRecord(engine, loc.workDir, loc.workspaceId, this.deps.now().toISOString())
    this.extDriver = engine === 'agy'
      ? new AcpDirectDriver({ thread, harness: 'agy', stateDir: this.deps.stateDir, memoryDir: this.deps.memoryDir, getSettings: this.deps.getSettings, providers: this.deps.providers, connectorProxy: this.extDeps.connectorProxy, rulings: this.deps.rulings, skills: this.extDeps.skills, readOnly: true })
      : new ClaudeDirectDriver({ thread, stateDir: this.deps.stateDir, memoryDir: this.deps.memoryDir, getSettings: this.deps.getSettings, providers: this.deps.providers, connectorProxy: this.extDeps.connectorProxy, rulings: this.deps.rulings, skills: this.extDeps.skills, readOnly: true })
    this.extKey = key; this.extPrimed = false
    return this.extDriver
  }

  private async runPiTurn(prep: PreparedSecretaryTurn, attemptId: string): Promise<{ reply: string; sessionId: string; tel: Record<string, unknown> }> {
    const session = await this.ensurePiSession(), tel = startSecretaryTurnTelemetry(session, this.deps.bus, attemptId, this.deps.now)
    let reply = ''
    try { reply = await runBossChatWithQueueDrain(session, prep.promptText, this.deps.bus, attemptId, () => this.aborted, prep.images) }
    catch (err) {
      const curId = session.model ? `${session.model.provider}/${session.model.id}` : undefined
      const settings = this.deps.getSettings(), msg = err instanceof Error ? err.message : String(err)
      const fb = !this.aborted && !tel.hasStreamed() && isRoleFallbackError(msg) ? (this.deps.providers.resolveRoleFallbackModel('planner', settings, curId) ?? this.deps.providers.resolveRoleFallbackModel('secretary', settings, curId)) : undefined
      if (!fb) throw err
      await session.setModel(fb); this.piModelKey = ''; tel.reset()
      reply = await runBossChatWithQueueDrain(session, prep.promptText, this.deps.bus, attemptId, () => this.aborted, prep.images)
    } finally { tel.dispose() }
    return { reply, sessionId: this.piSessionManager?.getSessionId() ?? 'planner', tel: tel.finish(this.aborted) }
  }

  private async runExternalTurn(engine: 'agy' | 'claude', prep: PreparedSecretaryTurn, attemptId: string, onFirstDelta: () => void): Promise<{ reply: string; sessionId: string }> {
    const driver = await this.ensureExternalDriver(engine, prep.workspaceId ?? this.planWorkspaceId)
    let combined = '', extSid = `planner-${engine}`
    const runOne = async (text: string): Promise<string> => {
      const res = await driver.sendTurn({ prompt: text, files: prep.bossMeta?.files as readonly string[] | undefined }, {
        onSessionMeta: m => { if (m.externalSessionId) extSid = m.externalSessionId },
        onAssistantDelta: delta => { if (delta) { onFirstDelta(); this.deps.bus.emit('chat.delta', { attemptId, delta, source: 'boss' }) } },
        onReasoningDelta: () => {},
        onToolStart: t => { this.deps.bus.emit('chat.tool', { attemptId, source: 'boss', phase: 'start', toolName: t.name, toolCallId: t.callId, ...(t.summary ? { summary: t.summary } : {}) }) },
        onToolEnd: t => { this.deps.bus.emit('chat.tool', { attemptId, source: 'boss', phase: 'end', toolName: t.name, toolCallId: t.callId, isError: t.status === 'failed' }) },
        onUsage: () => {},
      })
      if (res.error && !res.aborted) throw new Error(res.error)
      return res.assistantText
    }
    const assets = this.getAssetsSnapshot(), preface = !this.extPrimed ? [PLANNER_SYSTEM, assets].filter(Boolean).join('\n\n') : ''
    this.extPrimed = true
    combined = await runOne(preface ? `${preface}\n\n${prep.promptText}` : prep.promptText)
    while (!this.aborted && this.pendingFollowUps.length > 0) {
      const next = this.pendingFollowUps.shift()!
      if (combined.trim()) this.deps.bus.emit('chat.delta', { attemptId, delta: '\n\n', source: 'boss' })
      const tail = await runOne(next)
      if (tail.trim()) combined = combined.trim() ? `${combined.trim()}\n\n${tail.trim()}` : tail.trim()
    }
    return { reply: combined, sessionId: extSid }
  }

  async runTurn(prep: PreparedSecretaryTurn, opts?: { readonly escalated?: boolean; readonly topic?: string; readonly workspaceId?: string; readonly bossEntry?: FeedEntry }): Promise<{ readonly bossEntry: FeedEntry; readonly replyEntry: FeedEntry; readonly sessionId: string; readonly aborted?: boolean }> {
    if (this.busy || (!opts?.escalated && this.deps.isBossBusy())) throw Object.assign(new Error('总秘或深谋大脑正在回复中，请稍候或先停止当前回复'), { statusCode: 409 })
    await this.pendingDispose?.catch(() => undefined)
    this.busy = true; this.aborted = false; this.pendingFollowUps = []; this.lastBossText = prep.cleanText
    const nextTopic = opts?.topic?.trim() || this.planTopic || prep.cleanText.slice(0, 60)
    const nextWs = opts?.workspaceId ?? prep.workspaceId ?? this.planWorkspaceId
    if (nextWs && nextWs !== this.planWorkspaceId && this.extDriver) { await this.extDriver.dispose().catch(() => undefined); this.extDriver = undefined }
    this.activeMode = 'plan'; this.planTopic = nextTopic; this.planWorkspaceId = nextWs
    this.activeTurnId = `pturn-${randomUUID().slice(0, 8)}`; const attemptId = `patt-${randomUUID().slice(0, 8)}`
    try {
      const bossEntry = opts?.bossEntry ?? this.deps.appendFeed({ id: `boss-${randomUUID().slice(0, 10)}`, at: this.deps.now().toISOString(), role: 'boss', kind: 'message', text: prep.cleanText, meta: { ...(prep.bossMeta ?? {}), brainMode: 'plan' } })
      await this.deps.preemptBriefing()
      let engine = await resolvePlannerEngine(this.deps.getSettings(), this.deps.providers.listProviders().length > 0, this.deps.homeDir)
      this.activeEngine = engine
      this.deps.bus.emit('brain.mode_changed', this.getState())
      this.deps.bus.emit('chat.started', { attemptId, bossEntryId: bossEntry.id, source: 'boss', brainMode: 'plan', plannerEngine: engine })
      let reply = '', sessionId = `planner-${engine}`, tel: Record<string, unknown> = {}
      const emitErr = (err: unknown) => { const { safeError, ...e } = buildSecretaryErrorFeedEntry({ attemptId, at: this.deps.now().toISOString(), err, secretValues: this.deps.providers.vault.allValues() }); this.deps.bus.emit('chat.error', { attemptId, error: safeError }); this.deps.appendFeed(e) }
      try {
        if (engine === 'agy' || engine === 'claude') {
          let extStreamed = false
          try {
            const out = await this.runExternalTurn(engine, { ...prep, workspaceId: nextWs }, attemptId, () => { extStreamed = true })
            reply = out.reply; sessionId = out.sessionId
          } catch (extErr) {
            if (this.aborted || extStreamed) throw extErr
            engine = 'pi'; this.activeEngine = 'pi'; this.deps.bus.emit('brain.mode_changed', this.getState())
            const fbOut = await this.runPiTurn(prep, attemptId)
            reply = fbOut.reply; sessionId = fbOut.sessionId; tel = fbOut.tel
          }
        } else {
          const out = await this.runPiTurn(prep, attemptId)
          reply = out.reply; sessionId = out.sessionId; tel = out.tel
        }
      } catch (err) {
        if (!this.aborted) { emitErr(err); throw err }
      }
      const aborted = this.aborted, trimmed = reply.trim()
      if (!aborted && trimmed) this.pendingConclusion = extractPlannerConclusion(this.planTopic, trimmed)
      const finalText = aborted ? (trimmed ? `${trimmed}\n\n（已中止）` : '（已中止）') : (trimmed || '（无回复内容）')
      const replyEntry = this.deps.appendFeed({
        id: `sec-${randomUUID().slice(0, 10)}`, at: this.deps.now().toISOString(), role: 'secretary', kind: 'message', text: finalText,
        meta: { attemptId, sessionId, brainMode: 'plan', plannerEngine: engine, ...(this.planTopic ? { planTopic: this.planTopic } : {}), ...(opts?.escalated ? { escalated: true } : {}), ...(aborted ? { aborted: true } : {}), ...tel },
      })
      return { bossEntry, replyEntry, sessionId, ...(aborted ? { aborted: true } : {}) }
    } finally { this.activeTurnId = undefined; this.busy = false; this.aborted = false; this.pendingFollowUps = [] }
  }

  scheduleEscalatedTurn(req: PlannerEscalationRequest, bossEntry: FeedEntry): void {
    const prep: PreparedSecretaryTurn = { cleanText: req.prompt, promptText: req.prompt, workspaceId: req.workspaceId, images: [], requestedMode: 'plan' }
    const p: Promise<void> = this.runTurn(prep, { escalated: true, topic: req.topic, workspaceId: req.workspaceId, bossEntry })
      .then(() => undefined, () => undefined).finally(() => { if (this.escalationPromise === p) this.escalationPromise = undefined })
    this.escalationPromise = p
  }

  async steer(text: string, mode: 'steer' | 'followUp' = 'steer'): Promise<{ readonly ok: true; readonly mode: 'steer' | 'followUp'; readonly bossEntry: FeedEntry }> {
    if (this.activeEngine === 'pi' && this.piSession) {
      return executeSecretarySteer({ inFlight: this.busy, aborted: this.aborted, session: this.piSession, now: this.deps.now, setLastBossText: t => { this.lastBossText = t }, appendFeed: e => this.deps.appendFeed(e), emitBus: (t, d, a) => this.deps.bus.emit(t, d, a) }, text, mode)
    }
    const clean = text.trim()
    if (!clean) throw Object.assign(new Error('消息不能为空'), { statusCode: 400 })
    if (!this.busy || this.aborted || !this.extDriver) throw Object.assign(new Error('当前没有进行中的深谋回复'), { statusCode: 409 })
    let effective: 'steer' | 'followUp' = mode
    if (this.extDriver.canSteer && mode === 'steer') {
      const ok = await this.extDriver.steer?.(clean).catch(() => false)
      if (!ok) effective = 'followUp'
    } else effective = 'followUp'
    if (effective === 'followUp') this.pendingFollowUps.push(clean)
    const at = this.deps.now().toISOString()
    const bossEntry = this.deps.appendFeed({ id: `boss-${randomUUID().slice(0, 10)}`, at, role: 'boss', kind: 'message', text: clean, meta: { delivery: effective, inFlight: true, brainMode: 'plan' } })
    this.deps.bus.emit('chat.steered', { bossEntryId: bossEntry.id, mode: effective, text: clean, at }, at)
    return { ok: true, mode: effective, bossEntry }
  }

  async abort(): Promise<boolean> {
    if (!this.busy) return false
    this.aborted = true; this.pendingFollowUps = []
    if (this.extDriver?.isBusy()) await this.extDriver.abort().catch(() => undefined)
    if (this.piSession) await this.piSession.abort().catch(() => undefined)
    this.deps.bus.emit('chat.aborted', { at: this.deps.now().toISOString(), brainMode: 'plan' })
    return true
  }

  async disposeSessions(): Promise<void> {
    this.piSession?.dispose(); this.piSession = undefined; this.piSessionManager = undefined; this.piSettings = undefined; this.piModelKey = ''
    if (this.extDriver) { await this.extDriver.dispose().catch(() => undefined); this.extDriver = undefined; this.extKey = ''; this.extPrimed = false }
  }

  async resetSession(): Promise<void> {
    if (this.busy) throw Object.assign(new Error('深谋大脑正在思考中，请先停止再新建会话'), { statusCode: 409 })
    this.pendingConclusion = undefined; this.planTopic = undefined
    await this.disposeSessions(); this.deps.store.setRaw(KV_PLANNER_SESSION, {})
    await this.injector.resetSession().catch(() => undefined)
    this.deps.bus.emit('brain.mode_changed', this.getState())
  }

  async close(): Promise<void> { await this.disposeSessions() }
}
