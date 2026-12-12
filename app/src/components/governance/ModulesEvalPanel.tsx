/** 护栏评估闭环面板：RSI 摩擦提案（只提案不自动安装）、在线 5 指标透明账本、SOP 草案与配对回放报告。 */
import { RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { govApi } from '../../lib/api-gov'
import type {
  EvalCaseSummary, EvalProposalsResponse, GuardDraftPrefill, ModuleLedgerReport,
  ModuleStage, PairedReplayReport, PlaybookDraftPrefill, SopDraftsResponse,
} from '../../types'

const REC_BADGE: Record<string, readonly [string, string]> = {
  keep: ['建议保留', 'pill-sage'],
  watch: ['需观察', 'pill-brass'],
  prune_candidate: ['建议清理', 'pill-rust'],
}
const VERDICT_BADGE: Record<string, readonly [string, string]> = {
  promote_candidate: ['建议晋升', 'pill-sage'],
  reject_regression: ['回归驳回', 'pill-rust'],
  unmeasured: ['不可测 / 待补样本', 'pill-brass'],
}

export function ModulesEvalPanel(props: {
  readonly ledger: ModuleLedgerReport | null
  readonly proposals: EvalProposalsResponse | null
  readonly sopDrafts: SopDraftsResponse | null
  readonly evalCases: readonly EvalCaseSummary[]
  readonly replayReport: PairedReplayReport | null
  readonly onRefreshEval: () => void
  readonly onAdoptStage: (moduleId: string, stage: ModuleStage) => void
  readonly onPrefillGuard: (draft: GuardDraftPrefill, sourceLabel: string) => void
  readonly onPrefillPlaybook: (draft: PlaybookDraftPrefill, sourceLabel: string) => void
  readonly onMessage: (msg: string) => void
}) {
  const [confirmRejectId, setConfirmRejectId] = useState<string | null>(null)
  const [draftBusyKey, setDraftBusyKey] = useState<string | null>(null)

  const propItems = props.proposals?.proposals ?? []
  const sopItems = props.sopDrafts?.drafts ?? []
  const cleanCount = props.evalCases.filter(c => c.expected === 'clean').length
  const defectCount = props.evalCases.filter(c => c.expected === 'defect').length

  const handlePrefillProposal = async (prop: EvalProposalsResponse['proposals'][number]) => {
    const key = prop.key ?? prop.summary
    setDraftBusyKey(key)
    try {
      const res = await govApi.draftGuardFromProposal({
        key: prop.key, rootKind: prop.rootKind, category: prop.category,
        loci: prop.loci, sharedLoci: prop.sharedLoci, summary: prop.summary,
      })
      if (res.draft) props.onPrefillGuard(res.draft, `RSI 提案 ${prop.key ?? ''}`)
    } catch (e) { props.onMessage(`起草 Guard 失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setDraftBusyKey(null) }
  }

  const handleReject = async (moduleId: string) => {
    setConfirmRejectId(null)
    try {
      await govApi.rejectModuleOverride(moduleId)
      props.onMessage(`已记录 ${moduleId} 误拦反馈`)
      props.onRefreshEval()
    } catch (e) { props.onMessage(`标记误拦失败：${e instanceof Error ? e.message : String(e)}`) }
  }

  return (
    <>
      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">在线 5 指标账本与配对回放</h3>
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onRefreshEval}>
            <RefreshCw size={12} /> 刷新评估
          </button>
        </div>

        {!props.ledger ? (
          <div className="muted">正在从 M0 事件脊聚合在线账本…</div>
        ) : props.ledger.items.length === 0 ? (
          <div className="muted">已扫描 {props.ledger.totalEventsScanned} 条 M0 事件，尚无模块触发记录。</div>
        ) : (
          <>
            <div className="gov-row-sub">已扫描 {props.ledger.totalEventsScanned} 条 M0 事件</div>
            <div className="gov-table-wrap">
              <table className="gov-table">
                <thead>
                  <tr>
                    <th>模块</th><th>触发</th><th>拦截/观测</th><th>驳回</th><th>不可测</th><th>均耗</th><th>建议</th><th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {props.ledger.items.map(row => {
                    const [rLabel, rPill] = REC_BADGE[row.recommendation] ?? [row.recommendation, 'pill-slate']
                    return (
                      <tr key={row.moduleId} title={row.reasons.join('；')}>
                        <td className="mono">{row.moduleId}</td>
                        <td>{row.triggers}</td>
                        <td>{row.denyCount}/{row.wouldBlockCount}</td>
                        <td>{row.bossRejectCount}</td>
                        <td>{row.unmeasuredCount}</td>
                        <td>{row.avgDurationMs}ms</td>
                        <td><span className={`pill ${rPill}`}>{rLabel}</span></td>
                        <td>
                          {confirmRejectId === row.moduleId ? (
                            <span className="topbar-group">
                              <button type="button" className="btn btn-danger btn-xs" onClick={() => void handleReject(row.moduleId)}>确认误拦</button>
                              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmRejectId(null)}>取消</button>
                            </span>
                          ) : (
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => setConfirmRejectId(row.moduleId)}>记误拦</button>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}

        <div className="gov-row-sub mono">
          黄金回放用例：共 {props.evalCases.length} 条（clean {cleanCount} / defect {defectCount}）
        </div>

        {props.replayReport && (
          <div className="gov-card">
            <div className="gov-card-head">
              <strong className="mono">回放报告 · {props.replayReport.moduleId}</strong>
              <span className={`pill ${(VERDICT_BADGE[props.replayReport.verdict] ?? ['', 'pill-slate'])[1]}`}>
                {(VERDICT_BADGE[props.replayReport.verdict] ?? [props.replayReport.verdict])[0]}
              </span>
            </div>
            <div className="gov-row-sub">{props.replayReport.reason}</div>
            <div className="gov-row-sub mono">
              用例 {props.replayReport.totalCases} · 拦截增益 {props.replayReport.catchGain >= 0 ? '+' : ''}{props.replayReport.catchGain}
              {' · '}误拦变化 {props.replayReport.falseBlockDelta >= 0 ? '+' : ''}{props.replayReport.falseBlockDelta}
              {' · '}不可测变化 {props.replayReport.unmeasuredDelta >= 0 ? '+' : ''}{props.replayReport.unmeasuredDelta}
              {' · '}耗时 {props.replayReport.latencyDeltaMs}ms
            </div>
            {props.replayReport.cases.length > 0 && (
              <details className="gov-details">
                <summary>逐条对比（{props.replayReport.cases.length} 条）</summary>
                <div className="gov-details-body mono">
                  {props.replayReport.cases.map(c => (
                    <div key={c.caseId} className="gov-card-head">
                      <span>{c.caseId} ({c.expected})</span>
                      <span>{c.baselineVerdict} → {c.candidateVerdict} (Δ{c.scoreDelta})</span>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </div>
        )}
      </section>

      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">RSI 摩擦治理提案（{propItems.length}）</h3>
          <span className="gov-row-sub">仅提议由你审核拍板，绝不自动安装</span>
        </div>
        {!props.proposals ? (
          <div className="muted">正在扫描 M0 摩擦提案…</div>
        ) : propItems.length === 0 ? (
          <div className="muted">已扫描 {props.proposals.totalM0Events} 条 M0 事件，暂无达到阈值的晋升或沉淀提案。</div>
        ) : (
          <div className="gov-list">
            {propItems.map((prop, idx) => (
              <div key={prop.moduleId ?? prop.key ?? String(idx)} className="gov-card">
                <div className="gov-card-head">
                  <strong className="gov-row-title">
                    {prop.kind === 'promote_module' ? `建议晋升 ${prop.moduleId}` : `沉淀候选 ${prop.key ?? ''}`}
                  </strong>
                  {prop.kind === 'promote_module' && prop.moduleId && prop.suggestedStage ? (
                    <button type="button" className="btn btn-primary btn-xs" onClick={() => props.onAdoptStage(prop.moduleId!, prop.suggestedStage!)}>
                      切至 {prop.suggestedStage}
                    </button>
                  ) : prop.kind === 'deposit_candidate' ? (
                    <button
                      type="button"
                      className="btn btn-xs"
                      disabled={draftBusyKey === (prop.key ?? prop.summary)}
                      onClick={() => void handlePrefillProposal(prop)}
                    >
                      预填沉淀 Guard
                    </button>
                  ) : null}
                </div>
                <div className="gov-row-sub">{prop.summary}</div>
                {(prop.tier || prop.sharedLoci?.length) && (
                  <div className="gov-row-sub mono">
                    {[prop.tier ? `分档：${prop.tier}` : '', prop.sharedLoci?.length ? `窄腰：${prop.sharedLoci.join(', ')}` : ''].filter(Boolean).join(' · ')}
                  </div>
                )}
                {prop.sampleReasons?.length ? <div className="gov-row-sub mono">样本：{prop.sampleReasons.join('；')}</div> : null}
              </div>
            ))}
          </div>
        )}
      </section>

      {sopItems.length > 0 && (
        <section className="gov-section">
          <h3 className="gov-section-title">工具链 SOP 草案（{sopItems.length}）</h3>
          <div className="gov-list">
            {sopItems.map(d => (
              <div key={d.id} className="gov-card">
                <div className="gov-card-head">
                  <strong className="gov-row-title">{d.name ?? d.id}</strong>
                  <div className="topbar-group">
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => props.onPrefillGuard({ id: d.id, name: d.name, intent: d.intent, stage: 'observe', rule: d.rule }, `SOP 草案 ${d.id}`)}
                    >
                      预填为 Guard
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      onClick={() => props.onPrefillPlaybook({ id: d.id, name: d.name, description: d.intent, stage: 'observe', content: d.rubricBody ?? d.intent ?? '' }, `SOP 草案 ${d.id}`)}
                    >
                      预填为 Playbook
                    </button>
                  </div>
                </div>
                {d.intent && <div className="gov-row-sub">{d.intent}</div>}
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  )
}
