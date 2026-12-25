/** 工作流纵向阶段轨组件：支持编排态（edit）插入/排序/删除与运行态（run）状态投影、Fork-Join 并行横梁与分支点选。 */
import { ArrowDown, ArrowUp, Plus, SkipForward, Trash2 } from 'lucide-react'
import type { WorkflowRailNode, WorkflowSelection, WorkflowStepKind } from '../../lib/workflow-rail'

const STATUS_LABELS: Record<string, string> = {
  pending: '待运行', running: '推进中', waiting_gate: '待拍板',
  completed: '已完成', skipped: '已自动折叠', failed: '失败', cancelled: '已中止',
}
const INSERT_KINDS: ReadonlyArray<readonly [WorkflowStepKind, string]> = [['agent', '步骤'], ['parallel', '并行'], ['check', '脚本门'], ['gate', '拍板门']]
const statusPill = (s?: string) => (s === 'completed' ? 'pill-sage' : s === 'running' ? 'pill-brass' : (s === 'waiting_gate' || s === 'failed' || s === 'cancelled') ? 'pill-rust' : 'pill-slate')
const kindPill = (k: WorkflowStepKind) => (k === 'gate' ? 'pill-rust' : k === 'parallel' ? 'pill-brass' : k === 'check' ? 'pill-slate' : 'pill-sage')
const dotStatus = (s?: string) => (s === 'running' ? 'is-running' : s === 'waiting_gate' ? 'is-approval' : s === 'failed' ? 'is-error' : s === 'completed' ? 'is-idle' : '')

function StepConnector() {
  return (
    <div className="wf-conn-wrap" aria-hidden="true">
      <svg className="wf-conn-svg" viewBox="0 0 24 18" width="24" height="18">
        <line x1="12" y1="0" x2="12" y2="14" stroke="currentColor" strokeWidth="1.5" />
        <polyline points="8,10 12,15 16,10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  )
}

function ForkJoinBeam({ count, join }: { readonly count: number; readonly join?: boolean }) {
  const n = Math.max(1, count)
  const xs = Array.from({ length: n }, (_, i) => ((i + 0.5) / n) * 200)
  return (
    <div className="wf-beam-wrap" aria-hidden="true">
      <svg className="wf-beam-svg" viewBox="0 0 200 18" preserveAspectRatio="none">
        {n === 1 ? (
          <line x1="100" y1="0" x2="100" y2="18" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
        ) : (
          <>
            <line x1="100" y1={join ? 9 : 0} x2="100" y2={join ? 18 : 9} stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            <line x1={xs[0]!} y1="9" x2={xs[xs.length - 1]!} y2="9" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            {xs.map((x, i) => <line key={i} x1={x} y1={join ? 0 : 9} x2={x} y2={join ? 9 : 18} stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />)}
          </>
        )}
      </svg>
    </div>
  )
}

function InsertBar(props: { readonly index: number; readonly disabled: boolean; readonly onInsert: (index: number, kind: WorkflowStepKind) => void }) {
  return (
    <div className="wf-insert-bar">
      {INSERT_KINDS.map(([kind, label]) => (
        <button key={kind} type="button" className="btn btn-ghost btn-xs wf-insert-btn" disabled={props.disabled} onClick={() => props.onInsert(props.index, kind)}>
          <Plus size={11} /> {label}
        </button>
      ))}
    </div>
  )
}

export function WorkflowStageRail(props: {
  readonly mode: 'edit' | 'run'
  readonly nodes: readonly WorkflowRailNode[]
  readonly selection: WorkflowSelection | null
  readonly maxSteps?: number
  readonly onSelect: (sel: WorkflowSelection) => void
  readonly onInsertStep?: (index: number, kind: WorkflowStepKind) => void
  readonly onMoveStep?: (fromIndex: number, toIndex: number) => void
  readonly onRemoveStep?: (index: number) => void
}) {
  const isEdit = props.mode === 'edit'
  const limitReached = props.nodes.length >= (props.maxSteps ?? 16)

  return (
    <div className="wf-rail" data-mode={props.mode}>
      {isEdit && props.onInsertStep && <InsertBar index={0} disabled={limitReached} onInsert={props.onInsertStep} />}

      {props.nodes.map((node, idx) => {
        const stepActive = props.selection?.stepId === node.id
        const cardSelected = stepActive && !props.selection?.branchId
        return (
          <div key={`${idx}-${node.id}`} className="wf-rail-item">
            {idx > 0 && !isEdit && <StepConnector />}
            <div className={`wf-node${node.status ? ` is-${node.status}` : ''}${cardSelected ? ' is-selected' : ''}`} data-step-id={node.id} data-kind={node.kind}>
              <div className="wf-node-head">
                <button type="button" className="wf-node-select" aria-pressed={cardSelected} onClick={() => props.onSelect({ stepId: node.id })}>
                  <span className="wf-node-title">
                    {!isEdit && <span className={`pulse-dot ${dotStatus(node.status)}`} />}
                    <span className="muted mono">#{idx + 1}</span>
                    <span className={`pill mono ${kindPill(node.kind)}`}>{node.kind}</span>
                    <span className="wf-node-label">{node.label}</span>
                  </span>
                  <span className="wf-node-pills">
                    {!isEdit && node.status && <span className={`pill ${statusPill(node.status)}`}>{STATUS_LABELS[node.status] ?? node.status}</span>}
                    {isEdit && node.profile && <span className="pill mono">@{node.profile}</span>}
                    {isEdit && node.mode && <span className="pill pill-slate mono">{node.mode}{node.editMode ? `/${node.editMode}` : ''}</span>}
                    {!isEdit && (node.harness || node.profile) && (
                      <span className="pill mono">{node.harness ?? `@${node.resolvedProfileId ?? node.profile}`}{node.model ? ` · ${node.model}` : ''}</span>
                    )}
                    {node.skippedReason === 'same_target' && (
                      <span className="pill pill-slate"><SkipForward size={10} /> 同源折叠{node.collapsedFromStepId ? ` ← ${node.collapsedFromStepId}` : ''}</span>
                    )}
                    {node.resolvedFromFallback && <span className="pill pill-brass">已语义降级</span>}
                    {node.authorizesSpend && <span className="pill pill-rust">扣费授权门</span>}
                    {!isEdit && node.exitCode !== undefined && node.exitCode !== null && (
                      <span className={`pill mono ${node.exitCode === 0 ? 'pill-sage' : 'pill-rust'}`}>exit={node.exitCode}</span>
                    )}
                    {!isEdit && node.reworkCount && node.reworkCount > 0 ? (
                      <span className="pill pill-brass mono">返工 {node.reworkCount}{node.reworkToStep ? `/${node.maxReworks ?? 1}` : ''}</span>
                    ) : null}
                    {!isEdit && node.rulingId && <span className="pill pill-rust mono">{node.rulingId}</span>}
                    {!isEdit && node.taskId && <span className="pill mono">{node.taskId}</span>}
                  </span>
                </button>

                {isEdit && stepActive && (
                  <div className="wf-node-actions">
                    {props.onMoveStep && (
                      <>
                        <button type="button" className="btn btn-ghost btn-xs" aria-label="上移步骤" disabled={idx === 0} onClick={() => props.onMoveStep!(idx, idx - 1)}><ArrowUp size={12} /></button>
                        <button type="button" className="btn btn-ghost btn-xs" aria-label="下移步骤" disabled={idx === props.nodes.length - 1} onClick={() => props.onMoveStep!(idx, idx + 1)}><ArrowDown size={12} /></button>
                      </>
                    )}
                    {props.onRemoveStep && (
                      <button type="button" className="btn btn-ghost btn-xs" aria-label="删除步骤" disabled={props.nodes.length <= 1} onClick={() => props.onRemoveStep!(idx)}><Trash2 size={12} /></button>
                    )}
                  </div>
                )}
              </div>

              {isEdit && (node.cwdFromStep || node.skipIfSameTargetAs || node.showStepOutput || node.capabilities?.length || node.question || node.command || node.reworkToStep) && (
                <div className="wf-node-meta mono">
                  {node.capabilities?.length ? <span className="pill">+{node.capabilities.join(',+')}</span> : null}
                  {node.cwdFromStep ? <span>cwd←{node.cwdFromStep}</span> : null}
                  {node.skipIfSameTargetAs ? <span>同源折叠:{node.skipIfSameTargetAs}</span> : null}
                  {node.showStepOutput ? <span>审阅:{node.showStepOutput}</span> : null}
                  {node.reworkToStep ? <span>打回→{node.reworkToStep}×{node.maxReworks ?? 1}</span> : null}
                  {node.command ? <span className="wf-node-q">$ {node.command}</span> : null}
                  {node.question ? <span className="wf-node-q">{node.question}</span> : null}
                </div>
              )}

              {node.branches && node.branches.length > 0 && (
                <div className="wf-fork-wrap">
                  <ForkJoinBeam count={node.branches.length} />
                  <div className="wf-fork-grid">
                    {node.branches.map(br => {
                      const brSelected = stepActive && props.selection?.branchId === br.id
                      return (
                        <button
                          key={br.id}
                          type="button"
                          className={`wf-branch-lane${br.status ? ` is-${br.status}` : ''}${brSelected ? ' is-selected' : ''}`}
                          aria-pressed={brSelected}
                          data-branch-id={br.id}
                          onClick={() => props.onSelect({ stepId: node.id, branchId: br.id })}
                        >
                          <span className="wf-branch-head">
                            <span className="wf-branch-title">{br.label}</span>
                            {!isEdit && br.status && <span className={`pill ${statusPill(br.status)}`}>{STATUS_LABELS[br.status] ?? br.status}</span>}
                          </span>
                          <span className="wf-branch-meta mono">
                            {isEdit ? (
                              <><span>@{br.profile}</span><span>{br.mode}{br.editMode ? `/${br.editMode}` : ''}</span>{br.cwdFromStep && <span>cwd←{br.cwdFromStep}</span>}</>
                            ) : (
                              <><span>{br.harness ?? br.profile}{br.model ? ` · ${br.model}` : ''}</span>{br.taskId && <span>{br.taskId}</span>}</>
                            )}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                  <ForkJoinBeam count={node.branches.length} join />
                </div>
              )}
            </div>
            {isEdit && props.onInsertStep && <InsertBar index={idx + 1} disabled={limitReached} onInsert={props.onInsertStep} />}
          </div>
        )
      })}
    </div>
  )
}
