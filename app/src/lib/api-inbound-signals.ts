/** 本机回环专用：群聊情报与入站信号 REST 客户端（签发/轮换令牌附人工确认头）。 */
import { buildFleetHeaders, fleetFetch, resolveApiUrl } from './fleet-store'

export interface InboundSignalConfigView {
  readonly allowRemote: boolean
}

export interface PublicInboundChannelView {
  readonly id: string
  readonly name: string
  readonly sourceKind: 'im-gateway' | 'generic'
  readonly tokenMask: string
  readonly enabled: boolean
  readonly workItemId?: string
  readonly dailyLimit: number
  readonly callsToday: number
  readonly receivedCount: number
  readonly lastReceivedAt?: string
  readonly lastTestAt?: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface InboundMatterRef {
  readonly id: string
  readonly title: string
  readonly status: string
}

export interface InboundSignalsOverview {
  readonly config: InboundSignalConfigView
  readonly channels: readonly PublicInboundChannelView[]
  readonly loopbackBase: string
  readonly lanOrigins: readonly string[]
  readonly matters: readonly InboundMatterRef[]
  readonly imGatewayMcp: {
    readonly configured: boolean
    readonly enabled: boolean
    readonly url: string
  }
}

export interface IssuedInboundChannelResponse {
  readonly channel: PublicInboundChannelView
  readonly plaintextToken: string
  readonly webhookPath: string
}

export interface ImGatewayProbeResult {
  readonly ok: boolean
  readonly status?: number
  readonly latencyMs: number
  readonly error?: string
}

const HUMAN_REVEAL_HEADERS = { 'X-DSH-Human-Reveal': '1' }

export async function opsRequestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = buildFleetHeaders(init?.headers as Record<string, string> | undefined)
  if (init?.body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
  const res = await fleetFetch(resolveApiUrl(path), { ...init, headers })
  const raw = await res.text()
  const data = raw ? (() => { try { return JSON.parse(raw) } catch { return { error: raw } } })() : {}
  if (!res.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : `请求失败 (${res.status})`)
  }
  return data as T
}

export const inboundSignalsApi = {
  getOverview: () => opsRequestJson<InboundSignalsOverview>('/api/inbound-signals/overview'),
  updateConfig: (patch: InboundSignalConfigView) =>
    opsRequestJson<{ config: InboundSignalConfigView }>('/api/inbound-signals/config', {
      method: 'PATCH', body: JSON.stringify(patch),
    }),
  issueChannel: (body: { name: string; workItemId?: string; dailyLimit?: number }) =>
    opsRequestJson<IssuedInboundChannelResponse>('/api/inbound-signals/channels', {
      method: 'POST', headers: HUMAN_REVEAL_HEADERS, body: JSON.stringify(body),
    }),
  rotateChannel: (id: string) =>
    opsRequestJson<IssuedInboundChannelResponse>(`/api/inbound-signals/channels/${encodeURIComponent(id)}/rotate`, {
      method: 'POST', headers: HUMAN_REVEAL_HEADERS,
    }),
  updateChannel: (id: string, patch: { name?: string; enabled?: boolean; workItemId?: string | null; dailyLimit?: number }) =>
    opsRequestJson<{ channel: PublicInboundChannelView }>(`/api/inbound-signals/channels/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify(patch),
    }),
  deleteChannel: (id: string) =>
    opsRequestJson<{ ok: boolean }>(`/api/inbound-signals/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  setupImGatewayMcp: (body: { url?: string; bearerToken?: string; enabled?: boolean }) =>
    opsRequestJson<{ ok: boolean; server: Record<string, unknown> }>('/api/inbound-signals/im-gateway/setup-mcp', {
      method: 'POST', body: JSON.stringify(body),
    }),
  probeImGateway: (body: { url?: string; bearerToken?: string }) =>
    opsRequestJson<ImGatewayProbeResult>('/api/inbound-signals/im-gateway/probe', {
      method: 'POST', body: JSON.stringify(body),
    }),
}

export type ImMonitorPlatform = 'wechat' | 'qq' | 'telegram' | 'custom'
export type ImDeliveryMode = 'inbox' | 'inbox_notify' | 'feed'
export type ImChatTier = 'watch' | 'digest_only' | 'ignore' | 'default'

export interface ImMonitorConfigView {
  readonly enabled: boolean
  readonly workItemId?: string
  readonly deliveryMode: ImDeliveryMode
  readonly minPushPriority: 'P0' | 'P1'
  readonly mergeWindowSeconds: number
  readonly notifyCooldownSeconds: number
  readonly digestIntervalMinutes: number
  readonly aiEnabled: boolean
  readonly usernoted: {
    readonly enabled: boolean
    readonly dbPath: string
    readonly platforms: readonly ImMonitorPlatform[]
    readonly groupsOnly: boolean
    readonly pollIntervalMs: number
  }
  readonly onebot: {
    readonly enabled: boolean
    readonly wsUrl: string
    readonly groupsOnly: boolean
  }
  readonly rules: {
    readonly whitelistChats: readonly string[]
    readonly blacklistChats: readonly string[]
    readonly vipSenders: readonly string[]
    readonly selfAliases?: readonly string[]
    readonly chatTiers?: Readonly<Record<string, Exclude<ImChatTier, 'default'>>>
    readonly keywordRules: ReadonlyArray<{
      readonly name: string
      readonly patterns: readonly string[]
      readonly priority: 'P0' | 'P1' | 'P2'
      readonly regex?: boolean
    }>
    readonly noiseExact?: readonly string[]
    readonly burstEnabled?: boolean
    readonly burstWindowSeconds: number
    readonly burstThreshold: number
    readonly burstCooldownSeconds: number
  }
  readonly onebotTokenConfigured: boolean
  readonly onebotTokenMasked?: string
}

export interface ImMonitorConfigPatch {
  readonly enabled?: boolean
  readonly workItemId?: string | null
  readonly deliveryMode?: ImDeliveryMode
  readonly minPushPriority?: 'P0' | 'P1'
  readonly mergeWindowSeconds?: number
  readonly notifyCooldownSeconds?: number
  readonly digestIntervalMinutes?: number
  readonly aiEnabled?: boolean
  readonly usernoted?: Partial<ImMonitorConfigView['usernoted']>
  readonly onebot?: Partial<ImMonitorConfigView['onebot']> & { readonly accessToken?: string; readonly clearAccessToken?: boolean }
  readonly rules?: Partial<ImMonitorConfigView['rules']>
}

export interface ImMonitorStatsView {
  readonly messages_total: number
  readonly messages_24h: number
  readonly undigested_signal_messages: number
  readonly signals_total: number
  readonly unread_signals?: number
  readonly digests_total: number
  readonly by_platform: Record<string, number>
}

export interface ImInboxSignalView {
  readonly signal_id: string
  readonly priority: 'P0' | 'P1' | 'P2'
  readonly platform: string
  readonly chat_id: string
  readonly chat_name: string
  readonly sender: string
  readonly title: string
  readonly summary: string
  readonly action_needed: boolean
  readonly suggested_action: string
  readonly matched_rules: readonly string[]
  readonly raw_excerpt: string
  readonly created_at: number
  readonly updated_at?: number
  readonly read_at?: number | null
  readonly message_count?: number
  readonly truncated?: boolean
  readonly media_types?: readonly string[]
  readonly has_ddl?: boolean
  readonly is_mention?: boolean
}

export interface ImInboxDigestView {
  readonly digest_id: string
  readonly headline: string
  readonly message_count: number
  readonly chat_count: number
  readonly markdown: string
  readonly created_at: number
}

export interface ImInboxOverview {
  readonly unreadCount: number
  readonly signals: readonly ImInboxSignalView[]
  readonly latestDigest: ImInboxDigestView | null
  readonly deliveryMode: ImDeliveryMode
}

export interface ImActiveChatView {
  readonly platform: string
  readonly chat_id: string
  readonly chat_key: string
  readonly chat_name: string
  readonly total_messages: number
  readonly signal_messages: number
  readonly last_timestamp: number
  readonly tier: ImChatTier
}

export interface ImMonitorStatusView {
  readonly enabled: boolean
  readonly running: boolean
  readonly sources: ReadonlyArray<Record<string, unknown>>
  readonly stats: ImMonitorStatsView
}

export interface UsernotedProbeResultView {
  readonly ok: boolean
  readonly dbPath: string
  readonly dbExists: boolean
  readonly needsFda: boolean
  readonly maxRecId?: number
  readonly totalRecords?: number
  readonly matchedImApps?: ReadonlyArray<{ readonly identifier: string; readonly count: number }>
  readonly error?: string
}

export interface MacDesktopHostStatusView {
  readonly supported: boolean
  readonly installed: boolean
  readonly appName: string
  readonly appPath: string
  readonly bundleId: string
  readonly pid: number
}

export type ImMonitorSystemAction = 'open_fda' | 'install_app' | 'reveal_app' | 'restart_service'

function toQuery(params?: Record<string, string | number | boolean | undefined>): string {
  if (!params) return ''
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') sp.set(k, String(v))
  }
  const qs = sp.toString()
  return qs ? `?${qs}` : ''
}

export async function waitForBackendRestart(timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  await new Promise(r => window.setTimeout(r, 700))
  while (Date.now() < deadline) {
    try {
      const res = await fleetFetch(resolveApiUrl('/api/health'), { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json().catch(() => null) as { ok?: unknown } | null
        if (data?.ok === true) return true
      }
    } catch { /* server shutting down */ }
    await new Promise(r => window.setTimeout(r, 450))
  }
  return false
}

export const imMonitorApi = {
  getStatus: () => opsRequestJson<{
    config: ImMonitorConfigView
    status: ImMonitorStatusView
    probe?: UsernotedProbeResultView
    macHost?: MacDesktopHostStatusView
  }>('/api/im-monitor/status'),
  saveConfig: (patch: ImMonitorConfigPatch) =>
    opsRequestJson<{ config: ImMonitorConfigView; status: ImMonitorStatusView }>('/api/im-monitor/config', {
      method: 'PUT', body: JSON.stringify(patch),
    }),
  probeUsernoted: (dbPath?: string) =>
    opsRequestJson<UsernotedProbeResultView>('/api/im-monitor/probe-usernoted', {
      method: 'POST', body: JSON.stringify(dbPath ? { dbPath } : {}),
    }),
  runSystemAction: (action: ImMonitorSystemAction) =>
    opsRequestJson<{ ok: boolean; restarting?: boolean; guideLaunched?: boolean; targetPath?: string; macHost?: MacDesktopHostStatusView }>(
      '/api/im-monitor/system-action',
      { method: 'POST', headers: HUMAN_REVEAL_HEADERS, body: JSON.stringify({ action }) },
    ),
  digestNow: () =>
    opsRequestJson<{ status: string; digest: Record<string, unknown> | null }>('/api/im-monitor/digest-now', {
      method: 'POST', body: '{}',
    }),
  simulate: (body: { platform?: ImMonitorPlatform; chatName: string; sender?: string; text: string }) =>
    opsRequestJson<{ ok: boolean; signal: Record<string, unknown> | null; status: ImMonitorStatusView }>('/api/im-monitor/simulate', {
      method: 'POST', body: JSON.stringify(body),
    }),
  searchMessages: (params?: { query?: string; platform?: string; chatName?: string; sinceHours?: number; includeNoise?: boolean; limit?: number }) =>
    opsRequestJson<{ items: ReadonlyArray<Record<string, unknown>> }>(`/api/im-monitor/messages${toQuery(params)}`),
  listChats: (params?: { sinceHours?: number; limit?: number }) =>
    opsRequestJson<{ items: readonly ImActiveChatView[] }>(`/api/im-monitor/chats${toQuery(params)}`),
  setChatTier: (chatKey: string, tier: ImChatTier) =>
    opsRequestJson<{ ok: boolean; config: ImMonitorConfigView; items: readonly ImActiveChatView[] }>('/api/im-monitor/chat-tier', {
      method: 'PUT', body: JSON.stringify({ chatKey, tier }),
    }),
  getInbox: () => opsRequestJson<ImInboxOverview>('/api/im-monitor/inbox'),
  ackInbox: (body: { signalId?: string; digestId?: string; all?: boolean }) =>
    opsRequestJson<{ ok: boolean; updated: number; unreadCount: number }>('/api/im-monitor/signals/ack', {
      method: 'POST', body: JSON.stringify(body),
    }),
}
