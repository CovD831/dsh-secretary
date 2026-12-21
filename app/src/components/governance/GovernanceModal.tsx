/** 治理与配置弹窗：记忆、护栏与习惯、工作流配方、连接器与模型/仓库设置。 */
import { BookOpen, KeyRound, Settings as SettingsIcon, Shield, SlidersHorizontal, Workflow, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { canShowRecipesTab, listPendingAgentDraftWorkflows } from '../../lib/calm-surface'
import { consumeGovSubTab } from '../../lib/gov-deep-link'
import type { AppSettings, HarnessProbe, ProviderSummary, WorkflowRecipe } from '../../types'
import { ConnectorsTab } from './ConnectorsTab'
import { MemoryTab } from './MemoryTab'
import { ModulesTab } from './ModulesTab'
import { SettingsTab } from './SettingsTab'
import { WorkflowRecipesTab } from './WorkflowRecipesTab'

export type GovTabId = 'recipes' | 'modules' | 'connectors' | 'memory' | 'settings'

export function GovernanceModal(props: {
  readonly initialTab: GovTabId
  readonly advancedMode?: boolean
  readonly onToggleAdvanced?: () => void
  readonly defaultExpandAdvanced?: boolean
  readonly settings: AppSettings
  readonly providers: readonly ProviderSummary[]
  readonly harnesses: readonly HarnessProbe[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly draftRecipe?: WorkflowRecipe | null
  readonly onConsumeDraft: () => void
  readonly onStartedWorkflow: () => void
  readonly onClose: () => void
  readonly onRefresh: () => void
}) {
  const [tab, setTab] = useState<GovTabId>(props.initialTab)
  const [msg, setMsg] = useState('')
  const [subModules] = useState(() => consumeGovSubTab('modules'))
  const [subConnectors] = useState(() => consumeGovSubTab('connectors'))
  const [subSettings] = useState(() => consumeGovSubTab('settings'))
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose
  const pendingDraftCount = listPendingAgentDraftWorkflows(props.workflows).length
  const showRecipes = canShowRecipesTab(props.advancedMode, tab, props.workflows)

  useEffect(() => { setMsg('') }, [tab])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); onCloseRef.current() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card is-wide" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="治理与配置">
        <div className="modal-head">
          <div className="dock-tabs">
            <button type="button" className={`btn btn-ghost btn-sm${tab === 'memory' ? ' is-active' : ''}`} onClick={() => setTab('memory')}>
              <BookOpen size={14} /> 记忆
            </button>
            <button type="button" className={`btn btn-ghost btn-sm${tab === 'modules' ? ' is-active' : ''}`} onClick={() => setTab('modules')}>
              <Shield size={14} /> 护栏与习惯
            </button>
            {showRecipes && (
              <button type="button" className={`btn btn-ghost btn-sm${tab === 'recipes' ? ' is-active' : ''}`} onClick={() => setTab('recipes')}>
                <Workflow size={14} /> 工作流配方
                {pendingDraftCount > 0 && <span className="pill pill-brass tabular">{pendingDraftCount}</span>}
              </button>
            )}
            <button type="button" className={`btn btn-ghost btn-sm${tab === 'connectors' ? ' is-active' : ''}`} onClick={() => setTab('connectors')}>
              <KeyRound size={14} /> 安全卡与连接
            </button>
            <button type="button" className={`btn btn-ghost btn-sm${tab === 'settings' ? ' is-active' : ''}`} onClick={() => setTab('settings')}>
              <SettingsIcon size={14} /> 模型与仓库
            </button>
          </div>
          <div className="topbar-group">
            {props.onToggleAdvanced && (
              <button
                type="button"
                className={`btn btn-xs${props.advancedMode ? ' btn-primary' : ' btn-ghost'}`}
                aria-pressed={Boolean(props.advancedMode)}
                onClick={props.onToggleAdvanced}
                title="开启后显示蜂群、赛马、远程屏幕与工作流配方"
              >
                <SlidersHorizontal size={12} /> {props.advancedMode ? '高级工具已开' : '简洁模式'}
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-xs" onClick={props.onClose} aria-label="关闭"><X size={15} /></button>
          </div>
        </div>

        <div className="modal-body">
          {msg && <div className="banner-info">{msg}</div>}

          {tab === 'recipes' && (
            <WorkflowRecipesTab
              recipes={props.workflows}
              workspaces={props.settings.workspaces}
              initialDraft={props.draftRecipe}
              onMessage={setMsg}
              onRefresh={props.onRefresh}
              onStartedRun={() => { props.onClose(); props.onStartedWorkflow() }}
              onConsumeDraft={props.onConsumeDraft}
            />
          )}

          {tab === 'modules' && <ModulesTab initialSubTab={subModules} advancedMode={props.advancedMode} defaultExpandAdvanced={props.defaultExpandAdvanced} onMessage={setMsg} />}

          {tab === 'connectors' && <ConnectorsTab initialSubTab={subConnectors} onMessage={setMsg} />}

          {tab === 'memory' && <MemoryTab onMessage={setMsg} />}

          {tab === 'settings' && (
            <SettingsTab
              initialSubTab={subSettings}
              settings={props.settings}
              providers={props.providers}
              harnesses={props.harnesses}
              onMessage={setMsg}
              onRefresh={props.onRefresh}
            />
          )}
        </div>
      </div>
    </div>
  )
}
