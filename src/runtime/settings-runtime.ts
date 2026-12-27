/** 运行时用户设置映射：Pi compaction/retry 配置、KV-Cache 安全个性化注入与自定义审查规则。 */
import type { SettingsManager } from '@earendil-works/pi-coding-agent'
import type { ModuleStage } from '../modules/types.ts'
import type { Settings } from '../policy.ts'
import type { DiffPipelineRiskTier, Stage2DispatchDecision } from './diff-review-pipeline.ts'

export type PiSessionKind = 'secretary' | 'worker' | 'thread'
export type PiSessionSettingsInput = NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>

export function buildPiSessionSettings(settings: Settings | undefined, kind: PiSessionKind): PiSessionSettingsInput {
  const c = settings?.compaction
  return {
    compaction: {
      enabled: c?.enabled ?? true,
      ...(c?.reserveTokens !== undefined ? { reserveTokens: c.reserveTokens } : {}),
      ...(c?.keepRecentTokens !== undefined ? { keepRecentTokens: c.keepRecentTokens } : {}),
    },
    retry: kind === 'secretary'
      ? { enabled: true, maxRetries: 3 }
      : kind === 'thread'
        ? { enabled: true, maxRetries: 2 }
        : { enabled: false },
    cacheWarming: c?.cacheWarming ?? 'off',
  }
}

export function formatPersonalizationPrompt(settings: Settings | undefined, target: 'secretary' | 'worker'): string {
  const p = settings?.personalization
  if (!p) return ''
  if (target === 'worker' && p.applyToWorkers === false) return ''
  const profileLines: string[] = []
  const nickname = p.nickname?.trim()
  const occupation = p.occupation?.trim()
  const about = p.about?.trim()
  const instructions = p.globalInstructions?.trim()
  if (nickname) profileLines.push(`- 称呼：${nickname}`)
  if (occupation) profileLines.push(`- 职业/角色：${occupation}`)
  if (about) profileLines.push(`- 背景与偏好：${about}`)
  const sections: string[] = []
  if (profileLines.length > 0) sections.push(`[用户背景与偏好]\n${profileLines.join('\n')}`)
  if (instructions) sections.push(`[全局 Agent 规则]\n${instructions}`)
  return sections.join('\n\n')
}

export function appendCustomReviewRules(basePrompt: string, settings: Settings | undefined): string {
  const rules = settings?.review?.customRules?.trim()
  if (!rules) return basePrompt
  return `${basePrompt}\n\n[用户自定义代码审查准则]\n${rules}`
}

export function applyReviewSettingsToStage2(
  base: Stage2DispatchDecision,
  settings: Settings | undefined,
  tier: DiffPipelineRiskTier,
  hasRealCode: boolean,
  stage?: ModuleStage,
): Stage2DispatchDecision {
  const rev = settings?.review
  if (rev?.deliveryMode === 'off') {
    return { shouldRun: false, execution: 'skip', blocking: false, reason: 'review-disabled-by-settings' }
  }
  if (stage === 'disabled' || stage === 'shadow' || base.reason === 'stage-inactive') {
    return base
  }
  if (rev?.advisorMode === 'pre-delivery' && hasRealCode && tier !== 'fast') {
    return { shouldRun: true, execution: 'sync_enforce', blocking: true, reason: 'advisor-pre-delivery' }
  }
  if (rev?.deliveryMode === 'always' && hasRealCode && !base.shouldRun) {
    const blocking = stage === 'active' || stage === 'enforce' || base.blocking || rev.advisorMode === 'pre-delivery'
    return {
      shouldRun: true,
      execution: blocking ? 'sync_enforce' : 'async_observe',
      blocking,
      reason: 'review-always-by-settings',
    }
  }
  return base
}

export function shouldRunSettleDiffPipeline(inp: {
  readonly hasDepositReview: boolean
  readonly diffReviewStage: ModuleStage
  readonly hasTrackedReview: boolean
  readonly depositReviewInFlight: number
  readonly settings: Settings | undefined
}): boolean {
  if (!inp.hasDepositReview) return true
  if (inp.diffReviewStage === 'disabled' || inp.diffReviewStage === 'shadow') return false
  if (inp.hasTrackedReview || inp.depositReviewInFlight > 0) return false
  const rev = inp.settings?.review
  return rev?.deliveryMode === 'always' || rev?.advisorMode === 'pre-delivery'
}

export function mergeSettingsPatch(cur: Settings, patch: Partial<Settings>): Record<string, unknown> {
  if (!patch.models || typeof patch.models !== 'object' || Array.isArray(patch.models)) {
    return { ...cur, ...patch }
  }
  const nextModels: Record<string, unknown> = { ...(cur.models as Record<string, unknown>) }
  for (const [k, v] of Object.entries(patch.models as Record<string, unknown>)) {
    if (v === null) delete nextModels[k]
    else if (v !== undefined) nextModels[k] = v
  }
  return { ...cur, ...patch, models: nextModels }
}
