/** P1 强类型 REST 客户端：工作区 GitHub Issues/PR & CI 面板与飞书/Telegram/Webhook 通知渠道。 */
import type {
  GitHubCheckItem, GitHubWorkspaceOverview, NotificationDeliveryLog,
  PublicNotificationChannel, ThreadRecord, UpsertNotificationPayload,
} from '../types'

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) }
  if (init?.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
  const res = await fetch(path, { ...init, headers })
  const raw = await res.text()
  const data = raw ? (() => { try { return JSON.parse(raw) } catch { return { error: raw } } })() : {}
  if (!res.ok) throw new Error(typeof data?.error === 'string' ? data.error : `请求失败 (${res.status})`)
  return data as T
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
}
