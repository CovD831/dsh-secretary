/** v3 完整后端组装入口：一键拉起 SecretaryHost + 内置与自建热插拔 ModuleManager + RuleDecisionOracle + 记忆/工作区/评估 HTTP/SSE 控制面。 */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RuleDecisionOracle } from '../eval/index.ts'
import { KV } from '../kv.ts'
import { extractPreToolGuardPolicy } from '../modules/flywheel.ts'
import { buildModuleSecretaryTools, ModuleManager } from '../modules/index.ts'
import type { Settings } from '../policy.ts'
import { buildConnectorSecretaryTools, buildConnectorWorkerTools, ConnectorGateway } from '../runtime/connectors/index.ts'
import { PrivateVaultStore } from '../runtime/connectors/vault-items.ts'
import { buildPersistentWorkerTools, buildThreadSecretaryTools, DirectThreadManager, PersistentThreadController, ThreadRaceManager, ThreadSupervisorBridge } from '../runtime/direct-threads/index.ts'
import { cleanupEgoTaskSpaces, EgoBrowserRunner, type EgoRunScriptFn } from '../runtime/ego-browser/index.ts'
import { buildInterconnectWorkerTools, PeerEnvoyRunner, PeerEnvoyStore, type EnvoyCompleteFn } from '../runtime/interconnect/index.ts'
import { McpRegistry } from '../runtime/mcp-registry.ts'
import { NotificationDispatcher } from '../runtime/notifications.ts'
import { PatrolScheduler, runSandboxedPrecheck } from '../runtime/patrol-scheduler.ts'
import { isOsSandboxAvailable } from '../runtime/sandbox.ts'
import { SecretaryHost } from '../runtime/secretary-host.ts'
import { SkillRegistry } from '../runtime/skill-registry.ts'
import { attachSpaceProposalListener, buildSpaceMatterSecretaryTools } from '../runtime/space-matter-tools.ts'
import { buildSwarmSecretaryTools, buildSwarmWorkerTools, SwarmOrchestrator } from '../runtime/swarms/index.ts'
import { WatchManager } from '../runtime/watches.ts'
import { buildWatchSecretaryTools } from '../runtime/watch-tools.ts'
import { buildWorkflowSecretaryTools, WorkflowRunner } from '../runtime/workflows/index.ts'
import { buildAppExtraRoutes, buildEgoToolsForTarget, buildWrappedInterconnectSecretaryTools, collectBlockedLocalPorts } from './app-routes.ts'
import { SecretaryHttpServer } from './http-server.ts'
import { MobileAuthService } from './mobile-auth.ts'
import { MobileWanManager, type MobileWanTunnelOptions } from './mobile-wan.ts'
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
  let threadBridge: ThreadSupervisorBridge | undefined, watches: WatchManager | undefined, connectors: ConnectorGateway | undefined
  let skills: SkillRegistry | undefined, mobileAuthRef: MobileAuthService | undefined, envoyStoreRef: PeerEnvoyStore | undefined
  let server!: SecretaryHttpServer
  let closed = false
  const egoTaskIds = new Set<string>()
  const desiredListenHost = (): '127.0.0.1' | '0.0.0.0' => (mobileAuthRef?.isEnabled() || envoyStoreRef?.isEnabled()) ? '0.0.0.0' : '127.0.0.1'
  const getInterconnectDeps = () => ({
    store: envoyStoreRef!, vault: connectors!.vault,
    getSelfNodeId: () => mobileAuthRef!.getNodeIdentity().nodeId,
    getSelfPort: () => server?.port() || undefined,
    ...(options.now ? { now: options.now } : {}),
  })
  const getBlockedLocalPorts = () => collectBlockedLocalPorts(server?.port() ?? 0, host.providers.proxy.getOrigin())
  const getVaultSecrets = () => connectors?.vault.allValues() ?? host.vault.allValues()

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
      ...(envoyStoreRef && connectors && mobileAuthRef
        ? buildWrappedInterconnectSecretaryTools(getInterconnectDeps(), async () => { if (server) await server.rebind(desiredListenHost()) })
        : []),
    ],
    getExtraWorkerTools: ctx => {
      const task = ctx?.taskId ? host.tasks.get(ctx.taskId) : undefined
      return [
        ...buildConnectorWorkerTools(() => connectors, { ...ctx, ...(task ? { workDir: task.workDir } : {}) }),
        ...buildEgoToolsForTarget({ target: task, host, getBlockedLocalPorts, getVaultSecrets, ...(options.egoRunScript ? { egoRunScript: options.egoRunScript } : {}), ...(ctx?.onApprovalWait ? { onApprovalWait: ctx.onApprovalWait } : {}), onTrackEgoTask: id => { egoTaskIds.add(id) } }),
        ...(envoyStoreRef && connectors && mobileAuthRef ? buildInterconnectWorkerTools(getInterconnectDeps()) : []),
      ]
    },
    consumeExtraTurnContext: async maxWaitMs => {
      const [thCtx, watchCtx] = await Promise.all([
        threadBridge ? threadBridge.consumePendingPrompt(maxWaitMs) : Promise.resolve(''),
        Promise.resolve(watches ? watches.consumePendingPrompt() : ''),
      ])
      return [thCtx, watchCtx].filter(Boolean).join('\n\n')
    },
    onSecretarySessionReset: () => { threadBridge?.clearPending(); watches?.clearPending() },
    onThreadBriefed: (tid, turnId) => threadBridge?.removePendingIfTurnMatches(tid, turnId),
    getWatches: () => watches,
    getRiskOracle: () => oracle,
  })

  const unsubEgoCleanup = host.bus.subscribe(ev => {
    if (ev.type !== 'task.completed' && ev.type !== 'task.failed' && ev.type !== 'task.cancelled' && ev.type !== 'thread.deleted') return
    const rec = ev.data as { id?: string; workDir?: string; capabilities?: readonly string[] } | undefined
    if (!rec?.id || !(egoTaskIds.delete(rec.id) || Boolean(rec.capabilities?.includes('ego')))) return
    const cleanupRunner = new EgoBrowserRunner({ workDir: rec.workDir ?? stateDir, ...(options.egoRunScript ? { runScriptImpl: options.egoRunScript } : {}) })
    void cleanupEgoTaskSpaces(cleanupRunner, rec.id).catch(() => undefined)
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
    dispatchReadonlyTask: input => host.tasks.start({ mode: 'readonly', title: input.title, prompt: input.prompt, workspaceId: input.workspaceId }),
    onTickExtra: async sig => { if (watches) await watches.tickAll(sig); if (persistent) await persistent.tickResting(sig); if (swarms) await swarms.tickStallMonitor() },
    ...(options.now ? { now: options.now } : {}),
  })

  watches = new WatchManager({
    store: host.store, appender: host.appender, bus: host.bus, getSettings: () => host.getSettings(),
    getWorkItem: id => host.workItems.get(id),
    getThread: id => threads?.get(id), runCheckCommand: input => runSandboxedPrecheck({ ...input, stateDir, checkSandbox: isOsSandboxAvailable }),
    complete: host.providers.createTextCompletionFn(() => host.getSettings(), 'fastWorker'), appendFeed: e => host.appendFeed(e),
    ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}), ...(options.now ? { now: options.now } : {}),
  })
  host.workItems.syncFromState(host.tasks.list(), host.rulings.list(), watches.list({ includeClosed: true }))
  connectors = new ConnectorGateway({
    stateDir, vault: host.vault, store: host.store, appender: host.appender, bus: host.bus, rulings: host.rulings,
    getExternalRefs: () => mcp.listVaultRefs(), ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}), ...(options.now ? { now: options.now } : {}),
  })
  const vaultItems = new PrivateVaultStore(host.store, host.vault, options.now ? { now: options.now } : undefined)
  threadBridge = new ThreadSupervisorBridge({
    store: host.store, appender: host.appender, bus: host.bus, enableLlmDistill: false,
    patchReport: (tid, rep) => threads?.patchReport(tid, rep), appendFeed: e => host.appendFeed(e),
    onSecretaryReport: item => host.notifyThreadReport(item), isClosed: () => closed, ...(options.now ? { now: options.now } : {}),
  })
  threads = new DirectThreadManager({
    stateDir, sessionsDir: host.sessionsDir, store: host.store, appender: host.appender, bus: host.bus,
    providers: host.providers, rulings: host.rulings, attachments: host.attachments, getSettings: () => host.getSettings(),
    getExtraExtensions: ctx => modules ? modules.buildBindings({ mode: ctx.mode, taskId: ctx.taskId, workDir: ctx.workDir }).inlineExtensions : [],
    getExtraSkillPaths: ctx => skills ? skills.resolveForSession({ workDir: ctx.workDir, mode: ctx.mode }).skillPaths : [],
    getExtraWorkerTools: ctx => {
      const th = ctx?.taskId ? threads?.get(ctx.taskId) : undefined
      return [
        ...buildConnectorWorkerTools(() => connectors, { ...ctx, ...(th ? { workDir: th.workDir } : {}) }),
        ...buildPersistentWorkerTools(() => persistent, ctx),
        ...buildSwarmWorkerTools(() => swarms, ctx),
        ...buildEgoToolsForTarget({ target: th ? { id: th.id, title: th.title, workspaceId: th.workspaceId, workDir: th.workDir, mode: 'coding', capabilities: th.capabilities } : undefined, host, getBlockedLocalPorts, getVaultSecrets, ...(options.egoRunScript ? { egoRunScript: options.egoRunScript } : {}), onTrackEgoTask: id => { egoTaskIds.add(id) } }),
        ...(envoyStoreRef && connectors && mobileAuthRef ? buildInterconnectWorkerTools(getInterconnectDeps()) : []),
      ]
    },
    getRiskOracle: () => oracle,
    getPreToolPolicy: () => extractPreToolGuardPolicy(modules ? modules.list().flatMap(m => { const manifest = modules!.getDepositManifest(m.id); return manifest ? [{ id: m.id, stage: m.stage, manifest }] : [] }) : []),
    onPrepareTurn: (rec, text, origin) => {
      const p = persistent ? persistent.prepareTurn(rec, text, origin) : { rec, prompt: text }
      return swarms && origin === 'swarm' ? swarms.prepareTurn(p.rec, p.prompt, origin) : p
    },
    onAbortThread: rec => persistent?.handleAbort(rec),
    onTurnEnded: (rec, outcome) => { if (outcome.origin !== 'swarm') void threadBridge?.recordTurnEnded(rec, outcome); void persistent?.onTurnEnded(rec, outcome); void swarms?.onThreadTurnEnded(rec, outcome) },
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
  workflows = new WorkflowRunner({ stateDir, store: host.store, appender: host.appender, bus: host.bus, tasks: host.tasks, rulings: host.rulings, providers: host.providers, getSettings: () => host.getSettings(), ...(options.now ? { now: options.now } : {}) })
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
  const mobileWan = new MobileWanManager({ store: host.store, vault: connectors.vault, mobileAuth, getLocalPort: () => server.port(), ...(options.tunnelOptions ? { tunnelOptions: options.tunnelOptions } : {}) })
  server = new SecretaryHttpServer({
    host, listenHost: desiredListenHost(), mobileAuth,
    extraRoutes: buildAppExtraRoutes({ stateDir, host, modules, threads, persistent, races, swarms, watches, connectors, vaultItems, skills, mcp, notifier, workflows, patrol, mobileAuth, mobileWan, envoyStore, envoyRunner, getServer: () => server, ...(options.webDir ? { webDir: options.webDir } : {}), ...(options.now ? { now: options.now } : {}) }),
    ...(options.onError ? { onError: options.onError } : {}),
  })

  return {
    host, threads, races, swarms, threadBridge, watches, connectors, skills, mcp, notifier, workflows, modules, oracle, patrol, mobileAuth, mobileWan, envoyStore, envoyRunner, server,
    start: async (port = 0) => { const bound = await server.start(port, desiredListenHost()); patrol.start(); await mobileWan.resumeOnStart(bound); return bound },
    close: async () => {
      closed = true; unsubEgoCleanup(); unsubNotifier(); unsubSpaceProposals(); envoyRunner.dispose(); threadBridge?.dispose(); persistent?.close(); swarms?.close()
      await mobileWan.close(); await patrol.stop(); await workflows!.shutdown(); await threads!.close(); await server.close(); await host.close()
    },
  }
}
