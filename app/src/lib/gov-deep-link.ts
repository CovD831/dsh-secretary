/** 治理与设置弹窗跨子页直达传递槽：供 ⌘K 与底栏微胶囊深链跳至指定分组与设置项。 */
export interface GovSubTabMap {
  readonly modules: 'skills'
  readonly connectors: 'mcp' | 'accounts' | 'im-monitor'
  readonly settings: 'ops'
}

export type GovSubTabTarget = {
  readonly [K in keyof GovSubTabMap]: { readonly tab: K; readonly sub: GovSubTabMap[K] }
}[keyof GovSubTabMap]

export type GovSectionId =
  | 'general' | 'appearance' | 'interaction' | 'personalization'
  | 'routing' | 'harnesses' | 'compaction'
  | 'workspaces' | 'connectors' | 'vault' | 'skills' | 'recipes'
  | 'permissions' | 'memory' | 'modules' | 'remote' | 'ops'

export function normalizeGovSection(id: GovSectionId): GovSectionId {
  if (id === 'appearance' || id === 'interaction') return 'general'
  if (id === 'compaction') return 'routing'
  if (id === 'modules' || id === 'recipes') return 'ops'
  return id
}

export interface GovSectionTarget {
  readonly section: GovSectionId
  readonly highlightSettingId?: string
}

let pendingSubTab: GovSubTabTarget | null = null
let pendingSection: GovSectionTarget | null = null

export function requestGovSubTab(target: GovSubTabTarget): void {
  pendingSubTab = target
}

export function consumeGovSubTab<T extends keyof GovSubTabMap>(tab: T): GovSubTabMap[T] | undefined {
  if (!pendingSubTab || pendingSubTab.tab !== tab) return undefined
  const sub = pendingSubTab.sub as GovSubTabMap[T]
  pendingSubTab = null
  return sub
}

export function requestGovSection(section: GovSectionId, highlightSettingId?: string): void {
  pendingSection = highlightSettingId ? { section, highlightSettingId } : { section }
}

export function consumeGovSection(): GovSectionTarget | undefined {
  if (!pendingSection) return undefined
  const target = pendingSection
  pendingSection = null
  const section = normalizeGovSection(target.section)
  return target.highlightSettingId ? { section, highlightSettingId: target.highlightSettingId } : { section }
}

export function bindEscapeCapture(onClose: () => void): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); onClose() }
  }
  window.addEventListener('keydown', onKey, true)
  return () => window.removeEventListener('keydown', onKey, true)
}
