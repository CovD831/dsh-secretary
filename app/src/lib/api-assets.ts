/** 只读资产聚合视图客户端与 AssetPolicy（仅限 connector / model / mcp 三类）本地投影。 */
import { buildFleetHeaders, fleetFetch, resolveApiUrl } from './fleet-store'
import type { PublicMcpServerView } from './api-ext'
import type {
  AssetHealthStatus, AssetPolicyScopeKind, AssetPolicyTier, HarnessProbe, ModelModality,
  ProviderSummary, PublicConnectorView, WorkspaceDef,
} from '../types'

export type AssetKind = 'model' | 'connector' | 'mcp' | 'vault' | 'workspace' | 'media' | 'muse'

export interface AssetSummaryItem {
  readonly id: string
  readonly kind: AssetKind
  readonly name: string
  readonly authMode?: 'api_key' | 'subscription' | 'none' | 'human_only'
  readonly modalities?: readonly ModelModality[]
  readonly capabilitiesHint?: string
  readonly status: AssetHealthStatus
  readonly secretSlots?: number
  readonly policyScope?: AssetPolicyScopeKind
}

export interface AssetSummaryResponse {
  readonly ok: boolean
  readonly source: 'server' | 'fallback'
  readonly items: readonly AssetSummaryItem[]
}

export interface MediaArtifactItem {
  readonly id: string
  readonly kind: 'image' | 'video' | 'audio'
  readonly title?: string
  readonly prompt?: string
  readonly url: string
  readonly createdAt: string
  readonly provider?: string
  readonly model?: string
  readonly sizeBytes?: number
}

const ASSET_POLICY_KEY = 'dsh.asset.policies.v1'
const POLICY_TIERS: readonly AssetPolicyTier[] = ['readonly', 'standard', 'strict']
const POLICY_SCOPES: readonly AssetPolicyScopeKind[] = ['connector', 'model', 'mcp']

export type AssetPolicyDefaults = Record<AssetPolicyScopeKind, AssetPolicyTier>

const DEFAULT_POLICIES: AssetPolicyDefaults = {
  connector: 'standard',
  model: 'standard',
  mcp: 'standard',
}

export function inferModelModalities(modelId: string): ModelModality[] {
  const s = modelId.toLowerCase()
  const out = new Set<ModelModality>()
  if (/embed|bge|text-embedding/.test(s)) out.add('embedding')
  if (/image|dall-e|imagen|flux|seedream|mj|midjourney|banana/.test(s)) out.add('image')
  if (/video|veo|runway|kling|omni|seedance/.test(s)) out.add('video')
  if (/audio|tts|whisper|speech|voice|suno/.test(s)) out.add('audio')
  if (/coder|code|codex|deepseek|claude|gpt|gemini|glm|kimi|qwen/.test(s) || out.size === 0) {
    out.add('text')
    if (/coder|code|codex|claude|gpt|deepseek|glm|qwen/.test(s)) out.add('code')
  }
  return [...out]
}

export function buildFallbackAssetsSummary(input: {
  readonly providers?: readonly ProviderSummary[]
  readonly connectors?: readonly PublicConnectorView[]
  readonly mcpServers?: readonly PublicMcpServerView[]
  readonly harnesses?: readonly HarnessProbe[]
  readonly workspaces?: readonly WorkspaceDef[]
}): AssetSummaryResponse {
  const items: AssetSummaryItem[] = []
  for (const p of input.providers ?? []) {
    const mods = new Set<ModelModality>()
    for (const m of p.models) for (const mod of inferModelModalities(m.id)) mods.add(mod)
    items.push({
      id: `model:${p.id}`, kind: 'model', name: p.name ?? p.id,
      authMode: 'api_key', modalities: [...mods],
      capabilitiesHint: `${p.models.length} 模型 · ${p.baseUrl?.includes('127.0.0.1') ? '本机' : '云端'}`,
      status: p.keyConfigured ? 'ready' : 'unmeasured',
      secretSlots: p.keyCount ?? (p.keyConfigured ? 1 : 0),
      policyScope: 'model',
    })
  }
  for (const h of input.harnesses ?? []) {
    if (h.readiness === 'uninstalled') continue
    items.push({
      id: `sub:${h.id}`, kind: 'model', name: `${h.label} 订阅`,
      authMode: 'subscription', modalities: ['text', 'code'],
      capabilitiesHint: h.authHint ?? h.protocol ?? '官方 CLI',
      status: h.readiness === 'ready' ? 'ready' : h.readiness === 'needs_auth' ? 'needs_auth' : 'unmeasured',
      policyScope: 'model',
    })
  }
  for (const c of input.connectors ?? []) {
    if (c.kind === 'token' || c.kind === 'tls') {
      items.push({ id: `vault:${c.id}`, kind: 'vault', name: c.name, authMode: 'human_only', status: c.secretConfigured ? 'ready' : 'needs_auth', secretSlots: 1 })
      continue
    }
    items.push({
      id: `conn:${c.id}`, kind: 'connector', name: c.name,
      authMode: c.authKind === 'none' ? 'none' : 'api_key',
      capabilitiesHint: c.baseUrl || c.sshHost || c.preset,
      status: !c.enabled ? 'degraded' : (c.secretConfigured || c.secretRefId || c.authKind === 'none') ? 'ready' : 'needs_auth',
      secretSlots: c.secretConfigured ? 1 : 0,
      policyScope: 'connector',
    })
  }
  for (const m of input.mcpServers ?? []) {
    items.push({
      id: `mcp:${m.name}`, kind: 'mcp', name: m.name,
      capabilitiesHint: `${m.transport} · ${m.exposure}`,
      status: m.enabled ? 'ready' : 'degraded',
      policyScope: 'mcp',
    })
  }
  for (const w of input.workspaces ?? []) {
    items.push({ id: `ws:${w.id}`, kind: 'workspace', name: w.id, authMode: 'none', capabilitiesHint: w.repository, status: 'ready' })
  }
  return { ok: true, source: 'fallback', items }
}

export async function fetchAssetsSummary(fallback?: Parameters<typeof buildFallbackAssetsSummary>[0]): Promise<AssetSummaryResponse> {
  try {
    const res = await fleetFetch(resolveApiUrl('/api/assets/summary'), { headers: buildFleetHeaders() })
    if (res.ok) {
      const data = await res.json() as { items?: AssetSummaryItem[] }
      if (Array.isArray(data.items)) return { ok: true, source: 'server', items: data.items }
    }
  } catch { /* fall back to client projection */ }
  return buildFallbackAssetsSummary(fallback ?? {})
}

export async function fetchMediaArtifacts(): Promise<MediaArtifactItem[]> {
  try {
    const res = await fleetFetch(resolveApiUrl('/api/media/artifacts'), { headers: buildFleetHeaders() })
    if (!res.ok) return []
    const data = await res.json() as { items?: MediaArtifactItem[]; artifacts?: MediaArtifactItem[] }
    return data.items ?? data.artifacts ?? []
  } catch {
    return []
  }
}

export function readAssetPolicyDefaults(): AssetPolicyDefaults {
  if (typeof window === 'undefined') return DEFAULT_POLICIES
  try {
    const raw = JSON.parse(window.localStorage.getItem(ASSET_POLICY_KEY) ?? '{}') as Record<string, unknown>
    return {
      connector: POLICY_TIERS.includes(raw.connector as AssetPolicyTier) ? (raw.connector as AssetPolicyTier) : 'standard',
      model: POLICY_TIERS.includes(raw.model as AssetPolicyTier) ? (raw.model as AssetPolicyTier) : 'standard',
      mcp: POLICY_TIERS.includes(raw.mcp as AssetPolicyTier) ? (raw.mcp as AssetPolicyTier) : 'standard',
    }
  } catch {
    return DEFAULT_POLICIES
  }
}

export async function fetchAssetPolicies(): Promise<AssetPolicyDefaults> {
  try {
    const res = await fleetFetch(resolveApiUrl('/api/assets/policies'), { headers: buildFleetHeaders() })
    if (res.ok) {
      const data = await res.json() as { defaults?: Record<string, unknown> }
      const d = data.defaults
      if (d) {
        const next: AssetPolicyDefaults = {
          connector: POLICY_TIERS.includes(d.connector as AssetPolicyTier) ? (d.connector as AssetPolicyTier) : 'standard',
          model: POLICY_TIERS.includes(d.model as AssetPolicyTier) ? (d.model as AssetPolicyTier) : 'standard',
          mcp: POLICY_TIERS.includes(d.mcp as AssetPolicyTier) ? (d.mcp as AssetPolicyTier) : 'standard',
        }
        if (typeof window !== 'undefined') { try { window.localStorage.setItem(ASSET_POLICY_KEY, JSON.stringify(next)) } catch { /* ignore */ } }
        return next
      }
    }
  } catch { /* fall back to local cache */ }
  return readAssetPolicyDefaults()
}

export function writeAssetPolicyDefault(scope: AssetPolicyScopeKind, tier: AssetPolicyTier): AssetPolicyDefaults {
  if (!POLICY_SCOPES.includes(scope) || !POLICY_TIERS.includes(tier)) return readAssetPolicyDefaults()
  const next = { ...readAssetPolicyDefaults(), [scope]: tier }
  if (typeof window !== 'undefined') {
    try { window.localStorage.setItem(ASSET_POLICY_KEY, JSON.stringify(next)) } catch { /* ignore */ }
    void fleetFetch(resolveApiUrl('/api/assets/policies'), {
      method: 'PUT',
      headers: { ...buildFleetHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ scope, tier }),
    }).catch(() => undefined)
  }
  return next
}
