/** 护栏规则 / 工作流沉淀模块化视图：四阶段生命周期轨道、按开放 hook 分组、5 档 stage 切换与评估闭环。 */
import { Layers, List, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { govApi } from '../../lib/api-gov'
import {
  computeModuleCounts, consumeExpandAdopt, filterModules, groupModulesByHook,
  type LifecycleCheckpointId, type ModuleCapFilter,
} from '../../lib/module-lifecycle'
import type {
  EvalCaseSummary, EvalProposalsResponse, GuardDraftPrefill, LoadedModuleInfo,
  ModuleInspectResult, ModuleLedgerReport, ModuleLedgerRow, ModuleStage,
  PairedReplayReport, PlaybookDraftPrefill, SopDraftsResponse,
} from '../../types'
import { LifecycleStageRail } from './LifecycleStageRail'
import { ModuleCard } from './ModuleCard'
import { ModuleCreateForm, type CreatePrefill } from './ModuleCreateForm'
import { ModulesEvalPanel } from './ModulesEvalPanel'
import { SkillsPanel } from './SkillsPanel'

const HOOK_LABELS: Record<string, string> = {
  before_agent_start: '启动前提醒',
  tool_call: '执行前拦阻',
  tool_result: '执行后检查',
  agent_before_settle: '交付前把关',
  'pi.extension': '内置能力扩展',
  input: '输入阶段',
  turn_end: '回合结束',
  'deposit.friction': '经验沉淀提案',
  'intake.bug-quadruple': '高频问题入单',
}

function formatHookLabel(hook: string): string {
  if (HOOK_LABELS[hook]) return HOOK_LABELS[hook]!
  if (hook.startsWith('verify.')) return '交付核验门禁'
  if (hook.startsWith('intake.')) return '问题受理门禁'
  if (hook.startsWith('deposit.')) return '经验沉淀门禁'
  return '自定义触发时机'
}

export function ModulesTab(props: { readonly initialSubTab?: 'modules' | 'skills'; readonly advancedMode?: boolean; readonly defaultExpandAdvanced?: boolean; readonly onMessage: (msg: string) => void }) {
  const [modules, setModules] = useState<LoadedModuleInfo[]>([])
  const [ledger, setLedger] = useState<ModuleLedgerReport | null>(null)
  const [proposals, setProposals] = useState<EvalProposalsResponse | null>(null)
  const [sopDrafts, setSopDrafts] = useState<SopDraftsResponse | null>(null)
  const [evalCases, setEvalCases] = useState<EvalCaseSummary[]>([])
  const [viewMode, setViewMode] = useState<'hooks' | 'flat'>('hooks')
  const [capFilter, setCapFilter] = useState<ModuleCapFilter>('usable')
  const [selectedStage, setSelectedStage] = useState<LifecycleCheckpointId | null>(null)
  const [inspected, setInspected] = useState<Record<string, ModuleInspectResult>>({})
  const [modErrors, setModErrors] = useState<Record<string, string>>({})
  const [confirmDelId, setConfirmDelId] = useState<string | null>(null)
  const [replayReport, setReplayReport] = useState<PairedReplayReport | null>(null)
  const [replayBusyId, setReplayBusyId] = useState<string | null>(null)
  const [initialAdopt] = useState(consumeExpandAdopt)
  const [detailsOpen, setDetailsOpen] = useState(() => Boolean(props.defaultExpandAdvanced) || initialAdopt.open)
  const [prefill, setPrefill] = useState<CreatePrefill | null>(() => initialAdopt.prefill)
  const [busyReload, setBusyReload] = useState(false)
  const [subTab, setSubTab] = useState<'modules' | 'skills'>(props.initialSubTab ?? 'modules')
  const detailsRef = useRef<HTMLDetailsElement>(null)

  useEffect(() => { if (props.defaultExpandAdvanced) setDetailsOpen(true) }, [props.defaultExpandAdvanced])

  const openAndPrefill = useCallback((next: CreatePrefill) => {
    setDetailsOpen(true)
    setPrefill(next)
    detailsRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [])

  const refreshEval = useCallback(async () => {
    const [l, c, p, s] = await Promise.all([
      govApi.evalLedger().catch(() => null),
      govApi.evalCases().catch(() => ({ items: [] })),
      govApi.evalProposals(1).catch(() => null),
      govApi.evalSopDrafts().catch(() => null),
    ])
    if (l) setLedger(l)
    setEvalCases(c.items ?? [])
    if (p) setProposals(p)
    if (s) setSopDrafts(s)
  }, [])

  const refreshAll = useCallback(async () => {
    try {
      const res = await govApi.listModules()
      setModules(res.items ?? [])
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
    await refreshEval()
  }, [props.onMessage, refreshEval])

  useEffect(() => { void refreshAll() }, [refreshAll])

  const ledgerById = useMemo(() => {
    const map = new Map<string, ModuleLedgerRow>()
    for (const row of ledger?.items ?? []) map.set(row.moduleId, row)
    return map
  }, [ledger])

  const counts = useMemo(() => computeModuleCounts(modules), [modules])
  const filtered = useMemo(() => filterModules(modules, capFilter, selectedStage), [modules, capFilter, selectedStage])
  const hookGroups = useMemo(() => groupModulesByHook(filtered, selectedStage), [filtered, selectedStage])

  const handleStageChange = async (id: string, nextStage: ModuleStage) => {
    setModErrors(prev => { const n = { ...prev }; delete n[id]; return n })
    try {
      const res = await govApi.setModuleStage(id, nextStage)
      if (!res.ok) { setModErrors(prev => ({ ...prev, [id]: res.reason || '切换阶段失败' })); return }
      if (res.module) setModules(prev => prev.map(m => m.id === id ? res.module! : m))
      props.onMessage(`模块 ${id} 已切换至 ${nextStage}`)
      void refreshEval()
    } catch (e) { setModErrors(prev => ({ ...prev, [id]: e instanceof Error ? e.message : String(e) })) }
  }

  const handleInspect = async (id: string) => {
    if (inspected[id]) { setInspected(prev => { const n = { ...prev }; delete n[id]; return n }); return }
    try {
      const detail = await govApi.inspectModule(id)
      setInspected(prev => ({ ...prev, [id]: detail }))
    } catch (e) { setModErrors(prev => ({ ...prev, [id]: e instanceof Error ? e.message : String(e) })) }
  }

  const handleReplay = async (id: string) => {
    setReplayBusyId(id); props.onMessage('')
    try {
      const rep = await govApi.evalReplay(id)
      setReplayReport(rep)
      props.onMessage(`已完成 ${id} 配对回放（结论：${rep.verdict}）`)
    } catch (e) { props.onMessage(`配对回放失败：${e instanceof Error ? e.message : String(e)}`) }
    finally { setReplayBusyId(null) }
  }

  const handleDelete = async (id: string) => {
    setConfirmDelId(null)
    try {
      const res = await govApi.removeModule(id)
      if (!res.ok) { setModErrors(prev => ({ ...prev, [id]: res.reason || '删除失败' })); return }
      setInspected(prev => { const n = { ...prev }; delete n[id]; return n })
      if (res.items) setModules(res.items)
      else setModules(prev => prev.filter(m => m.id !== id))
      props.onMessage(`已删除模块 ${id}`)
    } catch (e) { setModErrors(prev => ({ ...prev, [id]: e instanceof Error ? e.message : String(e) })) }
  }

  const renderCard = (m: LoadedModuleInfo, currentHook?: string) => (
    <ModuleCard
      key={`${currentHook ?? 'flat'}:${m.id}`}
      mod={m}
      currentHook={currentHook}
      advancedMode={props.advancedMode}
      formatHookLabel={formatHookLabel}
      ledgerRow={ledgerById.get(m.id)}
      detail={inspected[m.id]}
      error={modErrors[m.id]}
      replayBusy={replayBusyId === m.id}
      confirmDelete={confirmDelId === m.id}
      onStageChange={st => void handleStageChange(m.id, st)}
      onToggleInspect={() => void handleInspect(m.id)}
      onReplay={() => void handleReplay(m.id)}
      onAskDelete={() => setConfirmDelId(m.id)}
      onCancelDelete={() => setConfirmDelId(null)}
      onConfirmDelete={() => void handleDelete(m.id)}
    />
  )

  return (
    <div className="gov-section">
      <div className="topbar-group">
        <button type="button" className={`btn btn-xs${subTab === 'modules' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setSubTab('modules')}>护栏与沉淀</button>
        <button type="button" className={`btn btn-xs${subTab === 'skills' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setSubTab('skills')}>技能 (Skills)</button>
      </div>
      {subTab === 'skills' ? <SkillsPanel onMessage={props.onMessage} /> : (
      <>
      <LifecycleStageRail
        modules={modules}
        ledger={ledger}
        proposals={proposals}
        sopDrafts={sopDrafts}
        selectedStage={selectedStage}
        onSelectStage={setSelectedStage}
        onAdoptStage={(id, stage) => void handleStageChange(id, stage)}
        onOpenAndPrefill={openAndPrefill}
        onMessage={props.onMessage}
      />

      <div className="gov-section-head">
        <div className="topbar-group">
          <button type="button" className={`btn btn-xs${viewMode === 'hooks' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setViewMode('hooks')}>
            <Layers size={12} /> 按触发时机分组
          </button>
          <button type="button" className={`btn btn-xs${viewMode === 'flat' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setViewMode('flat')}>
            <List size={12} /> 全部平铺
          </button>
        </div>
        <div className="topbar-group">
          {([
            ['usable', `生效中 ${counts.usable}`],
            ['custom', `自建 ${counts.custom}`],
            ['all', `全部 ${counts.all}`],
          ] as const).map(([k, label]) => (
            <button key={k} type="button" className={`btn btn-xs${capFilter === k ? ' btn-primary' : ' btn-ghost'}`} onClick={() => setCapFilter(k)}>
              {label}
            </button>
          ))}
          <button
            type="button"
            className="btn btn-xs"
            disabled={busyReload}
            onClick={async () => {
              setBusyReload(true)
              try {
                const res = await govApi.reloadModules()
                setModules(res.items ?? []); setModErrors({}); props.onMessage(`已热重载 ${res.items?.length ?? 0} 个模块`)
              } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
              finally { setBusyReload(false) }
            }}
          >
            <RefreshCw size={12} /> 热重载
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="muted">当前筛选下暂无模块。</div>
      ) : viewMode === 'flat' ? (
        <div className="gov-list">{filtered.map(m => renderCard(m))}</div>
      ) : (
        <div className="gov-list">
          {hookGroups.map(([hook, list]) => (
            <div key={hook} className="hook-group">
              <div className="hook-group-head">
                <span className="hook-group-title" title={hook === '__unassigned__' ? undefined : hook}>
                  <span>{hook === '__unassigned__' ? '未声明触发时机' : (HOOK_LABELS[hook] ?? (props.advancedMode ? `${formatHookLabel(hook)} · ${hook}` : formatHookLabel(hook)))}</span>
                </span>
                <span className="pill pill-slate tabular">{list.length} 项</span>
              </div>
              <div className="gov-list">{list.map(m => renderCard(m, hook === '__unassigned__' ? undefined : hook))}</div>
            </div>
          ))}
        </div>
      )}

      <details className="gov-details" ref={detailsRef} open={detailsOpen} onToggle={e => setDetailsOpen(e.currentTarget.open)}>
        <summary>高级规则、新建与回放验证</summary>
        <div className="gov-details-body">
          <div className="topbar-group">
            <button
              type="button"
              className={`btn btn-xs${capFilter === 'host_scope_only' ? ' btn-primary' : ' btn-ghost'}`}
              title="host_scope_only"
              onClick={() => { setSelectedStage(null); setCapFilter(capFilter === 'host_scope_only' ? 'usable' : 'host_scope_only') }}
            >
              仅宿主域规则 {counts.host}
            </button>
          </div>
          <ModuleCreateForm
            prefill={prefill}
            onConsumePrefill={() => setPrefill(null)}
            onCreated={items => { if (items) setModules(items); else void refreshAll() }}
            onMessage={props.onMessage}
          />
          <ModulesEvalPanel
            ledger={ledger}
            proposals={proposals}
            sopDrafts={sopDrafts}
            evalCases={evalCases}
            replayReport={replayReport}
            onRefreshEval={() => void refreshEval()}
            onAdoptStage={(id, stage) => void handleStageChange(id, stage)}
            onPrefillGuard={(draft: GuardDraftPrefill, sourceLabel: string) => openAndPrefill({ kind: 'guard', draft, sourceLabel })}
            onPrefillPlaybook={(draft: PlaybookDraftPrefill, sourceLabel: string) => openAndPrefill({ kind: 'playbook', draft, sourceLabel })}
            onMessage={props.onMessage}
          />
        </div>
      </details>
      </>
      )}
    </div>
  )
}
