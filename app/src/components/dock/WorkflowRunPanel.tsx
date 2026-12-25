/** 多步协同工作流实时进度面板：上方阶段轨投影（含并行分叉点选），下方当前选中步骤/分支快照与行内 Gate 拍板。 */
import { BookmarkPlus, Check, ExternalLink, MessageSquarePlus, SkipForward, Square, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { buildRailNodesFromRun, pickDefaultRunSelection, type WorkflowSelection } from '../../lib/workflow-rail'
import type { WorkflowRecipe, WorkflowRunRecord, WorkflowStepRun } from '../../types'
import { WorkflowStageRail } from '../governance/WorkflowStageRail'
import { PlanAnnotator } from '../timeline/PlanAnnotator'
import { StreamingMarkdown } from '../timeline/StreamingMarkdown'

const STATUS_MAP: Record<string, string> = {
  pending: '待运行', running: '推进中', waiting_gate: '待拍板',
  completed: '已完成', skipped: '已自动折叠', failed: '失败', cancelled: '已中止',
}
const statusLabel = (s: string) => STATUS_MAP[s] ?? s
const statusPillClass = (s: string) => (s === 'completed' ? 'pill-sage' : s === 'running' ? 'pill-brass' : (s === 'waiting_gate' || s === 'failed' || s === 'cancelled') ? 'pill-rust' : 'pill-slate')

function StepOutput(props: { readonly text: string; readonly streaming: boolean; readonly label: string; readonly defaultOpen: boolean }) {
  const [open, setOpen] = useState(props.defaultOpen)
  return (
    <details className="wf-step-out" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>{props.label}（{props.text.length} 字）</summary>
      {open && <div className="wf-step-md"><StreamingMarkdown text={props.text} streaming={props.streaming} /></div>}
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
  const [manualSel, setManualSel] = useState<{ readonly runId: string; readonly sel: WorkflowSelection } | null>(null)
  const [gateNotes, setGateNotes] = useState<Record<string, string>>({})
  const [annotatingGateId, setAnnotatingGateId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState('')

  const activeRun = props.runs.find(r => r.id === selectedId) ?? props.runs[0]
  const railNodes = useMemo(() => (activeRun ? buildRailNodesFromRun(activeRun) : []), [activeRun])
  const defaultSel = useMemo(() => (activeRun ? pickDefaultRunSelection(activeRun) : null), [activeRun])

  const selection = useMemo(() => {
    if (!activeRun) return null
    if (manualSel && manualSel.runId === activeRun.id) {
      const st = activeRun.steps.find(s => s.id === manualSel.sel.stepId)
      if (st) {
        if (!manualSel.sel.branchId || st.branches?.some(b => b.id === manualSel.sel.branchId)) return manualSel.sel
        return { stepId: st.id }
      }
    }
    return defaultSel
  }, [activeRun, manualSel, defaultSel])

  const selectedIdx = activeRun && selection ? activeRun.steps.findIndex(s => s.id === selection.stepId) : -1
  const selectedStep = selectedIdx >= 0 && activeRun ? activeRun.steps[selectedIdx] : undefined
  const selectedBranch = selectedStep && selection?.branchId ? selectedStep.branches?.find(b => b.id === selection.branchId) : undefined

  const resolveGate = async (step: WorkflowStepRun, decision: 'approve' | 'reject') => {
    if (!step.rulingId) return
    const canRework = Boolean(step.reworkToStep) && (step.reworkCount ?? 0) < (step.maxReworks ?? 1)
    setBusyId(step.rulingId)
    try {
      await api.resolveRuling(step.rulingId, decision, gateNotes[step.rulingId]?.trim())
      props.onToast(decision === 'approve' ? '已放行工作流继续推进' : (canRework ? '已打回上游步骤返工' : '已中止工作流'))
      props.onRefresh()
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  const precipitateRun = async (runId: string) => {
    try { const res = await api.precipitateWorkflow({ workflowRunId: runId }); props.onPrecipitate(res.draft) }
    catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
  }

  if (props.runs.length === 0) {
    return (
      <div className="wf-empty">
        <p>暂无协同工作流运行记录。</p>
        <p className="muted">在主输入框敲 <code className="mono">/ideate-ship</code>、<code className="mono">/council</code> 或 <code className="mono">/google-ops</code> 即可一键启动多 AI 接力。</p>
      </div>
    )
  }

  const gatePlanText = activeRun && selectedStep
    ? (selectedStep.output?.trim() ? selectedStep.output : [...activeRun.steps.slice(0, selectedIdx)].reverse().find(s => Boolean(s.output?.trim()))?.output)
    : undefined
  const snapshotOutput = selectedBranch
    ? selectedBranch.output
    : (selectedStep?.output?.trim() ? selectedStep.output : (selectedStep?.status === 'waiting_gate' ? gatePlanText : undefined))
  const snapshotError = selectedBranch?.error ?? selectedStep?.error
  const isFallbackPreview = Boolean(!selectedBranch && selectedStep?.status === 'waiting_gate' && !selectedStep.output?.trim() && snapshotOutput)

  return (
    <div className="wf-panel">
      <div className="wf-run-strip">
        {props.runs.slice(0, 8).map(r => (
          <button key={r.id} type="button" className={`btn btn-xs${activeRun?.id === r.id ? ' btn-primary' : ' btn-ghost'}`} onClick={() => { setSelectedId(r.id); setManualSel(null) }}>
            /{r.recipeId} <span className={`pill ${statusPillClass(r.status)}`}>{statusLabel(r.status)}</span>
          </button>
        ))}
      </div>

      {activeRun && (
        <div className="wf-run-card">
          <div className="wf-run-head">
            <div className="gov-row-main">
              <span className="gov-row-title"><span className="pill mono">/{activeRun.recipeId}</span> {activeRun.recipeName}</span>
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

          <WorkflowStageRail mode="run" nodes={railNodes} selection={selection} onSelect={sel => setManualSel({ runId: activeRun.id, sel })} />

          {selectedStep && (
            <div className={`wf-snapshot-card is-${selectedBranch?.status ?? selectedStep.status}`}>
              <div className="wf-step-head">
                <span className="gov-row-title">
                  <span className="mono muted">{selectedIdx + 1}.</span> {selectedStep.label}
                  {selectedBranch && <span className="muted"> / {selectedBranch.label}</span>}
                  <span className={`pill ${statusPillClass(selectedBranch?.status ?? selectedStep.status)}`}>
                    {statusLabel(selectedBranch?.status ?? selectedStep.status)}
                  </span>
                  {!selectedBranch && selectedStep.skippedReason === 'same_target' && (
                    <span className="pill pill-slate"><SkipForward size={10} /> 同源折叠{selectedStep.collapsedFromStepId ? ` ← ${selectedStep.collapsedFromStepId}` : ''}</span>
                  )}
                  {!selectedBranch && selectedStep.resolvedFromFallback && <span className="pill pill-brass">已语义降级</span>}
                  {!selectedBranch && selectedStep.exitCode !== undefined && selectedStep.exitCode !== null && (
                    <span className={`pill mono ${selectedStep.exitCode === 0 ? 'pill-sage' : 'pill-rust'}`}>exit={selectedStep.exitCode}</span>
                  )}
                </span>
                <div className="topbar-group">
                  {selectedBranch ? (
                    <span className="pill mono">{selectedBranch.harness ?? selectedBranch.profile}{selectedBranch.model ? ` · ${selectedBranch.model}` : ''}</span>
                  ) : selectedStep.harness ? (
                    <span className="pill mono">{selectedStep.harness}{selectedStep.model ? ` · ${selectedStep.model}` : ''}</span>
                  ) : null}
                  {selectedBranch && (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setManualSel({ runId: activeRun.id, sel: { stepId: selectedStep.id } })}>返回汇总</button>
                  )}
                  {(selectedBranch?.taskId ?? selectedStep.taskId) && (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenTask((selectedBranch?.taskId ?? selectedStep.taskId)!)}>
                      <ExternalLink size={11} /> 详情
                    </button>
                  )}
                </div>
              </div>

              {snapshotError && <div className="banner-err">{snapshotError}</div>}
              {!selectedBranch && selectedStep.gateNote && selectedStep.status !== 'waiting_gate' && (
                <div className="wf-gate-note muted">拍板意见：{selectedStep.gateNote}</div>
              )}

              {!selectedBranch && selectedStep.status === 'waiting_gate' && selectedStep.rulingId && (() => {
                const rulingId = selectedStep.rulingId
                const isAnnotating = annotatingGateId === rulingId && Boolean(gatePlanText)
                const canRework = Boolean(selectedStep.reworkToStep) && (selectedStep.reworkCount ?? 0) < (selectedStep.maxReworks ?? 1)
                return (
                  <div className="wf-gate-box">
                    <textarea
                      className="diff-cmt-input" rows={2} value={gateNotes[rulingId] ?? ''}
                      onChange={e => setGateNotes(prev => ({ ...prev, [rulingId]: e.target.value }))}
                      placeholder="可选：补充微调意见，将原样注入下游步骤…"
                    />
                    <div className="topbar-group">
                      <button type="button" className="btn btn-primary btn-xs" disabled={busyId === rulingId} onClick={() => void resolveGate(selectedStep, 'approve')}>
                        <Check size={12} /> 拍板放行
                      </button>
                      <button type="button" className="btn btn-danger btn-xs" disabled={busyId === rulingId} onClick={() => void resolveGate(selectedStep, 'reject')}>
                        <X size={12} /> {canRework ? '打回返工' : '中止流水线'}
                      </button>
                      {gatePlanText && (
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => setAnnotatingGateId(isAnnotating ? null : rulingId)}>
                          <MessageSquarePlus size={12} /> {isAnnotating ? '收起批注' : '逐段批注方案'}
                        </button>
                      )}
                    </div>
                    {isAnnotating && gatePlanText && (
                      <PlanAnnotator
                        text={gatePlanText} submitLabel="填入拍板意见"
                        onSubmitFeedback={text => setGateNotes(prev => ({ ...prev, [rulingId]: prev[rulingId] ? `${prev[rulingId]}\n\n${text}` : text }))}
                        onClose={() => setAnnotatingGateId(null)}
                      />
                    )}
                  </div>
                )
              })()}

              {snapshotOutput ? (
                <StepOutput
                  key={`${activeRun.id}-${selectedStep.id}-${selectedBranch?.id ?? 'step'}-${Boolean(snapshotOutput)}`}
                  text={snapshotOutput}
                  streaming={(selectedBranch?.status ?? selectedStep.status) === 'running'}
                  label={isFallbackPreview ? '前置方案预览' : '查看本步输出'}
                  defaultOpen
                />
              ) : !snapshotError && selectedStep.status !== 'waiting_gate' && (
                <div className="muted wf-snapshot-empty">暂无输出快照</div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
