/** 单个护栏规则/沉淀模块卡片与五节 DEPOSIT.md 详情展开视图。 */
import { ChevronDown, ChevronRight, Play, Trash2 } from 'lucide-react'
import type { LoadedModuleInfo, ModuleInspectResult, ModuleLedgerRow, ModuleStage } from '../../types'

const STAGES: readonly ModuleStage[] = ['shadow', 'observe', 'active', 'enforce', 'disabled']
const CAP_BADGE: Record<string, readonly [string, string]> = {
  executable: ['可执行拦截', 'pill-sage'],
  playbook: ['提示词 Playbook', 'pill-brass'],
  host_scope_only: ['仅宿主/外部作用域', 'pill-slate'],
}
const DEPOSIT_SECTIONS: ReadonlyArray<readonly [string, string]> = [
  ['intent', '意图'],
  ['criterion', '判据'],
  ['examples', '正反例'],
  ['exceptions', '例外'],
  ['repairHint', '修复指引'],
]

function harnessCoverageLabel(m: LoadedModuleInfo): string {
  if (m.runtimeCapability === 'playbook') return '全工位提示词'
  if (m.runtimeCapability === 'host_scope_only') return '仅宿主 / 离线'
  if (m.hooks.includes('tool_call') || m.hooks.includes('pi.extension')) return 'Pi 实时 + 结单复核'
  return '结单复核（全工位）'
}

export function ModuleCard(props: {
  readonly mod: LoadedModuleInfo
  readonly currentHook?: string
  readonly ledgerRow?: ModuleLedgerRow
  readonly detail?: ModuleInspectResult
  readonly error?: string
  readonly replayBusy: boolean
  readonly confirmDelete: boolean
  readonly onStageChange: (stage: ModuleStage) => void
  readonly onToggleInspect: () => void
  readonly onReplay: () => void
  readonly onAskDelete: () => void
  readonly onCancelDelete: () => void
  readonly onConfirmDelete: () => void
}) {
  const { mod: m, currentHook, ledgerRow: row, detail, error: err } = props
  const [capText, capPill] = CAP_BADGE[m.runtimeCapability ?? ''] ?? [m.kind, 'pill-slate']
  const canReplay = !m.error && (m.kind === 'sidecar' || (m.kind === 'deposit' && m.runtimeCapability === 'executable'))
  const otherHooks = currentHook ? m.hooks.filter(h => h !== currentHook) : m.hooks

  return (
    <div className="gov-card">
      <div className="gov-card-head">
        <div className="gov-row-main">
          <span className="gov-row-title">
            {m.name}{m.name !== m.id && <> <span className="pill mono">{m.id}</span></>}
            {' '}<span className={`pill ${capPill}`}>{capText}</span>
            {' '}<span className="pill pill-slate">{harnessCoverageLabel(m)}</span>
          </span>
          <div className="gov-card-meta">
            <span>{m.builtin ? '内置' : '用户沉淀'}</span>
            <span>· {m.kind}</span>
            <span>· {m.hasCases ? '含红绿用例' : '无用例'}</span>
            {row && (
              <span className="mono">
                · 触发 {row.triggers} / 拦 {row.denyCount} / 观 {row.wouldBlockCount} / 误拦 {row.bossRejectCount}
              </span>
            )}
          </div>
        </div>
        <div className="topbar-group">
          <select
            className="select select-sm mono"
            aria-label={`${m.id} 阶段`}
            value={m.stage}
            onChange={e => props.onStageChange(e.target.value as ModuleStage)}
          >
            {STAGES.map(st => <option key={st} value={st}>{st}</option>)}
          </select>
          <button type="button" className="btn btn-ghost btn-xs" onClick={props.onToggleInspect}>
            {detail ? <ChevronDown size={12} /> : <ChevronRight size={12} />} {detail ? '收起' : '详情'}
          </button>
          {canReplay && (
            <button type="button" className="btn btn-xs" disabled={props.replayBusy} onClick={props.onReplay}>
              <Play size={11} /> {props.replayBusy ? '回放中…' : '配对回放'}
            </button>
          )}
          {!m.builtin && (props.confirmDelete ? (
            <>
              <button type="button" className="btn btn-danger btn-xs" onClick={props.onConfirmDelete}>确认删除</button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={props.onCancelDelete}>取消</button>
            </>
          ) : (
            <button type="button" className="btn btn-ghost btn-xs" title="删除模块" onClick={props.onAskDelete}>
              <Trash2 size={12} />
            </button>
          ))}
        </div>
      </div>
      {m.description && m.description !== m.name && <div className="gov-row-sub">{m.description}</div>}
      {m.runtimeNote && <div className="gov-row-sub">{m.runtimeNote}</div>}
      {otherHooks.length > 0 && (
        <div className="gov-card-meta mono">
          {currentHook ? '同时挂在：' : '挂载点：'}{otherHooks.join(', ')}
        </div>
      )}
      {m.error && <div className="banner-err">加载错误：{m.error}</div>}
      {err && <div className="banner-err">{err}</div>}
      {detail && <ModuleInspectView detail={detail} />}
    </div>
  )
}

function ModuleInspectView(props: { readonly detail: ModuleInspectResult }) {
  const { detail } = props
  const r = detail.rule
  const ruleLines: string[] = []
  if (typeof detail.casesCount === 'number') ruleLines.push(`红绿用例数：${detail.casesCount}`)
  if (r) {
    for (const k of ['kind', 'forbiddenGlobs', 'allowedPrefixes', 'maxChangedFiles', 'forbidPatterns', 'requiredCommands']) {
      const v = r[k]
      if (v !== undefined && (!Array.isArray(v) || v.length > 0)) {
        ruleLines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
      }
    }
  }
  if (detail.playbook?.steps?.length) ruleLines.push(`playbook.steps: ${detail.playbook.steps.join('；')}`)

  return (
    <div className="gov-detail">
      {ruleLines.map(line => <div key={line} className="mono muted">{line}</div>)}
      {detail.sections && (
        <div className="gov-sec-grid">
          {DEPOSIT_SECTIONS.map(([key, label]) => detail.sections?.[key] ? (
            <div key={key} className="gov-sec-block">
              <span className="gov-sec-label">{label}</span>
              <p className="gov-sec-body">{detail.sections[key]}</p>
            </div>
          ) : null)}
        </div>
      )}
      {detail.markdownBody && <pre className="gov-pre mono">{detail.markdownBody}</pre>}
    </div>
  )
}
