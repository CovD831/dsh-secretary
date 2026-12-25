import { RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { canShowWorkflowSurface } from '../../lib/calm-surface'
import { computeInboxTotalBadge, countUnruledAttentionTasks } from '../../lib/focus-count'
import type { ApprovalGrant, ApprovalGrantScope, EvalProposalItem, MemoryAttentionView, RulingItem, TaskDetailTab, TaskRecord, ThreadRecord, WatchItem, WorkItemRecord, WorkflowRecipe, WorkflowRunRecord, WorkspaceDef } from '../../types'
import { FocusInboxPanel } from '../dock/FocusInboxPanel'
import { TaskDetailPanel } from '../dock/TaskDetailPanel'
import { TaskListPanel } from '../dock/TaskListPanel'
import { WorkflowRunPanel } from '../dock/WorkflowRunPanel'

type FocusSubTab = 'rulings' | 'tasks' | 'workflows'

interface MobileFocusScreenProps {
  readonly rulings: readonly RulingItem[]
  readonly grants: readonly ApprovalGrant[]
  readonly watches: readonly WatchItem[]
  readonly threads: readonly ThreadRecord[]
  readonly tasks: readonly TaskRecord[]
  readonly workItems: readonly WorkItemRecord[]
  readonly workflowRuns: readonly WorkflowRunRecord[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly selectedTaskId: string | null
  readonly subTabReq?: { readonly tab: FocusSubTab; readonly detailTab?: TaskDetailTab; readonly seq: number }
  readonly canReturnToSession?: boolean
  readonly onBackToSession?: () => void
  readonly focusBadgeCount?: number
  readonly advancedMode?: boolean
  readonly memoryAttention?: readonly MemoryAttentionView[]
  readonly evalProposals?: readonly EvalProposalItem[]
  readonly secBusy?: boolean
  readonly onResolveMemoryAttention?: (id: string, action: 'approve' | 'dismiss') => Promise<void>
  readonly onAdoptProposal?: (item: EvalProposalItem) => Promise<void>
  readonly onOpenModules?: () => void
  readonly onSelectTask: (id: string | null) => void
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope, selectedOptionId?: string) => Promise<void>
  readonly onRevokeGrant: (id: string) => Promise<void>
  readonly onOpenThread: (threadId: string) => void
  readonly onTaskUpdated: () => void
  readonly onFocusRefresh: () => void
  readonly onWorkflowRefresh: () => void
  readonly onPrecipitateDraft: (draft: WorkflowRecipe) => void
  readonly onToast: (msg: string) => void
}

export function MobileFocusScreen(props: MobileFocusScreenProps) {
  const [subTab, setSubTab] = useState<FocusSubTab>('rulings')
  const showWf = canShowWorkflowSurface(props.advancedMode, props.workflowRuns)
  useEffect(() => {
    if (props.subTabReq && props.subTabReq.seq > 0) setSubTab(props.subTabReq.tab)
  }, [props.subTabReq?.seq, props.subTabReq?.tab])
  useEffect(() => {
    if (!showWf && subTab === 'workflows') setSubTab('rulings')
  }, [showWf, subTab])
  const selectedTask = props.selectedTaskId ? props.tasks.find(t => t.id === props.selectedTaskId) : undefined
  const focusCount = props.focusBadgeCount ?? computeInboxTotalBadge({
    rulings: props.rulings, watches: props.watches, threads: props.threads, runs: props.workflowRuns,
    attentionTasks: countUnruledAttentionTasks(props.tasks, props.rulings), memoryAttention: props.memoryAttention, evalProposals: props.evalProposals, secBusy: props.secBusy,
  })

  return (
    <div className="mob-screen">
      <header className="mob-head">
        <div className="mob-head-left">
          <h1 className="mob-head-title">待办与执行</h1>
        </div>
        <div className="mob-head-actions">
          <button
            type="button" className="btn btn-ghost mob-head-icon-btn" aria-label="刷新待办"
            onClick={() => { props.onFocusRefresh(); props.onWorkflowRefresh(); props.onTaskUpdated() }}
          >
            <RefreshCw size={16} />
          </button>
        </div>
      </header>

      <div className="mob-seg-wrap">
        <div className="mob-seg" role="tablist" aria-label="待办子视图">
          <button
            type="button" role="tab" aria-selected={subTab === 'rulings'}
            className={`mob-seg-btn tabular${subTab === 'rulings' ? ' is-active' : ''}`}
            onClick={() => setSubTab('rulings')}
          >
            待拍板 ({focusCount})
          </button>
          <button
            type="button" role="tab" aria-selected={subTab === 'tasks'}
            className={`mob-seg-btn tabular${subTab === 'tasks' ? ' is-active' : ''}`}
            onClick={() => setSubTab('tasks')}
          >
            后台任务 ({props.tasks.length})
          </button>
          {showWf && (
            <button
              type="button" role="tab" aria-selected={subTab === 'workflows'}
              className={`mob-seg-btn tabular${subTab === 'workflows' ? ' is-active' : ''}`}
              onClick={() => setSubTab('workflows')}
            >
              流水线 ({props.workflowRuns.length})
            </button>
          )}
        </div>
      </div>

      <div className="mob-scroll">
        {subTab === 'rulings' && (
          <FocusInboxPanel
            rulings={props.rulings}
            grants={props.grants}
            watches={props.watches}
            workItems={props.workItems}
            threads={props.threads}
            tasks={props.tasks}
            workflowRuns={props.workflowRuns}
            workspaces={props.workspaces}
            memoryAttention={props.memoryAttention}
            evalProposals={props.evalProposals}
            secBusy={props.secBusy}
            onResolveMemoryAttention={props.onResolveMemoryAttention}
            onAdoptProposal={props.onAdoptProposal}
            onOpenModules={props.onOpenModules}
            onResolveRuling={props.onResolveRuling}
            onRevokeGrant={props.onRevokeGrant}
            onOpenThread={props.onOpenThread}
            onOpenTask={id => { props.onSelectTask(id); setSubTab('tasks') }}
            onOpenWorkflows={() => { if (showWf) setSubTab('workflows') }}
            onRefreshFocus={props.onFocusRefresh}
            onRefreshWorkflows={props.onWorkflowRefresh}
            onToast={props.onToast}
          />
        )}

        {subTab === 'tasks' && (
          selectedTask ? (
            <TaskDetailPanel
              task={selectedTask}
              workItems={props.workItems}
              initialTab={props.subTabReq?.detailTab}
              initialTabSeq={props.subTabReq?.seq}
              backLabel={props.canReturnToSession ? '返回对话' : undefined}
              onBack={() => { props.onSelectTask(null); if (props.canReturnToSession && props.onBackToSession) props.onBackToSession() }}
              onTaskUpdated={props.onTaskUpdated}
              onToast={props.onToast}
            />
          ) : (
            <TaskListPanel tasks={props.tasks} onSelectTask={id => props.onSelectTask(id)} />
          )
        )}

        {showWf && subTab === 'workflows' && (
          <WorkflowRunPanel
            runs={props.workflowRuns}
            onOpenTask={id => { props.onSelectTask(id); setSubTab('tasks') }}
            onPrecipitate={props.onPrecipitateDraft}
            onRefresh={props.onWorkflowRefresh}
            onToast={props.onToast}
          />
        )}
      </div>
    </div>
  )
}
