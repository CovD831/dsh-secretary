/** 焦点收件箱的流水线区块：待拍板 Gate 行内放行 / 中止（含微调意见）与运行中流水线当前步骤。 */
import { Check, ChevronRight, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import type { GateInfo } from '../../lib/focus-count'
import type { WorkflowRunRecord } from '../../types'

export function WorkflowGateCards(props: {
  readonly gates: readonly GateInfo[]
  readonly onOpenWorkflows: () => void
  readonly onResolved: () => void
  readonly onToast: (msg: string) => void
}) {
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [busyId, setBusyId] = useState('')
  if (props.gates.length === 0) return null

  const resolve = async (rulingId: string, decision: 'approve' | 'reject', canRework: boolean) => {
    setBusyId(rulingId)
    try {
      await api.resolveRuling(rulingId, decision, notes[rulingId]?.trim() || undefined)
      props.onToast(decision === 'approve' ? '已放行工作流继续推进' : (canRework ? '已打回上游步骤返工' : '已中止工作流'))
      props.onResolved()
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusyId('') }
  }

  return (
    <div className="field">
      <span className="field-label">流水线待拍板 ({props.gates.length})</span>
      {props.gates.map(({ run, step, rulingId }) => {
        const canRework = Boolean(step.reworkToStep) && (step.reworkCount ?? 0) < (step.maxReworks ?? 1)
        return (
          <div key={run.id} className="delivery-receipt">
            <div className="delivery-receipt-head">
              <span className="topbar-group">
                <span className="pill pill-rust">待拍板</span>
                <span className="pill mono">/{run.recipeId}</span>
              </span>
              <button type="button" className="btn btn-ghost btn-xs" onClick={props.onOpenWorkflows}>流水线 <ChevronRight size={12} /></button>
            </div>
            <div className="delivery-receipt-lead">{run.recipeName} · {step.label}</div>
            {step.gateNote && <div className="muted wf-gate-note">{step.gateNote}</div>}
            {rulingId && (
              <div className="wf-gate-box">
                <input
                  className="input"
                  value={notes[rulingId] ?? ''}
                  onChange={e => setNotes(prev => ({ ...prev, [rulingId]: e.target.value }))}
                  placeholder="可选：补充微调意见，将原样注入下游步骤…"
                />
                <div className="topbar-group">
                  <button type="button" className="btn btn-primary btn-xs" disabled={busyId === rulingId} onClick={() => void resolve(rulingId, 'approve', canRework)}>
                    <Check size={12} /> 拍板放行
                  </button>
                  <button type="button" className="btn btn-danger btn-xs" disabled={busyId === rulingId} onClick={() => void resolve(rulingId, 'reject', canRework)}>
                    <X size={12} /> {canRework ? '打回返工' : '中止流水线'}
                  </button>
                </div>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function WorkflowRunningRows(props: { readonly runs: readonly WorkflowRunRecord[]; readonly onOpenWorkflows: () => void }) {
  return (
    <>
      {props.runs.map(run => {
        const step = run.steps.find(s => s.status === 'running') ?? run.steps[run.currentStepIndex]
        return (
          <div key={run.id} className="gov-row">
            <div className="gov-row-main">
              <span className="gov-row-title"><span className="pill pill-brass">流水线</span> {run.recipeName}</span>
              <span className="gov-row-sub">第 {Math.min(run.currentStepIndex + 1, run.steps.length)}/{run.steps.length} 步{step ? ` · ${step.label}` : ''}</span>
            </div>
            <button type="button" className="btn btn-ghost btn-xs" onClick={props.onOpenWorkflows}>
              查看 <ChevronRight size={12} />
            </button>
          </div>
        )
      })}
    </>
  )
}
