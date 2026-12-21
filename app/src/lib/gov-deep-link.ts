/** 治理与设置弹窗跨子页直达传递槽：供 ⌘K 与底栏微胶囊深链跳至 Skills / MCP / Doctor。 */
export interface GovSubTabMap {
  readonly modules: 'skills'
  readonly connectors: 'mcp'
  readonly settings: 'ops'
}

export type GovSubTabTarget = {
  readonly [K in keyof GovSubTabMap]: { readonly tab: K; readonly sub: GovSubTabMap[K] }
}[keyof GovSubTabMap]

let pendingSubTab: GovSubTabTarget | null = null

export function requestGovSubTab(target: GovSubTabTarget): void {
  pendingSubTab = target
}

export function consumeGovSubTab<T extends keyof GovSubTabMap>(tab: T): GovSubTabMap[T] | undefined {
  if (!pendingSubTab || pendingSubTab.tab !== tab) return undefined
  const sub = pendingSubTab.sub as GovSubTabMap[T]
  pendingSubTab = null
  return sub
}
