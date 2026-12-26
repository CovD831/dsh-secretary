/** 公网穿透（Cloudflared Tunnel）与多设备中继（RelayNodeClient）统一协调器。 */
import type { spawn } from 'node:child_process'
import type { ConnectorVault } from '../runtime/connectors/vault.ts'
import type { StateStore } from '../storage/state-store.ts'
import { CloudflaredTunnelManager, type MobileTunnelStatusView, type TunnelConfigureInput } from './cloudflared-tunnel.ts'
import type { MobileAuthService } from './mobile-auth.ts'
import { RelayNodeClient, type MobileRelayStatusView, type RelayConfigureInput } from './relay-client.ts'

export interface MobileWanTunnelOptions {
  readonly binaryPath?: string
  readonly spawnImpl?: typeof spawn
  readonly namedWarmupMs?: number
  readonly quickRetryDelayMs?: number
  readonly quickTimeoutMs?: number
}

export class MobileWanManager {
  readonly tunnel: CloudflaredTunnelManager
  readonly relay: RelayNodeClient
  private readonly mobileAuth: MobileAuthService

  constructor(opts: {
    readonly store: StateStore
    readonly vault: ConnectorVault
    readonly mobileAuth: MobileAuthService
    readonly getLocalPort: () => number
    readonly tunnelOptions?: MobileWanTunnelOptions
  }) {
    this.mobileAuth = opts.mobileAuth
    this.tunnel = new CloudflaredTunnelManager({
      store: opts.store,
      vault: opts.vault,
      ...(opts.tunnelOptions ?? {}),
    })
    this.relay = new RelayNodeClient({
      store: opts.store,
      vault: opts.vault,
      getNode: () => this.mobileAuth.getNodeIdentity(),
      getLocalPort: opts.getLocalPort,
    })
    this.mobileAuth.setWanContext(() => ({
      tunnel: this.tunnel.getStatus(),
      relay: this.relay.getStatus(),
      getRelayE2eKey: () => this.relay.ensureE2eKey(),
    }))
  }

  async configureTunnel(
    port: number,
    input: TunnelConfigureInput & { readonly autoPair?: boolean },
  ): Promise<MobileTunnelStatusView> {
    const status = await this.tunnel.configure({ ...input, localPort: port })
    if (input.mode !== 'off') this.mobileAuth.setEnabled(true)
    if (input.autoPair === true && status.state === 'running' && status.publicOrigin) {
      this.mobileAuth.startPairing(port, status.publicOrigin)
    }
    return status
  }

  async configureRelay(
    port: number,
    input: RelayConfigureInput & { readonly nodeName?: string; readonly autoPair?: boolean },
  ): Promise<MobileRelayStatusView> {
    if (input.nodeName?.trim()) this.mobileAuth.setNodeName(input.nodeName)
    const status = await this.relay.configure(input)
    if (input.enabled) this.mobileAuth.setEnabled(true)
    if (input.autoPair === true && status.state === 'connected' && status.publicOrigin) {
      const node = this.mobileAuth.getNodeIdentity()
      this.mobileAuth.startPairing(port, `${status.publicOrigin}/d/${node.nodeId}`)
    }
    return status
  }

  async resumeOnStart(localPort: number): Promise<void> {
    await this.tunnel.resumeIfConfigured(localPort)
    this.relay.resumeIfConfigured()
  }

  async close(): Promise<void> {
    await Promise.all([this.tunnel.close(), this.relay.close()])
  }
}
