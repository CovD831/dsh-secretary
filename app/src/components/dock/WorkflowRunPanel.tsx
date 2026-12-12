/** 多步协同工作流实时进度面板：每步真实 (Harness+模型)、同源折叠标识、行内 Gate 拍板与一键沉淀。 */
import { BookmarkPlus, Check, ExternalLink, MessageSquarePlus, SkipForward, Square, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import type { WorkflowRecipe, WorkflowRunRecord, WorkflowStepRun } from '../../types'
import { PlanAnnotator } from '../timeline/PlanAnnotator'
import { StreamingMarkdown } from '../timeline/StreamingMarkdown'

function statusPillClass(status: string): string {
  if (status === 'completed') return 'pill-sage'
  if (status === 'running') return 'pill-brass'
  if (status === 'waiting_gate') return 'pill-rust'
  if (status === 'failed' || status === 'cancelled') return 'pill-rust'
  return 'pill-slate'
}

function statusLabel(status: string): string {
  const map: Record<string, string> = {
    pending: '待运行', running: '推进中', waiting_gate: '待拍板',
    completed: '已完成', skipped: '已自动折叠', failed: '失败', cancelled: '已中止',
  }
  return map[status] ?? status
}

/** 步骤产出按 Markdown 完整渲染（零字数硬截断），折叠时不挂载渲染树。 */
function StepOutput(props: { readonly step: WorkflowStepRun; readonly defaultOpen: boolean }) {
  const [open, setOpen] = useState(props.defaultOpen)
  const out = props.step.output ?? ''
  return (
    <details className="wf-step-out" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>查看本步输出（{out.length} 字）</summary>
      {open && <div className="wf-step-md"><StreamingMarkdown text={out} streaming={props.step.status === 'running'} /></div>}
    </details>
  )
}

export function WorkflowRunPanel(props: {
  readonly runs: readonly WorkflowRunRecord[]
  readonly onOpenTask: (taskId: string) => void
  readonly onPrecipitate: (draft: WorkflowRecipe) => void
  readonly onRefresh: () => void
  readonly onToast: (msg: string) => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [gateNotes, setGateNotes] = useState<Record<string, string>>({})
  const [annotatingGateId, setAnnotatingGateId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState('')

  const activeRun = props.runs.find(r => r.id === selectedId) ?? props.runs[0]

  const resolveGate = async (step: WorkflowStepRun, decision: 'approve' | 'reject') => {
    if (!step.rulingId) return
    setBusyId(step.rulingId)
    try {
      const note = gateNotes[step.rulingId]?.trim()
      await api.resolveRuling(step.rulingId, decision, note)
      props.onToast(decision === 'approve' ? '已放行工作流继续推进' : '已中止工作流')
      props.onRefresh()
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e))
    } finally { setBusyId('') }
  }

  const precipitateRun = async (runId: string) => {
    try {
      const res = await api.precipitateWorkflow({ workflowRunId: runId })
      props.onPrecipitate(res.draft)
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }

  if (props.runs.length === 0) {
    return (
      <div className="wf-empty">
        <p>暂无协同工作流运行记录。</p>
        <p className="muted">在主输入框敲 <code className="mono">/ideate-ship</code>、<code className="mono">/council</code> 或 <code className="mono">/google-ops</code> 即可一键启动多 AI 接力。</p>
      </div>
    )
  }

  return (
    <div className="wf-panel">
      <div className="wf-run-strip">
        {props.runs.slice(0, 8).map(r => (
          <button
            key={r.id}
            type="button"
            className={`btn btn-xs${activeRun?.id === r.id ? ' btn-primary' : ' btn-ghost'}`}
            onClick={() => setSelectedId(r.id)}
          >
            /{r.recipeId} <span className={`pill ${statusPillClass(r.status)}`}>{statusLabel(r.status)}</span>
          </button>
        ))}
      </div>

      {activeRun && (
        <div className="wf-run-card">
          <div className="wf-run-head">
            <div className="gov-row-main">
              <span className="gov-row-title">
                <span className="pill mono">/{activeRun.recipeId}</span> {activeRun.recipeName}
              </span>
              <span className="gov-row-sub">{activeRun.input}</span>
            </div>
            <div className="topbar-group">
              {(activeRun.status === 'running' || activeRun.status === 'waiting_gate') && (
                <button type="button" className="btn btn-danger btn-xs" onClick={() => void api.cancelWorkflowRun(activeRun.id).then(props.onRefresh)}>
                  <Square size={11} /> 停止
                </button>
              )}
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => void precipitateRun(activeRun.id)}>
                <BookmarkPlus size={12} /> 沉淀为配方
              </button>
            </div>
          </div>

          {activeRun.error && <div className="banner-err">{activeRun.error}</div>}

          <div className="wf-steps">
            {activeRun.steps.map((step, idx) => (
              <div key={step.id} className={`wf-step is-${step.status}`}>
                <div className="wf-step-head">
                  <span className="gov-row-title">
                    <span className="mono muted">{idx + 1}.</span> {step.label}
                    <span className={`pill ${statusPillClass(step.status)}`}>{statusLabel(step.status)}</span>
                    {step.skippedReason === 'same_target' && (
                      <span className="pill pill-slate"><SkipForward size={10} /> 同源折叠</span>
                    )}
                    {step.resolvedFromFallback && <span className="pill pill-brass">已语义降级</span>}
                  </span>
                  <div className="topbar-group">
                    {step.harness && (
                      <span className="pill mono">{step.harness}{step.model ? ` · ${step.model}` : ''}</span>
                    )}
                    {step.taskId && (
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask(step.taskId!)}>
                        <ExternalLink size={11} /> 详情
                      </button>
                    )}
                  </div>
                </div>

                {step.branches && step.branches.length > 0 && (
                  <div className="wf-branches">
                    {step.branches.map(b => (
                      <div key={b.id} className="wf-branch-row">
                        <span className="mono">{b.label}</span>
                        <span className="muted mono">{b.harness ?? b.profile}{b.model ? ` / ${b.model}` : ''}</span>
                        <span className={`pill ${statusPillClass(b.status)}`}>{statusLabel(b.status)}</span>
                        {b.taskId && (
                          <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask(b.taskId!)}>查看</button>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {step.status === 'waiting_gate' && step.rulingId && (() => {
                  const rulingId = step.rulingId
                  const gatePlanText = step.output?.trim()
                    ? step.output
                    : [...activeRun.steps.slice(0, idx)].reverse().find(s => Boolean(s.output?.trim()))?.output
                  const isAnnotating = annotatingGateId === rulingId && Boolean(gatePlanText)
                  return (
                    <div className="wf-gate-box">
                      <textarea
                        className="diff-cmt-input"
                        rows={2}
                        value={gateNotes[rulingId] ?? ''}
                        onChange={e => setGateNotes(prev => ({ ...prev, [rulingId]: e.target.value }))}
                        placeholder="可选：补充微调意见，将原样注入下游步骤…"
                      />
                      <div className="topbar-group">
                        <button type="button" className="btn btn-primary btn-xs" disabled={busyId === rulingId} onClick={() => void resolveGate(step, 'approve')}>
                          <Check size={12} /> 拍板放行
                        </button>
                        <button type="button" className="btn btn-danger btn-xs" disabled={busyId === rulingId} onClick={() => void resolveGate(step, 'reject')}>
                          <X size={12} /> 中止流水线
                        </button>
                        {gatePlanText && (
                          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setAnnotatingGateId(isAnnotating ? null : rulingId)}>
                            <MessageSquarePlus size={12} /> {isAnnotating ? '收起批注' : '逐段批注方案'}
                          </button>
                        )}
                      </div>
                      {isAnnotating && gatePlanText && (
                        <PlanAnnotator
                          text={gatePlanText}
                          submitLabel="填入拍板意见"
                          onSubmitFeedback={text => setGateNotes(prev => ({ ...prev, [rulingId]: prev[rulingId] ? `${prev[rulingId]}\n\n${text}` : text }))}
                          onClose={() => setAnnotatingGateId(null)}
                        />
                      )}
                    </div>
                  )
                })()}

                {step.output && <StepOutput key={`${activeRun.id}-${step.id}`} step={step} defaultOpen={step.status === 'waiting_gate' || idx === activeRun.steps.length - 1} />}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
