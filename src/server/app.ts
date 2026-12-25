/** v3 完整后端组装入口：一键拉起 SecretaryHost + 内置与自建热插拔 ModuleManager + RuleDecisionOracle + 记忆/工作区/评估 HTTP/SSE 控制面。 */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEvalRoutes, RuleDecisionOracle } from '../eval/index.ts'
import { KV } from '../kv.ts'
import { extractPreToolGuardPolicy } from '../modules/flywheel.ts'
import { buildModuleSecretaryTools, createModuleRoutes, ModuleManager } from '../modules/index.ts'
import type { Settings } from '../policy.ts'
import { buildConnectorSecretaryTools, buildConnectorWorkerTools, ConnectorGateway } from '../runtime/connectors/index.ts'
import { PrivateVaultStore } from '../runtime/connectors/vault-items.ts'
import {
  buildPersistentWorkerTools, buildThreadSecretaryTools, DirectThreadManager,
  PersistentThreadController, ThreadRaceManager, ThreadSupervisorBridge,
} from '../runtime/direct-threads/index.ts'
import { NotificationDispatcher } from '../runtime/notifications.ts'
import { PatrolScheduler, runSandboxedPrecheck } from '../runtime/patrol-scheduler.ts'
import { isOsSandboxAvailable } from '../runtime/sandbox.ts'
import { McpRegistry } from '../runtime/mcp-registry.ts'
import { runDoctorChecks } from '../runtime/doctor.ts'
import { SecretaryHost } from '../runtime/secretary-host.ts'
import { SkillRegistry } from '../runtime/skill-registry.ts'
import { buildSwarmSecretaryTools, buildSwarmWorkerTools, SwarmOrchestrator } from '../runtime/swarms/index.ts'
import { WatchManager } from '../runtime/watches.ts'
import { buildWatchSecretaryTools } from '../runtime/watch-tools.ts'
import { buildWorkflowSecretaryTools, WorkflowRunner } from '../runtime/workflows/index.ts'
import { createBrowserCheckRoutes } from './browser-check-routes.ts'
import { createConnectorRoutes } from './connector-routes.ts'
import { createExtensibilityRoutes } from './extensibility-routes.ts'
import { createFocusRoutes } from './focus-routes.ts'
import { createGitHubRoutes } from './github-routes.ts'
import { SecretaryHttpServer } from './http-server.ts'
import { MobileAuthService } from './mobile-auth.ts'
import { MobileWanManager, type MobileWanTunnelOptions } from './mobile-wan.ts'
import { createMemoryRoutes } from './memory-routes.ts'
import { createNotificationRoutes } from './notification-routes.ts'
import { createRoutingRoutes } from './routing-routes.ts'
import { createScreenRoutes } from './screen-routes.ts'
import { createStage4Routes } from './stage4-routes.ts'
import { createStage6bRoutes } from './stage6b-routes.ts'
import { createStage7Routes } from './stage7-routes.ts'
import { createVaultRoutes } from './vault-routes.ts'
import { createV4MobileRoutes } from './v4-mobile-routes.ts'
import { createV4MobileWorkspaceRoutes } from './v4-mobile-workspace-routes.ts'
import { createV4PersistentRoutes } from './v4-persistent-routes.ts'
import { createV4RaceRoutes } from './v4-race-routes.ts'
import { createV4Routes } from './v4-routes.ts'
import { createV4SwarmRoutes } from './v4-swarm-routes.ts'
import { createWebStaticRoute } from './web-static.ts'
import { createWorkflowRoutes } from './workflow-routes.ts'
import { createWorkspaceExtrasRoutes, runWorkspacesGc } from './workspace-extras.ts'

export interface BackendAppOptions {
  readonly stateDir: string
  readonly moduleDirs?: readonly string[]
  readonly builtinModuleDirs?: readonly string[]
  readonly includeBuiltinDeposits?: boolean
  readonly webDir?: string
  readonly initialSettings?: Partial<Settings>
  readonly tunnelOptions?: MobileWanTunnelOptions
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
  readonly server: SecretaryHttpServer
  start(port?: number): Promise<number>
  close(): Promise<void>
}

const DEEP_DREAM_INTERVAL_MS = 20 * 60 * 60_000

export function resolveDefaultDepositsDir(): string | undefined {
  const selfDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [resolve(selfDir, '../deposits'), resolve(selfDir, '../../deposits'), resolve(process.cwd(), 'deposits')]
  return candidates.find(dir => existsSync(dir))
}

export async function createBackendApp(options: BackendAppOptions): Promise<BackendApp> {
  const stateDir = resolve(options.stateDir)
  const defaultModDir = join(stateDir, 'modules')
  mkdirSync(defaultModDir, { recursive: true })
  const moduleDirs = [defaultModDir, ...(options.moduleDirs ?? [])]

  const wantBuiltins = options.includeBuiltinDeposits ?? (options.moduleDirs === undefined)
  const defaultDepositsDir = wantBuiltins ? resolveDefaultDepositsDir() : undefined
  const builtinModuleDirs = options.builtinModuleDirs
    ?? (defaultDepositsDir ? [defaultDepositsDir] : [])

  let modules: ModuleManager | undefined
  let oracle: RuleDecisionOracle | undefined
  let workflows: WorkflowRunner | undefined
  let threads: DirectThreadManager | undefined
  let persistent: PersistentThreadController | undefined
  let swarms: SwarmOrchestrator | undefined
  let threadBridge: ThreadSupervisorBridge | undefined
  let watches: WatchManager | undefined
  let connectors: ConnectorGateway | undefined
  let skills: SkillRegistry | undefined
  let closed = false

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
      ...buildConnectorSecretaryTools(() => connectors, {
        appendFeed: e => host.appendFeed(e),
        ...(options.now ? { now: options.now } : {}),
      }),
    ],
    getExtraWorkerTools: ctx => buildConnectorWorkerTools(() => connectors, { ...ctx, ...(ctx?.taskId ? { workDir: host.tasks.get(ctx.taskId)?.workDir } : {}) }),
    consumeExtraTurnContext: async maxWaitMs => {
      const [thCtx, watchCtx] = await Promise.all([
        threadBridge ? threadBridge.consumePendingPrompt(maxWaitMs) : Promise.resolve(''),
        Promise.resolve(watches ? watches.consumePendingPrompt() : ''),
      ])
      return [thCtx, watchCtx].filter(Boolean).join('\n\n')
    },
    onSecretarySessionReset: () => { threadBridge?.clearPending(); watches?.clearPending() },
    onThreadBriefed: (tid, turnId) => threadBridge?.removePendingIfTurnMatches(tid, turnId),
    getRiskOracle: () => oracle,
  })

  modules = new ModuleManager({ moduleDirs, builtinModuleDirs, store: host.store, appender: host.appender, ...(options.now ? { now: options.now } : {}) })
  oracle = new RuleDecisionOracle({ store: host.store, appender: host.appender, ...(options.now ? { now: options.now } : {}) })
  await modules.reload()
  const mcp = new McpRegistry({ stateDir, vault: host.vault })
  skills = new SkillRegistry({ stateDir, store: host.store, getModuleSkillPaths: () => modules?.buildBindings({ mode: 'coding' }).skillPaths ?? [] })

  const patrol = new PatrolScheduler({
    stateDir,
    store: host.store,
    appender: host.appender,
    bus: host.bus,
    getSettings: () => host.getSettings(),
    appendFeed: entry => host.appendFeed(entry),
    listTasks: () => host.tasks.list(),
    listPendingRulings: () => host.rulings.list({ status: 'pending' }),
    hasDreamerModel: () => host.getSettings().autoMemorize !== false && Boolean(host.providers.resolveRoleModel('dreamer', host.getSettings())),
    getActiveSessionId: () => host.getActiveSecretarySessionId(),
    isDreamDue: sid => {
      const cur = (host.store.get(KV.governance.dreamCursors) ?? {})[sid]
      const lastDeepMs = cur?.lastDeepAt ? Date.parse(cur.lastDeepAt) : NaN
      const nowMs = (options.now ?? (() => new Date()))().getTime()
      return !Number.isFinite(lastDeepMs) || nowMs - lastDeepMs >= DEEP_DREAM_INTERVAL_MS
    },
    runScheduledDream: sid => host.dreamer.maybeRunScheduled(sid),
    runWorktreeGc: () => runWorkspacesGc(host, {
      activeWorkDirs: () => (threads ? threads.list({ includeArchived: true }).map(t => t.workDir) : []),
    }),
    dispatchReadonlyTask: input => host.tasks.start({
      mode: 'readonly', title: input.title, prompt: input.prompt, workspaceId: input.workspaceId,
    }),
    onTickExtra: async sig => { if (watches) await watches.tickAll(sig); if (persistent) await persistent.tickResting(sig); if (swarms) await swarms.tickStallMonitor() },
    ...(options.now ? { now: options.now } : {}),
  })

  watches = new WatchManager({
    store: host.store, appender: host.appender, bus: host.bus, getSettings: () => host.getSettings(),
    getThread: id => threads?.get(id), runCheckCommand: input => runSandboxedPrecheck({ ...input, stateDir, checkSandbox: isOsSandboxAvailable }),
    complete: host.providers.createTextCompletionFn(() => host.getSettings(), 'fastWorker'), appendFeed: e => host.appendFeed(e),
    ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}), ...(options.now ? { now: options.now } : {}),
  })
  connectors = new ConnectorGateway({
    stateDir, vault: host.vault, store: host.store, appender: host.appender, bus: host.bus, rulings: host.rulings,
    getExternalRefs: () => mcp.listVaultRefs(),
    ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}), ...(options.now ? { now: options.now } : {}),
  })
  const vaultItems = new PrivateVaultStore(host.store, host.vault, options.now ? { now: options.now } : undefined)

  const attachments = host.attachments
  threadBridge = new ThreadSupervisorBridge({
    store: host.store, appender: host.appender, bus: host.bus, enableLlmDistill: false,
    patchReport: (tid, rep) => threads?.patchReport(tid, rep), appendFeed: e => host.appendFeed(e),
    onSecretaryReport: item => host.notifyThreadReport(item), isClosed: () => closed, ...(options.now ? { now: options.now } : {}),
  })
  threads = new DirectThreadManager({
    stateDir, sessionsDir: host.sessionsDir, store: host.store, appender: host.appender, bus: host.bus,
    providers: host.providers, rulings: host.rulings, attachments, getSettings: () => host.getSettings(),
    getExtraExtensions: ctx => modules ? modules.buildBindings({ mode: ctx.mode, taskId: ctx.taskId, workDir: ctx.workDir }).inlineExtensions : [],
    getExtraSkillPaths: ctx => skills ? skills.resolveForSession({ workDir: ctx.workDir, mode: ctx.mode }).skillPaths : [],
    getExtraWorkerTools: ctx => [...buildConnectorWorkerTools(() => connectors, { ...ctx, ...(ctx?.taskId ? { workDir: threads?.get(ctx.taskId)?.workDir } : {}) }), ...buildPersistentWorkerTools(() => persistent, ctx), ...buildSwarmWorkerTools(() => swarms, ctx)],
    getRiskOracle: () => oracle,
    getPreToolPolicy: () => extractPreToolGuardPolicy(modules ? modules.list().flatMap(m => {
      const manifest = modules!.getDepositManifest(m.id); return manifest ? [{ id: m.id, stage: m.stage, manifest }] : []
    }) : []),
    onPrepareTurn: (rec, text, origin) => {
      const p = persistent ? persistent.prepareTurn(rec, text, origin) : { rec, prompt: text }
      return swarms && origin === 'swarm' ? swarms.prepareTurn(p.rec, p.prompt, origin) : p
    },
    onAbortThread: rec => persistent?.handleAbort(rec),
    onTurnEnded: (rec, outcome) => {
      if (outcome.origin !== 'swarm') void threadBridge?.recordTurnEnded(rec, outcome)
      void persistent?.onTurnEnded(rec, outcome)
      void swarms?.onThreadTurnEnded(rec, outcome)
    },
    onBootThreadInterrupted: rec => host.appendFeed({
      id: `th-boot-${rec.id}-${Date.now().toString(36)}`,
      at: (options.now ?? (() => new Date()))().toISOString(),
      role: 'system', kind: 'delivery',
      text: `【中断】${rec.title}：服务重启，原工位执行已中断，已恢复待命（点击可进入现场续聊）。`,
      meta: { threadId: rec.id, threadTitle: rec.title, harness: rec.harness, status: 'interrupted' },
    }),
    ...(options.now ? { now: options.now } : {}),
  })
  persistent = new PersistentThreadController({
    stateDir, appender: host.appender, bus: host.bus, getSettings: () => host.getSettings(), providers: host.providers,
    getThread: id => threads!.get(id), listThreads: () => threads!.list({ includeArchived: true }),
    emitUpdated: rec => threads!.emitUpdated(rec), appendAndEmit: (tid, item) => threads!.appendAndEmit(tid, item),
    sendMessage: (tid, inp) => threads!.sendMessage(tid, inp), ...(options.now ? { now: options.now } : {}),
  })
  swarms = new SwarmOrchestrator({
    store: host.store, appender: host.appender, bus: host.bus, getSettings: () => host.getSettings(),
    threads, appendFeed: e => host.appendFeed(e), ...(options.now ? { now: options.now } : {}),
  })
  const races = new ThreadRaceManager({ appender: host.appender, getSettings: () => host.getSettings(), threads, persistent, ...(options.now ? { now: options.now } : {}) })

  workflows = new WorkflowRunner({
    stateDir, store: host.store, appender: host.appender, bus: host.bus, tasks: host.tasks, rulings: host.rulings,
    providers: host.providers, getSettings: () => host.getSettings(), ...(options.now ? { now: options.now } : {}),
  })

  const notifier = new NotificationDispatcher({
    store: host.store,
    vault: connectors.vault,
    ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}),
    ...(options.now ? { now: options.now } : {}),
  })
  const unsubNotifier = notifier.attachBus(host.bus)
  const mobileAuth = new MobileAuthService({ store: host.store, ...(options.now ? { now: options.now } : {}) })
  let server!: SecretaryHttpServer
  const mobileWan = new MobileWanManager({
    store: host.store, vault: connectors.vault, mobileAuth, getLocalPort: () => server.port(),
    ...(options.tunnelOptions ? { tunnelOptions: options.tunnelOptions } : {}),
  })

  server = new SecretaryHttpServer({
    host,
    listenHost: mobileAuth.isEnabled() ? '0.0.0.0' : '127.0.0.1',
    mobileAuth,
    extraRoutes: [
      createV4MobileRoutes(mobileAuth, () => server, host.appender, mobileWan),
      createMemoryRoutes(host),
      createWorkspaceExtrasRoutes(host, { activeWorkDirs: () => (threads ? threads.list({ includeArchived: true }).map(t => t.workDir) : []) }),
      createModuleRoutes(modules), createEvalRoutes(host, modules, threads), createStage4Routes(host),
      createStage6bRoutes(host, { modules }), createStage7Routes(host, modules, patrol),
      createV4PersistentRoutes(persistent), createV4RaceRoutes(races), createV4SwarmRoutes(swarms),
      createV4Routes(host, threads, attachments), createV4MobileWorkspaceRoutes(host, threads), createFocusRoutes(host, watches),
      createConnectorRoutes(connectors, { providers: host.providers, mcp, vaultItems }), createVaultRoutes({ items: vaultItems, appender: host.appender, ...(options.now ? { now: options.now } : {}) }), createBrowserCheckRoutes(host), createScreenRoutes(host),
      createGitHubRoutes(host, threads, connectors), createNotificationRoutes(notifier), createRoutingRoutes(host),
      createWorkflowRoutes(host, workflows, threads),
      createExtensibilityRoutes({ skills: skills!, mcp, getSettings: () => host.getSettings() }),
      async (req, _res, url, _readJson, sendJson) => {
        if (req.method?.toUpperCase() !== 'GET' || url.pathname !== '/api/doctor') return false
        const t = url.searchParams.get('tier')
        if (t !== null && t !== 'static' && t !== 'connect') { sendJson(400, { error: 'tier 仅支持 static 或 connect' }); return true }
        sendJson(200, await runDoctorChecks({ tier: t ?? 'static', stateDir, workspaces: host.getSettings().workspaces, providerCount: host.providers.listProviders().length, modules: modules!.list(), connectorsCount: connectors?.listPublic().length ?? 0, skillsCount: skills!.listForWorkspace(host.getSettings().workspaces[0]?.repository).length, ...(server.port() > 0 ? { daemonUrl: `http://127.0.0.1:${server.port()}` } : {}), ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}), ...(options.now ? { now: options.now } : {}) }))
        return true
      },
      createWebStaticRoute(options.webDir ? { webDir: options.webDir } : undefined),
    ],
    ...(options.onError ? { onError: options.onError } : {}),
  })

  return {
    host, threads, races, swarms, threadBridge, watches, connectors, skills, mcp, notifier, workflows, modules, oracle, patrol, mobileAuth, mobileWan, server,
    start: async (port = 0) => {
      const bound = await server.start(port, mobileAuth.isEnabled() ? '0.0.0.0' : '127.0.0.1')
      patrol.start()
      await mobileWan.resumeOnStart(bound)
      return bound
    },
    close: async () => {
      closed = true; unsubNotifier(); threadBridge?.dispose(); persistent?.close(); swarms?.close()
      await mobileWan.close(); await patrol.stop(); await workflows!.shutdown(); await threads!.close(); await server.close(); await host.close()
    },
  }
}
