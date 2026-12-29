/** 4x12 设置主内容路由：解耦各分区渲染与默认折叠的「远期与实验」区块。 */
import type { GovSectionId } from '../../lib/gov-deep-link'
import type { AppSettings, HarnessProbe, ProviderSummary, WorkflowRecipe } from '../../types'
import { ConnectorsTab } from './ConnectorsTab'
import { MemoryTab } from './MemoryTab'
import { ModulesTab } from './ModulesTab'
import { SettingsAppearancePanel } from './SettingsAppearancePanel'
import { SettingsInterconnectCard } from './SettingsInterconnectCard'
import { SettingsOpsPanel } from './SettingsOpsPanel'
import { SettingsPermissionsPanel } from './SettingsPermissionsPanel'
import { SettingsPersonalizationPanel } from './SettingsPersonalizationPanel'
import { SettingsRemotePanel } from './SettingsRemotePanel'
import { SettingsRoutingPanel } from './SettingsRoutingPanel'
import { SettingsTab } from './SettingsTab'
import { SettingsVaultPanel } from './SettingsVaultPanel'
import { SettingsWorkspacesPanel } from './SettingsWorkspacesPanel'
import { SkillsAndMcpPanel } from './SkillsAndMcpPanel'
import { WorkflowRecipesTab } from './WorkflowRecipesTab'

export interface GovernanceSectionContentProps {
  readonly section: GovSectionId
  readonly settings: AppSettings
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly draftRecipe?: WorkflowRecipe | null
  readonly subConnectors?: 'connectors' | 'mcp' | 'accounts' | 'im-monitor'
  readonly subSkills?: 'skills' | 'mcp'
  readonly expandCompaction?: boolean
  readonly frozenOpen?: boolean
  readonly advancedMode?: boolean
  readonly defaultExpandAdvanced?: boolean
  readonly onSelectSection: (next: GovSectionId, highlightId?: string) => void
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
  readonly onStartedWorkflow: () => void
  readonly onConsumeDraft: () => void
}

export function GovernanceSectionContent(props: GovernanceSectionContentProps) {
  const { section } = props
  if (section === 'general' || section === 'appearance' || section === 'interaction') {
    return <SettingsAppearancePanel mode="all" settings={props.settings} onMessage={props.onMessage} onRefresh={props.onRefresh} />
  }
  if (section === 'personalization') {
    return <SettingsPersonalizationPanel settings={props.settings} onMessage={props.onMessage} onRefresh={props.onRefresh} />
  }
  if (section === 'routing' || section === 'compaction') {
    return (
      <SettingsRoutingPanel
        settings={props.settings}
        providers={props.providers}
        harnesses={props.harnesses}
        expandCompaction={props.expandCompaction || section === 'compaction'}
        onNavigate={props.onSelectSection}
        onMessage={props.onMessage}
        onRefresh={props.onRefresh}
      />
    )
  }
  if (section === 'harnesses') {
    return <SettingsTab initialSubTab="harnesses" hideSubTabs settings={props.settings} providers={props.providers} harnesses={props.harnesses} onMessage={props.onMessage} onRefresh={props.onRefresh} />
  }
  if (section === 'workspaces') {
    return <SettingsWorkspacesPanel workspaces={props.settings.workspaces} onNavigate={props.onSelectSection} onMessage={props.onMessage} onRefresh={props.onRefresh} />
  }
  if (section === 'connectors') {
    return (
      <div className="gov-section" data-setting-id="connectors-panel">
        <ConnectorsTab
          initialSubTab={props.subConnectors === 'mcp' ? undefined : props.subConnectors}
          onMessage={props.onMessage}
        />
      </div>
    )
  }
  if (section === 'vault') {
    return <SettingsVaultPanel onMessage={props.onMessage} />
  }
  if (section === 'skills') {
    return <SkillsAndMcpPanel initialSub={props.subSkills} onMessage={props.onMessage} />
  }
  if (section === 'permissions') {
    return <SettingsPermissionsPanel settings={props.settings} workflows={props.workflows} onMessage={props.onMessage} onRefresh={props.onRefresh} />
  }
  if (section === 'memory') {
    return (
      <div className="gov-section" data-setting-id="memory-panel">
        <MemoryTab settings={props.settings} onRefresh={props.onRefresh} onMessage={props.onMessage} />
      </div>
    )
  }
  if (section === 'remote') {
    return <SettingsRemotePanel onMessage={props.onMessage} />
  }
  return (
    <div className="gov-section" data-setting-id="ops-panel">
      <SettingsOpsPanel settings={props.settings} onMessage={props.onMessage} onRefresh={props.onRefresh} />
      <div className="gov-section" data-setting-id="modules-panel">
        <ModulesTab
          initialSubTab="modules"
          advancedMode={props.advancedMode}
          defaultExpandAdvanced={props.defaultExpandAdvanced}
          onMessage={props.onMessage}
        />
      </div>
      <details className="gov-details" data-testid="gov-frozen-experiments" open={props.frozenOpen}>
        <summary>远期与实验（流程配方与多端互联 · 默认冻结）</summary>
        <div className="gov-details-body">
          <div className="gov-section" data-setting-id="recipes-panel">
            <WorkflowRecipesTab
              recipes={props.workflows}
              workspaces={props.settings.workspaces}
              initialDraft={props.draftRecipe}
              onMessage={props.onMessage}
              onRefresh={props.onRefresh}
              onStartedRun={props.onStartedWorkflow}
              onConsumeDraft={props.onConsumeDraft}
            />
          </div>
          <SettingsInterconnectCard onMessage={props.onMessage} />
        </div>
      </details>
    </div>
  )
}
