/** Composer 多设备 / 工作区上下文、上传允许列表与统一发送契约。 */
import type { DiscoveredSkillView, PublicMcpServerView } from '../../lib/api-ext'
import type { ConnState } from '../../lib/sse'
import type { AppSettings, ApprovalGrant, FleetDeviceEntry, RelayNodeSummaryView, WorkspaceDef } from '../../types'
import type { GovTabId } from '../governance/GovernanceModal'

export interface DirectoryProbeResult {
  readonly path: string
  readonly exists: boolean
  readonly isDirectory: boolean
  readonly suggestedId: string
  readonly isGitRepo: boolean
  readonly hasCommits: boolean
  readonly currentBranch?: string
  readonly suggestedEditMode: 'worktree' | 'in-place'
  readonly error?: string
}

export interface PickDirectoryResponse {
  readonly supported: boolean
  readonly cancelled: boolean
  readonly busy?: boolean
  readonly reason?: string
  readonly probe?: DirectoryProbeResult
}

export type SecretaryBrainMode = 'fast' | 'plan'

export interface ComposerSendPayload {
  readonly text: string
  readonly delivery: 'auto' | 'steer' | 'queue' | 'interrupt'
  readonly files: string[]
  readonly attachmentIds: string[]
  readonly workspaceId?: string
  readonly secretaryMode?: SecretaryBrainMode
}

export interface ComposerContextProps {
  readonly fleetLabel: string
  readonly activeFleetKey: string
  readonly isLoopback: boolean
  readonly conn: ConnState
  readonly fleetEntries: readonly FleetDeviceEntry[]
  readonly relayNodes: readonly RelayNodeSummaryView[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly selectedWorkspaceId?: string
  readonly onSelectWorkspace: (id: string | undefined) => void
  readonly onSelectFleetKey: (key: string) => void
  readonly onSelectRelayNode: (nodeId: string) => void
  readonly onOpenFleet: () => void
  readonly onOpenMobilePair?: () => void
  readonly onAddWorkspaceFolder: (input: {
    readonly path: string
    readonly id?: string
    readonly baseBranch?: string
    readonly editMode?: 'worktree' | 'in-place' | 'auto'
  }) => Promise<{ readonly workspace: WorkspaceDef; readonly existed: boolean }>
  readonly onToast: (msg: string) => void
}

export interface ComposerCapabilitiesProps {
  readonly skills: readonly DiscoveredSkillView[]
  readonly mcpServers: readonly PublicMcpServerView[]
  readonly grants: readonly ApprovalGrant[]
  readonly onRevokeGrant: (id: string) => Promise<void>
  readonly onSettingsChange: (next: AppSettings) => void
  readonly onOpenGov: (tab: GovTabId) => void
  readonly onRefreshCapabilities: () => void
}

export const ACCEPTED_UPLOAD_EXT_RE = /\.(txt|md|markdown|json|csv|tsv|yaml|yml|xml|log|ts|tsx|js|jsx|py|sh|sql|css|html|toml|ini)$/i

export const COMPOSER_FILE_ACCEPT =
  'image/png,image/jpeg,image/webp,image/gif,.txt,.md,.markdown,.json,.csv,.tsv,.yaml,.yml,.xml,.log,.ts,.tsx,.js,.jsx,.py,.sh,.sql,.css,.html,.toml,.ini'

export function isSupportedUploadFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase()
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp' || mime === 'image/gif') return true
  if (mime === 'image/svg+xml' || /\.svg$/i.test(file.name)) return false
  return ACCEPTED_UPLOAD_EXT_RE.test(file.name) || mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml'
}
