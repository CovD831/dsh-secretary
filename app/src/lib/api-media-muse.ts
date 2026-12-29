/** Phase 4 媒体素材库、Muse 远端信箱、请求前预算与能力矩阵 HTTP 客户端。 */
import { buildFleetHeaders, fleetFetch, resolveApiUrl } from './fleet-store'
import type { WorkerHarnessId } from '../types'

export type MediaKind = 'image' | 'video' | 'audio'
export type MediaJobStatus = 'queued' | 'running' | 'polling' | 'completed' | 'failed' | 'cancelled' | 'blocked_prereq' | 'unmeasured'

export interface MediaArtifactView {
  readonly id: string; readonly kind: MediaKind; readonly title?: string; readonly prompt?: string
  readonly url: string; readonly ref?: string; readonly mimeType?: string; readonly ext?: string
  readonly provider?: string; readonly protocol?: string; readonly model?: string; readonly jobId?: string
  readonly sizeBytes?: number; readonly costStatus?: 'measured' | 'unmeasured'; readonly costUsd?: number
  readonly unit?: string; readonly pinned?: boolean; readonly refs?: readonly string[]; readonly createdAt: string
}

export interface MediaJobView {
  readonly id: string; readonly kind: MediaKind; readonly status: MediaJobStatus; readonly prompt: string
  readonly providerId?: string; readonly protocol?: string; readonly model?: string
  readonly costStatus?: 'measured' | 'unmeasured'; readonly costUsd?: number
  readonly notice?: string; readonly error?: string; readonly rulingId?: string
  readonly artifactIds?: readonly string[]; readonly createdAt: string; readonly updatedAt: string
}

export interface MediaStatsView {
  readonly mediaDir: string; readonly artifactCount: number; readonly totalBytes: number
  readonly blobFileCount: number; readonly pinnedCount: number
}

export interface MediaStateResponse {
  readonly ok: boolean; readonly items: readonly MediaArtifactView[]
  readonly jobs: readonly MediaJobView[]; readonly stats?: MediaStatsView
}

export interface MediaGcResponse {
  readonly ok: boolean; readonly dryRun: boolean; readonly removedArtifactIds: readonly string[]
  readonly keptArtifactIds: readonly string[]; readonly removedOrphanFiles: readonly string[]
  readonly reclaimedBytes: number; readonly totalArtifactsBefore: number
  readonly totalArtifactsAfter: number; readonly stats?: MediaStatsView
}

export interface MusePeerView {
  readonly id: string; readonly name: string; readonly tokenMask: string
  readonly enabled: boolean; readonly createdAt: string; readonly lastSeenAt?: string
}

export interface MuseTaskView {
  readonly id: string; readonly peerId?: string; readonly title: string; readonly prompt: string
  readonly status: 'queued' | 'leased' | 'acked' | 'cancelled'; readonly attempts: number
  readonly ackStatus?: 'completed' | 'failed'; readonly ackSummary?: string; readonly ackError?: string
  readonly createdAt: string; readonly updatedAt: string
}

export interface MuseReportView {
  readonly id: string; readonly seq: number; readonly peerId: string; readonly peerName: string
  readonly kind: 'report' | 'question' | 'alert'; readonly title: string; readonly summary: string; readonly createdAt: string
}

export interface MuseStatusResponse {
  readonly ok: boolean; readonly allowRemote: boolean; readonly relayConnected: boolean
  readonly remoteMode: 'vps_relay' | 'local_tunnel'; readonly mcpPath: string
  readonly peers: readonly MusePeerView[]; readonly tasks: readonly MuseTaskView[]
  readonly reports: readonly MuseReportView[]; readonly lastSyncedSeq: number
  readonly capabilities: { readonly l1_watch: string; readonly l2_dispatch: string; readonly l3_ask: string; readonly l4_manage: string }
  readonly l4Notice: string
}

export interface BudgetConfigView {
  readonly softRatio: number; readonly threadHardUsd: number; readonly dailyTextUsd: number; readonly dailyMediaUsd: number
  readonly mediaTaskMaxCalls: number; readonly mediaDailyMaxCalls: number; readonly webApiDailyMaxCalls: number
  readonly textUnmeasuredTaskMaxCalls: number; readonly textUnmeasuredDailyMaxCalls: number
}

export interface BudgetCounterBucket { readonly measuredUsd: number; readonly calls: number; readonly unmeasuredCalls: number; readonly mediaCalls: number; readonly tokens: number }
export interface BudgetOverrideBucket { readonly extraUsd: number; readonly extraCalls: number }
export interface BudgetSnapshotView {
  readonly dayKey: string; readonly config: BudgetConfigView
  readonly dailyAssets: Readonly<Record<string, BudgetCounterBucket>>
  readonly threads: Readonly<Record<string, BudgetCounterBucket>>
  readonly dailyOverrides: Readonly<Record<string, BudgetOverrideBucket>>
  readonly threadOverrides: Readonly<Record<string, BudgetOverrideBucket>>
}

export interface HarnessParityItemView {
  readonly id: WorkerHarnessId | 'muse'; readonly label: string; readonly protocol: string
  readonly mcpBridge: string; readonly readOnlyConstraint: string
  readonly measuredStatus: 'verified' | 'fixture_verified' | 'unmeasured'; readonly notes: string
}

async function jsonReq<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { ...buildFleetHeaders(), ...(init?.headers as Record<string, string> | undefined) }
  if (init?.body && !headers['content-type']) headers['content-type'] = 'application/json'
  const res = await fleetFetch(resolveApiUrl(path), { ...init, headers })
  const data = await res.json().catch(() => ({})) as Record<string, unknown>
  if (!res.ok) throw new Error(typeof data.error === 'string' && data.error ? data.error : typeof data.notice === 'string' && data.notice ? data.notice : `HTTP ${res.status}`)
  return data as T
}

export async function fetchMediaState(): Promise<MediaStateResponse> {
  const res = await jsonReq<MediaStateResponse>('/api/media/artifacts')
  return { ok: Boolean(res.ok), items: Array.isArray(res.items) ? res.items : [], jobs: Array.isArray(res.jobs) ? res.jobs : [], stats: res.stats }
}

export const submitMediaJob = (input: { readonly kind?: MediaKind; readonly prompt: string; readonly providerId?: string; readonly model?: string; readonly protocol?: string; readonly wait?: boolean }) =>
  jsonReq<{ ok: boolean; status: MediaJobStatus; job?: MediaJobView; artifacts?: readonly MediaArtifactView[]; rulingId?: string; notice?: string; error?: string }>('/api/media/jobs', { method: 'POST', body: JSON.stringify(input) })

export const cancelMediaJob = (id: string) =>
  jsonReq<{ ok: boolean; job: MediaJobView }>(`/api/media/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' })

export const pinMediaArtifact = (id: string, pinned: boolean) =>
  jsonReq<{ ok: boolean; item: MediaArtifactView }>(`/api/media/artifacts/${encodeURIComponent(id)}/pin`, { method: 'POST', body: JSON.stringify({ pinned }) })

export const deleteMediaArtifact = (id: string) =>
  jsonReq<{ ok: boolean }>(`/api/media/artifacts/${encodeURIComponent(id)}`, { method: 'DELETE' })

export const runMediaGc = (input: { readonly dryRun?: boolean; readonly retentionDays?: number; readonly force?: boolean } = {}) =>
  jsonReq<MediaGcResponse>('/api/media/gc', { method: 'POST', body: JSON.stringify(input) })

export async function fetchMuseStatus(): Promise<MuseStatusResponse> {
  const res = await jsonReq<Partial<MuseStatusResponse>>('/api/muse/status')
  return {
    ok: Boolean(res.ok),
    allowRemote: Boolean(res.allowRemote),
    relayConnected: Boolean(res.relayConnected),
    remoteMode: res.remoteMode === 'vps_relay' ? 'vps_relay' : 'local_tunnel',
    mcpPath: typeof res.mcpPath === 'string' && res.mcpPath ? res.mcpPath : '/mcp/muse',
    peers: Array.isArray(res.peers) ? res.peers : [],
    tasks: Array.isArray(res.tasks) ? res.tasks : [],
    reports: Array.isArray(res.reports) ? res.reports : [],
    lastSyncedSeq: typeof res.lastSyncedSeq === 'number' ? res.lastSyncedSeq : 0,
    capabilities: res.capabilities ?? { l1_watch: 'ready', l2_dispatch: 'ready', l3_ask: 'ready', l4_manage: 'unmeasured' },
    l4Notice: typeof res.l4Notice === 'string' ? res.l4Notice : '',
  }
}
export const setMuseRemoteAllowed = (allowRemote: boolean) =>
  jsonReq<MuseStatusResponse>('/api/muse/config', { method: 'PUT', body: JSON.stringify({ allowRemote }) })
export const issueMusePeer = (name: string) =>
  jsonReq<{ ok: boolean; peer: MusePeerView; plaintextToken: string; status: MuseStatusResponse }>('/api/muse/peers', { method: 'POST', body: JSON.stringify({ name }) })
export const revokeMusePeer = (id: string) =>
  jsonReq<{ ok: boolean; status: MuseStatusResponse }>(`/api/muse/peers/${encodeURIComponent(id)}`, { method: 'DELETE' })
export const assignMuseTask = (input: { readonly title: string; readonly prompt: string; readonly peerId?: string }) =>
  jsonReq<{ ok: boolean; task: MuseTaskView; status: MuseStatusResponse }>('/api/muse/tasks', { method: 'POST', body: JSON.stringify(input) })
export const cancelMuseTask = (id: string) =>
  jsonReq<{ ok: boolean; task: MuseTaskView; status: MuseStatusResponse }>(`/api/muse/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' })
export const syncMuseMailbox = () =>
  jsonReq<{ ok: boolean; synced: number; status: MuseStatusResponse }>('/api/muse/sync', { method: 'POST', body: '{}' })

export const fetchBudgetSnapshot = () => jsonReq<BudgetSnapshotView>('/api/assets/budgets')
export const updateBudgetConfig = (patch: Partial<BudgetConfigView>) =>
  jsonReq<BudgetSnapshotView>('/api/assets/budgets', { method: 'PUT', body: JSON.stringify(patch) })
export const grantBudgetOverride = (input: { readonly assetId?: string; readonly threadId?: string; readonly extraUsd?: number; readonly extraCalls?: number }) =>
  jsonReq<{ ok: boolean; budget: BudgetSnapshotView }>('/api/assets/budgets/override', { method: 'POST', body: JSON.stringify(input) })
export const fetchHarnessParity = () => jsonReq<{ ok: boolean; items: readonly HarnessParityItemView[] }>('/api/harnesses/parity')
