import { Bell, Laptop, MessageSquare, Plus } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useVisualViewportLock } from '../../hooks/useVisualViewportLock'
import type { LivePulseItem } from '../../hooks/useLiveActivityPulse'
import { canShowSwarmSurface } from '../../lib/calm-surface'
import type { ConnState } from '../../lib/sse'
import type {
  ApprovalGrant, ApprovalGrantScope, ConnectorPromptMeta, EvalProposalItem, FeedEntry, FleetDeviceEntry, HarnessProbe,
  MemoryAttentionView, MobileNodeIdentityView, ProviderSummary, PublicConnectorView, RelayNodeSummaryView, RulingItem,
  SwarmPostView, SwarmSummaryView, TaskDetailTab, TaskRecord, ThreadRecord, ThreadTimelineItem, WatchItem, WorkItemRecord, WorkflowRecipe, WorkflowRunRecord, WorkspaceDef,
} from '../../types'
import { SwarmBoardPanel } from '../dock/SwarmBoardPanel'
import type { ComposerContextProps, ComposerSendPayload, SecretaryBrainMode } from '../composer/types'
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
  readonly advancedMode?: boolean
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
  readonly secretaryMode?: SecretaryBrainMode
  readonly onSecretaryModeChange?: (mode: SecretaryBrainMode) => void
  readonly composerContext?: ComposerContextProps
  readonly memoryAttention?: readonly MemoryAttentionView[]
  readonly evalProposals?: readonly EvalProposalItem[]
  readonly livePulseItems?: readonly LivePulseItem[]
  readonly onResolveMemoryAttention?: (id: string, action: 'approve' | 'dismiss') => Promise<void>
  readonly onAdoptProposal?: (item: EvalProposalItem) => Promise<void>
  readonly onOpenModules?: () => void
  readonly onSelectL1Tab: (tab: MobileL1Tab) => void
  readonly onOpenSession: (id: string) => void
  readonly onCloseSession: () => void
  readonly onDraftChange: (v: string) => void
  readonly onLoadMore: () => void
  readonly onSend: (payload: ComposerSendPayload) => Promise<void>
  readonly onAbort: () => Promise<void>
  readonly onSlashAction: (cmd: string, arg: string) => Promise<boolean>
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope, selectedOptionId?: string) => Promise<void>
  readonly onRevokeGrant: (id: string) => Promise<void>
  readonly onSelectTask: (id: string | null) => void
  readonly onSelectSwarm: (id: string) => void
  readonly onSwarmUpdated: (swarm: SwarmSummaryView) => void
  readonly onThreadUpdated: (th?: ThreadRecord) => void
  readonly onTaskUpdated: () => void
  readonly onFocusRefresh: () => void
  readonly onWorkflowRefresh: () => void
  readonly onWorkflowUpdated?: (recipe: WorkflowRecipe) => void
  readonly onOpenWorkflowRecipe?: (recipe: WorkflowRecipe) => void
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
  useVisualViewportLock()
  const adv = Boolean(props.advancedMode)
  const showSwarms = canShowSwarmSurface(props.advancedMode, props.swarms)
  const [focusSubTabReq, setFocusSubTabReq] = useState<{ tab: 'rulings' | 'tasks'; detailTab: TaskDetailTab; seq: number }>({ tab: 'rulings', detailTab: 'brief', seq: 0 })
  const returnToSessionRef = useRef(false)
  const activeChannelId = props.activeThread?.id ?? 'secretary'
  const returnToSession = useCallback(() => {
    returnToSessionRef.current = false; props.onSelectTask(null); props.onSelectL1Tab('agents'); props.onOpenSession(activeChannelId)
  }, [activeChannelId, props.onOpenSession, props.onSelectL1Tab, props.onSelectTask])
  const openSession = useCallback((id: string) => { returnToSessionRef.current = false; props.onOpenSession(id) }, [props.onOpenSession])
  const pickFocusTask = useCallback((id: string | null) => {
    if (id !== null) { returnToSessionRef.current = false; setFocusSubTabReq(s => ({ tab: 'tasks', detailTab: 'brief', seq: s.seq + 1 })) }
    props.onSelectTask(id)
  }, [props.onSelectTask])

  useEffect(() => {
    if (!showSwarms && props.l1Tab === 'swarms') props.onSelectL1Tab('focus')
  }, [showSwarms, props.l1Tab, props.onSelectL1Tab])

  const lastWorkTabRef = useRef<'focus' | 'swarms'>('focus')
  if (props.l1Tab === 'focus' || (showSwarms && props.l1Tab === 'swarms')) lastWorkTabRef.current = props.l1Tab
  else if (!showSwarms && lastWorkTabRef.current === 'swarms') lastWorkTabRef.current = 'focus'

  const pendingQuickRef = useRef<{ text: string; resolve: () => void; reject: (err: unknown) => void } | null>(null)
  const onSendRef = useRef(props.onSend)
  onSendRef.current = props.onSend

  useEffect(() => {
    const pending = pendingQuickRef.current
    if (!pending || !props.sessionOpen || props.activeThread) return
    pendingQuickRef.current = null
    void onSendRef.current({ text: pending.text, delivery: 'auto', files: [], attachmentIds: [] })
      .then(pending.resolve, pending.reject)
  }, [props.sessionOpen, props.activeThread])

  const handleQuickSendSecretary = useCallback((text: string) => {
    props.onOpenSession('secretary')
    if (!props.activeThread && props.sessionOpen) {
      return onSendRef.current({ text, delivery: 'auto', files: [], attachmentIds: [] })
    }
    return new Promise<void>((resolve, reject) => {
      pendingQuickRef.current = { text, resolve, reject }
    })
  }, [props.onOpenSession, props.activeThread, props.sessionOpen])

  const isWorkTab = props.l1Tab === 'focus' || props.l1Tab === 'swarms'
  const workBadge = showSwarms ? props.focusBadgeCount + props.activeSwarmsCount : props.focusBadgeCount

  const tabs: Array<{
    readonly key: 'agents' | 'work' | 'hosts'; readonly label: string; readonly icon: typeof MessageSquare
    readonly active: boolean; readonly badge?: number; readonly tone?: 'rust' | 'brass'; readonly onClick: () => void
  }> = [
    { key: 'agents', label: '会话', icon: MessageSquare, active: props.l1Tab === 'agents', onClick: () => (returnToSessionRef.current ? returnToSession() : props.onSelectL1Tab('agents')) },
    { key: 'work', label: showSwarms ? '待办与蜂群' : '待办', icon: Bell, active: isWorkTab, badge: workBadge, tone: props.focusBadgeCount > 0 ? 'rust' : 'brass', onClick: () => props.onSelectL1Tab(showSwarms ? (isWorkTab ? props.l1Tab : lastWorkTabRef.current) : 'focus') },
    { key: 'hosts', label: '主机与设置', icon: Laptop, active: props.l1Tab === 'hosts', onClick: () => { returnToSessionRef.current = false; props.onSelectL1Tab('hosts') } },
  ]

  const focusScreen = (
    <MobileFocusScreen
      rulings={props.rulings} grants={props.grants} watches={props.watches} threads={props.threads}
      tasks={props.tasks} workItems={props.workItems} workflowRuns={props.workflowRuns} workspaces={props.workspaces}
      selectedTaskId={props.selectedTaskId} subTabReq={focusSubTabReq} canReturnToSession={returnToSessionRef.current}
      onBackToSession={returnToSession} focusBadgeCount={props.focusBadgeCount} advancedMode={adv}
      memoryAttention={props.memoryAttention} evalProposals={props.evalProposals} secBusy={props.secBusy}
      onResolveMemoryAttention={props.onResolveMemoryAttention} onAdoptProposal={props.onAdoptProposal} onOpenModules={props.onOpenModules}
      onSelectTask={pickFocusTask} onResolveRuling={props.onResolveRuling} onRevokeGrant={props.onRevokeGrant}
      onOpenThread={openSession} onTaskUpdated={props.onTaskUpdated} onFocusRefresh={props.onFocusRefresh}
      onWorkflowRefresh={props.onWorkflowRefresh} onPrecipitateDraft={props.onPrecipitateDraft} onToast={props.onToast}
    />
  )

  return (
    <div className={`mob-shell${props.sessionOpen ? ' is-session' : ''}`}>
      {props.toast && <div className="mob-toast" role="status">{props.toast}</div>}

      {props.sessionOpen ? (
        <MobileSessionScreen
          activeThread={props.activeThread} threads={props.threads} timeline={props.timeline} feed={props.feed} tasks={props.tasks}
          connectors={props.connectors} harnesses={props.harnesses} providers={props.providers} workflows={props.workflows}
          pendingRulings={props.rulings} attentionCount={props.focusBadgeCount} advancedMode={adv}
          secBusy={props.secBusy} secStream={props.secStream} secTools={props.secTools} hasMore={props.hasMore}
          defaultWorkspaceId={props.workspaces[0]?.id} composerContext={props.composerContext} draftValue={props.draftValue}
          secretaryMode={props.secretaryMode} onSecretaryModeChange={props.onSecretaryModeChange}
          onDraftChange={props.onDraftChange} onBack={props.onCloseSession} onLoadMore={props.onLoadMore}
          onOpenTask={(id, tab) => { returnToSessionRef.current = true; setFocusSubTabReq(s => ({ tab: 'tasks', detailTab: tab ?? 'brief', seq: s.seq + 1 })); props.onSelectTask(id ?? null); props.onSelectL1Tab('focus'); props.onCloseSession() }}
          onOpenThread={openSession}
          onOpenFocus={() => { returnToSessionRef.current = false; props.onSelectL1Tab('focus'); props.onCloseSession() }}
          onConnectPrompt={props.onConnectPrompt} onSend={props.onSend} onAbort={props.onAbort}
          onSlashAction={props.onSlashAction} onResolveRuling={props.onResolveRuling}
          onTaskUpdated={props.onTaskUpdated} onThreadUpdated={props.onThreadUpdated} onOpenRace={props.onOpenRace}
          onArchiveThread={props.onArchiveThread} livePulseItems={props.livePulseItems} onWorkflowUpdated={props.onWorkflowUpdated} onOpenWorkflowRecipe={props.onOpenWorkflowRecipe} onToast={props.onToast}
        />
      ) : (
        <>
          <div className="mob-l1-body">
            {props.l1Tab === 'agents' && (
              <MobileAgentsHome
                conn={props.conn} fleetLabel={props.fleetLabel} isLoopback={props.isLoopback}
                activeFleetKey={props.activeFleetKey} fleetEntries={props.fleetEntries} relayNodes={props.relayNodes}
                threads={props.threads} workspaces={props.workspaces} rulingsCount={props.rulings.length}
                secretaryBusy={props.secBusy} latestFeed={props.feed[props.feed.length - 1]} advancedMode={adv}
                onOpenSession={openSession} onQuickSendSecretary={handleQuickSendSecretary}
                onGoFocus={() => props.onSelectL1Tab('focus')}
                onSelectFleetKey={props.onSelectFleetKey} onOpenFleet={props.onOpenFleet}
                onOpenNew={props.onOpenNew} onOpenRace={props.onOpenRace} onOpenSwarm={props.onOpenSwarm}
                onOpenImport={props.onOpenImport} onOpenCmdK={props.onOpenCmdK}
                onArchiveThread={props.onArchiveThread} onRenameThread={props.onRenameThread} onDeleteThread={props.onDeleteThread}
              />
            )}

            {isWorkTab && (showSwarms ? (
              <div className="mob-screen">
                <div className="mob-tab2-bar">
                  <div className="mob-tab2-seg" role="tablist" aria-label="待办与蜂群切换">
                    <button
                      type="button" role="tab" aria-selected={props.l1Tab === 'focus'}
                      className={`mob-seg-btn tabular${props.l1Tab === 'focus' ? ' is-active' : ''}`}
                      onClick={() => props.onSelectL1Tab('focus')}
                    >
                      待办审批 {props.focusBadgeCount > 0 ? `(${props.focusBadgeCount})` : ''}
                    </button>
                    <button
                      type="button" role="tab" aria-selected={props.l1Tab === 'swarms'}
                      className={`mob-seg-btn tabular${props.l1Tab === 'swarms' ? ' is-active' : ''}`}
                      onClick={() => props.onSelectL1Tab('swarms')}
                    >
                      蜂群协作 {props.activeSwarmsCount > 0 ? `(${props.activeSwarmsCount})` : ''}
                    </button>
                  </div>
                </div>

                <div className="mob-tab2-body">
                  {props.l1Tab === 'focus' && focusScreen}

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
                          onOpenThread={openSession} onOpenNewSwarm={props.onOpenSwarm} onToast={props.onToast}
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>
            ) : focusScreen)}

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
              const count = tab.badge ?? 0
              return (
                <button
                  key={tab.key} type="button" className={`mob-tab-btn${tab.active ? ' is-active' : ''}`}
                  aria-current={tab.active ? 'page' : undefined} onClick={tab.onClick}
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
