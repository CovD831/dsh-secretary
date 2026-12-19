/** 控制台/移动端共用的斜杠指令、配方提炼、提案采纳与执行器切换动作 Hook。 */
import type { Dispatch, SetStateAction } from 'react'
import type { DesktopSessionView } from '../components/DesktopSessionStage'
import type { DockTabId } from '../components/dock/DiffDock'
import type { GovTabId } from '../components/governance/GovernanceModal'
import { api } from '../lib/api'
import { runSlashCommand } from '../lib/slash-actions'
import type { EvalProposalItem, GuardDraftPrefill, ThreadRecord, WorkerHarnessId, WorkflowRecipe, WorkflowRunRecord, WorkspaceDef } from '../types'

export interface WorkbenchActionsDeps {
  readonly activeThread?: ThreadRecord
  readonly workspaces: readonly WorkspaceDef[]
  readonly workflows: readonly WorkflowRecipe[]
  readonly setDockTab: (tab: DockTabId) => void
  readonly setDockOpen: Dispatch<SetStateAction<boolean>>
  readonly setWorkflowRuns: Dispatch<SetStateAction<WorkflowRunRecord[]>>
  readonly setDraftRecipe: (recipe: WorkflowRecipe | null) => void
  readonly setGovTab: (tab: GovTabId | null) => void
  readonly setRacePrefillPrompt: (p: string) => void
  readonly setShowRace: (v: boolean) => void
  readonly setSwarmPrefillGoal: (p: string) => void
  readonly setShowSwarm: (v: boolean) => void
  readonly selectChannel: (id: string, view?: DesktopSessionView) => void
  readonly adoptProposal: (item: EvalProposalItem) => Promise<GuardDraftPrefill | undefined>
  readonly flashToast: (msg: string) => void
}

export function buildWorkbenchActions(deps: WorkbenchActionsDeps) {
  const handleSlash = (cmd: string, arg: string) => runSlashCommand(cmd, arg, {
    activeThread: deps.activeThread,
    defaultWorkspaceId: deps.workspaces[0]?.id,
    workflows: deps.workflows,
    setDockTab: deps.setDockTab,
    setDockOpen: deps.setDockOpen,
    setWorkflowRuns: deps.setWorkflowRuns,
    openRaceModal: prefill => { deps.setRacePrefillPrompt(prefill); deps.setShowRace(true) },
    openSwarmModal: prefill => { deps.setSwarmPrefillGoal(prefill); deps.setShowSwarm(true) },
    flashToast: deps.flashToast,
  })

  const openPrecipitatedDraft = (draft: WorkflowRecipe) => {
    deps.setDraftRecipe(draft)
    deps.setGovTab('recipes')
  }

  const handleAdoptProposal = async (item: EvalProposalItem) => {
    const draft = await deps.adoptProposal(item)
    try { sessionStorage.setItem('dsh.modules.expand', JSON.stringify(draft ?? true)) } catch { /* ignore */ }
    deps.setGovTab('modules')
  }

  const handlePrecipitateActiveThread = async () => {
    if (!deps.activeThread) return
    try { openPrecipitatedDraft((await api.precipitateWorkflow({ threadId: deps.activeThread.id })).draft) }
    catch (e) { deps.flashToast(e instanceof Error ? e.message : String(e)) }
  }

  const handleHashSwitch = async (target: string) => {
    if (target === 'secretary') { deps.selectChannel('secretary'); return }
    if (deps.activeThread) {
      await api.updateThread(deps.activeThread.id, { harness: target as WorkerHarnessId })
      deps.flashToast(`当前工位执行器已切换为 ${target}`)
    }
  }

  return { handleSlash, openPrecipitatedDraft, handleAdoptProposal, handlePrecipitateActiveThread, handleHashSwitch }
}
