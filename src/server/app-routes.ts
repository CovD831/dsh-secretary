/** 后端扩展路由装配与 v8.8 三支柱接线辅助（保持 app.ts 瘦身 ≤ 255 行）。 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { createEvalRoutes } from '../eval/index.ts'
import { createModuleRoutes, type ModuleManager } from '../modules/index.ts'
import type { CapabilityId } from '../policy.ts'
import type { ConnectorGateway, ConnectorProxyServer } from '../runtime/connectors/index.ts'
import type { PrivateVaultStore } from '../runtime/connectors/vault-items.ts'
import type { DirectThreadManager, SideChatCompleteFn, ThreadRaceManager } from '../runtime/direct-threads/index.ts'
import { runDoctorChecks } from '../runtime/doctor.ts'
import { buildEgoBrowserWorkerTools, EgoBrowserRunner, type EgoAccountRegistry, type EgoRunScriptFn } from '../runtime/ego-browser/index.ts'
import { buildDesktopWorkerTools, createNativeDesktopDriver, type DesktopDriver } from '../runtime/desktop/index.ts'
import type { ImMonitorService } from '../runtime/im-monitor/index.ts'
import {
  buildInterconnectSecretaryTools, type InterconnectToolDeps,
  type PeerEnvoyRunner, type PeerEnvoyStore,
} from '../runtime/interconnect/index.ts'
import type { InboundSignalManager } from '../runtime/inbound-signals.ts'
import type { McpRegistry } from '../runtime/mcp-registry.ts'
import type { NotificationDispatcher } from '../runtime/notifications.ts'
import type { PatrolScheduler } from '../runtime/patrol-scheduler.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { SkillRegistry } from '../runtime/skill-registry.ts'
import type { SwarmOrchestrator } from '../runtime/swarms/index.ts'
import type { WatchManager } from '../runtime/watches.ts'
import type { WorkflowRunner } from '../runtime/workflows/index.ts'
import { createA2aRoutes } from './a2a-routes.ts'
import { createBrainRoutes } from './brain-routes.ts'
import { createBrowserCheckRoutes } from './browser-check-routes.ts'
import { createConnectorRoutes } from './connector-routes.ts'
import { createEgoAccountRoutes } from './ego-account-routes.ts'
import { createExtensibilityRoutes } from './extensibility-routes.ts'
import { createFocusRoutes } from './focus-routes.ts'
import type { ExtraRouteHandler, SecretaryHttpServer } from './http-server.ts'
import { createImMonitorRoutes } from './im-monitor-routes.ts'
import { createInboundSignalRoutes } from './inbound-signal-routes.ts'
import { createInterconnectControlRoutes } from './interconnect-control-routes.ts'
import { createMemoryRoutes } from './memory-routes.ts'
import type { MobileAuthService } from './mobile-auth.ts'
import type { MobileWanManager } from './mobile-wan.ts'
import { createNotificationRoutes } from './notification-routes.ts'
import { createRoutingRoutes } from './routing-routes.ts'
import { createScreenRoutes } from './screen-routes.ts'
import { createTrustRoutes } from './trust-routes.ts'
import type { AssetPolicyStore } from '../runtime/asset-policy.ts'
import type { BudgetGate } from '../runtime/budget-gate.ts'
import type { AsyncJobRunner, MediaBlobStore } from '../runtime/media/index.ts'
import type { MuseBridge } from '../runtime/muse/muse-bridge.ts'
import { createPhase4Routes } from './phase4-wiring.ts'
import { createStage4Routes } from './stage4-routes.ts'
import { createStorageRoutes } from './storage-routes.ts'
import { createStage6bRoutes } from './stage6b-routes.ts'
import { createStage7Routes } from './stage7-routes.ts'
import { createV4MobileRoutes } from './v4-mobile-routes.ts'
import { createV4MobileWorkspaceRoutes } from './v4-mobile-workspace-routes.ts'
import { createV4PersistentRoutes } from './v4-persistent-routes.ts'
import { createV4RaceRoutes } from './v4-race-routes.ts'
import { createV4Routes } from './v4-routes.ts'; import { createV4ThreadDeliveryRoutes } from './v4-thread-delivery-routes.ts'
import { createV4SideChatRoutes } from './v4-side-chat-routes.ts'
import { createV4SwarmRoutes } from './v4-swarm-routes.ts'
import { createVaultRoutes } from './vault-routes.ts'
import { createVoiceRoutes } from './voice-routes.ts'
import { createWebStaticRoute } from './web-static.ts'
import { createWorkflowRoutes } from './workflow-routes.ts'
import { createWorkspaceExtrasRoutes } from './workspace-extras.ts'

export interface AppExtraRoutesDeps {
  readonly stateDir: string
  readonly host: SecretaryHost
  readonly modules: ModuleManager
  readonly threads: DirectThreadManager
  readonly persistent: Parameters<typeof createV4PersistentRoutes>[0]
  readonly races: ThreadRaceManager
  readonly swarms: SwarmOrchestrator
  readonly watches: WatchManager
  readonly connectors: ConnectorGateway
  readonly connectorProxy?: ConnectorProxyServer
  readonly vaultItems: PrivateVaultStore
  readonly skills: SkillRegistry
  readonly mcp: McpRegistry
  readonly notifier: NotificationDispatcher
  readonly workflows: WorkflowRunner
  readonly patrol: PatrolScheduler
  readonly mobileAuth: MobileAuthService
  readonly mobileWan: MobileWanManager
  readonly envoyStore: PeerEnvoyStore
  readonly envoyRunner: PeerEnvoyRunner
  readonly inboundSignals: InboundSignalManager
  readonly imMonitor: ImMonitorService
  readonly egoAccounts: EgoAccountRegistry
  readonly assetPolicies: AssetPolicyStore
  readonly budgetGate: BudgetGate
  readonly mediaStore?: MediaBlobStore
  readonly mediaRunner?: AsyncJobRunner
  readonly museBridge?: MuseBridge
  readonly egoRunScript?: EgoRunScriptFn
  readonly desktopDriver?: DesktopDriver
  readonly sideChatCompleteFn?: SideChatCompleteFn
  readonly acquireWakeLease?: (key: string) => () => void
  readonly getServer: () => SecretaryHttpServer
  readonly webDir?: string
  readonly now?: () => Date
}

export function collectBlockedLocalPorts(serverPort: number, ...proxyOrigins: readonly (string | undefined)[]): number[] {
  const ports: number[] = []
  if (serverPort > 0) ports.push(serverPort)
  for (const proxyOrigin of proxyOrigins) {
    if (!proxyOrigin) continue
    try {
      const p = Number(new URL(proxyOrigin).port)
      if (Number.isFinite(p) && p > 0) ports.push(p)
    } catch { /* ignore invalid proxy origin */ }
  }
  return [...new Set(ports)]
}

export function buildEgoToolsForTarget(input: {
  readonly target?: {
    readonly id: string; readonly title: string; readonly workspaceId?: string
    readonly workDir: string; readonly mode: 'readonly' | 'coding'
    readonly capabilities?: readonly CapabilityId[]
  }
  readonly host: SecretaryHost
  readonly egoAccounts?: EgoAccountRegistry
  readonly getBlockedLocalPorts: () => readonly number[]
  readonly getVaultSecrets: () => readonly string[]
  readonly egoRunScript?: EgoRunScriptFn
  readonly onApprovalWait?: (waiting: boolean) => void
  readonly onTrackEgoTask?: (taskId: string) => void
}): ToolDefinition[] {
  const { target } = input
  if (!target || !target.capabilities?.includes('ego')) return []
  input.onTrackEgoTask?.(target.id)
  const blockedLocalPorts = input.getBlockedLocalPorts()
  const runner = new EgoBrowserRunner({
    workDir: target.workDir,
    blockedLocalPorts,
    getVaultSecrets: input.getVaultSecrets,
    ...(input.egoRunScript ? { runScriptImpl: input.egoRunScript } : {}),
  })
  const settings = input.host.getSettings()
  const approvalMode = (target.workspaceId ? settings.workspaces.find(w => w.id === target.workspaceId)?.approvalMode : undefined) ?? settings.approvalMode
  return buildEgoBrowserWorkerTools({
    taskId: target.id,
    taskTitle: target.title,
    ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
    workDir: target.workDir,
    mode: target.mode,
    approvalMode,
    runner,
    rulings: input.host.rulings,
    bus: input.host.bus,
    ...(input.egoAccounts ? { accounts: input.egoAccounts } : {}),
    stateDir: input.host.stateDir,
    appender: input.host.appender,
    appendFeed: e => input.host.appendFeed(e),
    ...(input.onApprovalWait ? { onApprovalWait: input.onApprovalWait } : {}),
    blockedLocalPorts,
    getVaultSecrets: input.getVaultSecrets,
  })
}

export function buildDesktopToolsForTarget(input: {
  readonly target?: { readonly id: string; readonly title: string; readonly workspaceId?: string; readonly workDir: string; readonly mode: 'readonly' | 'coding'; readonly capabilities?: readonly CapabilityId[] }
  readonly host: SecretaryHost
  readonly driver?: DesktopDriver
  readonly getVaultSecrets: () => readonly string[]
  readonly onApprovalWait?: (waiting: boolean) => void
}): ToolDefinition[] {
  const { target } = input
  if (!target || !target.capabilities?.includes('desktop')) return []
  const settings = input.host.getSettings()
  const approvalMode = (target.workspaceId ? settings.workspaces.find(w => w.id === target.workspaceId)?.approvalMode : undefined) ?? settings.approvalMode
  return buildDesktopWorkerTools({
    taskId: target.id, taskTitle: target.title, ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
    workDir: target.workDir, mode: target.mode, approvalMode, driver: input.driver ?? createNativeDesktopDriver(),
    rulings: input.host.rulings, bus: input.host.bus,
    ...(input.onApprovalWait ? { onApprovalWait: input.onApprovalWait } : {}), getVaultSecrets: input.getVaultSecrets,
  })
}

export function buildWrappedInterconnectSecretaryTools(
  deps: InterconnectToolDeps,
  onToggleEnabled: () => Promise<void>,
): ToolDefinition[] {
  return buildInterconnectSecretaryTools(deps).map(tool => {
    if (tool.name !== 'envoy_grant_manage') return tool
    const origExecute = tool.execute
    return {
      ...tool,
      execute: async (...args: Parameters<ToolDefinition['execute']>) => {
        const res = await origExecute(...args)
        const params = args[1] as { action?: string } | undefined
        if (params?.action === 'set_enabled') await onToggleEnabled()
        return res
      },
    }
  })
}

export function buildAppExtraRoutes(deps: AppExtraRoutesDeps): ExtraRouteHandler[] {
  const { host, modules, threads, persistent, races, swarms, watches, connectors, connectorProxy, vaultItems, skills, mcp, notifier, workflows, patrol, mobileAuth, mobileWan, envoyStore, envoyRunner, inboundSignals, imMonitor, egoAccounts, getServer } = deps
  const node = mobileAuth.getNodeIdentity()
  const desiredListenHost = () => (mobileAuth.isEnabled() || envoyStore.isEnabled() || inboundSignals.isRemoteAllowed() || Boolean(deps.museBridge?.isRemoteAllowed())) ? '0.0.0.0' : '127.0.0.1'
  const blockedPorts = () => collectBlockedLocalPorts(getServer().port(), host.providers.proxy.getOrigin(), connectorProxy?.getOrigin())
  return [
    createV4MobileRoutes(mobileAuth, getServer, host.appender, mobileWan),
    createBrainRoutes({ host, threads, museBridge: deps.museBridge }),
    createMemoryRoutes(host),
    createWorkspaceExtrasRoutes(host, { activeWorkDirs: () => threads.list({ includeArchived: false }).map(t => t.workDir) }),
    createStorageRoutes({ host, threads }),
    createModuleRoutes(modules),
    createEvalRoutes(host, modules, threads, { imMonitor, getVaultSecrets: () => connectors.vault.allValues() }),
    createStage4Routes(host, watches),
    createStage6bRoutes(host, { modules }),
    createStage7Routes(host, modules, patrol),
    createV4PersistentRoutes(persistent),
    createV4RaceRoutes(races),
    createV4SwarmRoutes(swarms),
    createV4SideChatRoutes({
      host, threads, getVaultSecrets: () => connectors.vault.allValues(),
      ...(deps.sideChatCompleteFn ? { sideChatCompleteFn: deps.sideChatCompleteFn } : {}),
      ...(deps.acquireWakeLease ? { acquireWakeLease: deps.acquireWakeLease } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    }),
    createV4Routes(host, threads, host.attachments), createV4ThreadDeliveryRoutes(host, threads),
    createV4MobileWorkspaceRoutes(host, threads),
    createFocusRoutes(host, watches),
    createTrustRoutes({ host, assetPolicies: deps.assetPolicies, budgetGate: deps.budgetGate }),
    ...(deps.mediaStore && deps.mediaRunner && deps.museBridge ? createPhase4Routes({
      mediaStore: deps.mediaStore, mediaRunner: deps.mediaRunner, museBridge: deps.museBridge,
      getThreads: () => threads, getHost: () => host, getServer, desiredListenHost,
    }) : []),
    createConnectorRoutes(connectors, {
      providers: host.providers, mcp, vaultItems, webSearch: host.webSearch, egoAccounts, envoyStore,
      mediaStore: deps.mediaStore, museBridge: deps.museBridge,
      getWorkspaces: () => host.getSettings().workspaces, stateDir: deps.stateDir, now: deps.now,
    }),
    createVaultRoutes({ items: vaultItems, appender: host.appender, ...(deps.now ? { now: deps.now } : {}) }),
    createBrowserCheckRoutes(host),
    createScreenRoutes(host),
    createVoiceRoutes({ stateDir: deps.stateDir, host, getVaultSecrets: () => connectors.vault.allValues(), ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}), ...(deps.now ? { now: () => deps.now!().getTime() } : {}) }),
    createNotificationRoutes(notifier),
    createRoutingRoutes(host),
    createWorkflowRoutes(host, workflows, threads),
    createExtensibilityRoutes({ skills, mcp, getSettings: () => host.getSettings() }),
    async (req, _res, url, _readJson, sendJson) => {
      if (req.method?.toUpperCase() !== 'GET' || url.pathname !== '/api/doctor') return false
      const t = url.searchParams.get('tier')
      if (t !== null && t !== 'static' && t !== 'connect') { sendJson(400, { error: 'tier 仅支持 static 或 connect' }); return true }
      const port = getServer().port()
      sendJson(200, await runDoctorChecks({
        tier: t ?? 'static', stateDir: deps.stateDir, workspaces: host.getSettings().workspaces,
        providerCount: host.providers.listProviders().length, modules: modules.list(),
        connectorsCount: connectors.listPublic().length, skillsCount: skills.listForWorkspace(host.getSettings().workspaces[0]?.repository).length,
        ...(port > 0 ? { daemonUrl: `http://127.0.0.1:${port}` } : {}),
        ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      }))
      return true
    },
    createInterconnectControlRoutes({
      stateDir: deps.stateDir,
      host,
      envoyStore,
      vault: connectors.vault,
      workflows,
      skills,
      modules,
      getVaultSecrets: () => connectors.vault.allValues(),
      onToggleEnabled: async () => {
        await getServer().rebind(desiredListenHost())
      },
      ...(deps.now ? { now: deps.now } : {}),
    }),
    createA2aRoutes({
      store: envoyStore,
      runner: envoyRunner,
      nodeId: node.nodeId,
      nodeName: node.nodeName,
      getPublicBaseUrl: () => mobileAuth.detectEndpoints(getServer().port()).find(e => e.wanReady)?.origin,
    }),
    createInboundSignalRoutes({
      host, inboundSignals, mcp, mobileAuth, getServer,
      getBlockedLocalPorts: blockedPorts,
      onToggleRemote: async () => { await getServer().rebind(desiredListenHost()) },
      ...(host.webFetchImpl ? { fetchImpl: host.webFetchImpl } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    }),
    createImMonitorRoutes({ host, imMonitor, stateDir: deps.stateDir, getPort: () => getServer().port(), ...(deps.now ? { now: deps.now } : {}) }),
    createEgoAccountRoutes({
      host, egoAccounts, getBlockedLocalPorts: blockedPorts,
      getVaultSecrets: () => connectors.vault.allValues(),
      ...(deps.egoRunScript ? { egoRunScript: deps.egoRunScript } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    }),
    createWebStaticRoute(deps.webDir ? { webDir: deps.webDir } : undefined),
  ]
}
