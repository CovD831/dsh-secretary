/** P1 Orca 对标 DTO 契约：右栏只读 GitHub Issues/PR & CI 面板 + 飞书/Telegram/Webhook 轻量推送通知。 */
export interface GitHubIssueItem {
  readonly number: number
  readonly title: string
  readonly state: string
  readonly htmlUrl: string
  readonly author: string
  readonly labels: readonly string[]
  readonly updatedAt: string
  readonly bodyPreview: string
}

export interface GitHubCheckItem {
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly detailsUrl?: string
}

export interface GitHubPrItem {
  readonly number: number
  readonly title: string
  readonly state: string
  readonly draft: boolean
  readonly headRef: string
  readonly baseRef: string
  readonly headSha: string
  readonly htmlUrl: string
  readonly author: string
  readonly updatedAt: string
  readonly checkStatus: 'success' | 'failure' | 'pending' | 'unknown'
  readonly checks: readonly GitHubCheckItem[]
}

export interface GitHubWorkspaceOverview {
  readonly ok: boolean
  readonly source: 'connector' | 'gh' | 'none'
  readonly repo?: string
  readonly issues: readonly GitHubIssueItem[]
  readonly prs: readonly GitHubPrItem[]
  readonly reason?: string
  readonly fetchedAt: string
}

export type NotificationChannelKind = 'feishu' | 'telegram' | 'generic'
export type NotificationEventKind = 'ruling_queued' | 'acceptance_halted' | 'thread_needs_boss' | 'watch_triggered'

export interface PublicNotificationChannel {
  readonly id: string
  readonly name: string
  readonly kind: NotificationChannelKind
  readonly enabled: boolean
  readonly allowPrivateHost: boolean
  readonly events: readonly NotificationEventKind[]
  readonly chatId?: string
  readonly urlConfigured: boolean
  readonly urlMasked?: string
  readonly secretConfigured: boolean
  readonly lastSentAt?: string
  readonly lastError?: string
}

export interface NotificationDeliveryLog {
  readonly id: string
  readonly channelId: string
  readonly channelName: string
  readonly event: NotificationEventKind | 'test'
  readonly title: string
  readonly ok: boolean
  readonly status?: number
  readonly error?: string
  readonly latencyMs: number
  readonly at: string
}

export interface UpsertNotificationPayload {
  readonly name?: string
  readonly kind: NotificationChannelKind
  readonly enabled?: boolean
  readonly allowPrivateHost?: boolean
  readonly events: readonly NotificationEventKind[]
  readonly webhookUrl?: string
  readonly secret?: string
  readonly clearSecret?: boolean
  readonly chatId?: string
}
