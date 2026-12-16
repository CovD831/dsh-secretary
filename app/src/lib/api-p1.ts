/** P1 强类型 REST 客户端：工作区 GitHub Issues/PR & CI 面板与飞书/Telegram/Webhook 通知渠道。 */
import type {
  CreateSwarmInput, CreateSwarmMemberInput, GitHubCheckItem, GitHubWorkspaceOverview,
  MobileAuthCheckView, MobileDeviceView, MobileStatusView,
  NotificationDeliveryLog, PublicNotificationChannel, SwarmMemberView, SwarmPostView,
  SwarmSummaryView, ThreadRecord, UpsertNotificationPayload,
} from '../types'

const enc = encodeURIComponent

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) }
  if (init?.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
  const res = await fetch(path, { ...init, headers })
  const raw = await res.text()
  const data = raw ? (() => { try { return JSON.parse(raw) } catch { return { error: raw } } })() : {}
  if (!res.ok) {
    const err = new Error(typeof data?.error === 'string' ? data.error : `请求失败 (${res.status})`)
    throw Object.assign(err, { status: res.status })
  }
  return data as T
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
  claimMobilePair: (body: { token?: string; pin?: string; deviceName?: string }) => jsonReq<{ ok: boolean; device: MobileDeviceView }>('POST', '/api/mobile/pair/claim', body),
  logoutMobile: () => jsonReq<{ ok: boolean }>('POST', '/api/mobile/logout', {}),
  getMobileStatus: () => jsonReq<MobileStatusView>('GET', '/api/mobile/status'),
  toggleMobileAccess: (enabled: boolean) => jsonReq<MobileStatusView>('POST', '/api/mobile/toggle', { enabled }),
  startMobilePairing: (targetOrigin?: string) => jsonReq<MobileStatusView>('POST', '/api/mobile/pair/start', targetOrigin ? { targetOrigin } : {}),
  revokeMobileDevice: (id: string) => jsonReq<MobileStatusView>('DELETE', `/api/mobile/devices/${enc(id)}`),
}

export const p1Api = {
  getGitHubOverview: (workspaceId: string, refresh = false) =>
    req<GitHubWorkspaceOverview>(`/api/workspaces/${encodeURIComponent(workspaceId)}/github${refresh ? '?refresh=1' : ''}`),
  spawnThreadFromIssue: (workspaceId: string, body: { issueNumber: number; title: string; body?: string; htmlUrl?: string; autoSend?: boolean }) =>
    req<{ thread: ThreadRecord; prompt: string }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/github/spawn`, { method: 'POST', body: JSON.stringify(body) }),
  feedCiFailureToThread: (threadId: string, body: { prNumber: number; prTitle: string; htmlUrl?: string; failedChecks: readonly GitHubCheckItem[]; autoSend?: boolean }) =>
    req<{ ok: boolean; prompt: string; sent: boolean }>(`/api/threads/${encodeURIComponent(threadId)}/github/feed-ci`, { method: 'POST', body: JSON.stringify(body) }),

  listNotifications: () =>
    req<{ items: PublicNotificationChannel[]; logs: NotificationDeliveryLog[] }>('/api/notifications'),
  saveNotification: (id: string, body: UpsertNotificationPayload) =>
    req<{ channel: PublicNotificationChannel; items: PublicNotificationChannel[] }>(`/api/notifications/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteNotification: (id: string) =>
    req<{ ok: boolean; items: PublicNotificationChannel[] }>(`/api/notifications/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testNotification: (id: string) =>
    req<{ ok: boolean; status?: number; latencyMs: number; error?: string }>(`/api/notifications/${encodeURIComponent(id)}/test`, { method: 'POST', body: '{}' }),
  ...swarmApi,
  ...mobileApi,
}
