/** 桌面极简模式判定与主会话结构化思考强度路由（零额外 LLM RTT）。 */
import type { Trigger } from '../core/index.ts'
import type { RoleModel, Settings } from '../policy.ts'
import type { Store } from './store.ts'

export interface MasterEffortInput {
  readonly baseModel: RoleModel | null
  readonly text: string
  readonly mode: 'queue' | 'steer' | { inject: string }
  readonly pendingRulingCount: number
  readonly openTicketCount: number
  readonly lookupTrigger?: (triggerId: string) => Trigger | undefined
}

const DEEP_PREFIX_RE = /^(?:\/deep\s+|深度思考[:：\s]+)/i
const STRUCTURAL_HIGH_KINDS = new Set([
  'ruling_decided',
  'worker_attention',
  'gate_escalation',
  'unknown_side_effect',
  'runaway_breaker',
])

/** 仅当 GitHub 与飞书等外部源全部关闭、且无未决外部工单时，主会话切换为纯桌面极简模式。 */
export function isDesktopOnlyMode(settings: Settings, store?: Pick<Store, 'tickets'>): boolean {
  const githubEnabled = settings.sources.github?.enabled !== false
  const otherEnabled = Object.entries(settings.sources).some(([id, src]) => id !== 'github' && src?.enabled !== false)
  if (githubEnabled || otherEnabled) return false
  if (store) {
    const hasExternalOpen = store.tickets.open().some(
      t => t.mandate.basis.source && t.mandate.basis.source !== 'secretary-bus',
    )
    if (hasExternalOpen) return false
  }
  return true
}

/** 提取 `/deep ` 或 `深度思考：` 显式前缀；若剥离后正文非空则返回剥离后文本。 */
export function extractExplicitDeepThink(rawText: string): { deepThink: boolean; cleanText: string } {
  const trimmed = rawText.trim()
  const match = DEEP_PREFIX_RE.exec(trimmed)
  if (match) {
    const rest = trimmed.slice(match[0].length).trim()
    if (rest) return { deepThink: true, cleanText: rest }
  }
  return { deepThink: false, cleanText: trimmed }
}

/** 根据可观测结构信号与真实老板原话长度决定主会话本轮 `reasoningEffort`，绝不测量 JSON 卡片长度。 */
export function decideMasterReasoningEffort(input: MasterEffortInput): string | undefined {
  if (!input.baseModel || typeof input.mode !== 'string') return undefined
  const baseEffort = input.baseModel.reasoningEffort?.trim() || 'low'
  if (baseEffort === 'max') return 'max'

  let explicitDeep = false
  let structuralHigh = false
  let realBossText = ''
  const trimmed = input.text.trim()

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown> | null
      const kind = parsed && typeof parsed === 'object' && typeof parsed['kind'] === 'string'
        ? parsed['kind'] : undefined
      if (kind === 'candidate') {
        if (parsed!['strength'] === 'inferred') {
          structuralHigh = true
        } else {
          const triggerId = typeof parsed!['trigger_id'] === 'string' ? parsed!['trigger_id'] : undefined
          const trigger = triggerId ? input.lookupTrigger?.(triggerId) : undefined
          realBossText = trigger?.text ?? ''
          explicitDeep = trigger?.meta?.deepThink === true || extractExplicitDeepThink(realBossText).deepThink
        }
      } else if (kind && STRUCTURAL_HIGH_KINDS.has(kind)) {
        structuralHigh = true
      } else if (kind === 'worker_report') {
        const rep = parsed!['report'] as Record<string, unknown> | undefined
        const st = parsed!['state'] ?? rep?.['state']
        if (st === 'failed' || st === 'blocked') structuralHigh = true
      } else if (!kind) {
        realBossText = trimmed
        explicitDeep = extractExplicitDeepThink(realBossText).deepThink
      }
    } catch {
      realBossText = trimmed
      explicitDeep = extractExplicitDeepThink(realBossText).deepThink
    }
  } else {
    realBossText = trimmed
    explicitDeep = extractExplicitDeepThink(realBossText).deepThink
  }

  if (explicitDeep) return 'high'
  if (baseEffort === 'off') return 'off'
  if (structuralHigh) return 'high'
  if ((input.pendingRulingCount > 0 || input.openTicketCount >= 2) && realBossText.length >= 100) return 'high'
  if (realBossText.length >= 180) return 'high'
  return baseEffort
}
