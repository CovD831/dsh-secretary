/** Rich Composer 斜杠命令调度：剥离命令分支以保持 App.tsx 精简。 */
import type { DockTabId } from '../components/dock/DiffDock'
import type { ThreadRecord, WorkerHarnessId, WorkflowRecipe, WorkflowRunRecord } from '../types'
import { api } from './api'

export interface SlashActionContext {
  readonly activeThread?: ThreadRecord
  readonly defaultWorkspaceId?: string
  readonly workflows: readonly WorkflowRecipe[]
  readonly setDockTab: (tab: DockTabId) => void
  readonly setDockOpen: (open: boolean) => void
  readonly setWorkflowRuns: (updater: (prev: WorkflowRunRecord[]) => WorkflowRunRecord[]) => void
  readonly openRaceModal: (prefillPrompt: string) => void
  readonly openSwarmModal: (prefillGoal: string) => void
  readonly flashToast: (msg: string) => void
}

export async function runSlashCommand(cmd: string, arg: string, ctx: SlashActionContext): Promise<boolean> {
  if (cmd === '/race') {
    ctx.openRaceModal(arg.trim())
    return true
  }
  if (cmd === '/swarm') {
    ctx.openSwarmModal(arg.trim())
    return true
  }
  if (cmd === '/diff' || cmd === '/persist') {
    if (cmd === '/persist' && !ctx.activeThread) { ctx.flashToast('请先进入直连工位再配置持续交付'); return true }
    ctx.setDockTab(ctx.activeThread ? 'diff' : 'tasks')
    ctx.setDockOpen(true)
    return true
  }
  if (cmd === '/clear' && !ctx.activeThread) {
    await api.resetSecretaryChat()
    ctx.flashToast('总秘上下文已归档重置')
    return true
  }
  if (cmd === '/handoff' && ctx.activeThread) {
    const target = (arg.trim().split(/\s+/)[0] || 'claude') as WorkerHarnessId
    await api.handoffThread(ctx.activeThread.id, target, arg.trim().slice(target.length).trim() || undefined)
    ctx.flashToast(`已交接给 ${target}`)
    return true
  }
  if (cmd === '/review' && ctx.activeThread) {
    await api.sendThreadMessage(ctx.activeThread.id, {
      text: '请先审阅当前工作区全部改动，指出潜在边界 Bug、安全风险与测试缺口。',
      delivery: 'auto',
    })
    return true
  }
  const recipe = ctx.workflows.find(r => `/${r.id}` === cmd)
  if (recipe) {
    if (!arg.trim()) { ctx.flashToast(`请在 ${cmd} 后补充具体任务描述`); return true }
    const wsId = ctx.activeThread?.workspaceId ?? ctx.defaultWorkspaceId
    const run = await api.runWorkflow(recipe.id, { input: arg.trim(), ...(wsId ? { workspaceId: wsId } : {}) })
    ctx.setWorkflowRuns(prev => [run, ...prev.filter(r => r.id !== run.id)])
    ctx.setDockTab('workflows')
    ctx.setDockOpen(true)
    ctx.flashToast(`已启动协同工作流 /${recipe.id}`)
    return true
  }
  return false
}
