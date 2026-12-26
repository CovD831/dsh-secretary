/** 本机回环专用：外部智能体互联与能力分享包 REST 客户端（高危动作附人工确认头）。 */
import { buildFleetHeaders, fleetFetch, resolveApiUrl } from './fleet-store'

export interface InterconnectConfigView {
  readonly enabled: boolean
  readonly maxHops?: number
  readonly defaultWaitMs?: number
  readonly publicBaseUrl?: string
  readonly nodeDisplayName?: string
}

export interface InterconnectEnvoyView {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface InterconnectGrantView {
  readonly id: string
  readonly name: string
  readonly envoyId: string
  readonly tokenMask: string
  readonly revoked: boolean
  readonly callsToday?: number
  readonly dailyCallLimit?: number
  readonly tokensToday?: number
  readonly dailyTokenBudget?: number
  readonly createdAt?: string
  readonly lastUsedAt?: string
}

export interface InterconnectOverview {
  readonly config: InterconnectConfigView
  readonly envoys: readonly InterconnectEnvoyView[]
  readonly grants: readonly InterconnectGrantView[]
  readonly peers: readonly Record<string, unknown>[]
  readonly tasks: readonly Record<string, unknown>[]
  readonly agentCardUrl: string
}

export interface IssuedGrantResponse {
  readonly grant: InterconnectGrantView
  readonly plaintextToken: string
}

export interface AgentPackSummary {
  readonly name: string
  readonly description?: string
  readonly integrityDigest?: string
  readonly digestKind?: string
  readonly skills: readonly string[]
  readonly workflows: readonly string[]
  readonly deposits: readonly string[]
  readonly publicMemoriesCount: number
}

export interface AgentPackExportResponse {
  readonly pack: Record<string, unknown>
  readonly summary: AgentPackSummary
}

export interface AgentPackImportResponse {
  readonly ok: boolean
  readonly preview: boolean
  readonly summary?: AgentPackSummary
  readonly report?: Record<string, unknown>
}

const HUMAN_REVEAL_HEADERS = { 'X-DSH-Human-Reveal': '1' }

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = buildFleetHeaders(init?.headers as Record<string, string> | undefined)
  if (init?.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
  const res = await fleetFetch(resolveApiUrl(path), { ...init, headers })
  const raw = await res.text()
  const data = raw ? (() => { try { return JSON.parse(raw) } catch { return { error: raw } } })() : {}
  if (!res.ok) {
    const msg = typeof data?.error === 'string' ? data.error : `请求失败 (${res.status})`
    throw new Error(msg)
  }
  return data as T
}

export const interconnectApi = {
  getOverview: () => req<InterconnectOverview>('/api/interconnect/overview'),
  updateConfig: (patch: Partial<InterconnectConfigView>) =>
    req<{ config: InterconnectConfigView }>('/api/interconnect/config', { method: 'PATCH', body: JSON.stringify(patch) }),
  issueGrant: (body: { name: string; envoyId?: string; dailyCallLimit?: number; dailyTokenBudget?: number }) =>
    req<IssuedGrantResponse>('/api/interconnect/grants', {
      method: 'POST', headers: HUMAN_REVEAL_HEADERS, body: JSON.stringify(body),
    }),
  revokeGrant: (id: string) =>
    req<{ ok?: boolean }>(`/api/interconnect/grants/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  upsertPeer: (id: string, body: { name: string; cardUrl: string; envoyUrl: string; allowPrivateHost?: boolean; token?: string }) =>
    req<{ peer: Record<string, unknown>; peers: readonly Record<string, unknown>[] }>(`/api/interconnect/peers/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(body),
    }),
  exportAgentPack: (body: { name: string; description?: string }) =>
    req<AgentPackExportResponse>('/api/agent-pack/export', { method: 'POST', body: JSON.stringify(body) }),
  importAgentPack: (body: { pack: unknown; dryRun: boolean; confirm?: boolean }) =>
    req<AgentPackImportResponse>('/api/agent-pack/import', {
      method: 'POST',
      ...(body.dryRun === false && body.confirm === true ? { headers: HUMAN_REVEAL_HEADERS } : {}),
      body: JSON.stringify(body),
    }),
}
