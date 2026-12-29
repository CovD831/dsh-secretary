/** 运营子系统与防休眠租约组合辅助（保持 app.ts 与 app-routes.ts 瘦身）。 */
import type { spawn } from 'node:child_process'
import type { DirectThreadManager } from '../runtime/direct-threads/index.ts'
import { cleanupEgoTaskSpaces, EgoAccountRegistry, EgoBrowserRunner, type EgoRunScriptFn } from '../runtime/ego-browser/index.ts'
import { HostWakeLockManager } from '../runtime/host-wakelock.ts'
import { ImMonitorService } from '../runtime/im-monitor/index.ts'
import type { InboundSignalManager } from '../runtime/inbound-signals.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import type { ConnectorVault } from '../runtime/connectors/vault.ts'

export function createHostWakeLockSubsystem(input: {
  readonly host: SecretaryHost
  readonly getThreads: () => DirectThreadManager | undefined
  readonly enableWakeLock?: boolean
  readonly wakeLockSpawn?: typeof spawn
}): { readonly wakeLock: HostWakeLockManager; readonly unsub: () => void } {
  const wakeLock = new HostWakeLockManager({
    enabled: input.enableWakeLock ?? !process.env['VITEST'],
    ...(input.wakeLockSpawn ? { spawnImpl: input.wakeLockSpawn } : {}),
    isHostBusy: () => input.host.isChatInFlight()
      || input.host.tasks.list().some(t => t.status === 'running' || t.status === 'waiting_approval')
      || Boolean(input.getThreads()?.list({ includeArchived: false }).some(t => t.status === 'running' || t.status === 'waiting_approval')),
  })
  return { wakeLock, unsub: wakeLock.attachBus(input.host.bus) }
}

export function attachEgoTaskCleanup(input: {
  readonly stateDir: string
  readonly host: SecretaryHost
  readonly egoAccounts: EgoAccountRegistry
  readonly egoTaskIds: Set<string>
  readonly egoRunScript?: EgoRunScriptFn
}): () => void {
  return input.host.bus.subscribe(ev => {
    if (ev.type !== 'task.completed' && ev.type !== 'task.failed' && ev.type !== 'task.cancelled' && ev.type !== 'thread.deleted') return
    const rec = ev.data as { id?: string; workDir?: string; capabilities?: readonly string[] } | undefined
    if (!rec?.id) return
    input.egoAccounts.releaseHolder(rec.id)
    if (!(input.egoTaskIds.delete(rec.id) || Boolean(rec.capabilities?.includes('ego')))) return
    const cleanupRunner = new EgoBrowserRunner({ workDir: rec.workDir ?? input.stateDir, ...(input.egoRunScript ? { runScriptImpl: input.egoRunScript } : {}) })
    void cleanupEgoTaskSpaces(cleanupRunner, rec.id).catch(() => undefined)
  })
}

export function createOpsSubsystems(input: {
  readonly stateDir: string
  readonly host: SecretaryHost
  readonly vault: ConnectorVault
  readonly inboundSignals: InboundSignalManager
  readonly getVaultSecrets: () => readonly string[]
  readonly now?: () => Date
}): { readonly imMonitor: ImMonitorService; readonly egoAccounts: EgoAccountRegistry } {
  const { host, stateDir, vault, inboundSignals, getVaultSecrets, now } = input
  const imMonitor = new ImMonitorService({
    stateDir, store: host.store, vault, inboundSignals, bus: host.bus, getVaultSecrets,
    completeFn: host.providers.createTextCompletionFn(() => host.getSettings(), 'fastWorker'),
    ...(now ? { now } : {}),
  })
  const egoAccounts = new EgoAccountRegistry(host.store, now)
  return { imMonitor, egoAccounts }
}
