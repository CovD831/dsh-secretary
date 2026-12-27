/** 工作台全局弹窗集合：新建/导入工位、多路赛马、原生蜂群、治理设置、⌘K 命令面板与连接器弹窗。 */
import { api } from '../lib/api'
import type { DiscoveredSkillView, PublicMcpServerView } from '../lib/api-ext'
import type {
  AppSettings, ConnectorPromptMeta, DoctorReport, HarnessProbe, ProviderSummary, PublicConnectorView,
  RulingItem, SwarmSummaryView, ThreadRecord, WorkflowRecipe,
} from '../types'
import { CmdKModal } from './CmdKModal'
import type { DockTabId } from './dock/DiffDock'
import { ConnectorConnectModal } from './governance/ConnectorConnectModal'
import { GovernanceModal, type GovTabId } from './governance/GovernanceModal'
import { MobilePairModal } from './governance/MobilePairModal'
import { ImportSessionModal, NewThreadModal } from './sidebar/NewThreadModal'
import { RaceModal } from './sidebar/RaceModal'
import { SwarmModal } from './sidebar/SwarmModal'

interface WorkbenchModalsProps {
  readonly activeThread?: ThreadRecord
  readonly threads: readonly ThreadRecord[]
  readonly rulings?: readonly RulingItem[]
  readonly skills?: readonly DiscoveredSkillView[]
  readonly mcpServers?: readonly PublicMcpServerView[]
  readonly doctor?: DoctorReport | null
  readonly settings: AppSettings
  readonly harnesses: readonly HarnessProbe[]
  readonly providers: readonly ProviderSummary[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly connectors: readonly PublicConnectorView[]
  readonly connectorPresets: Parameters<typeof ConnectorConnectModal>[0]['presets']
  readonly advancedMode?: boolean
  readonly onToggleAdvanced?: () => void
  readonly showNew: boolean
  readonly newWsId?: string
  readonly showImport: boolean
  readonly showRace: boolean
  readonly racePrefillPrompt: string
  readonly showSwarm: boolean
  readonly swarmPrefillGoal: string
  readonly showCmdK: boolean
  readonly govTab: GovTabId | null
  readonly focusBadgeCount?: number
  readonly draftRecipe: WorkflowRecipe | null
  readonly connectPrompt: ConnectorPromptMeta | null
  readonly showMobilePair: boolean
  readonly onCloseNew: () => void
  readonly onCloseImport: () => void
  readonly onCloseRace: () => void
  readonly onCloseSwarm: () => void
  readonly onCloseCmdK: () => void
  readonly onCloseGov: () => void
  readonly onCloseConnect: () => void
  readonly onCloseMobilePair: () => void
  readonly onConsumeDraft: () => void
  readonly onSetThreads: (fn: (prev: ThreadRecord[]) => ThreadRecord[]) => void
  readonly onSetSwarms: (fn: (prev: SwarmSummaryView[]) => SwarmSummaryView[]) => void
  readonly onSetConnectors: (items: PublicConnectorView[]) => void
  readonly onSelectActiveId: (id: string) => void
  readonly onOpenDockTab: (tab: DockTabId) => void
  readonly onToggleDockTab: (tab: DockTabId) => void
  readonly onToggleTheme: () => void
  readonly onOpenNew: () => void
  readonly onOpenImport: () => void
  readonly onOpenGov: (tab: GovTabId) => void
  readonly onSelectSwarm: (id: string) => void
  readonly onRefreshBootstrap: () => void
  readonly flashToast: (msg: string) => void
}

export function WorkbenchModals(props: WorkbenchModalsProps) {
  return (
    <>
      {props.showNew && (
        <NewThreadModal
          workspaces={props.settings.workspaces}
          harnesses={props.harnesses}
          providers={props.providers}
          profiles={props.settings.profiles}
          defaultHarness={props.settings.harnesses?.defaults?.coding ?? 'pi'}
          initialWorkspaceId={props.newWsId}
          onClose={props.onCloseNew}
          onCreated={th => { props.onSetThreads(prev => [th, ...prev.filter(x => x.id !== th.id)]); props.onSelectActiveId(th.id) }}
        />
      )}
      {props.showImport && (
        <ImportSessionModal
          onClose={props.onCloseImport}
          onImported={th => { props.onSetThreads(prev => [th, ...prev.filter(x => x.id !== th.id)]); props.onSelectActiveId(th.id); props.flashToast('已接管本机历史会话') }}
        />
      )}
      {props.showRace && (
        <RaceModal
          workspaces={props.settings.workspaces}
          harnesses={props.harnesses}
          providers={props.providers}
          initialWorkspaceId={props.activeThread?.workspaceId}
          initialPrompt={props.racePrefillPrompt}
          onClose={props.onCloseRace}
          onStarted={threads => {
            props.onSetThreads(prev => [...threads, ...prev.filter(x => !threads.some(t => t.id === x.id))])
            if (threads[0]) props.onSelectActiveId(threads[0].id)
            props.onOpenDockTab('diff')
            props.onCloseRace()
          }}
        />
      )}
      {props.showSwarm && (
        <SwarmModal
          workspaces={props.settings.workspaces}
          harnesses={props.harnesses}
          providers={props.providers}
          initialWorkspaceId={props.activeThread?.workspaceId}
          initialGoal={props.swarmPrefillGoal}
          onClose={props.onCloseSwarm}
          onCreated={swarm => {
            props.onSetSwarms(prev => [swarm, ...prev.filter(s => s.id !== swarm.id)])
            void api.listThreads().then(list => props.onSetThreads(() => list)).catch(() => undefined)
            props.onSelectSwarm(swarm.id)
            props.onOpenDockTab('swarms')
            props.onCloseSwarm()
            props.flashToast(`蜂群「${swarm.title}」已启动`)
          }}
        />
      )}
      {props.govTab && (
        <GovernanceModal
          initialTab={props.govTab}
          advancedMode={props.advancedMode}
          onToggleAdvanced={props.onToggleAdvanced}
          focusBadgeCount={props.focusBadgeCount}
          settings={props.settings}
          providers={props.providers}
          harnesses={props.harnesses}
          workflows={props.workflows}
          draftRecipe={props.draftRecipe}
          onConsumeDraft={props.onConsumeDraft}
          onStartedWorkflow={() => props.onOpenDockTab('workflows')}
          onClose={props.onCloseGov}
          onRefresh={props.onRefreshBootstrap}
        />
      )}
      {props.showCmdK && (
        <CmdKModal
          threads={props.threads}
          rulings={props.rulings}
          skills={props.skills}
          mcpServers={props.mcpServers}
          doctor={props.doctor}
          onClose={props.onCloseCmdK}
          onSelectChannel={props.onSelectActiveId}
          onNewThread={props.onOpenNew}
          onImportSession={props.onOpenImport}
          onToggleDiff={() => props.onToggleDockTab(props.activeThread ? 'diff' : 'tasks')}
          onToggleTheme={props.onToggleTheme}
          onOpenFocus={() => props.onOpenDockTab('focus')}
          onOpenGov={props.onOpenGov}
        />
      )}
      {props.connectPrompt && (
        <ConnectorConnectModal
          initial={{ mode: 'prompt', kind: props.connectPrompt.kind, prompt: props.connectPrompt, existing: props.connectors.find(c => c.id === props.connectPrompt?.id || (props.connectPrompt?.preset && props.connectPrompt.preset !== 'custom' && c.preset === props.connectPrompt.preset)) }}
          presets={props.connectorPresets}
          onClose={props.onCloseConnect}
          onConnected={(_c, items, msg) => { props.onSetConnectors(items); props.onCloseConnect(); props.flashToast(msg) }}
        />
      )}
      {props.showMobilePair && (
        <MobilePairModal onClose={props.onCloseMobilePair} onToast={props.flashToast} />
      )}
    </>
  )
}
