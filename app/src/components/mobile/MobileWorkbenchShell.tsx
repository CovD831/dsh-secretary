import { Bell, Laptop, MessageSquare, Plus, Users } from 'lucide-react'
import type { ConnState } from '../../lib/sse'
import type {
  ApprovalGrant, ApprovalGrantScope, ConnectorPromptMeta, FeedEntry, FleetDeviceEntry, HarnessProbe, MobileNodeIdentityView,
  ProviderSummary, PublicConnectorView, RelayNodeSummaryView, RulingItem, SwarmPostView, SwarmSummaryView,
  TaskRecord, ThreadRecord, ThreadTimelineItem, WatchItem, WorkItemRecord, WorkflowRecipe, WorkflowRunRecord, WorkspaceDef,
} from '../../types'
import { SwarmBoardPanel } from '../dock/SwarmBoardPanel'
import type { GovTabId } from '../governance/GovernanceModal'
import { MobileAgentsHome } from './MobileAgentsHome'
import { MobileFocusScreen } from './MobileFocusScreen'
import { MobileHostsScreen } from './MobileHostsScreen'
import { MobileSessionScreen } from './MobileSessionScreen'

export type MobileL1Tab = 'agents' | 'focus' | 'swarms' | 'hosts'

interface MobileWorkbenchShellProps {
  readonly l1Tab: MobileL1Tab
  readonly sessionOpen: boolean
  readonly conn: ConnState
  readonly theme: 'light' | 'dark'
  readonly toast: string
  readonly fleetLabel: string
  readonly isLoopback: boolean
  readonly activeFleetKey: string
  readonly currentNode?: MobileNodeIdentityView
  readonly fleetEntries: readonly FleetDeviceEntry[]
  readonly relayNodes: readonly RelayNodeSummaryView[]
  readonly activeThread?: ThreadRecord
  readonly threads: readonly ThreadRecord[]
  readonly timeline: readonly ThreadTimelineItem[]
  readonly hasMore: boolean
  readonly feed: readonly FeedEntry[]
  readonly secBusy: boolean
  readonly secStream: string
  readonly secTools: ReadonlyArray<{ toolName: string; phase: string }>
  readonly tasks: readonly TaskRecord[]
  readonly rulings: readonly RulingItem[]
  readonly grants: readonly ApprovalGrant[]
  readonly watches: readonly WatchItem[]
  readonly workItems: readonly WorkItemRecord[]
  readonly workflowRuns: readonly WorkflowRunRecord[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly swarms: readonly SwarmSummaryView[]
  readonly recentSwarmPosts: readonly SwarmPostView[]
  readonly selectedSwarmId: string | null
  readonly selectedTaskId: string | null
  readonly harnesses: readonly HarnessProbe[]
  readonly providers: readonly ProviderSummary[]
  readonly connectors: readonly PublicConnectorView[]
  readonly focusBadgeCount: number
  readonly activeSwarmsCount: number
  readonly draftValue: string
  readonly onSelectL1Tab: (tab: MobileL1Tab) => void
  readonly onOpenSession: (id: string) => void
  readonly onCloseSession: () => void
  readonly onDraftChange: (v: string) => void
  readonly onLoadMore: () => void
  readonly onSend: (payload: { text: string; delivery: 'auto' | 'steer' | 'queue' | 'interrupt'; files: string[]; attachmentIds: string[] }) => Promise<void>
  readonly onAbort: () => Promise<void>
  readonly onSlashAction: (cmd: string, arg: string) => Promise<boolean>
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope) => Promise<void>
  readonly onRevokeGrant: (id: string) => Promise<void>
  readonly onSelectTask: (id: string | null) => void
  readonly onSelectSwarm: (id: string) => void
  readonly onSwarmUpdated: (swarm: SwarmSummaryView) => void
  readonly onThreadUpdated: (th?: ThreadRecord) => void
  readonly onTaskUpdated: () => void
  readonly onFocusRefresh: () => void
  readonly onWorkflowRefresh: () => void
  readonly onPrecipitateDraft: (draft: WorkflowRecipe) => void
  readonly onConnectPrompt: (meta: ConnectorPromptMeta) => void
  readonly onOpenFleet: () => void
  readonly onSelectFleetKey: (key: string) => void
  readonly onSelectRelayNode: (nodeId: string) => void
  readonly onRemoveFleetKey: (key: string) => void
  readonly onAddFleetEntry: (entry: FleetDeviceEntry) => void
  readonly onOpenNew: (wsId?: string) => void
  readonly onOpenRace: () => void
  readonly onOpenSwarm: () => void
  readonly onOpenImport: () => void
  readonly onOpenCmdK: () => void
  readonly onOpenMobilePair: () => void
  readonly onOpenGov: (tab: GovTabId) => void
  readonly onToggleTheme: () => void
  readonly onLogout: () => void
  readonly onArchiveThread: (id: string) => void
  readonly onRenameThread: (id: string, title: string) => void
  readonly onDeleteThread: (id: string) => void
  readonly onToast: (msg: string) => void
}

export function MobileWorkbenchShell(props: MobileWorkbenchShellProps) {
  const tabs: Array<{ readonly id: MobileL1Tab; readonly label: string; readonly icon: typeof MessageSquare; readonly badge?: number; readonly tone?: 'rust' | 'brass' }> = [
    { id: 'agents', label: '会话', icon: MessageSquare },
    { id: 'focus', label: '待办', icon: Bell, badge: props.focusBadgeCount, tone: 'rust' },
    { id: 'swarms', label: '蜂群', icon: Users, badge: props.activeSwarmsCount, tone: 'brass' },
    { id: 'hosts', label: '主机', icon: Laptop },
  ]

  return (
    <div className={`mob-shell${props.sessionOpen ? ' is-session' : ''}`}>
      {props.toast && <div className="mob-toast" role="status">{props.toast}</div>}

      {props.sessionOpen ? (
        <MobileSessionScreen
          activeThread={props.activeThread} timeline={props.timeline} feed={props.feed} tasks={props.tasks}
          connectors={props.connectors} harnesses={props.harnesses} providers={props.providers} workflows={props.workflows}
          pendingRulings={props.rulings} attentionCount={props.focusBadgeCount}
          secBusy={props.secBusy} secStream={props.secStream} secTools={props.secTools} hasMore={props.hasMore}
          defaultWorkspaceId={props.workspaces[0]?.id} draftValue={props.draftValue}
          onDraftChange={props.onDraftChange} onBack={props.onCloseSession} onLoadMore={props.onLoadMore}
          onOpenTask={id => { props.onSelectTask(id ?? null); props.onSelectL1Tab('focus'); props.onCloseSession() }}
          onOpenThread={props.onOpenSession}
          onOpenFocus={() => { props.onSelectL1Tab('focus'); props.onCloseSession() }}
          onConnectPrompt={props.onConnectPrompt} onSend={props.onSend} onAbort={props.onAbort}
          onSlashAction={props.onSlashAction} onResolveRuling={props.onResolveRuling}
          onThreadUpdated={props.onThreadUpdated} onOpenRace={props.onOpenRace}
          onArchiveThread={props.onArchiveThread} onToast={props.onToast}
        />
      ) : (
        <>
          <div className="mob-l1-body">
            {props.l1Tab === 'agents' && (
              <MobileAgentsHome
                conn={props.conn} fleetLabel={props.fleetLabel} isLoopback={props.isLoopback}
                activeFleetKey={props.activeFleetKey} fleetEntries={props.fleetEntries} relayNodes={props.relayNodes}
                threads={props.threads} workspaces={props.workspaces} rulingsCount={props.rulings.length}
                secretaryBusy={props.secBusy} latestFeed={props.feed[props.feed.length - 1]}
                onOpenSession={props.onOpenSession} onGoFocus={() => props.onSelectL1Tab('focus')}
                onSelectFleetKey={props.onSelectFleetKey} onOpenFleet={props.onOpenFleet}
                onOpenNew={props.onOpenNew} onOpenRace={props.onOpenRace} onOpenSwarm={props.onOpenSwarm}
                onOpenImport={props.onOpenImport} onOpenCmdK={props.onOpenCmdK}
                onArchiveThread={props.onArchiveThread} onRenameThread={props.onRenameThread} onDeleteThread={props.onDeleteThread}
              />
            )}

            {props.l1Tab === 'focus' && (
              <MobileFocusScreen
                rulings={props.rulings} grants={props.grants} watches={props.watches}
                threads={props.threads} tasks={props.tasks} workItems={props.workItems}
                workflowRuns={props.workflowRuns} workspaces={props.workspaces} selectedTaskId={props.selectedTaskId}
                onSelectTask={props.onSelectTask} onResolveRuling={props.onResolveRuling} onRevokeGrant={props.onRevokeGrant}
                onOpenThread={props.onOpenSession} onTaskUpdated={props.onTaskUpdated}
                onFocusRefresh={props.onFocusRefresh} onWorkflowRefresh={props.onWorkflowRefresh}
                onPrecipitateDraft={props.onPrecipitateDraft} onToast={props.onToast}
              />
            )}

            {props.l1Tab === 'swarms' && (
              <div className="mob-screen">
                <header className="mob-head">
                  <div className="mob-head-left"><h1 className="mob-head-title">蜂群协作</h1></div>
                  <div className="mob-head-actions">
                    <button type="button" className="btn btn-primary btn-sm mob-new-btn" onClick={props.onOpenSwarm}>
                      <Plus size={14} /> 建蜂群
                    </button>
                  </div>
                </header>
                <div className="mob-scroll mob-swarm-wrap">
                  <SwarmBoardPanel
                    swarms={props.swarms} recentPosts={props.recentSwarmPosts} selectedSwarmId={props.selectedSwarmId}
                    harnesses={props.harnesses} providers={props.providers} isMobileView={true}
                    onSelectSwarm={props.onSelectSwarm} onSwarmUpdated={props.onSwarmUpdated}
                    onOpenThread={props.onOpenSession} onOpenNewSwarm={props.onOpenSwarm} onToast={props.onToast}
                  />
                </div>
              </div>
            )}

            {props.l1Tab === 'hosts' && (
              <MobileHostsScreen
                theme={props.theme} isLoopback={props.isLoopback} activeKey={props.activeFleetKey}
                currentNode={props.currentNode} entries={props.fleetEntries} relayNodes={props.relayNodes}
                providers={props.providers} harnesses={props.harnesses}
                onSelectKey={props.onSelectFleetKey} onSelectRelayNode={props.onSelectRelayNode}
                onRemoveKey={props.onRemoveFleetKey} onAddEntry={props.onAddFleetEntry}
                onOpenMobilePair={props.onOpenMobilePair} onOpenGov={props.onOpenGov}
                onToggleTheme={props.onToggleTheme} onLogout={props.onLogout} onToast={props.onToast}
              />
            )}
          </div>

          <nav className="mob-tabbar" aria-label="移动端主导航">
            {tabs.map(tab => {
              const Icon = tab.icon
              const active = props.l1Tab === tab.id
              const count = tab.badge ?? 0
              return (
                <button
                  key={tab.id} type="button" className={`mob-tab-btn${active ? ' is-active' : ''}`}
                  aria-current={active ? 'page' : undefined} onClick={() => props.onSelectL1Tab(tab.id)}
                >
                  <span className="mobile-tab-icon-wrap">
                    <Icon size={19} />
                    {count > 0 && (
                      <span className={`mobile-tab-badge tabular${tab.tone === 'brass' ? ' is-brass' : ''}`}>
                        {count > 99 ? '99+' : count}
                      </span>
                    )}
                  </span>
                  <span className="mob-tab-label">{tab.label}</span>
                </button>
              )
            })}
          </nav>
        </>
      )}
    </div>
  )
}
