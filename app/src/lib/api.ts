/** 强类型 REST API 客户端：与后端所有路由路径和 JSON 字段（items / entries）100% 对齐。 */
import { mobileApi, swarmApi } from './api-p1'
import { buildFleetHeaders, fleetFetch, resolveApiUrl } from './fleet-store'
import type { PickDirectoryResponse } from '../components/composer/types'
import type {
  AcceptanceItem, AcceptanceReport, AgentProfile, AppSettings, ApprovalGrant, ApprovalGrantScope, AttachmentRef, CapabilityId, ConnectorPreset, ConnectorTestResult, ExternalAppTarget, FeedEntry, GatewayDiscovery,
  HarnessHandshakeResult, HarnessProbe, ImportableSession, MergePreflight, PickRaceOutcome, ProviderSummary, PublicConnectorView, RaceCompareResponse, RulingItem, StartRaceInput, StructuredDiff,
  TaskRecord, TaskTraceEvent, ThreadRecord, ThreadTimelineItem, UpsertConnectorPayload, WatchItem, WorkItemRecord, WorkerHarnessId, WorkflowRecipe, WorkflowRunRecord,
} from '../types'

export class ApiHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiHttpError'
    this.status = status
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = buildFleetHeaders(init?.headers as Record<string, string> | undefined)
  if (init?.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
  const res = await fleetFetch(resolveApiUrl(path), { ...init, headers })
  const raw = await res.text()
  const data = raw ? (() => { try { return JSON.parse(raw) } catch { return { error: raw } } })() : {}
  if (!res.ok) throw new ApiHttpError(res.status, typeof data?.error === 'string' ? data.error : `请求失败 (${res.status})`)
  return data as T
}

export interface MemoryEntryView {
  readonly id: string
  readonly layer: string
  readonly statement: string
  readonly pagePath?: string
  readonly observedAt?: string
  readonly resident?: boolean
}

export interface ScreenBrowserCheck {
  readonly file: string
  readonly url: string
  readonly updatedAt: string
}

export interface ScreenStatus {
  readonly ok: boolean
  readonly platform: string
  readonly supported: boolean
  readonly captureTool: string
  readonly maxFps: number
  readonly browserChecks: readonly ScreenBrowserCheck[]
}

export type ScreenFrameResult =
  | { readonly ok: true; readonly blob: Blob; readonly capturedAt: string }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string }

export const api = {
  ...swarmApi,
  ...mobileApi,
  health: () => request<{ ok: boolean; latestSeq: number; chatInFlight: boolean; brain?: { activeMode: 'fast' | 'plan'; planTopic?: string; activeEngine?: string; busy?: boolean } }>('/api/health'),
  getBrainState: () => request<{ ok: boolean; activeMode: 'fast' | 'plan'; planTopic?: string; activeEngine?: string; busy?: boolean }>('/api/chat/brain'),
  setBrainMode: (mode: 'fast' | 'plan', opts?: { topic?: string; newTopic?: boolean }) =>
    request<{ ok: boolean; activeMode: 'fast' | 'plan'; planTopic?: string; activeEngine?: string; busy?: boolean }>('/api/chat/brain/mode', { method: 'POST', body: JSON.stringify({ mode, ...(opts?.topic !== undefined ? { topic: opts.topic } : {}), ...(opts?.newTopic ? { newTopic: true } : {}) }) }),
  getHarnessParity: (refresh = false) => request<{ ok: boolean; items: readonly Record<string, unknown>[]; probes: readonly HarnessProbe[] }>(`/api/harnesses/parity${refresh ? '?refresh=1' : ''}`),
  compactThread: (id: string) => request<{ ok: boolean; summary?: string; error?: string }>(`/api/threads/${encodeURIComponent(id)}/compact`, { method: 'POST', body: '{}' }),
  getSettings: () => request<AppSettings>('/api/settings'),
  patchSettings: (patch: Record<string, unknown>) => request<AppSettings>('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  listProviders: () => request<{ items?: ProviderSummary[]; providers?: ProviderSummary[] }>('/api/providers').then(r => r.items ?? r.providers ?? []),
  saveProvider: (id: string, body: Record<string, unknown>) => request<unknown>(`/api/providers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteProvider: (id: string) => request<unknown>(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listHarnesses: (refresh = false) => request<{ items?: HarnessProbe[]; harnesses?: HarnessProbe[] }>(`/api/harnesses${refresh ? '?refresh=1' : ''}`).then(r => r.items ?? r.harnesses ?? []),
  testHarness: (id: WorkerHarnessId, override?: Record<string, unknown>) =>
    request<HarnessHandshakeResult>(`/api/harnesses/${encodeURIComponent(id)}/test`, { method: 'POST', body: JSON.stringify(override ? { override } : {}) }),
  getBadges: () => request<{ m6AttentionCount: number; rsiProposalCount: number }>('/api/governance/badges'),

  // Direct Threads
  listThreads: (includeArchived = false) => request<{ threads: ThreadRecord[] }>(`/api/threads${includeArchived ? '?includeArchived=1' : ''}`).then(r => r.threads ?? []),
  createThread: (body: { title?: string; workspaceId?: string; profileId?: string; harness?: WorkerHarnessId; provider?: string; editMode?: 'worktree' | 'in-place'; model?: string; effort?: string; capabilities?: readonly CapabilityId[] }) =>
    request<{ thread: ThreadRecord }>('/api/threads', { method: 'POST', body: JSON.stringify(body) }).then(r => r.thread),
  getThread: (id: string) => request<{ thread: ThreadRecord; rows: { seq: number; item: ThreadTimelineItem }[]; hasMore: boolean; nextBeforeSeq?: number }>(`/api/threads/${encodeURIComponent(id)}`),
  getThreadTimeline: (id: string, beforeSeq?: number) =>
    request<{ rows: { seq: number; item: ThreadTimelineItem }[]; hasMore: boolean; nextBeforeSeq?: number }>(
      `/api/threads/${encodeURIComponent(id)}/timeline${beforeSeq ? `?beforeSeq=${beforeSeq}` : ''}`,
    ),
  updateThread: (id: string, patch: { title?: string; archived?: boolean; profileId?: string; harness?: WorkerHarnessId; provider?: string; model?: string; effort?: string }) =>
    request<{ thread: ThreadRecord }>(`/api/threads/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }).then(r => r.thread),
  deleteThread: (id: string) => request<{ ok: boolean }>(`/api/threads/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  sendThreadMessage: (id: string, body: { text: string; delivery?: 'auto' | 'steer' | 'queue' | 'interrupt'; files?: string[]; attachmentIds?: string[] }) =>
    request<{ ok: boolean; appliedDelivery: string; note?: string }>(`/api/threads/${encodeURIComponent(id)}/messages`, { method: 'POST', body: JSON.stringify(body) }),
  abortThread: (id: string) => request<{ ok: boolean }>(`/api/threads/${encodeURIComponent(id)}/abort`, { method: 'POST', body: '{}' }),
  promoteQueued: (id: string, qid: string) => request<unknown>(`/api/threads/${encodeURIComponent(id)}/queue/${encodeURIComponent(qid)}/promote`, { method: 'POST', body: '{}' }),
  removeQueued: (id: string, qid: string) => request<{ thread: ThreadRecord }>(`/api/threads/${encodeURIComponent(id)}/queue/${encodeURIComponent(qid)}`, { method: 'DELETE' }),
  handoffThread: (id: string, harness: WorkerHarnessId, note?: string) =>
    request<{ thread: ThreadRecord }>(`/api/threads/${encodeURIComponent(id)}/handoff`, { method: 'POST', body: JSON.stringify({ harness, ...(note ? { note } : {}) }) }).then(r => r.thread),
  askThreadSideChat: (id: string, body: { question: string; focusPath?: string; history?: Array<{ role: 'user' | 'assistant'; text: string }> }) =>
    request<{ ok: true; answer: string; model: string; changedFiles: readonly string[]; focusPath?: string }>(
      `/api/threads/${encodeURIComponent(id)}/side-chat`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  updateThreadPersistent: (
    id: string,
    body: { enabled: boolean; goal?: string; commands?: string[]; protectedPaths?: string[]; maxRounds?: number; maxTokenBudget?: number; deadlineMinutes?: number },
  ) => request<{ thread: ThreadRecord }>(`/api/threads/${encodeURIComponent(id)}/persistent`, { method: 'PUT', body: JSON.stringify(body) }),
  verifyThreadPersistent: (id: string) =>
    request<{ thread: ThreadRecord; report: AcceptanceReport }>(`/api/threads/${encodeURIComponent(id)}/persistent/verify`, { method: 'POST', body: '{}' }),
  wakeThreadPersistent: (id: string) =>
    request<{ ok: boolean; thread: ThreadRecord }>(`/api/threads/${encodeURIComponent(id)}/persistent/wake`, { method: 'POST', body: '{}' }),

  // Multi-Agent Racing
  startRace: (body: StartRaceInput) =>
    request<{ raceId: string; threads: ThreadRecord[] }>('/api/races', { method: 'POST', body: JSON.stringify(body) }),
  compareRace: (raceId: string) =>
    request<RaceCompareResponse>(`/api/races/${encodeURIComponent(raceId)}/compare`),
  pickRaceWinner: (raceId: string, body: { winnerThreadId: string; action?: 'merge' | 'keep'; cleanupLosers?: boolean }) =>
    request<PickRaceOutcome>(`/api/races/${encodeURIComponent(raceId)}/pick`, { method: 'POST', body: JSON.stringify(body) }),

  // Thread Diff & Worktree
  getThreadDiff: (id: string) => request<StructuredDiff>(`/api/threads/${encodeURIComponent(id)}/diff`),
  getThreadPreflight: (id: string) => request<MergePreflight>(`/api/threads/${encodeURIComponent(id)}/merge-preflight`),
  mergeThread: (id: string) => request<{ ok: boolean; branch: string; baseBranch: string; mergedCommit: string }>(`/api/threads/${encodeURIComponent(id)}/merge`, { method: 'POST', body: '{}' }),
  cleanupThread: (id: string, discardUnmerged = false) => request<{ ok: boolean }>(`/api/threads/${encodeURIComponent(id)}/cleanup`, { method: 'POST', body: JSON.stringify({ discardUnmerged }) }),
  revertThreadFile: (id: string, path: string) => request<{ ok: boolean }>(`/api/threads/${encodeURIComponent(id)}/revert-file`, { method: 'POST', body: JSON.stringify({ path }) }),
  createThreadPr: (id: string, body: { push?: boolean; title?: string; draft?: boolean }) => request<{ url?: string }>(`/api/threads/${encodeURIComponent(id)}/pr`, { method: 'POST', body: JSON.stringify(body) }),
  submitThreadComments: (id: string, comments: Array<{ path: string; line: number; side?: 'old' | 'new'; comment: string }>) =>
    request<ThreadRecord>(`/api/threads/${encodeURIComponent(id)}/comments`, { method: 'POST', body: JSON.stringify({ comments }) }),
  resolveThreadComment: (id: string, commentId: string, resolved: boolean) =>
    request<ThreadRecord>(`/api/threads/${encodeURIComponent(id)}/comments/${encodeURIComponent(commentId)}`, { method: 'PATCH', body: JSON.stringify({ resolved }) }),
  rollbackThreadCheckpoint: (id: string, ref: string) =>
    request<{ ok: true; ref: string; head: string; thread: ThreadRecord }>(`/api/threads/${encodeURIComponent(id)}/rollback`, { method: 'POST', body: JSON.stringify({ ref }) }),
  rebaseThread: (id: string) => request<ThreadRecord>(`/api/threads/${encodeURIComponent(id)}/rebase-resolve`, { method: 'POST', body: '{}' }),

  // Import, Files, Attachments, External Apps
  listImportable: (q = '', provider?: 'claude' | 'codex') => {
    const sp = new URLSearchParams()
    if (q) sp.set('q', q)
    if (provider) sp.set('provider', provider)
    const qs = sp.toString()
    return request<{ sessions: ImportableSession[] }>(`/api/sessions/importable${qs ? `?${qs}` : ''}`).then(r => r.sessions ?? [])
  },
  importSession: (provider: 'claude' | 'codex', sessionId: string, workspaceId?: string) =>
    request<{ thread: ThreadRecord; importedItems: number; reused: boolean }>('/api/threads/import', { method: 'POST', body: JSON.stringify({ provider, sessionId, ...(workspaceId ? { workspaceId } : {}) }) }),
  searchFiles: (workspaceId: string, q: string, threadId?: string) => {
    const sp = new URLSearchParams({ q, limit: '30' })
    if (threadId) sp.set('threadId', threadId)
    return request<{ files: string[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/files?${sp.toString()}`).then(r => r.files ?? [])
  },
  uploadAttachment: (body: { name: string; mimeType: string; dataBase64: string }) =>
    request<{ attachment: AttachmentRef }>('/api/attachments', { method: 'POST', body: JSON.stringify(body) }).then(r => r.attachment),
  openExternal: (body: { app: ExternalAppTarget; threadId?: string; workspaceId?: string; path?: string }) =>
    request<{ ok: boolean; path: string }>('/api/open-external', { method: 'POST', body: JSON.stringify(body) }),

  // Secretary & Tasks & Rulings (严格对齐 http-server.ts 返回 { items } 契约)
  getFeed: (limit = 150) => request<{ items?: FeedEntry[]; entries?: FeedEntry[]; latestSeq?: number }>(`/api/feed?limit=${limit}`)
    .then(r => ({ items: r.items ?? r.entries ?? [], latestSeq: r.latestSeq ?? 0 })),
  sendSecretaryChat: (text: string, opts?: { workspaceId?: string; files?: string[]; attachmentIds?: string[]; clientMsgId?: string; mode?: 'fast' | 'plan' }) =>
    request<unknown>('/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        text,
        ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts?.files?.length ? { files: opts.files } : {}),
        ...(opts?.attachmentIds?.length ? { attachmentIds: opts.attachmentIds } : {}),
        ...(opts?.clientMsgId ? { clientMsgId: opts.clientMsgId } : {}),
        ...(opts?.mode ? { mode: opts.mode } : {}),
      }),
    }),
  steerSecretaryChat: (text: string, mode: 'steer' | 'followUp' = 'steer') => request<unknown>('/api/chat/steer', { method: 'POST', body: JSON.stringify({ text, mode }) }),
  abortSecretaryChat: () => request<{ ok: boolean }>('/api/chat/abort', { method: 'POST', body: '{}' }),
  resetSecretaryChat: () => request<{ ok: boolean }>('/api/chat/reset', { method: 'POST', body: '{}' }),
  listTasks: () => request<{ items?: TaskRecord[]; tasks?: TaskRecord[] }>('/api/tasks').then(r => r.items ?? r.tasks ?? []),
  getTask: (id: string) => request<TaskRecord>(`/api/tasks/${encodeURIComponent(id)}`),
  getTaskDiff: (id: string) => request<StructuredDiff>(`/api/tasks/${encodeURIComponent(id)}/diff`),
  getTaskTrace: (id: string) => request<{ taskId: string; sessionId?: string; events: TaskTraceEvent[] }>(`/api/tasks/${encodeURIComponent(id)}/trace`),
  distillTask: (id: string, force = true) => request<{ ok: boolean; task: TaskRecord }>(`/api/tasks/${encodeURIComponent(id)}/distill`, { method: 'POST', body: JSON.stringify({ force }) }),
  briefTask: (id: string) => request<{ ok: boolean; taskId: string }>(`/api/tasks/${encodeURIComponent(id)}/brief`, { method: 'POST', body: '{}' }),
  retryTask: (id: string, harness?: WorkerHarnessId) => request<TaskRecord>(`/api/tasks/${encodeURIComponent(id)}/retry`, { method: 'POST', body: JSON.stringify(harness ? { harness } : {}) }),
  cancelTask: (id: string) => request<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }),
  mergeTask: (id: string) => request<{ ok?: boolean; branch?: string; baseBranch?: string; mergedCommit?: string; task?: TaskRecord }>(`/api/tasks/${encodeURIComponent(id)}/merge`, { method: 'POST', body: '{}' }),
  cleanupTask: (id: string, discardUnmerged = false) => request<{ ok?: boolean; task?: TaskRecord }>(`/api/tasks/${encodeURIComponent(id)}/cleanup`, { method: 'POST', body: JSON.stringify({ discardUnmerged }) }),
  submitTaskComments: (id: string, comments: Array<{ path: string; line: number; side?: 'old' | 'new'; comment: string }>) =>
    request<TaskRecord>(`/api/tasks/${encodeURIComponent(id)}/comments`, { method: 'POST', body: JSON.stringify({ comments }) }),
  resolveTaskComment: (id: string, commentId: string, resolved: boolean) =>
    request<TaskRecord>(`/api/tasks/${encodeURIComponent(id)}/comments/${encodeURIComponent(commentId)}`, { method: 'PATCH', body: JSON.stringify({ resolved }) }),
  getTaskMergeCheck: (id: string) => request<MergePreflight>(`/api/tasks/${encodeURIComponent(id)}/merge-check`),
  rebaseTask: (id: string) => request<TaskRecord>(`/api/tasks/${encodeURIComponent(id)}/rebase-resolve`, { method: 'POST', body: '{}' }),
  revertTaskFile: (id: string, path: string) => request<unknown>(`/api/tasks/${encodeURIComponent(id)}/revert-file`, { method: 'POST', body: JSON.stringify({ path }) }),

  // WorkItem 冻结验收单（S1）与长期事项（v8.9）
  listWorkItems: () => request<{ items?: WorkItemRecord[] }>('/api/work-items').then(r => r.items ?? []),
  createWorkItem: (body: { title: string; kind?: 'code' | 'matter'; spaceKind?: 'workspace' | 'general'; doneMeans?: string; workspaceId?: string; ttlDays?: number; note?: string }) =>
    request<WorkItemRecord>('/api/work-items', { method: 'POST', body: JSON.stringify(body) }),
  closeWorkItem: (id: string, opts?: { cancel?: boolean; note?: string }) =>
    request<WorkItemRecord>(`/api/work-items/${encodeURIComponent(id)}/close`, { method: 'POST', body: JSON.stringify(opts ?? {}) }),
  updateWorkItemAcceptance: (id: string, body: { doneMeans?: string; items?: AcceptanceItem[]; commands?: string[]; protectedPaths?: string[]; maxReworkRounds?: number; rerunTaskId?: string }) =>
    request<{ workItem: WorkItemRecord; task?: TaskRecord }>(`/api/work-items/${encodeURIComponent(id)}/acceptance`, { method: 'PATCH', body: JSON.stringify(body) }),
  reverifyWorkItem: (id: string, taskId?: string) =>
    request<{ workItem: WorkItemRecord; task: TaskRecord }>(`/api/work-items/${encodeURIComponent(id)}/reverify`, { method: 'POST', body: JSON.stringify(taskId ? { taskId } : {}) }),
  listRulings: () => request<{ items?: RulingItem[]; rulings?: RulingItem[] }>('/api/rulings?status=pending').then(r => r.items ?? r.rulings ?? []),
  resolveRuling: (id: string, decision: 'approve' | 'reject', note?: string, falseBlock?: boolean, grantScope?: ApprovalGrantScope, selectedOptionId?: string) =>
    request<RulingItem>(`/api/rulings/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify({
        decision,
        ...(note ? { note } : {}),
        ...(falseBlock ? { falseBlock: true } : {}),
        ...(grantScope ? { grantScope } : {}),
        ...(selectedOptionId ? { selectedOptionId } : {}),
      }),
    }),
  listGrants: () => request<{ items?: ApprovalGrant[] }>('/api/grants').then(r => r.items ?? []),
  revokeGrant: (id: string) => request<{ ok: boolean; items: ApprovalGrant[] }>(`/api/grants/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  revokeAllGrants: (opts?: { resetApprovalMode?: boolean }) => request<{ ok: boolean; items: ApprovalGrant[]; clearedCount: number; clearedThreadCount?: number; clearedPersistentCount?: number; approvalMode?: AppSettings['approvalMode'] }>(`/api/grants${opts?.resetApprovalMode ? '?resetApprovalMode=1' : ''}`, { method: 'DELETE' }),
  listWatches: (includeClosed = false) => request<{ items?: WatchItem[] }>(`/api/watches${includeClosed ? '?includeClosed=1' : ''}`).then(r => r.items ?? []),
  createWatch: (body: { title: string; kind: WatchItem['kind']; urgency?: 'now' | 'digest'; workspaceId?: string; workItemId?: string; threadId?: string; targetUrl?: string; checkCommand?: string; onlyWhen?: string; dueAt?: string; ttlDays?: number; intervalMinutes?: number }) =>
    request<{ watch: WatchItem }>('/api/watches', { method: 'POST', body: JSON.stringify(body) }).then(r => r.watch),
  resolveWatch: (id: string, action: 'done' | 'cancel' | 'reactivate' | 'snooze', opts?: { snoozeMinutes?: number; feedback?: 'useful' | 'not_useful' }) =>
    request<{ watch: WatchItem }>(`/api/watches/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: JSON.stringify({ action, ...(opts ?? {}) }) }).then(r => r.watch),
  checkWatch: (id: string) => request<{ result: { outcome: string; detail?: string }; watch?: WatchItem }>(`/api/watches/${encodeURIComponent(id)}/check`, { method: 'POST', body: '{}' }),

  // Zero-Plaintext Connectors
  listConnectorPresets: () => request<{ presets: ConnectorPreset[] }>('/api/connectors/presets').then(r => r.presets ?? []),
  listConnectors: () => request<{ items: PublicConnectorView[] }>('/api/connectors').then(r => r.items ?? []),
  saveConnector: (id: string, body: UpsertConnectorPayload) =>
    request<{ connector: PublicConnectorView; items: PublicConnectorView[] }>(`/api/connectors/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteConnector: (id: string) =>
    request<{ ok: boolean; items: PublicConnectorView[] }>(`/api/connectors/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testConnector: (id: string) =>
    request<ConnectorTestResult>(`/api/connectors/${encodeURIComponent(id)}/test`, { method: 'POST', body: '{}' }),

  // Governance (严格对齐 modules/routes.ts & memory-routes.ts)
  listModules: () => request<{ items?: Array<{ id: string; name: string; kind: string; stage: string; description?: string }> }>('/api/modules').then(r => r.items ?? []),
  setModuleStage: (id: string, stage: string) => request<unknown>(`/api/modules/${encodeURIComponent(id)}/stage`, { method: 'POST', body: JSON.stringify({ stage }) }),
  listMemory: () => request<{ entries?: MemoryEntryView[] }>('/api/memory').then(r => r.entries ?? []),
  recallMemory: (query: string) => request<{ entries?: MemoryEntryView[] }>(`/api/memory/recall?q=${encodeURIComponent(query)}`).then(r => r.entries ?? []),
  triggerDream: () => request<{ ok: boolean; reason?: string }>('/api/memory/dream', { method: 'POST', body: JSON.stringify({ force: true }) }),
  getWebSearch: () => request<{ enabled: boolean; provider: string; hasApiKey: boolean; baseUrl?: string }>('/api/web-search'),
  saveWebSearch: (body: Record<string, unknown>) => request<unknown>('/api/web-search', { method: 'PUT', body: JSON.stringify(body) }),
  pickDirectory: () => request<PickDirectoryResponse>('/api/workspaces/pick', { method: 'POST', body: '{}' }),

  // Gateways (Magpie / Custom Relay), Profiles & Multi-step Workflows
  discoverGateway: (baseUrl?: string) =>
    request<{ discovery: GatewayDiscovery }>(`/api/gateways/discover${baseUrl ? `?baseUrl=${encodeURIComponent(baseUrl)}` : ''}`).then(r => r.discovery),
  syncGateway: (body: { baseUrl?: string; providerId?: string; name?: string; api?: string; apiKey?: string }) =>
    request<{ ok: boolean; discovery: GatewayDiscovery; provider?: ProviderSummary; providers?: ProviderSummary[]; error?: string }>('/api/gateways/sync', { method: 'POST', body: JSON.stringify(body) }),
  saveProfile: (id: string, profile: AgentProfile) =>
    request<{ id: string; profile: AgentProfile; profiles: Record<string, AgentProfile> }>(`/api/profiles/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(profile) }),
  deleteProfile: (id: string) =>
    request<{ ok: boolean; profiles: Record<string, AgentProfile> }>(`/api/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listWorkflows: () => request<{ recipes: WorkflowRecipe[] }>('/api/workflows').then(r => r.recipes ?? []),
  saveWorkflow: (id: string, recipe: Omit<WorkflowRecipe, 'builtin' | 'overridden'>) =>
    request<{ recipe: WorkflowRecipe }>(`/api/workflows/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(recipe) }).then(r => r.recipe),
  setWorkflowEnabled: (id: string, enabled: boolean) =>
    request<{ recipe: WorkflowRecipe }>(`/api/workflows/${encodeURIComponent(id)}/enabled`, { method: 'POST', body: JSON.stringify({ enabled }) }).then(r => r.recipe),
  deleteWorkflow: (id: string) =>
    request<{ deleted: boolean; restoredBuiltin: boolean }>(`/api/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  runWorkflow: (id: string, body: { input: string; workspaceId?: string }) =>
    request<{ run: WorkflowRunRecord }>(`/api/workflows/${encodeURIComponent(id)}/run`, { method: 'POST', body: JSON.stringify(body) }).then(r => r.run),
  precipitateWorkflow: (body: { workflowRunId?: string; threadId?: string; id?: string; name?: string; save?: boolean }) =>
    request<{ draft: WorkflowRecipe; recipe?: WorkflowRecipe }>('/api/workflows/precipitate', { method: 'POST', body: JSON.stringify(body) }),
  listWorkflowRuns: (limit = 40) => request<{ runs: WorkflowRunRecord[] }>(`/api/workflow-runs?limit=${limit}`).then(r => r.runs ?? []),
  cancelWorkflowRun: (id: string) => request<{ ok: boolean; run?: WorkflowRunRecord }>(`/api/workflow-runs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }),

  // L1 Read-Only Screen & Browser Snapshot
  resolveAssetUrl: (path: string) => resolveApiUrl(path),
  fetchAssetBlob: async (path: string): Promise<Blob> => {
    const res = await fleetFetch(resolveApiUrl(path), { headers: buildFleetHeaders() })
    if (!res.ok) throw new Error(`读取资源失败 (${res.status})`)
    return res.blob()
  },
  getScreenStatus: () => request<ScreenStatus>('/api/screen/status'),
  fetchScreenFrame: async (maxWidth = 1280): Promise<ScreenFrameResult> => {
    const sp = new URLSearchParams({ maxWidth: String(Math.round(maxWidth)) })
    const res = await fleetFetch(resolveApiUrl(`/api/screen/frame?${sp.toString()}`), {
      headers: buildFleetHeaders(),
      cache: 'no-store',
    })
    if (res.ok) {
      return {
        ok: true,
        blob: await res.blob(),
        capturedAt: res.headers.get('x-screen-captured-at') || new Date().toISOString(),
      }
    }
    const raw = await res.text()
    const data = raw ? (() => { try { return JSON.parse(raw) as Record<string, unknown> } catch { return {} } })() : {}
    const code = typeof data.code === 'string'
      ? data.code
      : (res.status === 403 ? 'permission_required' : res.status === 501 ? 'unsupported' : 'capture_failed')
    const message = typeof data.message === 'string'
      ? data.message
      : (typeof data.error === 'string' ? data.error : `抓拍失败 (${res.status})`)
    return { ok: false, status: res.status, code, message }
  },
}
