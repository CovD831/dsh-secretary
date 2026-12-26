/** 工位预设（AgentProfile）解析：支持 (harness, provider, model, effort, capabilities) 正交组合、语义级 fallback 与同源 targetKey。 */
import type { AgentProfile, CapabilityId, Settings } from '../policy.ts'
import type { HarnessEffort, WorkerHarnessId } from './cli-adapters/types.ts'
import type { ProviderManager } from './providers.ts'

export interface ResolvedProfile {
  readonly profileId: string
  readonly resolvedProfileId: string
  readonly label: string
  readonly harness: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly effort?: HarnessEffort
  readonly capabilities: readonly CapabilityId[]
  readonly strictIsolation: boolean
  readonly resolvedFromFallback: boolean
  readonly fallbackReason?: string
  readonly pinnedModel?: boolean
  readonly targetKey: string
}

export interface ResolveProfileOptions {
  readonly mode?: 'readonly' | 'coding'
  readonly availableHarnesses?: ReadonlySet<WorkerHarnessId>
  readonly providers?: ProviderManager
  readonly extraCapabilities?: readonly CapabilityId[]
}

export function buildCanonicalTargetKey(input: {
  readonly harness: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
}): string {
  const h = input.harness.trim().toLowerCase()
  const p = (input.provider?.trim() || 'local').toLowerCase()
  const m = (input.model?.trim() || 'default').toLowerCase()
  return `${h}:${p}:${m}`
}

function mergeCaps(a?: readonly CapabilityId[], b?: readonly CapabilityId[]): readonly CapabilityId[] {
  const set = new Set<CapabilityId>([...(a ?? []), ...(b ?? [])])
  return [...set]
}

const defaultRoleFor = (id: string, mode?: 'readonly' | 'coding'): 'reviewer' | 'fastWorker' | 'codingWorker' =>
  id === 'reviewer' ? 'reviewer' : (mode === 'readonly' ? 'fastWorker' : 'codingWorker')

function checkProfileAvailability(
  profileId: string,
  profile: AgentProfile,
  settings: Settings,
  opts: ResolveProfileOptions,
): string | undefined {
  if (opts.availableHarnesses && !opts.availableHarnesses.has(profile.harness)) {
    return `执行器 ${profile.harness} 当前不可用`
  }
  if (profile.harness === 'pi' && opts.providers) {
    if (profile.model) {
      const m = opts.providers.resolveExplicitModel(profile.provider, profile.model)
      if (!m) return `未找到 Pi 模型 ${profile.provider ? `${profile.provider}/` : ''}${profile.model}`
    } else {
      const role = defaultRoleFor(profileId, opts.mode)
      if (!opts.providers.resolveRoleModel(role, settings)) return '未配置可用 Pi 模型接口'
    }
  }
  return undefined
}

function resolveDefaultFallback(
  profileId: string,
  settings: Settings,
  opts: ResolveProfileOptions,
  fallbackReason?: string,
): ResolvedProfile {
  const mode = opts.mode ?? 'coding'
  const defaultHarness: WorkerHarnessId = settings.harnesses?.defaults?.[mode] ?? 'pi'
  const harness: WorkerHarnessId = opts.availableHarnesses && !opts.availableHarnesses.has(defaultHarness)
    ? 'pi'
    : defaultHarness
  const override = settings.harnesses?.overrides?.[harness]
  let provider = override?.providerId
  let model = override?.model
  if (harness === 'pi' && opts.providers) {
    const resolved = opts.providers.resolveRoleModel(defaultRoleFor(profileId, mode), settings)
    if (resolved) {
      provider = resolved.model.provider
      model = resolved.model.id
    }
  }
  return {
    profileId,
    resolvedProfileId: profileId,
    label: profileId,
    harness,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(override?.effort ? { effort: override.effort } : {}),
    capabilities: mergeCaps(undefined, opts.extraCapabilities),
    strictIsolation: Boolean(override?.strictIsolation),
    resolvedFromFallback: Boolean(fallbackReason),
    ...(fallbackReason ? { fallbackReason } : {}),
    pinnedModel: Boolean(override?.model),
    targetKey: buildCanonicalTargetKey({ harness, provider, model }),
  }
}

/** 按 profileId 解析最终执行配置；若主预设不可用则沿 fallbackProfile 链安全降级并标注来源。 */
export function resolveAgentProfile(
  profileId: string,
  settings: Settings,
  opts: ResolveProfileOptions = {},
): ResolvedProfile {
  const profiles = settings.profiles ?? {}
  const visited = new Set<string>()
  let curId = profileId.trim()
  let firstReason: string | undefined

  while (curId && !visited.has(curId)) {
    visited.add(curId)
    const entry = profiles[curId]
    if (!entry) break
    const unavailReason = checkProfileAvailability(curId, entry, settings, opts)
    if (!unavailReason || !entry.fallbackProfile || !profiles[entry.fallbackProfile]) {
      let provider = entry.provider
      let model = entry.model
      if (entry.harness === 'pi' && opts.providers) {
        const hit = entry.model
          ? opts.providers.resolveExplicitModel(entry.provider, entry.model)
          : opts.providers.resolveRoleModel(defaultRoleFor(curId, opts.mode), settings)?.model
        if (hit) { provider = hit.provider; model = hit.id }
      }
      const override = settings.harnesses?.overrides?.[entry.harness]
      return {
        profileId,
        resolvedProfileId: curId,
        label: entry.label?.trim() || curId,
        harness: entry.harness,
        ...(provider ? { provider } : (override?.providerId ? { provider: override.providerId } : {})),
        ...(model ? { model } : (override?.model ? { model: override.model } : {})),
        ...(entry.effort ? { effort: entry.effort } : (override?.effort ? { effort: override.effort } : {})),
        capabilities: mergeCaps(entry.capabilities, opts.extraCapabilities),
        strictIsolation: entry.strictIsolation ?? Boolean(override?.strictIsolation),
        resolvedFromFallback: curId !== profileId,
        ...(curId !== profileId && firstReason ? { fallbackReason: firstReason } : {}),
        pinnedModel: Boolean(entry.model || override?.model),
        targetKey: buildCanonicalTargetKey({
          harness: entry.harness,
          provider: provider ?? override?.providerId,
          model: model ?? override?.model,
        }),
      }
    }
    firstReason = firstReason ?? unavailReason
    curId = entry.fallbackProfile
  }

  return resolveDefaultFallback(profileId, settings, opts, firstReason)
}
