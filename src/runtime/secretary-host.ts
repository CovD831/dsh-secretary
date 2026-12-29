/** v3 自研秘书主进程核心组合根：物理零执行秘书主会话 + 双轨 Worker + 7 层 Git 记忆 + 无损轨迹 + M0 事件脊。 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { acquireStateDirLock } from './host-lock.ts'
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type AgentSession, type InlineExtension, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { createJudgementRegistry, type ExtendedJudgementRegistry } from '../judgement/registry.ts'
import { KV } from '../kv.ts'
import { createSecretaryMemoryPolicy, createTextDreamExtractor, EpochMemoryInjector, MemoryDreamer, MemoryFtsIndex, MemoryWriter, TranscriptFtsIndex, type RecalledMemorySummary } from '../memory/index.ts'
import { migrateStoredSettings, SettingsSchema, type Settings } from '../policy.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock, type SpineAppender, type SpineFlusher } from '../spine/index.ts'
import { StateStore } from '../storage/state-store.ts'
import { createTraceRecorderExtension, PiSessionTraceStore } from '../trace/index.ts'
import { registerWorkspaceGcGate } from '../workspaces/gc.ts'
import { RuntimeEventBus } from './event-bus.ts'
import type { AssetPolicyStore } from './asset-policy.ts'
import type { BriefingExecutor } from './briefing-executor.ts'
import { createHostBriefingSubsystem } from './host-briefing.ts'
import { ConnectorVault } from './connectors/vault.ts'
import type { IsolatedDiffReviewer } from './isolated-verifier.ts'
import type { MediaBlobStore } from './media/index.ts'
import { isRoleFallbackError } from './provider-role-resolver.ts'
import { startSecretaryTurnTelemetry } from './turn-telemetry.ts'
import { PlannerBrainController, type BrainMode, type BrainStateSnapshot, type PlannerExternalDeps } from './planner-brain.ts'
import { ProviderManager } from './providers.ts'
import { RulingManager } from './rulings.ts'
import { attachSecretaryUsageTracker, buildStaticSecretaryAppendPrompt, createSecretaryMemoryExtension, executeSecretarySteer, formatWorkspaceSnapshot, runBossChatWithQueueDrain } from './secretary-context.ts'
import { buildPiSessionSettings, formatPersonalizationPrompt, mergeSettingsPatch } from './settings-runtime.ts'
import { checkBootCrashLoopGuard, formatSubagentDispatchPolicyLine, markCleanHostShutdown } from './subagent-delegation.ts'
import { buildSecretaryTools } from './secretary-tools.ts'
import { SECRETARY_SYSTEM, type OwedThreadBriefingItem, type TaskBriefingScheduler } from './task-briefing.ts'
import { buildSecretaryErrorFeedEntry, prepareSecretaryChatTurn, type SecretaryChatOptions } from './secretary-chat-context.ts'
import { AttachmentStore } from './workspace-files.ts'
import type { TaskBriefDistiller } from './task-distiller.ts'
import { WorkItemManager } from './work-items.ts'
import { WorkspaceSlotCoordinator } from './workspace-semaphore.ts'
import { TaskRunner, type TaskMode, type ToolRiskOracle } from './workers.ts'
import { buildWebTools, WebSearchConfigStore } from './web-tools.ts'
import { clearPendingTaskContext, removePendingTaskContext, type WatchSyncSource } from './workitem-wiring.ts'

export interface FeedEntry {
  readonly id: string; readonly at: string; readonly role: 'boss' | 'secretary' | 'system'; readonly kind: 'message' | 'delivery' | 'ruling' | 'memory'
  readonly text: string; readonly taskId?: string; readonly rulingId?: string; readonly meta?: Record<string, unknown>
}

export interface SecretaryHostOptions {
  readonly stateDir: string; readonly initialSettings?: Partial<Settings>; readonly now?: () => Date
  readonly getExtraExtensions?: (ctx: { readonly mode: 'secretary' | TaskMode; readonly taskId?: string; readonly workDir: string; readonly declaredPaths?: readonly string[]; readonly taskPrompt?: string; readonly runDiffReview?: IsolatedDiffReviewer }) => readonly InlineExtension[]
  readonly getExtraExtensionPaths?: () => readonly string[]; readonly getExtraSkillPaths?: (ctx?: { readonly workDir: string; readonly mode: TaskMode }) => readonly string[]
  readonly getExtraSecretaryTools?: () => readonly ToolDefinition[]; readonly getRiskOracle?: () => ToolRiskOracle | undefined
  readonly getExtraWorkerTools?: (ctx?: { readonly taskId: string; readonly workspaceId?: string; readonly prompt: string; readonly getSessionId: () => string | undefined; readonly onApprovalWait?: (waiting: boolean) => void }) => readonly ToolDefinition[]
  readonly consumeExtraTurnContext?: (maxWaitMs?: number) => Promise<string>
  readonly onSecretarySessionReset?: () => void; readonly onThreadBriefed?: (threadId: string, turnId: string) => void
  readonly getWatches?: () => WatchSyncSource | undefined; readonly getAssetPolicy?: () => AssetPolicyStore | undefined; readonly getMediaStore?: () => MediaBlobStore | undefined; readonly inlineReadonlyTimeoutMs?: number; readonly webFetchImpl?: typeof fetch; readonly homeDir?: string
}

const KV_SETTINGS = 'v3-settings', KV_FEED = 'v3-feed', KV_SECRETARY_SESSION = 'v3-secretary-session', KV_BRIEFING_AUTO_MIGRATED = 'v7.8-briefing-auto-migrated'

export class SecretaryHost {
  readonly stateDir: string; readonly memoryDir: string; readonly sessionsDir: string
  readonly store: StateStore; readonly bus: RuntimeEventBus; readonly gitLock: GitRepoLock
  readonly appender: SpineAppender; readonly flusher: SpineFlusher
  readonly memory: MemoryWriter; readonly ftsIndex: MemoryFtsIndex; readonly transcriptFts: TranscriptFtsIndex
  readonly epochInjector: EpochMemoryInjector; readonly dreamer: MemoryDreamer
  readonly traceStore: PiSessionTraceStore; readonly vault: ConnectorVault; readonly providers: ProviderManager
  readonly rulings: RulingManager; readonly slots = new WorkspaceSlotCoordinator(); readonly tasks: TaskRunner; readonly workItems: WorkItemManager; readonly registry: ExtendedJudgementRegistry
  readonly webSearch: WebSearchConfigStore; readonly webFetchImpl?: typeof fetch; readonly attachments: AttachmentStore; readonly planner: PlannerBrainController

  private readonly now: () => Date; private readonly releaseLock: () => void; private readonly opts: SecretaryHostOptions; private readonly bootCrashLoopNotice?: string
  private readonly briefingExec: BriefingExecutor; private readonly briefing: TaskBriefingScheduler; private readonly distiller: TaskBriefDistiller
  private readonly inlineDeliveredTaskIds = new Set<string>(); private readonly activeTurnDispatchedIds = new Set<string>(); private activeTurnStatusPolls = 0
  private secretarySession?: AgentSession; private secretarySessionManager?: SessionManager; private secretaryPiSettings?: SettingsManager
  private secretaryModelKey = ''; private bossChatInFlight = false; private bossChatAborted = false
  private activeTurnId?: string; private activeTurnWorkspaceId?: string; private lastBossText = ''; private closed = false; private lastTurnRecalled: readonly RecalledMemorySummary[] = []

  private constructor(stateDir: string, releaseLock: () => void, vault: ConnectorVault, providers: ProviderManager, opts: SecretaryHostOptions) {
    this.opts = opts; this.stateDir = stateDir; this.releaseLock = releaseLock
    this.now = opts.now ?? (() => new Date())
    this.memoryDir = join(stateDir, 'memory'); this.sessionsDir = join(stateDir, 'sessions')
    mkdirSync(this.memoryDir, { recursive: true }); mkdirSync(this.sessionsDir, { recursive: true })

    this.store = new StateStore(join(stateDir, 'state.sqlite'))
    const rawSettings = this.store.getRaw(KV_SETTINGS), migrated = Boolean(this.store.getRaw<boolean>(KV_BRIEFING_AUTO_MIGRATED)), mig = rawSettings ? migrateStoredSettings(rawSettings, { alreadyMigrated: migrated, ...(opts.initialSettings?.briefingMode ? { explicitInitialBriefingMode: opts.initialSettings.briefingMode } : {}) }) : undefined
    if (!rawSettings) { this.store.setRaw(KV_SETTINGS, SettingsSchema.parse(opts.initialSettings ?? {})); this.store.setRaw(KV_BRIEFING_AUTO_MIGRATED, true) }
    else { if (mig?.didMigrateBriefingAuto) this.store.setRaw(KV_SETTINGS, mig.settings); if (!migrated && !opts.initialSettings?.briefingMode) this.store.setRaw(KV_BRIEFING_AUTO_MIGRATED, true) }
    ensureSpineSchema(this.store.db); this.bus = new RuntimeEventBus()
    if (mig?.didMigrateBriefingAuto) this.appendFeed({ id: `sys-v78-briefing-${randomUUID().slice(0, 8)}`, at: this.now().toISOString(), role: 'system', kind: 'message', text: '已升级为完工自动汇报模式（可在「设置 → 模型与路由」随时切回静默回执）。' })
    this.gitLock = new GitRepoLock(); this.flusher = createSpineFlusher(this.store.db, createGitShardSink({ dir: this.memoryDir, lock: this.gitLock })); this.appender = createSpineAppender(this.store, this.flusher); providers.setAppender(this.appender)
    this.bootCrashLoopNotice = checkBootCrashLoopGuard({ store: this.store, appender: this.appender, nowMs: this.now().getTime() }).notice
    this.memory = new MemoryWriter({ dir: this.memoryDir, lock: this.gitLock, now: this.now })
    this.ftsIndex = new MemoryFtsIndex({ memoryDir: this.memoryDir, dbPath: join(stateDir, 'derived', 'memory-fts.sqlite'), now: this.now })
    this.transcriptFts = new TranscriptFtsIndex({ dbPath: join(stateDir, 'derived', 'transcript-fts.sqlite'), now: this.now }); this.traceStore = new PiSessionTraceStore(this.sessionsDir)
    this.vault = vault; this.providers = providers; this.webSearch = new WebSearchConfigStore(stateDir, vault); this.webSearch.getConfig(); this.webFetchImpl = opts.webFetchImpl; this.attachments = new AttachmentStore(stateDir)
    this.registry = createJudgementRegistry(); registerWorkspaceGcGate(this.registry, 'enforce')
    const masterPolicy = createSecretaryMemoryPolicy('secretary-main')
    this.epochInjector = new EpochMemoryInjector({ memoryDir: this.memoryDir, memoryRepoLock: this.gitLock, policy: masterPolicy, ftsIndex: this.ftsIndex, memory: this.memory, appender: this.appender, now: this.now })
    this.dreamer = new MemoryDreamer({
      memoryDir: this.memoryDir, persistence: this.traceStore, ftsIndex: this.ftsIndex, transcriptFts: this.transcriptFts, memory: this.memory, appender: this.appender, policy: masterPolicy,
      extractFn: createTextDreamExtractor(this.providers.createTextCompletionFn(() => this.getSettings(), 'dreamer')), getKnownWorkspaces: () => this.getSettings().workspaces.map(w => ({ id: w.id, aliases: [basename(w.repository)] })),
      isAutoEnabled: () => this.getSettings().autoMemorize !== false, getCursors: () => this.store.get(KV.governance.dreamCursors) ?? {}, saveCursors: c => this.store.set(KV.governance.dreamCursors, c), now: this.now, onUpdated: ids => { this.epochInjector.markResidentDirty(ids); this.planner?.markResidentDirty(ids) },
    })
    this.rulings = new RulingManager(this.store, this.appender, this.bus, this.now)
    this.planner = new PlannerBrainController({
      stateDir, memoryDir: this.memoryDir, sessionsDir: this.sessionsDir, store: this.store, bus: this.bus, gitLock: this.gitLock, appender: this.appender, providers: this.providers, memory: this.memory, ftsIndex: this.ftsIndex, dreamer: this.dreamer,
      rulings: this.rulings, getSettings: () => this.getSettings(), appendFeed: e => this.appendFeed(e), emitDreamIfUpdated: p => this.emitDreamIfUpdated(p), now: this.now, isClosed: () => this.closed, isBossBusy: () => this.bossChatInFlight,
      preemptBriefing: () => this.briefingExec.preempt(), onBriefingResumed: () => { if (!this.bossChatInFlight && !this.closed) this.briefing.onBossTurnFinished() }, getExtraWebTools: () => this.buildConfiguredWebTools(), getExtraExtensions: ctx => opts.getExtraExtensions?.(ctx) ?? [], ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    })
    this.workItems = new WorkItemManager(this.store, this.bus, this.now)
    this.tasks = new TaskRunner({
      stateDir: this.stateDir, sessionsDir: this.sessionsDir, memoryDir: this.memoryDir, store: this.store, appender: this.appender, bus: this.bus, providers: this.providers, rulings: this.rulings, slots: this.slots, getSettings: () => this.getSettings(),
      ...(opts.getExtraExtensions ? { getExtraExtensions: ctx => opts.getExtraExtensions!(ctx) } : {}), ...(opts.getExtraExtensionPaths ? { getExtraExtensionPaths: opts.getExtraExtensionPaths } : {}),
      ...(opts.getExtraSkillPaths ? { getExtraSkillPaths: opts.getExtraSkillPaths } : {}), getExtraWorkerTools: ctx => [...this.buildConfiguredWebTools(ctx), ...(opts.getExtraWorkerTools?.(ctx) ?? [])],
      ...(opts.getRiskOracle ? { getRiskOracle: opts.getRiskOracle } : {}), ...(opts.getAssetPolicy ? { getAssetPolicy: opts.getAssetPolicy } : {}), now: this.now, workItems: this.workItems,
    })
    const sub = createHostBriefingSubsystem({
      store: this.store, bus: this.bus, appender: this.appender, providers: this.providers, tasks: this.tasks, rulings: this.rulings, workItems: this.workItems, now: this.now, isClosed: () => this.closed, getSettings: () => this.getSettings(), getBriefingSettings: () => this.getSettings(),
      isBossChatBusy: () => this.bossChatInFlight || this.planner.isBriefingSuspended(), isInlineDelivered: id => this.inlineDeliveredTaskIds.has(id), consumeInlineDelivered: id => this.inlineDeliveredTaskIds.delete(id), ensureSession: () => this.ensureSecretarySession(),
      getLeafId: () => this.secretarySessionManager?.getLeafId() ?? null, rollbackPreempted: prevLeafId => this.rollbackSessionToLeaf(prevLeafId), abortSession: async () => { await this.secretarySession?.abort() }, appendFeed: e => this.appendFeed(e),
      ...(opts.onThreadBriefed ? { onThreadBriefed: opts.onThreadBriefed } : {}), ...(opts.getWatches ? { getWatches: opts.getWatches } : {}),
      onTaskDream: rec => { if (!this.closed && !this.getSettings().paused && rec.sessionId && this.providers.resolveRoleModel('dreamer', this.getSettings())) this.emitDreamIfUpdated(this.dreamer.runNow({ sessionId: rec.sessionId, force: false, runDeep: false, trigger: 'ticket_end', ...(rec.workspaceId ? { defaultWorkspace: rec.workspaceId } : {}) })) },
    })
    this.briefingExec = sub.briefingExec; this.briefing = sub.briefing; this.distiller = sub.distiller
  }

  static async create(options: SecretaryHostOptions): Promise<SecretaryHost> {
    const stateDir = resolve(options.stateDir); mkdirSync(stateDir, { recursive: true, mode: 0o700 }); const release = acquireStateDirLock(stateDir)
    try {
      const vault = new ConnectorVault(stateDir), providers = await ProviderManager.create(stateDir, { vault, startProxy: true }), host = new SecretaryHost(stateDir, release, vault, providers, options)
      const bootStaleIds = host.tasks.list().filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval' || t.status === 'waiting_quota').map(t => t.id)
      host.tasks.reconcileStaleOnBoot()
      for (const id of bootStaleIds) { const rec = host.tasks.get(id); if (rec?.status === 'cancelled') host.bus.emit('task.cancelled', rec, rec.endedAt) }
      host.rulings.reconcileStaleOnBoot()
      host.workItems.syncFromState(host.tasks.list(), host.rulings.list(), options.getWatches?.()?.list({ includeClosed: true }))
      await host.memory.init(); await host.ftsIndex.open(); await host.transcriptFts.open()
      await host.epochInjector.refreshResidentCache().catch(() => undefined)
      host.briefing.restoreOwed()
      if (host.bootCrashLoopNotice) host.appendFeed({ id: `sys-crash-loop-${randomUUID().slice(0, 8)}`, at: host.now().toISOString(), role: 'system', kind: 'message', text: host.bootCrashLoopNotice })
      return host
    } catch (err) { try { release() } catch { /* ignore */ } throw err }
  }

  configurePlannerDeps(deps: PlannerExternalDeps): void { this.planner.configure(deps) }
  getBrainState(): BrainStateSnapshot { return this.planner.getState() }
  setBrainMode(mode: BrainMode, opts?: { readonly topic?: string; readonly workspaceId?: string; readonly newTopic?: boolean }): BrainStateSnapshot { return this.planner.setMode(mode, opts) }
  waitForPlannerEscalation(): Promise<void> { return this.planner.waitForEscalation() }
  getSettings(): Settings { return SettingsSchema.parse(this.store.getRaw(KV_SETTINGS) ?? {}) }
  private buildConfiguredWebTools(ctx?: { readonly taskId?: string; readonly prompt?: string; readonly getSessionId?: () => string | undefined }): ToolDefinition[] { return buildWebTools({ configStore: this.webSearch, appender: this.appender, now: this.now, ...(this.webFetchImpl ? { fetchImpl: this.webFetchImpl } : {}), ...(ctx?.taskId ? { taskId: ctx.taskId } : {}), getSessionId: ctx?.getSessionId ?? (() => this.getActiveSecretarySessionId()), getContextText: () => this.lastBossText }) }
  updateSettings(patch: Partial<Settings>): Settings { const merged = SettingsSchema.parse(mergeSettingsPatch(this.getSettings(), patch)); this.store.setRaw(KV_SETTINGS, merged); this.secretaryPiSettings?.applyOverrides(buildPiSessionSettings(merged, 'secretary')); this.bus.emit('settings.updated', merged); return merged }
  getFeed(limit = 100): FeedEntry[] { const list = this.store.getRaw<FeedEntry[]>(KV_FEED) ?? []; return limit > 0 ? list.slice(-limit) : list }
  appendFeed(entry: FeedEntry): FeedEntry { const list = this.store.getRaw<FeedEntry[]>(KV_FEED) ?? []; if (list.some(i => i.id === entry.id)) return entry; this.store.setRaw(KV_FEED, [...list, entry].slice(-300)); this.bus.emit('feed.appended', entry, entry.at); return entry }
  getActiveSecretarySessionId(): string | undefined { const live = this.secretarySessionManager?.getSessionId(); if (live) return live; const saved = this.store.getRaw<{ sessionFile?: string }>(KV_SECRETARY_SESSION)?.sessionFile; return saved ? this.traceStore.listSessions().find(s => s.filePath === saved)?.sessionId : undefined }
  private async rollbackSessionToLeaf(prevLeafId: string | null): Promise<void> { if (!this.secretarySession) return; if (prevLeafId) { await this.secretarySession.navigateTree(prevLeafId, { summarize: false }).catch(() => undefined); return }; this.secretarySession.dispose(); this.secretarySession = undefined; this.secretarySessionManager = undefined; this.secretaryPiSettings = undefined; this.secretaryModelKey = '' }

  private async ensureSecretarySession(): Promise<AgentSession> {
    const resolved = this.providers.resolveRoleModel('secretary', this.getSettings())
    if (!resolved) throw Object.assign(new Error('尚未配置可用模型，请先通过「设置」或 PUT /api/providers/:id 添加 BYOK 模型接口'), { statusCode: 400 })
    const modelKey = `${resolved.model.provider}/${resolved.model.id}@${resolved.model.api}:${resolved.model.baseUrl ?? ''}#${this.providers.getRevision()}`
    if (this.secretarySession) { if (this.secretaryModelKey !== modelKey) { await this.secretarySession.setModel(resolved.model); this.secretaryModelKey = modelKey }; return this.secretarySession }
    const agentDir = join(this.stateDir, 'agent'); mkdirSync(agentDir, { recursive: true })
    const piSettings = this.secretaryPiSettings = SettingsManager.inMemory(buildPiSessionSettings(this.getSettings(), 'secretary'))
    if (this.epochInjector.isResidentDirty) await this.epochInjector.refreshResidentCache().catch(() => undefined)
    const secPers = () => [formatPersonalizationPrompt(this.getSettings(), 'secretary'), formatSubagentDispatchPolicyLine(this.getSettings())].filter(Boolean).join('\n\n')
    const wsList = this.getSettings().workspaces, initialWsSnapshot = formatWorkspaceSnapshot(wsList), initialResident = this.epochInjector.residentSection(), initialPersonalization = secPers(), initAssets = this.planner.getAssetsSnapshot()
    const memoryHook = createSecretaryMemoryExtension({
      epochInjector: this.epochInjector, store: this.store, tasks: this.tasks, rulings: this.rulings, waitForPendingDistill: (ids, ms) => this.distiller.waitForPending(ids, ms), now: this.now,
      consumeExtraTurnContext: async ms => [this.opts.consumeExtraTurnContext ? await this.opts.consumeExtraTurnContext(ms) : '', this.planner.consumeConclusionForFast()].filter(Boolean).join('\n\n'),
      getWorkspaces: () => this.getSettings().workspaces, getSessionId: () => this.getActiveSecretarySessionId(), getPersonalization: secPers, initialPersonalization,
      getAssetsSnapshot: () => this.planner.getAssetsSnapshot(), initialAssetsSnapshot: initAssets,
      onCompactionDream: sid => { if (!this.closed) this.emitDreamIfUpdated(this.dreamer.onCompactionEnded(sid)) },
      onTurnRecall: entries => { this.lastTurnRecalled = entries }, initialWorkspaceSnapshot: initialWsSnapshot, initialResidentSection: initialResident,
    })
    const extraExts = this.opts.getExtraExtensions?.({ mode: 'secretary', workDir: this.stateDir }) ?? []
    const loader = new DefaultResourceLoader({
      cwd: this.stateDir, agentDir, settingsManager: piSettings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPrompt: SECRETARY_SYSTEM, appendSystemPrompt: buildStaticSecretaryAppendPrompt(wsList, initialResident, initialPersonalization, initAssets),
      extensionFactories: [createTraceRecorderExtension({ appender: this.appender, streamId: 'session:secretary' }), memoryHook, ...extraExts],
    })
    await loader.reload()
    const tools = [...buildSecretaryTools({
      memoryDir: this.memoryDir, tasks: this.tasks, rulings: this.rulings, workItems: this.workItems, memory: this.memory, ftsIndex: this.ftsIndex, transcriptFts: this.transcriptFts, epochInjector: this.epochInjector, appender: this.appender, now: this.now,
      ...(this.opts.inlineReadonlyTimeoutMs !== undefined ? { inlineReadonlyTimeoutMs: this.opts.inlineReadonlyTimeoutMs } : {}),
      getSessionFile: () => this.secretarySessionManager?.getSessionFile(), getLastBossText: () => this.lastBossText, getPinnedWorkspaceId: () => this.activeTurnWorkspaceId, isBriefingInFlight: () => this.briefingExec.isInFlight(),
      checkActiveTurnStatusPoll: taskId => { this.activeTurnStatusPolls += 1; return { dispatchedInTurn: taskId ? this.activeTurnDispatchedIds.has(taskId) : this.activeTurnDispatchedIds.size > 0, pollCount: this.activeTurnStatusPolls } },
      onTaskDispatched: taskId => { this.activeTurnDispatchedIds.add(taskId); if (this.activeTurnId) this.briefing.registerBatchTask(this.activeTurnId, taskId) },
      onInlineReadonlyDone: taskId => { if (this.inlineDeliveredTaskIds.size > 200) this.inlineDeliveredTaskIds.clear(); this.inlineDeliveredTaskIds.add(taskId); removePendingTaskContext(this.store, taskId) },
      onPlannerEscalated: req => { this.planner.queueEscalation(req) }, appendFeed: e => this.appendFeed(e), isAutoMemorizeEnabled: () => this.getSettings().autoMemorize !== false,
    }), ...this.buildConfiguredWebTools(), ...(this.opts.getExtraSecretaryTools?.() ?? [])]
    const savedSession = this.store.getRaw<{ sessionFile?: string }>(KV_SECRETARY_SESSION)?.sessionFile, sm = savedSession && existsSync(savedSession) ? SessionManager.open(savedSession, this.sessionsDir) : SessionManager.create(this.stateDir, this.sessionsDir), activeFile = sm.getSessionFile()
    if (activeFile) this.store.setRaw(KV_SECRETARY_SESSION, { sessionFile: activeFile })
    const { session } = await createAgentSession({
      cwd: this.stateDir, agentDir, modelRuntime: this.providers.runtime, model: resolved.model, thinkingLevel: resolved.roleConfig?.thinkingLevel ?? 'low',
      noTools: 'builtin', customTools: tools, resourceLoader: loader, sessionManager: sm, settingsManager: piSettings,
    })
    this.secretarySession = session; this.secretarySessionManager = sm; this.secretaryModelKey = modelKey
    attachSecretaryUsageTracker(session, { appender: this.appender, getSessionId: () => sm.getSessionId() ?? 'secretary', getTurnId: () => this.activeTurnId, getModel: () => session.model?.id, now: this.now, isClosed: () => this.closed })
    return session
  }

  async resetSecretarySession(): Promise<{ readonly ok: true; readonly previousSessionFile?: string }> {
    if (this.bossChatInFlight || this.planner.isBusy()) throw Object.assign(new Error('秘书正在回复中，请先停止当前回复再新建会话'), { statusCode: 409 })
    this.briefing.resetSessionEpoch(); clearPendingTaskContext(this.store); this.opts.onSecretarySessionReset?.()
    await this.briefingExec.preempt(); await this.planner.resetSession()
    const prev = this.secretarySessionManager?.getSessionFile() ?? this.store.getRaw<{ sessionFile?: string }>(KV_SECRETARY_SESSION)?.sessionFile
    this.secretarySession?.dispose(); this.secretarySession = undefined; this.secretarySessionManager = undefined; this.secretaryPiSettings = undefined; this.secretaryModelKey = ''
    this.store.setRaw(KV_SECRETARY_SESSION, {})
    await this.epochInjector.resetSession().catch(() => undefined)
    this.appendFeed({ id: `sys-reset-${randomUUID().slice(0, 8)}`, at: this.now().toISOString(), role: 'system', kind: 'message', text: '已开启新对话上下文（历史会话已无损归档，长期记忆 M1–M6 保持生效）。' })
    return { ok: true, ...(prev ? { previousSessionFile: prev } : {}) }
  }

  getSecretaryActiveTools(): string[] { return this.secretarySession?.getActiveToolNames() ?? [] }
  isChatInFlight(): boolean { return this.bossChatInFlight || this.planner.isBusy() }
  getPinnedWorkspaceId(): string | undefined { return this.activeTurnWorkspaceId }

  notifyThreadReport(item: OwedThreadBriefingItem): void { if (this.getSettings().briefingMode === 'auto') this.briefing.onThreadReportFinished(item) }

  async briefTask(taskId: string): Promise<'done' | 'preempted' | 'skipped'> {
    const rec = this.tasks.get(taskId)
    if (!rec) throw Object.assign(new Error(`未找到任务: ${taskId}`), { statusCode: 404 })
    if (this.isChatInFlight() || this.briefingExec.isInFlight()) throw Object.assign(new Error('秘书正在回复中，请稍候再解读'), { statusCode: 409 })
    removePendingTaskContext(this.store, taskId); return this.briefingExec.run([rec])
  }
  async abortChat(): Promise<boolean> {
    if (!this.isChatInFlight() && !this.briefingExec.isInFlight()) return false
    if (this.planner.isBusy()) return this.planner.abort()
    if (this.bossChatInFlight) { this.bossChatAborted = true; await this.secretarySession?.abort().catch(() => undefined); this.bus.emit('chat.aborted', { at: this.now().toISOString() }); return true }
    await this.briefingExec.preempt(); return true
  }
  async steerChat(text: string, mode: 'steer' | 'followUp' = 'steer'): Promise<{ readonly ok: true; readonly mode: 'steer' | 'followUp'; readonly bossEntry: FeedEntry }> {
    if (this.planner.isBusy()) return this.planner.steer(text, mode)
    return executeSecretarySteer({ inFlight: this.bossChatInFlight, aborted: this.bossChatAborted, session: this.secretarySession, now: this.now, setLastBossText: t => { this.lastBossText = t }, appendFeed: e => this.appendFeed(e), emitBus: (type, data, at) => this.bus.emit(type, data, at) }, text, mode)
  }

  async chat(text: string, opts?: SecretaryChatOptions): Promise<{ readonly bossEntry: FeedEntry; readonly replyEntry: FeedEntry; readonly sessionId: string; readonly aborted?: boolean }> {
    const prep = prepareSecretaryChatTurn({ text, opts, workspaces: this.getSettings().workspaces, attachments: this.attachments, mediaStore: this.opts.getMediaStore?.() })
    if (prep.slashMode && !prep.cleanText) {
      if (this.isChatInFlight()) throw Object.assign(new Error('秘书正在回复中，请稍候或先停止当前回复'), { statusCode: 409 })
      const brain = this.setBrainMode(prep.slashMode, { ...(prep.workspaceId ? { workspaceId: prep.workspaceId } : {}) }), at = this.now().toISOString()
      const bossEntry = this.appendFeed({ id: `boss-${randomUUID().slice(0, 10)}`, at, role: 'boss', kind: 'message', text: `/${prep.slashMode}` })
      const replyEntry = this.appendFeed({ id: `sec-${randomUUID().slice(0, 10)}`, at, role: 'secretary', kind: 'message', text: brain.activeMode === 'plan' ? '已切至深谋规划模式（只读长推理，暂缓后台主动简报）。' : '已切回快答模式（150ms 速答与正常调度）。', meta: { brainMode: brain.activeMode } })
      return { bossEntry, replyEntry, sessionId: 'brain-mode-switch' }
    }
    const targetMode = prep.requestedMode ?? this.planner.getState().activeMode
    if (targetMode === 'plan') return this.planner.runTurn(prep)
    if (prep.requestedMode === 'fast' && this.planner.getState().activeMode === 'plan') this.planner.setMode('fast')
    if (this.isChatInFlight()) throw Object.assign(new Error('秘书正在回复中，请稍候或先停止当前回复'), { statusCode: 409 })
    if (!this.providers.resolveRoleModel('secretary', this.getSettings())) throw Object.assign(new Error('尚未配置可用模型，请先通过「设置」或 PUT /api/providers/:id 添加 BYOK 模型接口'), { statusCode: 400 })
    this.bossChatInFlight = true; this.bossChatAborted = false; this.lastTurnRecalled = []
    this.activeTurnDispatchedIds.clear(); this.activeTurnStatusPolls = 0
    const attemptId = `att-${randomUUID().slice(0, 8)}`; this.activeTurnId = `turn-${randomUUID().slice(0, 8)}`; this.activeTurnWorkspaceId = prep.workspaceId
    let bossEntryRef: FeedEntry | undefined
    try {
      this.lastBossText = prep.cleanText
      const bossEntry = bossEntryRef = this.appendFeed({ id: `boss-${randomUUID().slice(0, 10)}`, at: this.now().toISOString(), role: 'boss', kind: 'message', text: prep.cleanText, ...(prep.bossMeta ? { meta: prep.bossMeta } : {}) })
      await this.briefingExec.preempt()
      const emitChatErr = (errVal: unknown) => { const { safeError, ...entry } = buildSecretaryErrorFeedEntry({ attemptId, at: this.now().toISOString(), err: errVal, secretValues: this.providers.vault.allValues() }); this.bus.emit('chat.error', { attemptId, error: safeError }); this.appendFeed(entry) }
      let session: AgentSession; try { session = await this.ensureSecretarySession() } catch (err) { emitChatErr(err); throw err }
      this.bus.emit('chat.started', { attemptId, bossEntryId: bossEntry.id, source: 'boss' })
      let reply = ''; const tel = startSecretaryTurnTelemetry(session, this.bus, attemptId, this.now)
      try { reply = await runBossChatWithQueueDrain(session, prep.promptText, this.bus, attemptId, () => this.bossChatAborted, prep.images) }
      catch (err) {
        const msg = err instanceof Error ? err.message : String(err), curId = session.model ? `${session.model.provider}/${session.model.id}` : undefined
        const fb = !this.bossChatAborted && !tel.hasStreamed() && isRoleFallbackError(msg) ? this.providers.resolveRoleFallbackModel('secretary', this.getSettings(), curId) : undefined
        if (fb) { await session.setModel(fb); this.secretaryModelKey = ''; tel.reset(); try { reply = await runBossChatWithQueueDrain(session, prep.promptText, this.bus, attemptId, () => this.bossChatAborted, prep.images) } catch (err2) { if (!this.bossChatAborted) { emitChatErr(err2); throw err2 } } }
        else if (!this.bossChatAborted) { emitChatErr(err); throw err }
      } finally { tel.dispose() }
      const aborted = this.bossChatAborted, sessionId = this.secretarySessionManager?.getSessionId() ?? 'secretary', trimmed = reply.trim(), recalled = this.lastTurnRecalled; this.lastTurnRecalled = []
      const finalText = aborted ? (trimmed ? `${trimmed}\n\n（已中止）` : '（已中止）') : (trimmed || '（无回复内容）')
      const replyEntry = this.appendFeed({ id: `sec-${randomUUID().slice(0, 10)}`, at: this.now().toISOString(), role: 'secretary', kind: 'message', text: finalText, meta: { attemptId, sessionId, ...(aborted ? { aborted: true } : {}), ...(recalled.length > 0 ? { recalledMemories: recalled } : {}), ...tel.finish(aborted) } })
      return { bossEntry, replyEntry, sessionId, ...(aborted ? { aborted: true } : {}) }
    } finally {
      const wasAborted = this.bossChatAborted; this.activeTurnId = undefined; this.activeTurnWorkspaceId = undefined; this.bossChatInFlight = false; this.bossChatAborted = false
      this.lastTurnRecalled = []; this.activeTurnDispatchedIds.clear(); this.activeTurnStatusPolls = 0
      const esc = this.planner.takePendingEscalation()
      if (esc && !this.closed && !wasAborted && bossEntryRef) this.planner.scheduleEscalatedTurn(esc, bossEntryRef)
      else if (!this.planner.isBriefingSuspended()) this.briefing.onBossTurnFinished()
      const sid = this.getActiveSecretarySessionId(); if (!this.closed && sid && this.providers.resolveRoleModel('dreamer', this.getSettings())) this.emitDreamIfUpdated(this.dreamer.onSessionIdle(sid))
    }
  }

  private emitDreamIfUpdated(p: Promise<{ trigger: string; accepted: number; conflicted: number }>): void {
    void p.then(r => { if (r.accepted > 0 || r.conflicted > 0) this.bus.emit('memory.updated', { source: 'dream', trigger: r.trigger, accepted: r.accepted, conflicted: r.conflicted }) }).catch(() => undefined)
  }

  async distillTask(id: string, force = false) { const rec = this.tasks.get(id); if (!rec) return undefined; await this.distiller.distill(rec, { force }); return this.tasks.get(id) }
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true; this.dreamer.shutdown(); this.distiller.dispose(); this.briefing.dispose(); await this.briefingExec.preempt(); this.rulings.dispose(); this.secretarySession?.dispose(); await this.planner.close()
    await this.tasks.shutdown(); this.slots.close(); await this.providers.close(); markCleanHostShutdown(this.store, this.now().getTime()); await this.flusher.flush().catch(() => undefined); this.ftsIndex.close(); this.transcriptFts.close(); this.store.close()
    try { this.releaseLock() } catch { /* ignore */ }
  }
}
