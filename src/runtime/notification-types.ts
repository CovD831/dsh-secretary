export type NotificationChannelKind = 'feishu' | 'telegram' | 'generic'
export type NotificationEventKind = 'ruling_queued' | 'acceptance_halted' | 'thread_needs_boss' | 'watch_triggered' | 'inbound_signal'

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
