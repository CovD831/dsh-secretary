/** 主管统一焦点收件箱（Needs You）：聚合待拍板审批（三档授权）、长期事项、追踪关注事项、待处理子会话与已记授权撤销。 */
import { ChevronRight, ShieldCheck } from 'lucide-react'
import { useImInbox } from '../../hooks/useImInbox'
import { waitingGates, selectVisibleProposal } from '../../lib/focus-count'
import { formatTaskError, formatTaskStatus, stripInlineMarkdown } from '../../lib/summary-cleaner'
import type { ApprovalGrant, ApprovalGrantScope, EvalProposalItem, MemoryAttentionView, RulingItem, TaskRecord, ThreadRecord, WatchItem, WorkItemRecord, WorkflowRunRecord, WorkspaceDef } from '../../types'
import { RulingOptions } from '../composer/RulingOptions'
import { FocusImSignalsSection } from './FocusImSignalsSection'
import { FocusMatterSection } from './FocusMatterSection'
import { FocusMemoryProposalCards } from './FocusMemoryProposalCards'
import { FocusWatchSection } from './FocusWatchSection'
import { WorkflowGateCards, WorkflowRunningRows } from './FocusWorkflowCards'

interface FocusInboxPanelProps {
  readonly rulings: readonly RulingItem[]
  readonly grants: readonly ApprovalGrant[]
  readonly watches: readonly WatchItem[]
  readonly workItems?: readonly WorkItemRecord[]
  readonly threads: readonly ThreadRecord[]
  readonly tasks: readonly TaskRecord[]
  readonly workflowRuns: readonly WorkflowRunRecord[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly memoryAttention?: readonly MemoryAttentionView[]
  readonly evalProposals?: readonly EvalProposalItem[]
  readonly secBusy?: boolean
  readonly onResolveMemoryAttention?: (id: string, action: 'approve' | 'dismiss') => Promise<void>
  readonly onAdoptProposal?: (item: EvalProposalItem) => Promise<void>
  readonly onOpenModules?: () => void
  readonly onResolveRuling: (id: string, decision: 'approve' | 'reject', falseBlock?: boolean, grantScope?: ApprovalGrantScope, selectedOptionId?: string) => Promise<void>
  readonly onRevokeGrant: (id: string) => Promise<void>
  readonly onOpenThread: (threadId: string) => void
  readonly onOpenTask: (taskId: string) => void
  readonly onOpenWorkflows: () => void
  readonly onRefreshFocus: () => void
  readonly onRefreshWorkflows: () => void
  readonly onFollowUpSignal?: (text: string) => Promise<void> | void
  readonly onToast: (msg: string) => void
}

export function FocusInboxPanel(props: FocusInboxPanelProps) {
  const imInbox = useImInbox(true)
  const workItems = props.workItems ?? []
  const openMatters = workItems.filter(w => w.kind === 'matter' && w.status !== 'done' && w.status !== 'cancelled')
  const attentionThreads = props.threads.filter(
    t => t.status === 'waiting_approval' || t.status === 'error' || Boolean(t.lastReport?.needsBoss),
  )
  const runningThreads = props.threads.filter(t => t.status === 'running')
  const attentionTasks = props.tasks.filter(t => t.status === 'failed' || t.status === 'waiting_quota')
  const runningTasks = props.tasks.filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval')
  const gates = waitingGates(props.workflowRuns)
  const gateRulingIds = new Set(gates.map(g => g.rulingId))
  const plainRulings = props.rulings.filter(r => !gateRulingIds.has(r.id))
  const runningRuns = props.workflowRuns.filter(r => r.status === 'running')
  const openMemoryAttention = (props.memoryAttention ?? []).filter(a => a.status === 'pending' || a.status === 'asked')
  const formatWsName = (wsId?: string) => {
    if (!wsId) return ''
    return props.workspaces.find(w => w.id === wsId)?.repository.split(/[/\\]/).filter(Boolean).pop() || wsId
  }
  const hasProposal = Boolean(selectVisibleProposal(props.evalProposals ?? [], Boolean(props.secBusy)))
  const emptyAll = plainRulings.length === 0 && gates.length === 0 && runningRuns.length === 0
    && props.watches.length === 0 && openMatters.length === 0 && attentionThreads.length === 0
    && runningThreads.length === 0 && attentionTasks.length === 0 && runningTasks.length === 0
    && openMemoryAttention.length === 0 && !hasProposal && imInbox.signals.length === 0 && !imInbox.latestDigest

  return (
    <div className="gov-list">
      {emptyAll && (
        <div className="banner-info">目前无待拍板项或阻塞追踪，系统运行安静。可在下方添加事项或关注追踪，或在总秘频道随口交代。</div>
      )}

      {plainRulings.length > 0 && (
        <div className="field">
          <span className="field-label">待拍板审批 ({plainRulings.length})</span>
          {plainRulings.map(r => (
            <div key={r.id} className="delivery-receipt">
              <div className="delivery-receipt-head">
                <span className="topbar-group">
                  <span className="pill pill-rust">待裁决</span>
                  {r.toolName && <span className="pill mono">{r.toolName}</span>}
                </span>
                {r.grantLabel && <span className="muted mono">{r.grantLabel}</span>}
              </div>
              <div className="delivery-receipt-lead">{r.question}</div>
              {r.inputSummary && <pre className="tool-pre">{r.inputSummary}</pre>}
              {r.kind !== 'tool_approval' && r.options && r.options.length > 0 ? (
                <RulingOptions options={r.options} onSelect={optId => void props.onResolveRuling(r.id, 'approve', false, undefined, optId)} />
              ) : (
                <div className="ruling-dock-actions">
                  <button type="button" className="btn btn-primary btn-xs" onClick={() => void props.onResolveRuling(r.id, 'approve', false, 'once')}>允许本次</button>
                  {(r.maxGrantScope === 'thread' || r.maxGrantScope === 'persistent') && (
                    <button type="button" className="btn btn-xs" onClick={() => void props.onResolveRuling(r.id, 'approve', false, 'thread')}>本会话允许</button>
                  )}
                  {r.maxGrantScope === 'persistent' && (
                    <button type="button" className="btn btn-xs" onClick={() => void props.onResolveRuling(r.id, 'approve', false, 'persistent')}>本工作区永久</button>
                  )}
                  <button type="button" className="btn btn-danger btn-xs" onClick={() => void props.onResolveRuling(r.id, 'reject')}>拒绝</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <WorkflowGateCards gates={gates} onOpenWorkflows={props.onOpenWorkflows} onResolved={() => { props.onRefreshFocus(); props.onRefreshWorkflows() }} onToast={props.onToast} />

      <FocusImSignalsSection
        inbox={imInbox}
        openMatters={openMatters}
        secBusy={props.secBusy}
        onOpenThread={props.onOpenThread}
        onFollowUp={props.onFollowUpSignal}
        onRefreshFocus={props.onRefreshFocus}
        onToast={props.onToast}
      />

      <FocusMemoryProposalCards
        memoryAttention={props.memoryAttention ?? []}
        evalProposals={props.evalProposals ?? []}
        secBusy={Boolean(props.secBusy)}
        onResolveMemoryAttention={props.onResolveMemoryAttention}
        onAdoptProposal={props.onAdoptProposal}
        onOpenModules={props.onOpenModules}
        onToast={props.onToast}
      />

      {(attentionThreads.length > 0 || runningThreads.length > 0 || attentionTasks.length > 0 || runningTasks.length > 0 || runningRuns.length > 0) && (
        <div className="field">
          <span className="field-label">子会话与队列动态 ({attentionThreads.length + runningThreads.length + attentionTasks.length + runningTasks.length + runningRuns.length})</span>
          {attentionTasks.map(tk => (
            <div key={tk.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title"><span className={`pill ${tk.status === 'waiting_quota' ? 'pill-brass' : 'pill-rust'}`}>{tk.status === 'waiting_quota' ? '限流等待' : '执行失败'}</span> {tk.title}</span>
                <span className="gov-row-sub">{formatTaskError(tk.error ?? '')}</span>
              </div>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask(tk.id)}>查看 <ChevronRight size={12} /></button>
            </div>
          ))}
          {attentionThreads.map(th => (
            <div key={th.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">
                  <span className="pill pill-rust">{th.status === 'error' ? '异常' : th.status === 'waiting_approval' ? '待审批' : '待拍板'}</span>{' '}
                  {th.title}
                </span>
                <span className="gov-row-sub">{th.lastReport?.brief ? stripInlineMarkdown(th.lastReport.brief) : (th.lastError ?? th.harness)}</span>
              </div>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread(th.id)}>
                进入 <ChevronRight size={12} />
              </button>
            </div>
          ))}
          {runningThreads.map(th => (
            <div key={th.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title"><span className="pill pill-brass">运行中</span> {th.title}</span>
                <span className="gov-row-sub">{[formatWsName(th.workspaceId), th.harness].filter(Boolean).join(' · ')}</span>
              </div>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread(th.id)}>
                查看 <ChevronRight size={12} />
              </button>
            </div>
          ))}
          <WorkflowRunningRows runs={runningRuns} onOpenWorkflows={props.onOpenWorkflows} />
          {runningTasks.map(tk => (
            <div key={tk.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title"><span className="pill pill-brass">后台任务</span> {tk.title}</span>
                <span className="gov-row-sub">{[formatTaskStatus(tk.status).label, formatWsName(tk.workspaceId)].filter(Boolean).join(' · ')}</span>
              </div>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask(tk.id)}>
                详情 <ChevronRight size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      <FocusMatterSection
        workItems={workItems}
        workspaces={props.workspaces}
        onRefreshFocus={props.onRefreshFocus}
        onToast={props.onToast}
      />

      <FocusWatchSection
        watches={props.watches}
        workItems={workItems}
        threads={props.threads}
        workspaces={props.workspaces}
        onOpenThread={props.onOpenThread}
        onRefreshFocus={props.onRefreshFocus}
        onToast={props.onToast}
      />

      {props.grants.length > 0 && (
        <div className="field">
          <span className="field-label"><ShieldCheck size={12} /> 已记住的快捷授权 ({props.grants.length})</span>
          {props.grants.map(g => (
            <div key={g.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">
                  <span className={`pill ${g.scope === 'persistent' ? 'pill-brass' : 'pill-slate'}`}>{g.scope === 'persistent' ? '工作区永久' : '本会话'}</span>{' '}
                  {g.label}
                </span>
                <span className="gov-row-sub mono">{g.grantKey} · 命中 {g.hitCount} 次</span>
              </div>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => void props.onRevokeGrant(g.id)}>撤销</button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
