/** 从 ProviderManager 安全解析媒体生成接口（严格读取本地 Vault，禁止订阅模型与向外部透出明文 Key）。 */
import type { ModelUnitCost } from '../model-proxy-http.ts'
import type { ProviderApiProtocol, ProviderManager, StoredProviderConfig } from '../providers.ts'
import type { MediaKind, MediaProtocol } from './types.ts'

export interface ResolvedMediaTarget {
  readonly providerId: string
  readonly baseUrl: string
  readonly apiKey?: string
  readonly api: ProviderApiProtocol
  readonly model: string
  readonly protocol: MediaProtocol
  readonly isLocal: boolean
  readonly unitCost?: ModelUnitCost
}

const isLocalUrl = (u: string): boolean => /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(u.trim())

export function inferMediaProtocol(
  kind: MediaKind,
  api: ProviderApiProtocol,
  baseUrl: string,
  model: string,
  explicit?: MediaProtocol,
): MediaProtocol {
  if (explicit) return explicit
  const lowerUrl = baseUrl.toLowerCase(), lowerModel = model.toLowerCase()
  if (lowerUrl.includes('fal.run') || lowerUrl.includes('fal.ai')) return 'fal-queue'
  if (kind === 'audio') return 'openai-audio'
  if (kind === 'video') return 'openai-videos'
  if (api === 'google-generative-ai' || /gemini.*image/i.test(lowerModel)) return 'gemini-image'
  return 'openai-images'
}

function modelMatchesKind(modelId: string, kind: MediaKind): boolean {
  const s = modelId.toLowerCase()
  if (kind === 'image') return /image|dall-e|imagen|flux|seedream|mj|midjourney|banana|gpt-image/.test(s)
  if (kind === 'video') return /video|veo|runway|kling|omni|seedance|vidu|sora/.test(s)
  return /audio|tts|speech|voice|suno|kokoro/.test(s)
}

function defaultModelFor(kind: MediaKind, protocol: MediaProtocol): string {
  if (protocol === 'gemini-image') return 'gemini-3.1-flash-image'
  if (kind === 'video') return 'veo-3.1-fast'
  if (kind === 'audio') return 'tts-1'
  return 'gpt-image-2.6-sunburst'
}

export function resolveMediaProviderTarget(
  providers: ProviderManager,
  input: {
    readonly kind: MediaKind
    readonly providerId?: string
    readonly model?: string
    readonly protocol?: MediaProtocol
  },
): ResolvedMediaTarget | undefined {
  const stored = providers.secretStore.loadProviders()
  const pick = (): { readonly cfg: StoredProviderConfig; readonly modelId: string } | undefined => {
    if (input.providerId) {
      const cfg = stored.find(p => p.id === input.providerId)
      if (!cfg || cfg.authMode === 'subscription') return undefined
      const modelId = input.model?.trim() || cfg.models.find(m => modelMatchesKind(m.id, input.kind))?.id || cfg.models[0]?.id || defaultModelFor(input.kind, input.protocol ?? 'openai-images')
      return { cfg, modelId }
    }
    if (input.model?.trim()) {
      const reqM = input.model.trim()
      for (const cfg of stored) {
        if (cfg.authMode === 'subscription') continue
        if (cfg.models.some(m => m.id === reqM)) return { cfg, modelId: reqM }
      }
    }
    for (const cfg of stored) {
      if (cfg.authMode === 'subscription') continue
      if (cfg.modalities?.includes(input.kind)) {
        const modelId = input.model?.trim() || cfg.models.find(m => modelMatchesKind(m.id, input.kind))?.id || cfg.models[0]?.id || defaultModelFor(input.kind, input.protocol ?? 'openai-images')
        return { cfg, modelId }
      }
    }
    for (const cfg of stored) {
      if (cfg.authMode === 'subscription') continue
      const hit = cfg.models.find(m => modelMatchesKind(m.id, input.kind))
      if (hit) return { cfg, modelId: input.model?.trim() || hit.id }
    }
    return undefined
  }

  const found = pick()
  if (!found) return undefined
  const { cfg, modelId } = found
  const keys = providers.secretStore.resolveEnabledKeys(cfg)
  const rawKey = keys[0]?.apiKey && keys[0].apiKey !== '' ? keys[0].apiKey : undefined
  const isLocal = isLocalUrl(cfg.baseUrl)
  if (!rawKey && !isLocal) return undefined
  const protocol = inferMediaProtocol(input.kind, cfg.api, cfg.baseUrl, modelId, input.protocol)
  const unitCost = providers.resolveModelUnitCost(cfg.id, modelId)
  return {
    providerId: cfg.id,
    baseUrl: cfg.baseUrl,
    ...(rawKey ? { apiKey: rawKey } : {}),
    api: cfg.api,
    model: modelId,
    protocol,
    isLocal,
    ...(unitCost ? { unitCost } : {}),
  }
}
