/** P1 强类型 REST 客户端：工作区 GitHub、通知渠道、原生蜂群、移动端配对与 WAN/Relay Fleet 接口。 */
import { buildFleetHeaders, resolveApiUrl } from './fleet-store'
import type {
  CreateSwarmInput, CreateSwarmMemberInput, FleetDeviceEntry, GitHubCheckItem, GitHubWorkspaceOverview,
  MobileAuthCheckView, MobilePairClaimResult, MobileStatusView,
  NotificationDeliveryLog, PublicNotificationChannel, RelayNodeSummaryView, SwarmMemberView, SwarmPostView,
  SwarmSummaryView, ThreadRecord, UpsertNotificationPayload,
} from '../types'

const enc = encodeURIComponent

async function rawFetch<T>(url: string, init?: RequestInit, headersOverride?: Record<string, string>): Promise<T> {
  const headers: Record<string, string> = headersOverride ?? buildFleetHeaders(init?.headers as Record<string, string> | undefined)
  if (init?.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
  const res = await fetch(url, { ...init, headers })
  const raw = await res.text()
  const data = raw ? (() => { try { return JSON.parse(raw) } catch { return { error: raw } } })() : {}
  if (!res.ok) {
    const err = new Error(typeof data?.error === 'string' ? data.error : `请求失败 (${res.status})`)
    throw Object.assign(err, { status: res.status })
  }
  return data as T
}

function req<T>(path: string, init?: RequestInit): Promise<T> {
  return rawFetch<T>(resolveApiUrl(path), init)
}

function jsonReq<T>(method: string, path: string, body?: unknown): Promise<T> {
  return req<T>(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
}

export const swarmApi = {
  listSwarms: () => jsonReq<{ swarms: SwarmSummaryView[] }>('GET', '/api/swarms'),
  getSwarm: (id: string, sinceSeq = 0) => jsonReq<{ swarm: SwarmSummaryView; posts: SwarmPostView[] }>('GET', `/api/swarms/${enc(id)}?sinceSeq=${sinceSeq}&limit=120`),
  createSwarm: (body: CreateSwarmInput) => jsonReq<{ swarm: SwarmSummaryView; posts: SwarmPostView[] }>('POST', '/api/swarms', body),
  addSwarmMember: (id: string, body: CreateSwarmMemberInput) => jsonReq<{ swarm: SwarmSummaryView; member: SwarmMemberView }>('POST', `/api/swarms/${enc(id)}/members`, body),
  killSwarmMember: (id: string, name: string, cleanupWorktree = true) => jsonReq<{ ok: boolean; swarm: SwarmSummaryView }>('DELETE', `/api/swarms/${enc(id)}/members/${enc(name)}?cleanupWorktree=${cleanupWorktree ? '1' : '0'}`),
  postSwarmMessage: (id: string, text: string) => jsonReq<{ post: SwarmPostView; swarm: SwarmSummaryView }>('POST', `/api/swarms/${enc(id)}/posts`, { text }),
  updateSwarmStatus: (id: string, body: { action: 'pause' | 'resume' | 'complete'; summary?: string; cleanupWorktrees?: boolean }) => jsonReq<{ swarm: SwarmSummaryView }>('POST', `/api/swarms/${enc(id)}/status`, body),
}

export const mobileApi = {
  checkMobileAuth: () => jsonReq<MobileAuthCheckView>('GET', '/api/mobile/auth-check'),
  claimMobilePair: (body: { token?: string; pin?: string; deviceName?: string }) => jsonReq<MobilePairClaimResult>('POST', '/api/mobile/pair/claim', body),
  logoutMobile: () => jsonReq<{ ok: boolean }>('POST', '/api/mobile/logout', {}),
  getMobileStatus: () => jsonReq<MobileStatusView>('GET', '/api/mobile/status'),
  toggleMobileAccess: (enabled: boolean) => jsonReq<MobileStatusView>('POST', '/api/mobile/toggle', { enabled }),
  startMobilePairing: (targetOrigin?: string) => jsonReq<MobileStatusView>('POST', '/api/mobile/pair/start', targetOrigin ? { targetOrigin } : {}),
  revokeMobileDevice: (id: string) => jsonReq<MobileStatusView>('DELETE', `/api/mobile/devices/${enc(id)}`),
  configureMobileTunnel: (body: { mode: 'off' | 'quick' | 'named'; token?: string; clearToken?: boolean; publicOrigin?: string; autoPair?: boolean }) =>
    jsonReq<MobileStatusView>('POST', '/api/mobile/tunnel', body),
  configureMobileRelay: (body: { enabled: boolean; relayUrl?: string; relayKey?: string; clearRelayKey?: boolean; nodeName?: string; autoPair?: boolean }) =>
    jsonReq<MobileStatusView>('POST', '/api/mobile/relay', body),
  renameMobileNode: (nodeName: string) => jsonReq<MobileStatusView>('PATCH', '/api/mobile/node', { nodeName }),
  getRelayInfo: async (origin = ''): Promise<{ isRelayHub: boolean; onlineNodes?: number }> => {
    const clean = origin.trim().replace(/\/+$/, '')
    const data = await rawFetch<Record<string, unknown>>(`${clean}/api/relay/info`, { method: 'GET' }, {})
    return {
      isRelayHub: Boolean(data.isRelayHub ?? data.relayHub ?? data.ok),
      onlineNodes: typeof data.onlineNodes === 'number' ? data.onlineNodes : (typeof data.nodes === 'number' ? data.nodes : undefined),
    }
  },
  listRelayNodes: async (origin = ''): Promise<RelayNodeSummaryView[]> => {
    const clean = origin.trim().replace(/\/+$/, '')
    const data = await rawFetch<{ nodes?: RelayNodeSummaryView[]; items?: RelayNodeSummaryView[] } | RelayNodeSummaryView[]>(
      `${clean}/api/relay/nodes`,
      { method: 'GET' },
      {},
    )
    return Array.isArray(data) ? data : (data.nodes ?? data.items ?? [])
  },
  claimRemotePairAt: (baseUrl: string, body: { token?: string; pin?: string; deviceName?: string }) =>
    rawFetch<MobilePairClaimResult>(
      resolveApiUrl('/api/mobile/pair/claim', baseUrl),
      { method: 'POST', body: JSON.stringify(body) },
      { 'content-type': 'application/json' },
    ),
  probeFleetEntry: async (entry: FleetDeviceEntry): Promise<{
    readonly online: boolean
    readonly authenticated: boolean
    readonly nodeName?: string
    readonly pendingRulings: number
    readonly activeThreads: number
  }> => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 4000)
    const headers = buildFleetHeaders(undefined, entry.sessionToken ?? '')
    try {
      const [auth, rulings, threads] = await Promise.all([
        rawFetch<MobileAuthCheckView>(resolveApiUrl('/api/mobile/auth-check', entry.baseUrl), { signal: ctrl.signal }, headers).catch(err => err as { status?: number }),
        rawFetch<{ items?: unknown[]; rulings?: unknown[] }>(resolveApiUrl('/api/rulings?status=pending', entry.baseUrl), { signal: ctrl.signal }, headers).catch(() => null),
        rawFetch<{ threads?: unknown[] }>(resolveApiUrl('/api/threads', entry.baseUrl), { signal: ctrl.signal }, headers).catch(() => null),
      ])
      if (!auth || !('ok' in auth) || !auth.ok) {
        const status = (auth as { status?: number })?.status
        return { online: status === 401 || status === 403, authenticated: false, pendingRulings: 0, activeThreads: 0 }
      }
      const pendingRulings = rulings ? (rulings.items ?? rulings.rulings ?? []).length : 0
      const activeThreads = threads ? (threads.threads ?? []).length : 0
      return {
        online: true,
        authenticated: Boolean(auth.authenticated),
        nodeName: auth.node?.nodeName,
        pendingRulings,
        activeThreads,
      }
    } finally {
      clearTimeout(timer)
    }
  },
}

export const p1Api = {
  getGitHubOverview: (workspaceId: string, refresh = false) =>
    req<GitHubWorkspaceOverview>(`/api/workspaces/${enc(workspaceId)}/github${refresh ? '?refresh=1' : ''}`),
  spawnThreadFromIssue: (workspaceId: string, body: { issueNumber: number; title: string; body?: string; htmlUrl?: string; autoSend?: boolean }) =>
    req<{ thread: ThreadRecord; prompt: string }>(`/api/workspaces/${enc(workspaceId)}/github/spawn`, { method: 'POST', body: JSON.stringify(body) }),
  feedCiFailureToThread: (threadId: string, body: { prNumber: number; prTitle: string; htmlUrl?: string; failedChecks: readonly GitHubCheckItem[]; autoSend?: boolean }) =>
    req<{ ok: boolean; prompt: string; sent: boolean }>(`/api/threads/${enc(threadId)}/github/feed-ci`, { method: 'POST', body: JSON.stringify(body) }),
  listNotifications: () => req<{ items: PublicNotificationChannel[]; logs: NotificationDeliveryLog[] }>('/api/notifications'),
  saveNotification: (id: string, body: UpsertNotificationPayload) =>
    req<{ channel: PublicNotificationChannel; items: PublicNotificationChannel[] }>(`/api/notifications/${enc(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteNotification: (id: string) => req<{ ok: boolean; items: PublicNotificationChannel[] }>(`/api/notifications/${enc(id)}`, { method: 'DELETE' }),
  testNotification: (id: string) => req<{ ok: boolean; status?: number; latencyMs: number; error?: string }>(`/api/notifications/${enc(id)}/test`, { method: 'POST', body: '{}' }),
  ...swarmApi,
  ...mobileApi,
}
