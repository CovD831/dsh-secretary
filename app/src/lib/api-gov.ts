/** 治理面强类型 REST 客户端：覆盖模块热插拔、账本/回放/RSI/SOP、长期记忆与回滚、联网检索、巡检与校准。 */
import { buildFleetHeaders, fleetFetch, resolveApiUrl } from './fleet-store'
import type {
  BrowserCheckResponse, BrowserCheckSpec, CalibrationStatus, DoctorReport, DoctorTier, EvalCaseSummary,
  EvalProposalsResponse, GuardDraftPrefill, LoadedModuleInfo, MemoryBelievabilityMetrics, MemoryCommitInfo,
  MemoryListResponse, MemoryRecallResponse, ModuleInspectResult, ModuleLedgerReport, ModuleStage,
  PairedReplayReport, PatrolStatusView, ProviderPreset, RoutingPoolSummary, RoutingStatusResponse, SopDraftsResponse, StorageCategory, StorageCleanResult, StorageScanReport, WebSearchConfigView, WorkspaceDef,
} from '../types'

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = buildFleetHeaders(init?.headers as Record<string, string> | undefined)
  if (init?.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
  const res = await fleetFetch(resolveApiUrl(path), { ...init, headers })
  const raw = await res.text()
  const data = raw ? (() => { try { return JSON.parse(raw) } catch { return { error: raw } } })() : {}
  if (!res.ok) {
    const msg = typeof data?.error === 'string'
      ? data.error
      : (typeof data?.reason === 'string' ? data.reason : `请求失败 (${res.status})`)
    throw new Error(msg)
  }
  return data as T
}

export const govApi = {
  // Modules & Deposits
  listModules: () => req<{ items: LoadedModuleInfo[]; moduleDirs?: string[] }>('/api/modules'),
  reloadModules: () => req<{ items: LoadedModuleInfo[]; moduleDirs?: string[] }>('/api/modules/reload', { method: 'POST', body: '{}' }),
  inspectModule: (id: string) => req<ModuleInspectResult>(`/api/modules/${encodeURIComponent(id)}`),
  setModuleStage: (id: string, stage: ModuleStage) =>
    req<{ ok: boolean; module?: LoadedModuleInfo; reason?: string }>(`/api/modules/${encodeURIComponent(id)}/stage`, { method: 'POST', body: JSON.stringify({ stage }) }),
  removeModule: (id: string) =>
    req<{ ok: boolean; reason?: string; items?: LoadedModuleInfo[] }>(`/api/modules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  createGuard: (body: Record<string, unknown>) =>
    req<{ ok: boolean; error?: string; module?: LoadedModuleInfo; items?: LoadedModuleInfo[]; selfTest?: { passed: number; total: number } }>('/api/modules/guard', { method: 'POST', body: JSON.stringify(body) }),
  createPlaybook: (body: Record<string, unknown>) =>
    req<{ ok?: boolean; module?: LoadedModuleInfo; items?: LoadedModuleInfo[] }>('/api/modules/playbook', { method: 'POST', body: JSON.stringify(body) }),

  // Eval Ledger, Replay, RSI Proposals, SOP Drafts, Calibration
  evalLedger: () => req<ModuleLedgerReport>('/api/eval/ledger'),
  evalCases: () => req<{ items: EvalCaseSummary[] }>('/api/eval/cases'),
  evalProposals: (minSeen = 1) => req<EvalProposalsResponse>(`/api/eval/proposals?minSeen=${minSeen}`),
  evalReplay: (moduleId: string) => req<PairedReplayReport>('/api/eval/replay', { method: 'POST', body: JSON.stringify({ moduleId }) }),
  evalCalibration: () => req<CalibrationStatus>('/api/eval/calibration'),
  fitCalibration: (body: Record<string, unknown> = {}) =>
    req<{ ok: boolean; reason?: string; scaler?: { temperature?: number }; eceAfter?: { ece?: number } }>('/api/eval/calibration/fit', { method: 'POST', body: JSON.stringify(body) }),
  evalSopDrafts: () => req<SopDraftsResponse>('/api/eval/sop-drafts'),
  draftGuardFromProposal: (body: Record<string, unknown>) =>
    req<{ draft: GuardDraftPrefill }>('/api/eval/proposals/draft-guard', { method: 'POST', body: JSON.stringify(body) }),
  rejectModuleOverride: (id: string, reason = '老板在账本标记误拦') =>
    req<{ ok: boolean }>(`/api/eval/modules/${encodeURIComponent(id)}/reject`, { method: 'POST', body: JSON.stringify({ reason }) }),

  // Memory Governance & Git Revert
  listMemory: (includeInvalidated = false) =>
    req<MemoryListResponse>(`/api/memory${includeInvalidated ? '?includeInvalidated=true' : ''}`),
  memoryMetrics: () => req<MemoryBelievabilityMetrics>('/api/memory/metrics'),
  memoryHistory: (limit = 15) => req<{ items: MemoryCommitInfo[] }>(`/api/memory/history?limit=${limit}`),
  revertMemoryCommit: (commitHash: string, reason = '老板在记忆治理面板回滚') =>
    req<{ ok: boolean; revertCommit?: string }>('/api/memory/revert', { method: 'POST', body: JSON.stringify({ commitHash, reason }) }),
  tombstoneMemory: (entryId: string, reason = '老板在记忆治理面板撤销') =>
    req<{ ok: boolean }>('/api/memory/tombstone', { method: 'POST', body: JSON.stringify({ entryId, reason }) }),
  createMemoryEntry: (body: { statement: string; layer?: 'm1' | 'm2' | 'm3' | 'm4'; workspaceKey?: string; resident?: boolean }) =>
    req<{ ok: boolean; entryId?: string; result?: unknown }>('/api/memory/entries', { method: 'POST', body: JSON.stringify(body) }),
  updateMemoryEntry: (id: string, body: { statement: string; layer?: 'm1' | 'm2' | 'm3' | 'm4'; resident?: boolean }) =>
    req<{ ok: boolean; entryId?: string; previousId?: string }>(`/api/memory/entries/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  pinMemory: (entryId: string, reason = '老板加锁为常驻记忆') =>
    req<{ ok: boolean }>('/api/memory/pin', { method: 'POST', body: JSON.stringify({ entryId, reason }) }),
  unpinMemory: (id: string, reason = '老板取消常驻记忆') =>
    req<{ ok: boolean }>('/api/memory/unpin', { method: 'POST', body: JSON.stringify({ id, reason }) }),
  memoryDream: (force = true) =>
    req<{ ok: boolean; skipped?: boolean; reason?: string; report?: { status: string; extracted: number; accepted: number } }>('/api/memory/dream', { method: 'POST', body: JSON.stringify({ force }) }),
  memoryAttention: (id: string, action: 'approve' | 'dismiss') =>
    req<{ ok: boolean }>(`/api/memory/attention/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ action }) }),
  memoryRecall: (q: string) => req<MemoryRecallResponse>(`/api/memory/recall?q=${encodeURIComponent(q)}`),

  // Web Search & Patrol & Providers & Workspaces
  getWebSearch: () => req<WebSearchConfigView>('/api/web-search'),
  saveWebSearch: (body: Record<string, unknown>) => req<WebSearchConfigView>('/api/web-search', { method: 'PUT', body: JSON.stringify(body) }),
  testWebSearch: (query = 'OpenAI API') =>
    req<{ ok: boolean; provider?: string; count?: number; durationMs?: number; error?: string }>('/api/web-search/test', { method: 'POST', body: JSON.stringify({ query }) }),
  getPatrol: () => req<PatrolStatusView>('/api/patrol'),
  runPatrol: (force = true) => req<{ paused?: boolean; ran?: unknown[] }>('/api/patrol/run', { method: 'POST', body: JSON.stringify({ force }) }),
  savePatrolJob: (body: Record<string, unknown>) =>
    req<{ job?: { name?: string }; status?: PatrolStatusView }>('/api/patrol/jobs', { method: 'POST', body: JSON.stringify(body) }),
  deletePatrolJob: (id: string) =>
    req<{ ok: boolean; status?: PatrolStatusView }>(`/api/patrol/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  providerPresets: () => req<{ items?: ProviderPreset[] }>('/api/providers/presets').then(r => r.items ?? []),
  fetchProviderModels: (body: { providerId?: string; baseUrl: string; apiKey?: string; api?: string }) =>
    req<{ ok: boolean; models?: Array<{ id: string }>; error?: string }>('/api/providers/models', { method: 'POST', body: JSON.stringify(body) }),
  probeProviderModel: (body: { providerId?: string; baseUrl: string; apiKey?: string; model: string; api?: string }) =>
    req<{ ok: boolean; model?: string; latencyMs?: number; status?: number; error?: string }>('/api/providers/probe', { method: 'POST', body: JSON.stringify(body) }),
  listRoutingPools: () => req<{ items: RoutingPoolSummary[] }>('/api/routing/pools').then(r => r.items ?? []),
  saveRoutingPool: (id: string, body: Record<string, unknown>) =>
    req<{ ok: boolean; pool: RoutingPoolSummary; pools: RoutingPoolSummary[] }>(`/api/routing/pools/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteRoutingPool: (id: string) =>
    req<{ ok: boolean; pools: RoutingPoolSummary[] }>(`/api/routing/pools/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getRoutingStatus: () => req<RoutingStatusResponse>('/api/routing/status'),
  resetRoutingState: (candidateId?: string) =>
    req<RoutingStatusResponse & { ok: boolean }>('/api/routing/reset', { method: 'POST', body: JSON.stringify(candidateId ? { candidateId } : {}) }),
  putWorkspaces: (workspaces: readonly WorkspaceDef[]) =>
    req<{ items: WorkspaceDef[] }>('/api/workspaces', { method: 'PUT', body: JSON.stringify({ workspaces }) }),
  createSpace: (body: { id: string; description?: string; approvalMode?: 'always-ask' | 'smart-auto' | 'full-trust' }) =>
    req<{ space: WorkspaceDef; items: WorkspaceDef[] }>('/api/spaces', { method: 'POST', body: JSON.stringify(body) }),
  gcWorkspaces: () => req<{ ok?: boolean; removed?: number; pruned?: number }>('/api/workspaces/gc', { method: 'POST', body: '{}' }),
  getDoctor: (tier: DoctorTier = 'static') => req<DoctorReport>(`/api/doctor?tier=${tier}`),
  scanStorage: (opts?: { readonly days?: number; readonly externalDays?: number }) => {
    const sp = new URLSearchParams()
    if (opts?.days !== undefined) sp.set('days', String(opts.days))
    if (opts?.externalDays !== undefined) sp.set('externalDays', String(opts.externalDays))
    const qs = sp.toString()
    return req<StorageScanReport>(`/api/storage/scan${qs ? `?${qs}` : ''}`)
  },
  cleanStorage: (body: { readonly dryRun?: boolean; readonly categories?: readonly StorageCategory[]; readonly ids?: readonly string[]; readonly includeExternal?: boolean; readonly confirmExternal?: boolean; readonly packMemoryGit?: boolean; readonly vacuumSqlite?: boolean; readonly retentionDays?: number; readonly externalStaleDays?: number } = {}) =>
    req<StorageCleanResult>('/api/storage/clean', { method: 'POST', body: JSON.stringify(body) }),
  runBrowserCheck: (spec: BrowserCheckSpec & { readonly workspaceId?: string }) =>
    req<BrowserCheckResponse>('/api/browser-check', { method: 'POST', body: JSON.stringify(spec) }),
}
