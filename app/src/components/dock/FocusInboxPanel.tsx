/** 主管统一焦点收件箱（Needs You）：聚合待拍板审批（三档授权）、追踪关注事项（Watches）、待处理子会话与已记授权撤销。 */
import { Bell, Check, ChevronRight, Plus, RefreshCw, ShieldCheck, ThumbsDown, ThumbsUp, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import { waitingGates, selectVisibleProposal } from '../../lib/focus-count'
import { formatTaskError, formatTaskStatus, stripInlineMarkdown } from '../../lib/summary-cleaner'
import type { ApprovalGrant, ApprovalGrantScope, EvalProposalItem, MemoryAttentionView, RulingItem, TaskRecord, ThreadRecord, WatchItem, WorkflowRunRecord, WorkspaceDef } from '../../types'
import { RulingOptions } from '../composer/RulingOptions'
import { FocusMemoryProposalCards } from './FocusMemoryProposalCards'
import { WorkflowGateCards, WorkflowRunningRows } from './FocusWorkflowCards'

interface FocusInboxPanelProps {
  readonly rulings: readonly RulingItem[]
  readonly grants: readonly ApprovalGrant[]
  readonly watches: readonly WatchItem[]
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
  readonly onToast: (msg: string) => void
}

const KIND_LABELS: Record<WatchItem['kind'], string> = {
  reminder: '提醒', thread: '子会话', url: '网页', command: '命令',
}

export function FocusInboxPanel(props: FocusInboxPanelProps) {
  const [adding, setAdding] = useState(false)
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<WatchItem['kind']>('reminder')
  const [dueMins, setDueMins] = useState('15')
  const [targetUrl, setTargetUrl] = useState('')
  const [checkCommand, setCheckCommand] = useState('')
  const [threadId, setThreadId] = useState('')
  const [onlyWhen, setOnlyWhen] = useState('')
  const [busyId, setBusyId] = useState('')

  const attentionThreads = props.threads.filter(
    t => t.status === 'waiting_approval' || t.status === 'error' || Boolean(t.lastReport?.needsBoss),
  )
  const runningThreads = props.threads.filter(t => t.status === 'running')
  const triggeredWatches = props.watches.filter(w => w.status === 'triggered')
  const activeWatches = props.watches.filter(w => w.status === 'active' || w.status === 'snoozed')
  const attentionTasks = props.tasks.filter(t => t.status === 'failed' || t.status === 'waiting_quota')
  const runningTasks = props.tasks.filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval')
  const gates = waitingGates(props.workflowRuns)
  const gateRulingIds = new Set(gates.map(g => g.rulingId))
  const plainRulings = props.rulings.filter(r => !gateRulingIds.has(r.id))
  const runningRuns = props.workflowRuns.filter(r => r.status === 'running')

  const handleCreateWatch = async () => {
    if (!title.trim()) { props.onToast('请先填写追踪标题'); return }
    try {
      const dueAt = kind === 'reminder'
        ? new Date(Date.now() + Math.max(1, Number(dueMins) || 15) * 60_000).toISOString()
        : undefined
      await api.createWatch({
        title: title.trim(),
        kind,
        urgency: 'now',
        ...(dueAt ? { dueAt } : {}),
        ...(kind === 'url' && targetUrl.trim() ? { targetUrl: targetUrl.trim() } : {}),
        ...(kind === 'command' && checkCommand.trim() ? { checkCommand: checkCommand.trim(), workspaceId: props.workspaces[0]?.id } : {}),
        ...(kind === 'thread' && (threadId || props.threads[0]?.id) ? { threadId: threadId || props.threads[0]?.id } : {}),
        ...(onlyWhen.trim() ? { onlyWhen: onlyWhen.trim() } : {}),
      })
      setTitle(''); setTargetUrl(''); setCheckCommand(''); setOnlyWhen(''); setAdding(false)
      props.onRefreshFocus()
      props.onToast('已创建追踪事项')
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }

  const runWatchAction = async (id: string, fn: () => Promise<unknown>, okMsg: string) => {
    setBusyId(id)
    try { await fn(); props.onRefreshFocus(); props.onToast(okMsg) }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  const openMemoryAttention = (props.memoryAttention ?? []).filter(a => a.status === 'pending' || a.status === 'asked')
  const formatWsName = (wsId?: string) => {
    if (!wsId) return ''
    return props.workspaces.find(w => w.id === wsId)?.repository.split(/[/\\]/).filter(Boolean).pop() || wsId
  }
  const hasProposal = Boolean(selectVisibleProposal(props.evalProposals ?? [], Boolean(props.secBusy)))
  const emptyAll = plainRulings.length === 0 && gates.length === 0 && runningRuns.length === 0 && props.watches.length === 0 && attentionThreads.length === 0 && runningThreads.length === 0 && attentionTasks.length === 0 && runningTasks.length === 0 && openMemoryAttention.length === 0 && !hasProposal

  return (
    <div className="gov-list">
      {emptyAll && (
        <div className="banner-info">目前无待拍板项或阻塞追踪，系统运行安静。可在下方添加关注事项，或在总秘频道随口交代提醒。</div>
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

      <div className="field">
        <div className="delivery-receipt-head">
          <span className="field-label"><Bell size={12} /> 追踪关注事项 ({triggeredWatches.length} 触发 / {activeWatches.length} 盯梢)</span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setAdding(v => !v)}>
            {adding ? <X size={12} /> : <Plus size={12} />} {adding ? '收起' : '新建追踪'}
          </button>
        </div>

        {adding && (
          <div className="delivery-receipt">
            <div className="field-row">
              <input className="input" value={title} onChange={e => setTitle(e.target.value)} placeholder="要追踪什么（如：15 分钟后复盘 / 盯状态页）" />
              <select className="select select-sm" value={kind} onChange={e => setKind(e.target.value as WatchItem['kind'])}>
                <option value="reminder">定时提醒</option>
                <option value="thread">盯子会话</option>
                <option value="url">盯公开网页</option>
                <option value="command">盯只读命令</option>
              </select>
            </div>
            {kind === 'reminder' && (
              <input className="input mono" value={dueMins} onChange={e => setDueMins(e.target.value)} placeholder="多少分钟后提醒（如 15）" />
            )}
            {kind === 'url' && (
              <input className="input mono" value={targetUrl} onChange={e => setTargetUrl(e.target.value)} placeholder="https://..." />
            )}
            {kind === 'command' && (
              <input className="input mono" value={checkCommand} onChange={e => setCheckCommand(e.target.value)} placeholder="安全只读命令（如 git status --short）" />
            )}
            {kind === 'thread' && (
              <select className="select select-sm" value={threadId || props.threads[0]?.id || ''} onChange={e => setThreadId(e.target.value)}>
                {props.threads.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
              </select>
            )}
            <div className="topbar-group">
              <input className="input" value={onlyWhen} onChange={e => setOnlyWhen(e.target.value)} placeholder="可选 only_when：仅在命中该自然语言条件时打扰" />
              <button type="button" className="btn btn-primary btn-xs" onClick={() => void handleCreateWatch()}>保存</button>
            </div>
          </div>
        )}

        {[...triggeredWatches, ...activeWatches].map(w => (
          <div key={w.id} className="delivery-receipt">
            <div className="delivery-receipt-head">
              <span className="topbar-group">
                <span className={`pill ${w.status === 'triggered' ? 'pill-rust' : 'pill-sage'}`}>
                  {w.status === 'triggered' ? 'Now' : KIND_LABELS[w.kind]}
                </span>
                <strong>{w.title}</strong>
              </span>
              <span className="topbar-group">
                <button type="button" className="btn btn-ghost btn-xs" disabled={busyId === w.id} title="立即检查" onClick={() => void runWatchAction(w.id, () => api.checkWatch(w.id), '已完成即时检查')}>
                  <RefreshCw size={12} />
                </button>
                <button type="button" className="btn btn-ghost btn-xs" disabled={busyId === w.id} title="标记完成" onClick={() => void runWatchAction(w.id, () => api.resolveWatch(w.id, 'done', { feedback: 'useful' }), '已标完成')}>
                  <Check size={12} />
                </button>
                <button type="button" className="btn btn-ghost btn-xs" disabled={busyId === w.id} title="取消追踪" onClick={() => void runWatchAction(w.id, () => api.resolveWatch(w.id, 'cancel'), '已取消追踪')}>
                  <Trash2 size={12} />
                </button>
              </span>
            </div>
            {(w.lastObservation || w.onlyWhen || w.lastError) && (
              <div className="delivery-receipt-lead">
                {w.lastError ? `异常：${w.lastError}` : w.lastObservation ?? `条件：${w.onlyWhen}`}
              </div>
            )}
            <div className="topbar-group">
              {w.threadId && (
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread(w.threadId!)}>
                  进入子会话 <ChevronRight size={12} />
                </button>
              )}
              {w.status === 'triggered' && (
                <>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => void runWatchAction(w.id, () => api.resolveWatch(w.id, 'done', { feedback: 'useful' }), '已记有用并完成')}>
                    <ThumbsUp size={11} /> 有用
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => void runWatchAction(w.id, () => api.resolveWatch(w.id, 'cancel', { feedback: 'not_useful' }), '已记无用并关闭')}>
                    <ThumbsDown size={11} /> 无用
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>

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
