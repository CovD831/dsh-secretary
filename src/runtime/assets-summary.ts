/** 只读资产聚合视图（<=120 行）：汇总模型、连接器、网页账号、MCP、Muse、私人凭据箱、工作区与素材库，零明文输出。 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkspaceDef } from '../workspaces/index.ts'
import type { ConnectorGateway } from './connectors/gateway.ts'
import type { PrivateVaultStore } from './connectors/vault-items.ts'
import type { VaultLockState } from './connectors/vault.ts'
import type { EgoAccountRegistry } from './ego-browser/accounts.ts'
import type { PeerEnvoyStore } from './interconnect/envoy-store.ts'
import type { McpRegistry } from './mcp-registry.ts'
import type { MediaBlobStore } from './media/index.ts'
import type { MuseBridge } from './muse/muse-bridge.ts'
import type { AssetModality, ProviderManager } from './providers.ts'
import type { WebSearchConfigStore } from './web-search-store.ts'

export type AssetKind = 'model' | 'connector' | 'mcp' | 'vault' | 'workspace' | 'media' | 'muse' | 'web_account'
export type AssetHealthStatus = 'ready' | 'needs_auth' | 'degraded' | 'unmeasured'
export type AssetPolicyScopeKind = 'connector' | 'model' | 'mcp'

export interface AssetSummaryItem {
  readonly id: string; readonly kind: AssetKind; readonly name: string
  readonly authMode?: 'api_key' | 'subscription' | 'none' | 'human_only'
  readonly modalities?: readonly AssetModality[]; readonly capabilitiesHint?: string
  readonly status: AssetHealthStatus; readonly secretSlots?: number; readonly policyScope?: AssetPolicyScopeKind
}

export interface AssetsSummaryResponse {
  readonly ok: true; readonly generatedAt: string; readonly vault: VaultLockState
  readonly gateway: { readonly active: boolean; readonly origin?: string }
  readonly items: readonly AssetSummaryItem[]; readonly counts: Readonly<Record<AssetKind, number>>
}

export interface AssetsSummaryDeps {
  readonly stateDir: string; readonly providers?: ProviderManager; readonly connectors?: ConnectorGateway
  readonly webSearch?: WebSearchConfigStore; readonly egoAccounts?: EgoAccountRegistry; readonly mcp?: McpRegistry
  readonly envoyStore?: PeerEnvoyStore; readonly vaultItems?: PrivateVaultStore; readonly mediaStore?: MediaBlobStore; readonly museBridge?: MuseBridge
  readonly workspaces?: readonly WorkspaceDef[]; readonly now?: () => Date
}

function inferModalities(models: readonly { readonly id: string }[], explicit?: readonly AssetModality[]): AssetModality[] {
  if (explicit?.length) return [...explicit]
  const out = new Set<AssetModality>()
  for (const m of models) {
    const s = m.id.toLowerCase()
    if (/embed|bge|text-embedding/.test(s)) out.add('embedding')
    if (/image|dall-e|imagen|flux|seedream|mj|midjourney|banana/.test(s)) out.add('image')
    if (/video|veo|runway|kling|omni|seedance/.test(s)) out.add('video')
    if (/audio|tts|whisper|speech|voice|suno/.test(s)) out.add('audio')
    if (/coder|code|codex|claude|gpt|deepseek|glm|kimi|qwen/.test(s) || out.size === 0) out.add('text')
    if (/coder|code|codex|claude|gpt|deepseek|glm|qwen/.test(s)) out.add('code')
  }
  return out.size ? [...out] : ['text']
}

const isLocalUrl = (u?: string) => Boolean(u && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(u))

export function buildAssetsSummary(deps: AssetsSummaryDeps): AssetsSummaryResponse {
  const vault = deps.connectors?.vault.getLockState() ?? deps.providers?.vault.getLockState() ?? { locked: false }
  const items: AssetSummaryItem[] = []
  for (const p of deps.providers?.listProviders() ?? []) {
    const local = isLocalUrl(p.baseUrl), authMode = p.authMode ?? 'api_key'
    const status: AssetHealthStatus = vault.locked && authMode === 'api_key' && !local ? 'degraded' : (p.keyConfigured ? 'ready' : (local ? 'ready' : 'unmeasured'))
    items.push({ id: `model:${p.id}`, kind: 'model', name: p.name, authMode, modalities: inferModalities(p.models, p.modalities), capabilitiesHint: `${p.models.length} 模型 · ${p.api} · ${local ? '本机' : '云端'}`, status, secretSlots: p.keyCount, policyScope: 'model' })
  }
  for (const pool of deps.providers?.listPools() ?? []) {
    items.push({ id: `pool:${pool.id}`, kind: 'model', name: pool.name, authMode: 'api_key', modalities: inferModalities(pool.models), capabilitiesHint: `路由池 (${pool.members.length}) · ${pool.strategy}`, status: vault.locked ? 'degraded' : 'ready', policyScope: 'model' })
  }
  for (const c of deps.connectors?.listPublic() ?? []) {
    const isMuse = c.id.startsWith('muse') || Boolean(c.serviceHint?.toLowerCase().includes('muse'))
    const isVaultKind = c.kind === 'token' || c.kind === 'tls'
    const kind: AssetKind = isMuse ? 'muse' : isVaultKind ? 'vault' : 'connector'
    const slots = (c.secretConfigured ? 1 : 0) + (c.secondaryConfigured ? 1 : 0) + (c.caConfigured ? 1 : 0)
    const status: AssetHealthStatus = !c.enabled || (vault.locked && c.authKind !== 'none') ? 'degraded' : (c.secretConfigured || c.secretRefId || c.authKind === 'none' ? 'ready' : 'needs_auth')
    items.push({ id: `${kind === 'vault' ? 'vault' : 'conn'}:${c.id}`, kind, name: c.name, authMode: isVaultKind ? 'human_only' : (c.authKind === 'none' ? 'none' : 'api_key'), capabilitiesHint: c.baseUrl || c.sshHost || c.preset, status, secretSlots: slots, ...(kind === 'connector' ? { policyScope: 'connector' as const } : {}) })
  }
  if (deps.webSearch) {
    const ws = deps.webSearch.getPublicView()
    items.push({ id: 'conn:web-search', kind: 'connector', name: `Web Search (${ws.provider})`, authMode: ws.provider === 'bing-rss' ? 'none' : 'api_key', capabilitiesHint: ws.baseUrl || ws.provider, status: !ws.enabled || (vault.locked && ws.provider !== 'bing-rss') ? 'degraded' : (ws.keyConfigured || ws.provider === 'bing-rss' || ws.provider === 'auto' ? 'ready' : 'needs_auth'), secretSlots: ws.keyConfigured ? 1 : 0, policyScope: 'connector' })
  }
  for (const a of deps.egoAccounts?.list() ?? []) {
    items.push({ id: `web:${a.id}`, kind: 'web_account', name: a.name, authMode: 'none', capabilitiesHint: `${a.platform} · ${a.homeUrl}`, status: a.health === 'ready' ? 'ready' : (a.health === 'needs_login' ? 'needs_auth' : 'degraded') })
  }
  for (const s of deps.mcp?.listServers().servers ?? []) {
    items.push({ id: `mcp:${s.name}`, kind: 'mcp', name: s.name, capabilitiesHint: `${s.transport} · ${s.exposure}`, status: s.enabled ? 'unmeasured' : 'degraded', policyScope: 'mcp' })
  }
  for (const p of deps.envoyStore?.listPeers() ?? []) {
    items.push({ id: `muse:peer:${p.id}`, kind: 'muse', name: p.name, authMode: 'api_key', capabilitiesHint: p.envoyUrl || p.cardUrl, status: vault.locked ? 'degraded' : 'unmeasured' })
  }
  for (const it of deps.vaultItems?.listPublic() ?? []) {
    const slots = (it.secretConfigured ? 1 : 0) + (it.totpConfigured ? 1 : 0)
    items.push({ id: `vault:${it.id}`, kind: 'vault', name: it.name, authMode: 'human_only', capabilitiesHint: `${it.kind} · human_only`, status: vault.locked ? 'degraded' : (it.secretConfigured || it.kind === 'note' ? 'ready' : 'needs_auth'), secretSlots: slots })
  }
  for (const w of deps.workspaces ?? []) {
    items.push({ id: `ws:${w.id}`, kind: 'workspace', name: w.id, authMode: 'none', capabilitiesHint: w.repository, status: existsSync(w.repository) ? 'ready' : 'degraded' })
  }
  for (const p of deps.museBridge?.mailbox.listPeers() ?? []) {
    items.push({ id: `muse:${p.id}`, kind: 'muse', name: p.name, authMode: 'api_key', capabilitiesHint: `MCP 边缘信箱 · ${p.lastSeenAt ? '已联调' : '待连接'}`, status: !p.enabled ? 'degraded' : p.lastSeenAt ? 'ready' : 'unmeasured' })
  }
  const mediaDir = join(deps.stateDir, 'media-blobs'), mStats = deps.mediaStore?.stats()
  items.push({ id: 'media:blobs', kind: 'media', name: '素材库 (media-blobs)', authMode: 'none', capabilitiesHint: mStats ? `${mStats.artifactCount} 个素材 · ${Math.round(mStats.totalBytes / 1024)} KB · ${mediaDir}` : mediaDir, status: (mStats?.artifactCount ?? 0) > 0 || existsSync(mediaDir) ? 'ready' : 'unmeasured' })
  const counts: Record<AssetKind, number> = { model: 0, connector: 0, mcp: 0, vault: 0, workspace: 0, media: 0, muse: 0, web_account: 0 }
  for (const item of items) counts[item.kind] += 1
  const gwOrigin = deps.providers?.gateway.getOrigin()
  return { ok: true, generatedAt: (deps.now?.() ?? new Date()).toISOString(), vault, gateway: { active: Boolean(deps.providers?.gateway.isRunning()), ...(gwOrigin ? { origin: gwOrigin } : {}) }, items, counts }
}

/** 供总秘/深谋系统前缀注入的极简零明文资产摘要（<=500 字，具体细节按需调 asset_list）。 */
export function formatCompactAssetsSnapshot(summary: AssetsSummaryResponse): string {
  const c = summary.counts
  const readyNames = summary.items.filter(i => i.status === 'ready' && i.kind !== 'model' && i.kind !== 'workspace' && i.kind !== 'media').slice(0, 6).map(i => i.name)
  const head = `可用资产索引：模型 ${c.model} / 连接器 ${c.connector} / MCP ${c.mcp} / 网页账号 ${c.web_account} / 工作区 ${c.workspace}（零明文详情按需调 asset_list）`
  const tail = readyNames.length > 0 ? `\n已就绪连接能力：${readyNames.join('、')}` : ''
  const full = `${head}${tail}`
  return full.length <= 500 ? full : `${full.slice(0, 497)}…`
}
