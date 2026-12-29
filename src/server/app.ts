/** v3 完整后端组装入口：一键拉起 SecretaryHost + 内置与自建热插拔 ModuleManager + RuleDecisionOracle + 记忆/工作区/评估 HTTP/SSE 控制面。 */
import type { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RuleDecisionOracle } from '../eval/index.ts'
import { KV } from '../kv.ts'
import { extractPreToolGuardPolicy } from '../modules/flywheel.ts'
import { buildModuleSecretaryTools, ModuleManager } from '../modules/index.ts'
import type { Settings } from '../policy.ts'
import { buildConnectorSecretaryTools, buildConnectorWorkerTools, ConnectorGateway, ConnectorProxyServer } from '../runtime/connectors/index.ts'
import { PrivateVaultStore } from '../runtime/connectors/vault-items.ts'
import { buildPersistentWorkerTools, buildThreadSecretaryTools, DirectThreadManager, finalizeThreadRebaseAfterTurn, PersistentThreadController, ThreadRaceManager, ThreadSupervisorBridge, type SideChatCompleteFn } from '../runtime/direct-threads/index.ts'
import type { HostWakeLockManager } from '../runtime/host-wakelock.ts'
import type { EgoAccountRegistry, EgoRunScriptFn } from '../runtime/ego-browser/index.ts'
import { createNativeDesktopDriver, type DesktopDriver } from '../runtime/desktop/index.ts'
import { buildImMonitorWorkerTools, type ImMonitorService } from '../runtime/im-monitor/index.ts'
import { buildInterconnectWorkerTools, PeerEnvoyRunner, PeerEnvoyStore, type EnvoyCompleteFn } from '../runtime/interconnect/index.ts'
import { InboundSignalManager } from '../runtime/inbound-signals.ts'
import { McpRegistry } from '../runtime/mcp-registry.ts'
import { AsyncJobRunner, buildMediaWorkerTools, MediaBlobStore } from '../runtime/media/index.ts'
import type { MuseBridge } from '../runtime/muse/muse-bridge.ts'
import { NotificationDispatcher } from '../runtime/notifications.ts'
import { PatrolScheduler, runSandboxedPrecheck } from '../runtime/patrol-scheduler.ts'
import type { AssetPolicyStore } from '../runtime/asset-policy.ts'
import type { BudgetGate } from '../runtime/budget-gate.ts'
import { initTrustSubsystem, markThreadBlockedPrereq } from '../runtime/prereq-resume.ts'
import { isOsSandboxAvailable } from '../runtime/sandbox.ts'
import { SecretaryHost } from '../runtime/secretary-host.ts'
import { SkillRegistry } from '../runtime/skill-registry.ts'
import { attachSpaceProposalListener, buildSpaceMatterSecretaryTools } from '../runtime/space-matter-tools.ts'
import { buildSwarmSecretaryTools, buildSwarmWorkerTools, SwarmOrchestrator } from '../runtime/swarms/index.ts'
import { WatchManager } from '../runtime/watches.ts'
import { buildWatchSecretaryTools } from '../runtime/watch-tools.ts'
import { buildWorkflowSecretaryTools, WorkflowRunner } from '../runtime/workflows/index.ts'
import { buildAppExtraRoutes, buildDesktopToolsForTarget, buildEgoToolsForTarget, buildWrappedInterconnectSecretaryTools, collectBlockedLocalPorts } from './app-routes.ts'
import { wirePhase3Subsystems } from './brain-routes.ts'
import { SecretaryHttpServer } from './http-server.ts'
import { MobileAuthService } from './mobile-auth.ts'
import { MobileWanManager, type MobileWanTunnelOptions } from './mobile-wan.ts'
import { attachEgoTaskCleanup, createHostWakeLockSubsystem, createOpsSubsystems } from './ops-wiring.ts'
import { createPhase4Subsystems } from './phase4-wiring.ts'
import { runSafePatrolStorageHygiene } from './storage-routes.ts'
import { runWorkspacesGc } from './workspace-extras.ts'

export interface BackendAppOptions {
  readonly stateDir: string
  readonly moduleDirs?: readonly string[]
  readonly builtinModuleDirs?: readonly string[]
  readonly includeBuiltinDeposits?: boolean
  readonly webDir?: string
  readonly initialSettings?: Partial<Settings>
  readonly tunnelOptions?: MobileWanTunnelOptions
  readonly envoyCompleteFn?: EnvoyCompleteFn
  readonly egoRunScript?: EgoRunScriptFn
  readonly desktopDriver?: DesktopDriver
  readonly sideChatCompleteFn?: SideChatCompleteFn
  readonly enableWakeLock?: boolean
  readonly wakeLockSpawn?: typeof spawn
  readonly mediaFetchImpl?: typeof fetch
  readonly mediaPollIntervalMs?: number
  readonly now?: () => Date
  readonly onError?: (err: unknown) => void
}

export interface BackendApp {
  readonly host: SecretaryHost
  readonly threads: DirectThreadManager
  readonly races: ThreadRaceManager
  readonly swarms: SwarmOrchestrator
  readonly threadBridge: ThreadSupervisorBridge
  readonly watches: WatchManager
  readonly connectors: ConnectorGateway
  readonly connectorProxy: ConnectorProxyServer
  readonly skills: SkillRegistry
  readonly mcp: McpRegistry
  readonly notifier: NotificationDispatcher
  readonly workflows: WorkflowRunner
  readonly modules: ModuleManager
  readonly oracle: RuleDecisionOracle
  readonly patrol: PatrolScheduler
  readonly mobileAuth: MobileAuthService
  readonly mobileWan: MobileWanManager
  readonly envoyStore: PeerEnvoyStore
  readonly envoyRunner: PeerEnvoyRunner
  readonly inboundSignals: InboundSignalManager
  readonly imMonitor: ImMonitorService
  readonly egoAccounts: EgoAccountRegistry
  readonly wakeLock: HostWakeLockManager
  readonly assetPolicies: AssetPolicyStore
  readonly budgetGate: BudgetGate
  readonly mediaStore: MediaBlobStore
  readonly mediaRunner: AsyncJobRunner
  readonly museBridge: MuseBridge
  readonly server: SecretaryHttpServer
  start(port?: number): Promise<number>
  close(): Promise<void>
}

const DEEP_DREAM_INTERVAL_MS = 20 * 60 * 60_000

export function resolveDefaultDepositsDir(): string | undefined {
  const selfDir = dirname(fileURLToPath(import.meta.url))
  return [resolve(selfDir, '../deposits'), resolve(selfDir, '../../deposits'), resolve(process.cwd(), 'deposits')].find(dir => existsSync(dir))
}

export async function createBackendApp(options: BackendAppOptions): Promise<BackendApp> {
  const stateDir = resolve(options.stateDir)
  const defaultModDir = join(stateDir, 'modules')
  mkdirSync(defaultModDir, { recursive: true })
  const moduleDirs = [defaultModDir, ...(options.moduleDirs ?? [])]
  const wantBuiltins = options.includeBuiltinDeposits ?? (options.moduleDirs === undefined)
  const defaultDepositsDir = wantBuiltins ? resolveDefaultDepositsDir() : undefined
  const builtinModuleDirs = options.builtinModuleDirs ?? (defaultDepositsDir ? [defaultDepositsDir] : [])

  let modules: ModuleManager | undefined, oracle: RuleDecisionOracle | undefined, workflows: WorkflowRunner | undefined
  let threads: DirectThreadManager | undefined, persistent: PersistentThreadController | undefined, swarms: SwarmOrchestrator | undefined
  let threadBridge: ThreadSupervisorBridge | undefined, watches: WatchManager | undefined, connectors: ConnectorGateway | undefined, connectorProxy: ConnectorProxyServer | undefined
  let assetPoliciesRef: AssetPolicyStore | undefined
  let mediaStoreRef: MediaBlobStore | undefined, mediaRunnerRef: AsyncJobRunner | undefined, museBridgeRef: MuseBridge | undefined
  let skills: SkillRegistry | undefined, mobileAuthRef: MobileAuthService | undefined, envoyStoreRef: PeerEnvoyStore | undefined, inboundSignalsRef: InboundSignalManager | undefined, imMonitorRef: ImMonitorService | undefined, egoAccountsRef: EgoAccountRegistry | undefined
  let server!: SecretaryHttpServer
  let closed = false
  const egoTaskIds = new Set<string>()
  const desiredListenHost = (): '127.0.0.1' | '0.0.0.0' => (mobileAuthRef?.isEnabled() || envoyStoreRef?.isEnabled() || inboundSignalsRef?.isRemoteAllowed() || museBridgeRef?.isRemoteAllowed()) ? '0.0.0.0' : '127.0.0.1'
  const getInterconnectDeps = () => ({
    store: envoyStoreRef!, vault: connectors!.vault,
    getSelfNodeId: () => mobileAuthRef!.getNodeIdentity().nodeId,
    getSelfPort: () => server?.port() || undefined,
    ...(options.now ? { now: options.now } : {}),
  })
  const getBlockedLocalPorts = () => collectBlockedLocalPorts(server?.port() ?? 0, host.providers.proxy.getOrigin(), connectorProxy?.getOrigin())
  const getVaultSecrets = () => connectors?.vault.allValues() ?? host.vault.allValues()
  const desktopDriver = options.desktopDriver ?? createNativeDesktopDriver()

  const host = await SecretaryHost.create({
    stateDir,
    ...(options.initialSettings ? { initialSettings: options.initialSettings } : {}),
    ...(options.now ? { now: options.now } : {}),
    getExtraExtensions: ctx => modules
      ? modules.buildBindings({ mode: ctx.mode, ...(ctx.taskId ? { taskId: ctx.taskId } : {}), workDir: ctx.workDir, ...(ctx.declaredPaths ? { declaredPaths: ctx.declaredPaths } : {}), ...(ctx.taskPrompt !== undefined ? { taskPrompt: ctx.taskPrompt } : {}), ...(ctx.runDiffReview ? { runDiffReview: ctx.runDiffReview } : {}) }).inlineExtensions
      : [],
    getExtraExtensionPaths: () => modules ? modules.buildBindings({ mode: 'coding' }).tsExtensionPaths : [],
    getExtraSkillPaths: ctx => ctx && skills ? skills.resolveForSession({ workDir: ctx.workDir, mode: ctx.mode }).skillPaths : (modules ? modules.buildBindings({ mode: 'coding' }).skillPaths : []),
    getExtraSecretaryTools: () => [
      ...buildModuleSecretaryTools(() => modules),
      ...buildWorkflowSecretaryTools(() => workflows),
      ...buildThreadSecretaryTools(() => threads, () => host.getPinnedWorkspaceId()),
      ...buildSwarmSecretaryTools(() => swarms),
      ...buildWatchSecretaryTools(() => watches),
      ...buildSpaceMatterSecretaryTools(host),
      ...buildConnectorSecretaryTools(() => connectors, { appendFeed: e => host.appendFeed(e), ...(options.now ? { now: options.now } : {}) }),
      ...buildImMonitorWorkerTools(() => imMonitorRef, getVaultSecrets),
      ...(envoyStoreRef && connectors && mobileAuthRef
        ? buildWrappedInterconnectSecretaryTools(getInterconnectDeps(), async () => { if (server) await server.rebind(desiredListenHost()) })
        : []),
    ],
    getExtraWorkerTools: ctx => {
      const task = ctx?.taskId ? host.tasks.get(ctx.taskId) : undefined
      return [
        ...buildConnectorWorkerTools(() => connectors, { ...ctx, ...(task ? { workDir: task.workDir } : {}) }),
        ...buildEgoToolsForTarget({ target: task, host, ...(egoAccountsRef ? { egoAccounts: egoAccountsRef } : {}), getBlockedLocalPorts, getVaultSecrets, ...(options.egoRunScript ? { egoRunScript: options.egoRunScript } : {}), ...(ctx?.onApprovalWait ? { onApprovalWait: ctx.onApprovalWait } : {}), onTrackEgoTask: id => { egoTaskIds.add(id) } }),
        ...buildDesktopToolsForTarget({ target: task, host, driver: desktopDriver, getVaultSecrets, ...(ctx?.onApprovalWait ? { onApprovalWait: ctx.onApprovalWait } : {}) }),
        ...(envoyStoreRef && connectors && mobileAuthRef ? buildInterconnectWorkerTools(getInterconnectDeps()) : []),
        ...buildImMonitorWorkerTools(() => imMonitorRef, getVaultSecrets),
        ...buildMediaWorkerTools(() => mediaRunnerRef, () => mediaStoreRef, ctx),
      ]
    },
    getMediaStore: () => mediaStoreRef,
    consumeExtraTurnContext: async maxWaitMs => {
      const [thCtx, watchCtx] = await Promise.all([
        threadBridge ? threadBridge.consumePendingPrompt(maxWaitMs) : Promise.resolve(''),
        Promise.resolve(watches ? watches.consumePendingPrompt() : ''),
      ])
      const inbCtx = inboundSignalsRef ? inboundSignalsRef.consumePendingPrompt() : ''
      return [thCtx, watchCtx, inbCtx].filter(Boolean).join('\n\n')
    },
    onSecretarySessionReset: () => { threadBridge?.clearPending(); watches?.clearPending(); inboundSignalsRef?.clearPending() },
    onThreadBriefed: (tid, turnId) => threadBridge?.removePendingIfTurnMatches(tid, turnId),
    getWatches: () => watches,
    getRiskOracle: () => oracle,
    getAssetPolicy: () => assetPoliciesRef,
  })

  modules = new ModuleManager({ moduleDirs, builtinModuleDirs, store: host.store, appender: host.appender, ...(options.now ? { now: options.now } : {}) })
  oracle = new RuleDecisionOracle({ store: host.store, appender: host.appender, ...(options.now ? { now: options.now } : {}) })
  await modules.reload()
  const mcp = new McpRegistry({ stateDir, vault: host.vault })
  skills = new SkillRegistry({ stateDir, store: host.store, getModuleSkillPaths: () => modules?.buildBindings({ mode: 'coding' }).skillPaths ?? [] })

  const patrol = new PatrolScheduler({
    stateDir, store: host.store, appender: host.appender, bus: host.bus, getSettings: () => host.getSettings(),
    appendFeed: entry => host.appendFeed(entry), listTasks: () => host.tasks.list(), listPendingRulings: () => host.rulings.list({ status: 'pending' }),
    hasDreamerModel: () => host.getSettings().autoMemorize !== false && Boolean(host.providers.resolveRoleModel('dreamer', host.getSettings())),
    getActiveSessionId: () => host.getActiveSecretarySessionId(),
    isDreamDue: sid => {
      const lastDeepMs = Date.parse((host.store.get(KV.governance.dreamCursors) ?? {})[sid]?.lastDeepAt ?? '')
      return !Number.isFinite(lastDeepMs) || (options.now ?? (() => new Date()))().getTime() - lastDeepMs >= DEEP_DREAM_INTERVAL_MS
    },
    runScheduledDream: sid => host.dreamer.maybeRunScheduled(sid),
    runWorktreeGc: async () => {
      const gc = await runWorkspacesGc(host, { activeWorkDirs: () => (threads ? threads.list({ includeArchived: false }).map(t => t.workDir) : []) })
      if (threads) await runSafePatrolStorageHygiene(host, threads).catch(() => undefined)
      return gc
    },
    dispatchReadonlyTask: input => host.tasks.start({ mode: 'readonly', title: input.title, prompt: input.prompt, workspaceId: input.workspaceId, headless: true }),
    onTickExtra: async sig => { if (watches) await watches.tickAll(sig); if (persistent) await persistent.tickResting(sig); if (swarms) await swarms.tickStallMonitor() },
    ...(options.now ? { now: options.now } : {}),
  })

  watches = new WatchManager({
    store: host.store, appender: host.appender, bus: host.bus, getSettings: () => host.getSettings(), getVaultSecrets,
    getWorkItem: id => host.workItems.get(id),
    getThread: id => threads?.get(id), runCheckCommand: input => runSandboxedPrecheck({ ...input, stateDir, checkSandbox: isOsSandboxAvailable }),
    complete: host.providers.createTextCompletionFn(() => host.getSettings(), 'fastWorker'), appendFeed: e => host.appendFeed(e),
    ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}), ...(options.now ? { now: options.now } : {}),
  })
  host.workItems.syncFromState(host.tasks.list(), host.rulings.list(), watches.list({ includeClosed: true }))
  const trust = initTrustSubsystem({ host, getThreads: () => threads, ...(options.now ? { now: options.now } : {}), onError: options.onError })
  assetPoliciesRef = trust.assetPolicies
  connectors = new ConnectorGateway({
    stateDir, vault: host.vault, store: host.store, appender: host.appender, bus: host.bus, rulings: host.rulings,
    assetPolicy: trust.assetPolicies, budgetGate: trust.budgetGate,
    getExternalRefs: () => mcp.listVaultRefs(), ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}), ...(options.now ? { now: options.now } : {}),
  })
  const emitThreadPromptCard = (tid: string, card: Record<string, unknown>, reason: string) => {
    threads?.appendAndEmit(tid, { id: `cp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, kind: 'connector_prompt', createdAt: (options.now ?? (() => new Date()))().toISOString(), text: reason, prompt: card })
  }
  connectorProxy = new ConnectorProxyServer({ gateway: connectors, onPromptCard: emitThreadPromptCard, onThreadBlockedPrereq: (tid, p) => markThreadBlockedPrereq(threads, tid, p), server: host.providers.gateway }); await connectorProxy.start()
  const vaultItems = new PrivateVaultStore(host.store, host.vault, options.now ? { now: options.now } : undefined)
  threadBridge = new ThreadSupervisorBridge({
    store: host.store, appender: host.appender, bus: host.bus, enableLlmDistill: false, getVaultSecrets,
    patchReport: (tid, rep) => threads?.patchReport(tid, rep), appendFeed: e => host.appendFeed(e),
    onSecretaryReport: item => host.notifyThreadReport(item), isClosed: () => closed, ...(options.now ? { now: options.now } : {}),
  })
  threads = new DirectThreadManager({
    stateDir, sessionsDir: host.sessionsDir, memoryDir: host.memoryDir, store: host.store, appender: host.appender, bus: host.bus,
    providers: host.providers, connectorProxy, rulings: host.rulings, slots: host.slots, assetPolicy: trust.assetPolicies, skills, attachments: host.attachments, getSettings: () => host.getSettings(), getMediaStore: () => mediaStoreRef,
    getExtraExtensions: ctx => modules ? modules.buildBindings({ mode: ctx.mode, taskId: ctx.taskId, workDir: ctx.workDir }).inlineExtensions : [],
    getExtraSkillPaths: ctx => skills ? skills.resolveForSession({ workDir: ctx.workDir, mode: ctx.mode }).skillPaths : [],
    getExtraWorkerTools: ctx => {
      const th = ctx?.taskId ? threads?.get(ctx.taskId) : undefined
      return [
        ...buildConnectorWorkerTools(() => connectors, { ...ctx, ...(th ? { workDir: th.workDir, appendThreadPrompt: (card, reason) => emitThreadPromptCard(th.id, card, reason) } : {}) }),
        ...buildPersistentWorkerTools(() => persistent, ctx), ...buildSwarmWorkerTools(() => swarms, ctx),
        ...buildEgoToolsForTarget({ target: th ? { id: th.id, title: th.title, workspaceId: th.workspaceId, workDir: th.workDir, mode: 'coding', capabilities: th.capabilities } : undefined, host, ...(egoAccountsRef ? { egoAccounts: egoAccountsRef } : {}), getBlockedLocalPorts, getVaultSecrets, ...(options.egoRunScript ? { egoRunScript: options.egoRunScript } : {}), onTrackEgoTask: id => { egoTaskIds.add(id) } }),
        ...buildDesktopToolsForTarget({ target: th ? { id: th.id, title: th.title, workspaceId: th.workspaceId, workDir: th.workDir, mode: 'coding', capabilities: th.capabilities } : undefined, host, driver: desktopDriver, getVaultSecrets }),
        ...(envoyStoreRef && connectors && mobileAuthRef ? buildInterconnectWorkerTools(getInterconnectDeps()) : []), ...buildImMonitorWorkerTools(() => imMonitorRef, getVaultSecrets),
        ...buildMediaWorkerTools(() => mediaRunnerRef, () => mediaStoreRef, ctx),
      ]
    },
    getRiskOracle: () => oracle, getPreToolPolicy: () => extractPreToolGuardPolicy(modules ? modules.list().flatMap(m => { const manifest = modules!.getDepositManifest(m.id); return manifest ? [{ id: m.id, stage: m.stage, manifest }] : [] }) : []),
    onPrepareTurn: (rec, text, origin) => { const p = persistent ? persistent.prepareTurn(rec, text, origin) : { rec, prompt: text }; return swarms && origin === 'swarm' ? swarms.prepareTurn(p.rec, p.prompt, origin) : p },
    onAbortThread: rec => persistent?.handleAbort(rec),
    onTurnEnded: (rec, outcome) => { if (rec.activeRebase && threads) void finalizeThreadRebaseAfterTurn({ threads, getSettings: () => host.getSettings(), appender: host.appender, ...(options.now ? { now: options.now } : {}) }, rec, outcome); if (outcome.origin !== 'swarm') { void threadBridge?.recordTurnEnded(rec, outcome); if (rec.harness !== 'pi') void phase3.onExternalTurnEnded(rec, outcome) }; void persistent?.onTurnEnded(rec, outcome); void swarms?.onThreadTurnEnded(rec, outcome) },
    onBootThreadInterrupted: rec => host.appendFeed({ id: `th-boot-${rec.id}-${Date.now().toString(36)}`, at: (options.now ?? (() => new Date()))().toISOString(), role: 'system', kind: 'delivery', text: `【中断】${rec.title}：服务重启，原工位执行已中断，已恢复待命（点击可进入现场续聊）。`, meta: { threadId: rec.id, threadTitle: rec.title, harness: rec.harness, status: 'interrupted' } }),
    ...(options.now ? { now: options.now } : {}),
  })
  persistent = new PersistentThreadController({
    stateDir, appender: host.appender, bus: host.bus, getSettings: () => host.getSettings(), providers: host.providers,
    getThread: id => threads!.get(id), listThreads: () => threads!.list({ includeArchived: true }),
    emitUpdated: rec => threads!.emitUpdated(rec), appendAndEmit: (tid, item) => threads!.appendAndEmit(tid, item),
    sendMessage: (tid, inp) => threads!.sendMessage(tid, inp), ...(options.now ? { now: options.now } : {}),
  })
  swarms = new SwarmOrchestrator({ store: host.store, appender: host.appender, bus: host.bus, getSettings: () => host.getSettings(), threads, appendFeed: e => host.appendFeed(e), ...(options.now ? { now: options.now } : {}) })
  const races = new ThreadRaceManager({ appender: host.appender, getSettings: () => host.getSettings(), threads, persistent, ...(options.now ? { now: options.now } : {}) })
  workflows = new WorkflowRunner({ stateDir, store: host.store, appender: host.appender, bus: host.bus, tasks: host.tasks, rulings: host.rulings, providers: host.providers, getSettings: () => host.getSettings(), getVaultSecrets, ...(options.now ? { now: options.now } : {}) })
  const notifier = new NotificationDispatcher({ store: host.store, vault: connectors.vault, ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}), ...(options.now ? { now: options.now } : {}) })
  const unsubNotifier = notifier.attachBus(host.bus)
  const unsubSpaceProposals = attachSpaceProposalListener(host)
  const mobileAuth = mobileAuthRef = new MobileAuthService({ store: host.store, ...(options.now ? { now: options.now } : {}) })
  const envoyStore = envoyStoreRef = new PeerEnvoyStore(host.store, options.now)
  envoyStore.reconcileOnBoot()
  const envoyRunner = new PeerEnvoyRunner({
    store: envoyStore, memoryDir: host.memoryDir, vault: connectors.vault, rulings: host.rulings, bus: host.bus,
    appender: host.appender, providers: host.providers, getSettings: () => host.getSettings(),
    ...(options.envoyCompleteFn ? { completeFn: options.envoyCompleteFn } : {}), ...(options.now ? { now: options.now } : {}),
  })
  mobileAuth.setA2aEnabledChecker(() => envoyStore.isEnabled())
  const inboundSignals = inboundSignalsRef = new InboundSignalManager({
    store: host.store, appender: host.appender, bus: host.bus, appendFeed: e => host.appendFeed(e), getVaultSecrets,
    getWorkItem: id => host.workItems.get(id),
    appendMatterNote: (id, text, at) => host.workItems.appendNote(id, { source: 'watch', text, at }),
    ...(options.now ? { now: options.now } : {}),
  })
  mobileAuth.setInboundRemoteChecker(() => inboundSignals.isRemoteAllowed())
  const { imMonitor, egoAccounts } = createOpsSubsystems({ stateDir, host, vault: connectors.vault, inboundSignals, getVaultSecrets, ...(options.now ? { now: options.now } : {}) })
  imMonitorRef = imMonitor; egoAccountsRef = egoAccounts
  const unsubEgoCleanup = attachEgoTaskCleanup({ stateDir, host, egoAccounts, egoTaskIds, ...(options.egoRunScript ? { egoRunScript: options.egoRunScript } : {}) })
  const { wakeLock, unsub: unsubWakeLock } = createHostWakeLockSubsystem({ host, getThreads: () => threads, enableWakeLock: options.enableWakeLock, wakeLockSpawn: options.wakeLockSpawn })
  const mobileWan = new MobileWanManager({ store: host.store, vault: connectors.vault, mobileAuth, getLocalPort: () => server.port(), ...(options.tunnelOptions ? { tunnelOptions: options.tunnelOptions } : {}) })
  const phase4 = createPhase4Subsystems({ stateDir, host, assetPolicies: trust.assetPolicies, budgetGate: trust.budgetGate, mobileAuth, mobileWan, getVaultSecrets, ...(options.mediaFetchImpl ? { fetchImpl: options.mediaFetchImpl } : {}), ...(options.mediaPollIntervalMs !== undefined ? { pollIntervalMs: options.mediaPollIntervalMs } : {}), ...(options.now ? { now: options.now } : {}) })
  mediaStoreRef = phase4.mediaStore; mediaRunnerRef = phase4.mediaRunner; museBridgeRef = phase4.museBridge
  const phase3 = wirePhase3Subsystems({ stateDir, host, connectors, connectorProxy, skills, media: phase4.mediaRunner, mediaStore: phase4.mediaStore, museBridge: phase4.museBridge, getBlockedLocalPorts, getVaultSecrets, ...(options.now ? { now: options.now } : {}), isClosed: () => closed })
  server = new SecretaryHttpServer({
    host, listenHost: desiredListenHost(), mobileAuth,
    extraRoutes: buildAppExtraRoutes({ stateDir, host, modules, threads, persistent, races, swarms, watches, connectors, connectorProxy, vaultItems, skills, mcp, notifier, workflows, patrol, mobileAuth, mobileWan, envoyStore, envoyRunner, inboundSignals, imMonitor, egoAccounts, assetPolicies: trust.assetPolicies, budgetGate: trust.budgetGate, mediaStore: phase4.mediaStore, mediaRunner: phase4.mediaRunner, museBridge: phase4.museBridge, ...(options.egoRunScript ? { egoRunScript: options.egoRunScript } : {}), desktopDriver, ...(options.sideChatCompleteFn ? { sideChatCompleteFn: options.sideChatCompleteFn } : {}), acquireWakeLease: k => wakeLock.acquireLease(k), getServer: () => server, ...(options.webDir ? { webDir: options.webDir } : {}), ...(options.now ? { now: options.now } : {}) }),
    ...(options.onError ? { onError: options.onError } : {}),
  })

  return {
    host, threads, races, swarms, threadBridge, watches, connectors, connectorProxy, skills, mcp, notifier, workflows, modules, oracle, patrol, mobileAuth, mobileWan, envoyStore, envoyRunner, inboundSignals, imMonitor, egoAccounts, wakeLock, assetPolicies: trust.assetPolicies, budgetGate: trust.budgetGate, mediaStore: phase4.mediaStore, mediaRunner: phase4.mediaRunner, museBridge: phase4.museBridge, server,
    start: async (port = 0) => { const bound = await server.start(port, desiredListenHost()); patrol.start(); await imMonitor.start(); await mobileWan.resumeOnStart(bound); return bound },
    close: async () => {
      closed = true; trust.dispose(); phase4.close(); unsubWakeLock(); unsubEgoCleanup(); unsubNotifier(); unsubSpaceProposals(); await imMonitor.stop(); envoyRunner.dispose(); threadBridge?.dispose(); persistent?.close(); swarms?.close()
      await wakeLock.close(); await mobileWan.close(); await patrol.stop(); await workflows!.shutdown(); await threads!.close(); await connectorProxy?.close(); await server.close(); await host.close()
    },
  }
}
