/** 四阶段护栏生命周期轨道与 RSI/SOP 快速锚定栏（只读投影 M0 账本，点击提案直达对应行动）。 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { govApi } from '../../lib/api-gov'
import {
  buildAnchoredActions, buildCheckpointSummaries, LIFECYCLE_CHECKPOINTS,
  type AnchoredLifecycleAction, type LifecycleCheckpointId,
} from '../../lib/module-lifecycle'
import type { EvalProposalItem, EvalProposalsResponse, LoadedModuleInfo, ModuleLedgerReport, ModuleStage, SopDraftsResponse } from '../../types'
import type { CreatePrefill } from './ModuleCreateForm'

const CP_LABEL_MAP = new Map(LIFECYCLE_CHECKPOINTS.map(c => [c.id, `${c.badge} ${c.title}`]))

export function LifecycleStageRail(props: {
  readonly modules: readonly LoadedModuleInfo[]
  readonly ledger: ModuleLedgerReport | null
  readonly proposals: EvalProposalsResponse | null
  readonly sopDrafts: SopDraftsResponse | null
  readonly selectedStage: LifecycleCheckpointId | null
  readonly onSelectStage: (stage: LifecycleCheckpointId | null) => void
  readonly onAdoptStage: (moduleId: string, stage: ModuleStage) => void
  readonly onOpenAndPrefill: (prefill: CreatePrefill) => void
  readonly onMessage: (msg: string) => void
}) {
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const reqSeqRef = useRef(0)
  const busyKeyRef = useRef<string | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])

  const actions = useMemo(() => buildAnchoredActions(props.modules, props.proposals?.proposals ?? [], props.sopDrafts?.drafts ?? []), [props.modules, props.proposals, props.sopDrafts])
  const summaries = useMemo(() => buildCheckpointSummaries(props.modules, props.ledger?.items ?? [], actions), [props.modules, props.ledger, actions])
  const visibleActions = useMemo(() => (props.selectedStage ? actions.filter(a => a.checkpoints.includes(props.selectedStage!)) : actions.slice(0, 2)), [actions, props.selectedStage])
  const selectedMeta = props.selectedStage ? LIFECYCLE_CHECKPOINTS.find(c => c.id === props.selectedStage) : undefined

  const handleDraftCandidate = async (actionKey: string, prop: EvalProposalItem) => {
    if (busyKeyRef.current === actionKey) return
    const seq = ++reqSeqRef.current
    busyKeyRef.current = actionKey
    setBusyKey(actionKey)
    try {
      const res = await govApi.draftGuardFromProposal({
        key: prop.key, rootKind: prop.rootKind, category: prop.category,
        loci: prop.loci, sharedLoci: prop.sharedLoci, summary: prop.summary,
      })
      if (!mountedRef.current || reqSeqRef.current !== seq) return
      if (res.draft) props.onOpenAndPrefill({ kind: 'guard', draft: res.draft, sourceLabel: `RSI 提案 ${prop.key ?? ''}`.trim() })
    } catch (e) {
      if (mountedRef.current && reqSeqRef.current === seq) props.onMessage(`起草 Guard 失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) { busyKeyRef.current = null; setBusyKey(null) }
    }
  }

  const renderActionItem = (item: AnchoredLifecycleAction) => {
    const stageBadges = item.checkpoints.map(id => CP_LABEL_MAP.get(id) ?? id).join(' · ')
    if (item.kind === 'promote_module') {
      const p = item.proposal
      return (
        <div key={item.actionKey} className="lc-anchor-item">
          <div className="lc-anchor-main">
            <div className="lc-anchor-title"><span className="pill pill-slate">{stageBadges}</span><span>建议晋升 {item.moduleName ?? p.moduleId ?? ''}</span></div>
            <div className="lc-anchor-sub">{p.summary}</div>
          </div>
          {p.moduleId && p.suggestedStage && (
            <div className="lc-anchor-actions">
              <button type="button" className="btn btn-primary btn-xs" onClick={() => props.onAdoptStage(p.moduleId!, p.suggestedStage!)}>切至 {p.suggestedStage}</button>
            </div>
          )}
        </div>
      )
    }
    if (item.kind === 'deposit_candidate') {
      const p = item.proposal, isBusy = busyKey === item.actionKey
      return (
        <div key={item.actionKey} className="lc-anchor-item">
          <div className="lc-anchor-main">
            <div className="lc-anchor-title"><span className="pill pill-brass">{stageBadges}</span><span>沉淀候选 {p.key ?? ''}</span></div>
            <div className="lc-anchor-sub">{p.summary}</div>
          </div>
          <div className="lc-anchor-actions">
            <button type="button" className="btn btn-xs" disabled={isBusy} onClick={() => void handleDraftCandidate(item.actionKey, p)}>
              {isBusy ? '起草中…' : '一键预填 Guard'}
            </button>
          </div>
        </div>
      )
    }
    const d = item.draft
    return (
      <div key={item.actionKey} className="lc-anchor-item">
        <div className="lc-anchor-main">
          <div className="lc-anchor-title"><span className="pill pill-sage">{stageBadges}</span><span>SOP 草案 · {d.name ?? d.id}</span></div>
          {d.intent && <div className="lc-anchor-sub">{d.intent}</div>}
        </div>
        <div className="lc-anchor-actions">
          <button type="button" className="btn btn-xs" onClick={() => props.onOpenAndPrefill({ kind: 'guard', draft: { id: d.id, name: d.name, intent: d.intent, stage: 'observe', rule: d.rule }, sourceLabel: `SOP 草案 ${d.id}` })}>预填为 Guard</button>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenAndPrefill({ kind: 'playbook', draft: { id: d.id, name: d.name, description: d.intent, stage: 'observe', content: d.rubricBody ?? d.intent ?? '' }, sourceLabel: `SOP 草案 ${d.id}` })}>预填为 Playbook</button>
        </div>
      </div>
    )
  }

  return (
    <section className="lc-rail" aria-label="护栏四阶段生命周期">
      <div className="lc-rail-grid" role="group" aria-label="4 阶段检查点">
        {summaries.map(s => {
          const isSelected = props.selectedStage === s.meta.id
          const title = s.hasMultiStage ? `${s.meta.hint}；多阶段规则的 M0 计数按模块共享累计` : s.meta.hint
          return (
            <button
              key={s.meta.id} type="button" aria-pressed={isSelected} title={title}
              className={`lc-node${isSelected ? ' is-selected' : ''}${s.pendingCount > 0 ? ' has-pending' : ''}`}
              onClick={() => props.onSelectStage(isSelected ? null : s.meta.id)}
            >
              <div className="lc-node-head">
                <span className="lc-node-title">{s.meta.badge} {s.meta.title}</span>
                {s.pendingCount > 0 && <span className="pill pill-brass tabular">提案 {s.pendingCount}</span>}
              </div>
              <div className="lc-node-count tabular">{s.activeCount} 启用{s.totalCount > s.activeCount ? ` / ${s.totalCount} 项` : ''}</div>
              <div className="lc-node-ledger tabular">{props.ledger ? `关联触发 ${s.triggers} · 拦 ${s.denyCount}` : '账本加载中…'}</div>
            </button>
          )
        })}
      </div>
      {visibleActions.length > 0 ? (
        <div className="lc-anchor-bar">
          <div className="lc-anchor-head">
            <span>{selectedMeta ? `${selectedMeta.badge} ${selectedMeta.title} · 关联提案 (${visibleActions.length})` : `建议规则与 SOP 草案 (${visibleActions.length}/${actions.length})`}</span>
            {props.selectedStage && <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onSelectStage(null)}>全部关卡</button>}
          </div>
          <div className="lc-anchor-list">{visibleActions.map(renderActionItem)}</div>
        </div>
      ) : selectedMeta && (
        <div className="lc-anchor-head">
          <span>当前筛选：{selectedMeta.badge} {selectedMeta.title}</span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onSelectStage(null)}>清除筛选</button>
        </div>
      )}
    </section>
  )
}
