/** Phase 4 后端组合装配与路由聚合：MediaBlobStore / AsyncJobRunner / MuseBridge 与清理生命周期。 */
import type { AssetPolicyStore } from '../runtime/asset-policy.ts'
import type { BudgetGate } from '../runtime/budget-gate.ts'
import type { DirectThreadManager } from '../runtime/direct-threads/index.ts'
import { AsyncJobRunner, MediaBlobStore } from '../runtime/media/index.ts'
import { MuseBridge } from '../runtime/muse/muse-bridge.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ExtraRouteHandler, SecretaryHttpServer } from './http-server.ts'
import { createMediaRoutes } from './media-routes.ts'
import type { MobileAuthService } from './mobile-auth.ts'
import type { MobileWanManager } from './mobile-wan.ts'
import { createMuseRoutes } from './muse-routes.ts'

export interface Phase4Subsystems {
  readonly mediaStore: MediaBlobStore
  readonly mediaRunner: AsyncJobRunner
  readonly museBridge: MuseBridge
  readonly close: () => void
}

export function createPhase4Subsystems(deps: {
  readonly stateDir: string
  readonly host: SecretaryHost
  readonly assetPolicies: AssetPolicyStore
  readonly budgetGate: BudgetGate
  readonly mobileAuth: MobileAuthService
  readonly mobileWan: MobileWanManager
  readonly getVaultSecrets: () => readonly string[]
  readonly fetchImpl?: typeof fetch
  readonly pollIntervalMs?: number
  readonly now?: () => Date
}): Phase4Subsystems {
  const mediaStore = new MediaBlobStore({
    stateDir: deps.stateDir,
    store: deps.host.store,
    appender: deps.host.appender,
    getVaultSecrets: deps.getVaultSecrets,
    ...(deps.now ? { now: deps.now } : {}),
  })
  mediaStore.reconcileStaleJobsOnBoot()

  const mediaRunner = new AsyncJobRunner({
    store: mediaStore,
    providers: deps.host.providers,
    appender: deps.host.appender,
    bus: deps.host.bus,
    assetPolicy: deps.assetPolicies,
    budgetGate: deps.budgetGate,
    rulings: deps.host.rulings,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.pollIntervalMs !== undefined ? { pollIntervalMs: deps.pollIntervalMs } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  })

  const museBridge = new MuseBridge({
    stateDir: deps.stateDir,
    store: deps.host.store,
    appender: deps.host.appender,
    bus: deps.host.bus,
    rulings: deps.host.rulings,
    memory: deps.host.memory,
    ftsIndex: deps.host.ftsIndex,
    getVaultSecrets: deps.getVaultSecrets,
    onMemoryUpdated: ids => {
      deps.host.epochInjector.markResidentDirty(ids)
      deps.host.planner.markResidentDirty(ids)
      deps.host.bus.emit('memory.updated', { source: 'muse', scopes: ids })
    },
    ...(deps.now ? { now: deps.now } : {}),
  })

  museBridge.attachRelayClient(deps.mobileWan.relay)
  deps.mobileAuth.setMuseRemoteChecker(() => museBridge.isRemoteAllowed())

  return {
    mediaStore,
    mediaRunner,
    museBridge,
    close: () => {
      mediaRunner.close()
      museBridge.dispose()
    },
  }
}

export function createPhase4Routes(deps: {
  readonly mediaStore: MediaBlobStore
  readonly mediaRunner: AsyncJobRunner
  readonly museBridge: MuseBridge
  readonly getThreads: () => DirectThreadManager
  readonly getHost: () => SecretaryHost
  readonly getServer: () => SecretaryHttpServer
  readonly desiredListenHost: () => '127.0.0.1' | '0.0.0.0'
}): ExtraRouteHandler[] {
  return [
    createMediaRoutes({
      store: deps.mediaStore,
      runner: deps.mediaRunner,
      getThreads: deps.getThreads,
      getTasks: () => deps.getHost().tasks,
    }),
    createMuseRoutes({
      muse: deps.museBridge,
      onToggleRemote: async () => {
        await deps.getServer().rebind(deps.desiredListenHost())
      },
    }),
  ]
}
