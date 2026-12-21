/** 简洁模式「零态隐身、活跃即现」判定纯函数。 */
import type { SwarmSummaryView, WorkflowRecipe, WorkflowRunRecord } from '../types.ts'

export function hasActiveSwarms(swarms: readonly SwarmSummaryView[]): boolean {
  return swarms.some(s => s.status === 'active')
}

export function hasActiveWorkflowRuns(runs: readonly WorkflowRunRecord[]): boolean {
  return runs.some(r => r.status === 'running' || r.status === 'waiting_gate')
}

export function listPendingAgentDraftWorkflows(workflows: readonly WorkflowRecipe[]): readonly WorkflowRecipe[] {
  return workflows.filter(w => w.enabled === false && w.draftedBy === 'agent')
}

export function canShowSwarmSurface(
  advancedMode: boolean | undefined,
  swarms: readonly SwarmSummaryView[],
): boolean {
  return Boolean(advancedMode) || hasActiveSwarms(swarms)
}

export function canShowWorkflowSurface(
  advancedMode: boolean | undefined,
  runs: readonly WorkflowRunRecord[],
): boolean {
  return Boolean(advancedMode) || hasActiveWorkflowRuns(runs)
}

export function canShowRecipesTab(
  advancedMode: boolean | undefined,
  tab: string,
  workflows: readonly WorkflowRecipe[],
): boolean {
  return Boolean(advancedMode) || tab === 'recipes' || listPendingAgentDraftWorkflows(workflows).length > 0
}
