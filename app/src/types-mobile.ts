/** 移动端、公网隧道、多设备中继（Relay Hub）与 Fleet 切换器共享 DTO 契约。 */

export interface MobileNodeIdentityView {
  readonly nodeId: string
  readonly nodeName: string
  readonly hostname: string
  readonly platform: string
}

export interface MobileTunnelStatusView {
  readonly binaryAvailable: boolean
  readonly binaryPath?: string
  readonly mode: 'off' | 'quick' | 'named'
  readonly state: 'stopped' | 'starting' | 'running' | 'error'
  readonly publicOrigin?: string
  readonly namedPublicOrigin?: string
  readonly hasNamedToken: boolean
  readonly error?: string
  readonly startedAt?: string
}

export interface MobileRelayStatusView {
  readonly enabled: boolean
  readonly state: 'disconnected' | 'connecting' | 'connected' | 'error'
  readonly relayUrl?: string
  readonly publicOrigin?: string
  readonly hasRelayKey: boolean
  readonly e2eEnabled?: boolean
  readonly e2eOnly?: boolean
  readonly connectedAt?: string
  readonly error?: string
}

export interface MobileReachableEndpoint {
  readonly kind: 'tunnel' | 'relay' | 'tailscale' | 'lan'
  readonly ip: string
  readonly iface: string
  readonly origin: string
  readonly recommended: boolean
  readonly wanReady?: boolean
  readonly nodeId?: string
}

export interface MobileDeviceView {
  readonly id: string
  readonly name: string
  readonly lastIp: string
  readonly userAgent: string
  readonly pairedAt: string
  readonly lastSeenAt: string
}

export interface ActivePairingView {
  readonly expiresAt: string
  readonly pin: string
  readonly pairUrl: string
  readonly qrSvgDataUrl: string
}

export interface MobileStatusView {
  readonly enabled: boolean
  readonly bindHost: '127.0.0.1' | '0.0.0.0'
  readonly port: number
  readonly node?: MobileNodeIdentityView
  readonly tunnel?: MobileTunnelStatusView
  readonly relay?: MobileRelayStatusView
  readonly endpoints: readonly MobileReachableEndpoint[]
  readonly devices: readonly MobileDeviceView[]
  readonly activePairing: ActivePairingView | null
}

export interface MobileAuthCheckView {
  readonly ok: true
  readonly isLoopback: boolean
  readonly mobileEnabled: boolean
  readonly authenticated: boolean
  readonly deviceId?: string
  readonly deviceName?: string
  readonly node?: MobileNodeIdentityView
}

export interface MobilePairClaimResult {
  readonly ok: boolean
  readonly device: MobileDeviceView
  readonly sessionToken?: string
  readonly node?: MobileNodeIdentityView
}

export interface RelayNodeSummaryView {
  readonly nodeId: string
  readonly nodeName: string
  readonly platform: string
  readonly online: boolean
  readonly connectedAt?: string
  readonly lastSeenAt?: string
}

export interface FleetDeviceEntry {
  readonly key: string
  readonly nodeId: string
  readonly nodeName: string
  readonly platform?: string
  readonly baseUrl: string
  readonly sessionToken?: string
  readonly e2eKey?: string
  readonly deviceId?: string
  readonly via: 'local' | 'tunnel' | 'relay' | 'lan'
  readonly lastSeenAt: string
}

export interface WorkspaceTreeEntry {
  readonly name: string
  readonly path: string
  readonly kind: 'dir' | 'file'
  readonly size: number
  readonly mtimeMs: number
}

export interface WorkspaceFileReadResult {
  readonly path: string
  readonly name: string
  readonly size: number
  readonly kind: 'text' | 'image' | 'video' | 'audio' | 'binary'
  readonly mimeType: string
  readonly content?: string
  readonly truncated?: boolean
}

export interface WorkspaceGitStatusFile {
  readonly path: string
  readonly indexStatus: string
  readonly worktreeStatus: string
  readonly staged: boolean
}

export interface WorkspaceGitStatus {
  readonly isGit: boolean
  readonly branch: string | null
  readonly ahead: number
  readonly behind: number
  readonly files: readonly WorkspaceGitStatusFile[]
}

export interface QuickCommandItem {
  readonly id: string
  readonly label: string
  readonly kind: 'prompt' | 'command'
  readonly body: string
  readonly workspaceId?: string
  readonly autoSend?: boolean
}

export interface TailscalePeerView {
  readonly id: string
  readonly hostName: string
  readonly dnsName?: string
  readonly ips: readonly string[]
  readonly os?: string
  readonly online: boolean
  readonly exitNodeOption?: boolean
  readonly exitNode?: boolean
  readonly active?: boolean
}

export interface TailscaleSelfView {
  readonly hostName: string
  readonly dnsName?: string
  readonly ips: readonly string[]
  readonly os?: string
}

export interface TailscaleStatusView {
  readonly cliAvailable: boolean
  readonly cliPath?: string
  readonly state: 'not_installed' | 'stopped' | 'needs_login' | 'running' | 'error'
  readonly backendState?: string
  readonly tailnetName?: string
  readonly self?: TailscaleSelfView
  readonly peers: readonly TailscalePeerView[]
  readonly error?: string
  readonly checkedAt: string
}
