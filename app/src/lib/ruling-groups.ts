/** 焦点收件箱裁决分组与同类批处理折叠纯函数（覆盖 4 类一等裁决）。 */
import type { RulingItem } from '../types'

export type ToolRulingEntry =
  | { readonly kind: 'single'; readonly ruling: RulingItem }
  | { readonly kind: 'batch'; readonly key: string; readonly label: string; readonly items: readonly RulingItem[] }

export interface PartitionedRulings {
  readonly prereqs: readonly RulingItem[]
  readonly toolEntries: readonly ToolRulingEntry[]
  readonly asks: readonly RulingItem[]
  readonly proposals: readonly RulingItem[]
}

function batchKeyOf(r: RulingItem): string {
  if (r.groupKey) return r.groupKey
  const scope = r.workItemId || r.swarmId || r.taskId || r.workspaceId || 'global'
  const tool = r.grantKey || r.toolName || 'tool'
  return `${scope}::${tool}`
}

export function partitionAndFoldRulings(rulings: readonly RulingItem[]): PartitionedRulings {
  const prereqs: RulingItem[] = []
  const asks: RulingItem[] = []
  const proposals: RulingItem[] = []
  const tools: RulingItem[] = []

  for (const r of rulings) {
    if (r.kind === 'blocked_prereq') prereqs.push(r)
    else if (r.kind === 'proposal') proposals.push(r)
    else if (r.kind === 'secretary_ask' || (r.kind !== 'tool_approval' && r.options && r.options.length > 0 && r.toolName !== 'workflow.gate')) {
      asks.push(r)
    } else {
      tools.push(r)
    }
  }

  const buckets = new Map<string, RulingItem[]>()
  for (const t of tools) {
    const k = batchKeyOf(t)
    const arr = buckets.get(k) ?? []
    arr.push(t)
    buckets.set(k, arr)
  }

  const toolEntries: ToolRulingEntry[] = []
  for (const [key, items] of buckets) {
    if (items.length >= 2) {
      const first = items[0]!
      const label = first.grantLabel || first.toolName || first.question
      toolEntries.push({ kind: 'batch', key, label, items })
    } else {
      toolEntries.push({ kind: 'single', ruling: items[0]! })
    }
  }

  return { prereqs, toolEntries, asks, proposals }
}
