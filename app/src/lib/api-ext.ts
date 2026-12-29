/** Skill 与 MCP 管理面前端强类型客户端（对齐 /api/skills* 与 /api/mcp* 路由）。 */
import { buildFleetHeaders, fleetFetch, resolveApiUrl } from './fleet-store'

export type SkillSourceKind = 'workspace' | 'managed' | 'imported'
export type McpExposure = 'codemode' | 'deferred' | 'direct' | 'hidden'
export type HostMcpOrigin = 'claude' | 'cursor' | 'codex' | 'pi'

export interface DiscoveredSkillView {
  readonly name: string
  readonly description: string
  readonly dir: string
  readonly filePath: string
  readonly source: SkillSourceKind
  readonly enabled: boolean
  readonly disableModelInvocation: boolean
}

export interface HostSkillCandidate {
  readonly name: string
  readonly description: string
  readonly dir: string
  readonly origin: 'agents' | 'claude' | 'codex' | 'gemini' | 'agy'
  readonly alreadyImported: boolean
}

export type PrivateVaultKind = 'login' | 'note'
export type VaultUriMatchRule = 'base_domain' | 'host' | 'exact' | 'never'

export interface PublicPrivateVaultItemView {
  readonly id: string
  readonly kind: PrivateVaultKind
  readonly name: string
  readonly url?: string
  readonly domain?: string
  readonly matchRule?: VaultUriMatchRule
  readonly username?: string
  readonly secretConfigured: boolean
  readonly secretMasked?: string
  readonly totpConfigured?: boolean
  readonly notesConfigured?: boolean
  readonly agentPolicy: 'human_only'
  readonly createdAt: string
  readonly updatedAt: string
}

export interface UpsertPrivateVaultItemPayload {
  readonly kind: PrivateVaultKind
  readonly name: string
  readonly url?: string
  readonly matchRule?: VaultUriMatchRule
  readonly username?: string
  readonly secret?: string
  readonly totpSecret?: string
  readonly clearTotp?: boolean
  readonly notes?: string
}

export interface ManagedVaultEntryView {
  readonly domain: 'vault' | 'connector' | 'provider' | 'mcp' | 'system'
  readonly ownerId: string
  readonly ownerName: string
  readonly slot: string
  readonly masked: string
  readonly configured: boolean
}

export interface PublicMcpServerView {
  readonly name: string
  readonly transport: 'stdio' | 'http'
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly url?: string
  readonly envMasked: Readonly<Record<string, string>>
  readonly headersMasked: Readonly<Record<string, string>>
  readonly secretRefId?: string
  readonly secretRefEnv?: string
  readonly secretRefHeader?: string
  readonly description?: string
  readonly enabled: boolean
  readonly exposure: McpExposure
  readonly timeout?: number
}

export interface HostMcpCandidate {
  readonly name: string
  readonly origin: HostMcpOrigin
  readonly transport: 'stdio' | 'http'
  readonly summary: string
  readonly alreadyConfigured: boolean
}

export interface McpUpsertPayload {
  readonly type?: 'stdio' | 'http' | 'streamable-http'
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly secretRefId?: string
  readonly secretRefEnv?: string
  readonly secretRefHeader?: string
  readonly description?: string
  readonly enabled?: boolean
  readonly exposure?: McpExposure
}

export interface VoiceStatusView {
  readonly ok: true
  readonly ready: boolean
  readonly activeBackend: 'cloud' | 'local' | 'unconfigured'
  readonly cloudAvailable: boolean
  readonly cloudProviderId?: string
  readonly cloudModel?: string
  readonly localAvailable: boolean
  readonly localEngine?: 'sherpa-onnx' | 'whisper-cli'
  readonly refineTerms: boolean
  readonly reason?: string
}

export interface VoiceTranscribeResult {
  readonly ok: true
  readonly text: string
  readonly rawText: string
  readonly backend: 'cloud' | 'local'
  readonly model: string
  readonly durationMs: number
  readonly matchedTerms: readonly string[]
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = buildFleetHeaders(init?.headers as Record<string, string> | undefined)
  if (init?.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
  const res = await fleetFetch(resolveApiUrl(path), { ...init, headers })
  const raw = await res.text()
  const data = raw ? (() => { try { return JSON.parse(raw) } catch { return { error: raw } } })() : {}
  if (!res.ok) throw new Error(typeof data?.error === 'string' ? data.error : `请求失败 (${res.status})`)
  return data as T
}

export const apiExt = {
  listSkills: (workspaceId?: string) =>
    req<{ skills: DiscoveredSkillView[]; workspaces: Array<{ id: string; repository: string }> }>(
      workspaceId ? `/api/skills?workspaceId=${encodeURIComponent(workspaceId)}` : '/api/skills',
    ),
  discoverHostSkills: () => req<{ candidates: HostSkillCandidate[] }>('/api/skills/discover'),
  importSkillDir: (dir: string) => req<{ skill: DiscoveredSkillView }>('/api/skills/import', { method: 'POST', body: JSON.stringify({ dir }) }),
  setSkillEnabled: (name: string, enabled: boolean) =>
    req<{ config: unknown }>(`/api/skills/${encodeURIComponent(name)}/enabled`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  removeImportedSkill: (dir: string) =>
    req<{ ok: boolean }>(`/api/skills/imported?dir=${encodeURIComponent(dir)}`, { method: 'DELETE' }),

  listMcpServers: () => req<{ servers: PublicMcpServerView[]; errors: string[] }>('/api/mcp/servers'),
  saveMcpServer: (name: string, body: McpUpsertPayload) =>
    req<{ server: PublicMcpServerView; servers: PublicMcpServerView[]; errors: string[] }>(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(body) }),
  setMcpEnabled: (name: string, enabled: boolean) =>
    req<{ server: PublicMcpServerView; servers: PublicMcpServerView[]; errors: string[] }>(`/api/mcp/servers/${encodeURIComponent(name)}/enabled`, { method: 'POST', body: JSON.stringify({ enabled }) }),
  deleteMcpServer: (name: string) =>
    req<{ ok: boolean; servers: PublicMcpServerView[]; errors: string[] }>(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  discoverHostMcp: () => req<{ candidates: HostMcpCandidate[] }>('/api/mcp/discover'),
  importHostMcp: (name: string, origin: HostMcpOrigin) =>
    req<{ server: PublicMcpServerView; servers: PublicMcpServerView[]; errors: string[] }>('/api/mcp/import', { method: 'POST', body: JSON.stringify({ name, origin }) }),
  getVaultOverview: () => req<{ entries: ManagedVaultEntryView[] }>('/api/vault/overview'),
  listVaultItems: () => req<{ items: PublicPrivateVaultItemView[] }>('/api/vault/items'),
  saveVaultItem: (id: string, body: UpsertPrivateVaultItemPayload) =>
    req<{ item: PublicPrivateVaultItemView; items: PublicPrivateVaultItemView[] }>(`/api/vault/items/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteVaultItem: (id: string) =>
    req<{ ok: boolean; items: PublicPrivateVaultItemView[] }>(`/api/vault/items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  revealVaultItem: (id: string, field: 'secret' | 'totp' | 'notes' = 'secret') =>
    req<{ ok: boolean; value?: string; totpCode?: string; periodSec?: number; remainingSec?: number }>(`/api/vault/items/${encodeURIComponent(id)}/reveal`, {
      method: 'POST',
      headers: { 'x-dsh-human-reveal': '1' },
      body: JSON.stringify({ field }),
    }),
  getVoiceStatus: () => req<VoiceStatusView>('/api/voice/status'),
  saveVoiceConfig: (body: Record<string, unknown>) =>
    req<{ ok: true; status: VoiceStatusView }>('/api/voice/config', { method: 'PUT', body: JSON.stringify(body) }),
  transcribeVoice: (body: { audioBase64: string; mimeType: string; language?: string; workspaceId?: string }) =>
    req<VoiceTranscribeResult>('/api/voice/transcribe', { method: 'POST', body: JSON.stringify(body) }),
}
