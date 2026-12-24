/** 四阶段护栏生命周期映射、诚实 M0 账本聚合、RSI/SOP 提案锚定与 ModulesTab 筛选分组辅助。 */
import type { EvalProposalItem, GuardDraftPrefill, LoadedModuleInfo, ModuleLedgerRow, PlaybookDraftPrefill, SopDraftItem } from '../types.ts'

export type LifecycleCheckpointId = 'before_start' | 'in_flight' | 'post_tool' | 'settle_gate'
export type ModuleCapFilter = 'usable' | 'custom' | 'host_scope_only' | 'all'
export type LifecyclePrefill =
  | { readonly kind: 'guard'; readonly draft: GuardDraftPrefill; readonly sourceLabel: string }
  | { readonly kind: 'playbook'; readonly draft: PlaybookDraftPrefill; readonly sourceLabel: string }

export interface LifecycleCheckpointMeta { readonly id: LifecycleCheckpointId; readonly badge: '①' | '②' | '③' | '④'; readonly title: string; readonly hint: string }
export interface LifecycleCheckpointSummary {
  readonly meta: LifecycleCheckpointMeta
  readonly activeCount: number; readonly totalCount: number
  readonly triggers: number; readonly denyCount: number; readonly wouldBlockCount: number
  readonly hasMultiStage: boolean; readonly pendingCount: number
}
export type AnchoredLifecycleAction =
  | { readonly actionKey: string; readonly kind: 'promote_module'; readonly checkpoints: readonly LifecycleCheckpointId[]; readonly proposal: EvalProposalItem; readonly moduleName?: string }
  | { readonly actionKey: string; readonly kind: 'deposit_candidate'; readonly checkpoints: readonly LifecycleCheckpointId[]; readonly proposal: EvalProposalItem }
  | { readonly actionKey: string; readonly kind: 'sop_draft'; readonly checkpoints: readonly LifecycleCheckpointId[]; readonly draft: SopDraftItem }

export const LIFECYCLE_CHECKPOINTS: readonly LifecycleCheckpointMeta[] = [
  { id: 'before_start', badge: '①', title: '启动前提醒', hint: '开场注入约束与提示' },
  { id: 'in_flight', badge: '②', title: '执行前拦阻', hint: '写改与命令执行前把关' },
  { id: 'post_tool', badge: '③', title: '执行后检查', hint: '工具回执与回合复查' },
  { id: 'settle_gate', badge: '④', title: '交付前把关', hint: '结单前复核与真实验证' },
]

const BEFORE_START_HOOKS = new Set(['before_agent_start', 'input', 'context', 'context_with_system', 'before_provider_request'])
const POST_TOOL_HOOKS = new Set(['tool_result', 'after_provider_response', 'turn_end', 'session_before_compact', 'session_compact'])
const HOOK_SORT_ORDER = ['before_agent_start', 'tool_call', 'tool_result', 'agent_before_settle', 'pi.extension']
const PATH_EXPLICIT_RE = /secret|\.env|changed-paths|policy-probe|code-locus|path_rules|forbiddenGlobs|allowedPrefixes|\b(?:glob|globs)\b|\*|\*\*\/|路径|越界|通配|锁文件|目录/i
const PATH_HINT_RE = /\b(?:path|paths|file|files|dir|prefix|prefixes|scope)\b/i
const CMD_VERIFY_RE = /\b(?:command|cmd|verify|rerun|vitest|jest|pytest|tsc|typecheck|lint|eslint|biome|pnpm|npm|command_check|requiredCommands|forbidPatterns)\b|(?<!path[:/])\btest\b(?![/.])|command-contract|\|\|\s*true|;\s*true|\|\s*(?:tail|head)\b|命令|验证|核验|测试|结单|交付|退出码/i

export function mapHookToCheckpoint(hook: string): LifecycleCheckpointId | null {
  if (BEFORE_START_HOOKS.has(hook)) return 'before_start'
  if (hook === 'tool_call') return 'in_flight'
  if (POST_TOOL_HOOKS.has(hook)) return 'post_tool'
  if (hook === 'agent_before_settle' || hook.startsWith('verify.')) return 'settle_gate'
  return null
}

export function getModuleCheckpoints(hooks: readonly string[]): LifecycleCheckpointId[] {
  const seen = new Set<LifecycleCheckpointId>()
  for (const h of hooks) { const cp = mapHookToCheckpoint(h); if (cp) seen.add(cp) }
  return LIFECYCLE_CHECKPOINTS.map(c => c.id).filter(id => seen.has(id))
}

export function formatModuleCheckpointBadge(hooks: readonly string[]): { readonly text: string; readonly title: string } | null {
  const cps = getModuleCheckpoints(hooks)
  if (cps.length === 0) return null
  const metas = cps.map(id => LIFECYCLE_CHECKPOINTS.find(c => c.id === id)!)
  return { text: `关卡 ${metas.map(m => m.badge).join('·')}`, title: metas.map(m => `${m.badge} ${m.title}`).join(' · ') }
}

export function consumeExpandAdopt(): { readonly open: boolean; readonly prefill: LifecyclePrefill | null } {
  try {
    const raw = sessionStorage.getItem('dsh.modules.expand')
    if (!raw) return { open: false, prefill: null }
    sessionStorage.removeItem('dsh.modules.expand')
    const parsed = JSON.parse(raw) as GuardDraftPrefill | boolean
    if (parsed && typeof parsed === 'object') return { open: true, prefill: { kind: 'guard', draft: parsed, sourceLabel: '经验沉淀建议' } }
    return { open: Boolean(parsed), prefill: null }
  } catch { return { open: false, prefill: null } }
}

export function computeModuleCounts(modules: readonly LoadedModuleInfo[]) {
  return {
    usable: modules.filter(m => !m.builtin || m.runtimeCapability !== 'host_scope_only').length,
    custom: modules.filter(m => !m.builtin).length,
    host: modules.filter(m => m.runtimeCapability === 'host_scope_only').length,
    all: modules.length,
  }
}

export function filterModules(modules: readonly LoadedModuleInfo[], capFilter: ModuleCapFilter, selectedStage: LifecycleCheckpointId | null): LoadedModuleInfo[] {
  const byCap = modules.filter(m => {
    if (capFilter === 'usable') return !m.builtin || m.runtimeCapability !== 'host_scope_only'
    if (capFilter === 'custom') return !m.builtin
    if (capFilter === 'host_scope_only') return m.runtimeCapability === 'host_scope_only'
    return true
  })
  const byStage = selectedStage ? byCap.filter(m => getModuleCheckpoints(m.hooks).includes(selectedStage)) : byCap
  return [...byStage].sort((a, b) => Number(Boolean(a.builtin)) - Number(Boolean(b.builtin)) || a.id.localeCompare(b.id))
}

export function groupModulesByHook(filtered: readonly LoadedModuleInfo[], selectedStage: LifecycleCheckpointId | null = null): Array<[string, LoadedModuleInfo[]]> {
  const buckets = new Map<string, LoadedModuleInfo[]>()
  for (const m of filtered) {
    const keys = selectedStage ? m.hooks.filter(h => mapHookToCheckpoint(h) === selectedStage) : (m.hooks.length > 0 ? m.hooks : ['__unassigned__'])
    for (const h of keys) { const arr = buckets.get(h) ?? []; if (!arr.includes(m)) arr.push(m); buckets.set(h, arr) }
  }
  return [...buckets.entries()].sort(([a], [b]) => {
    if (a === '__unassigned__') return 1
    if (b === '__unassigned__') return -1
    const ia = HOOK_SORT_ORDER.indexOf(a), ib = HOOK_SORT_ORDER.indexOf(b)
    if (ia >= 0 && ib >= 0) return ia - ib
    return ia >= 0 ? -1 : ib >= 0 ? 1 : a.localeCompare(b)
  })
}

export function anchorProposalToCheckpoints(prop: EvalProposalItem, modules: readonly LoadedModuleInfo[]): LifecycleCheckpointId[] {
  if (prop.kind === 'promote_module') {
    const mod = prop.moduleId ? modules.find(m => m.id === prop.moduleId) : undefined
    const cps = mod ? getModuleCheckpoints(mod.hooks) : []
    return cps.length > 0 ? cps : ['settle_gate']
  }
  const metaText = [prop.key, prop.rootKind, prop.category, prop.summary].filter(Boolean).join(' ')
  const hasPath = PATH_EXPLICIT_RE.test(metaText) || PATH_HINT_RE.test(metaText) || (prop.sharedLoci ?? []).some(s => /[/.\\*]/.test(s))
  const hasCmd = CMD_VERIFY_RE.test(metaText)
  if (PATH_EXPLICIT_RE.test(metaText) && !hasCmd) return ['in_flight']
  if (hasCmd) return ['settle_gate']
  return hasPath ? ['in_flight'] : ['settle_gate']
}

export function buildAnchoredActions(modules: readonly LoadedModuleInfo[], proposals: readonly EvalProposalItem[], sopDrafts: readonly SopDraftItem[]): AnchoredLifecycleAction[] {
  const modNames = new Map(modules.map(m => [m.id, m.name]))
  const out: AnchoredLifecycleAction[] = proposals.map((proposal, idx) => {
    const checkpoints = anchorProposalToCheckpoints(proposal, modules)
    if (proposal.kind === 'promote_module') {
      const moduleName = proposal.moduleId ? modNames.get(proposal.moduleId) : undefined
      return { actionKey: `promote:${proposal.moduleId ?? idx}`, kind: 'promote_module', checkpoints, proposal, ...(moduleName ? { moduleName } : {}) }
    }
    return { actionKey: `deposit:${proposal.key ?? proposal.summary ?? idx}`, kind: 'deposit_candidate', checkpoints, proposal }
  })
  for (const draft of sopDrafts) out.push({ actionKey: `sop:${draft.id}`, kind: 'sop_draft', checkpoints: ['settle_gate'], draft })
  return out
}

export function buildCheckpointSummaries(modules: readonly LoadedModuleInfo[], ledgerRows: readonly ModuleLedgerRow[], actions: readonly AnchoredLifecycleAction[]): LifecycleCheckpointSummary[] {
  const ledgerById = new Map(ledgerRows.map(r => [r.moduleId, r]))
  const runtimeModules = modules.filter(m => m.runtimeCapability !== 'host_scope_only')
  return LIFECYCLE_CHECKPOINTS.map(meta => {
    const cpMods = runtimeModules.filter(m => getModuleCheckpoints(m.hooks).includes(meta.id))
    let triggers = 0, denyCount = 0, wouldBlockCount = 0
    for (const m of cpMods) {
      const row = ledgerById.get(m.id)
      if (!row) continue
      triggers += row.triggers; denyCount += row.denyCount; wouldBlockCount += row.wouldBlockCount
    }
    return {
      meta, activeCount: cpMods.filter(m => m.stage !== 'disabled').length, totalCount: cpMods.length,
      triggers, denyCount, wouldBlockCount,
      hasMultiStage: cpMods.some(m => getModuleCheckpoints(m.hooks).length > 1),
      pendingCount: actions.filter(a => a.checkpoints.includes(meta.id)).length,
    }
  })
}
