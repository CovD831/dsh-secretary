/** 轻量出站通知引擎：零明文凭据复用、SSRF/重定向硬防线、飞书签名卡片/Telegram/Webhook 推送与 Bus 去重订阅。 */
import { createHmac, randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type {
  NotificationChannelKind, NotificationDeliveryLog, NotificationEventKind,
  PublicNotificationChannel, UpsertNotificationPayload,
} from './notification-types.ts'
import type { StateStore } from '../storage/state-store.ts'
import { isSilentNoReply } from './briefing-prompts.ts'
import { ConnectorVault, scrubSecretsFromText } from './connectors/vault.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { outboundHttpRequest, type LookupEntry } from './outbound-http.ts'
import { isBlockedIp, type LookupFn } from './web-ssrf.ts'

export type {
  NotificationChannelKind, NotificationDeliveryLog, NotificationEventKind,
  PublicNotificationChannel, UpsertNotificationPayload,
} from './notification-types.ts'

interface StoredNotificationChannel {
  readonly id: string; readonly name: string; readonly kind: NotificationChannelKind
  readonly enabled: boolean; readonly allowPrivateHost: boolean
  readonly events: readonly NotificationEventKind[]; readonly chatId?: string
  readonly lastSentAt?: string; readonly lastError?: string
}

export interface NotificationDispatchPayload {
  readonly event: NotificationEventKind; readonly severity: 'warn' | 'error' | 'info'
  readonly title: string; readonly summary: string; readonly workspaceId?: string; readonly dedupKey?: string
}

export interface NotificationDispatcherDeps {
  readonly store: StateStore; readonly vault: ConnectorVault
  readonly fetchImpl?: typeof fetch; readonly lookupFn?: LookupFn; readonly now?: () => Date
}

const KV_NOTIFICATIONS = 'v4-notifications'
const KV_NOTIFICATION_DEDUP = 'v4-notifications-dedup'
const ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
const VALID_KINDS = new Set<NotificationChannelKind>(['feishu', 'telegram', 'generic'])
const VALID_EVENTS = new Set<NotificationEventKind>(['ruling_queued', 'acceptance_halted', 'thread_needs_boss', 'watch_triggered', 'inbound_signal'])
const HALTED_REASONS = new Set(['2-strike', 'budget_exhausted', 'tampered', 'unmeasured'])
const MAX_LOGS = 30, MAX_DEDUP = 512, TIMEOUT_MS = 5000
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const vaultUrlKey = (id: string) => `notif:${id}:url`
const vaultSecretKey = (id: string) => `notif:${id}:secret`

export function maskWebhookUrl(raw?: string): string | undefined {
  const s = raw?.trim() ?? ''
  if (!s) return undefined
  try {
    const u = new URL(s)
    const segs = u.pathname.split('/').filter(Boolean)
    if (!segs.length) return `${u.origin}/****`
    const masked = segs.map((seg, i) => {
      if (/^bot\d+:.+/i.test(seg)) return `bot****${seg.slice(-4)}`
      if (i === segs.length - 1) return seg.length > 4 ? `****${seg.slice(-4)}` : '****'
      return seg
    })
    return `${u.origin}/${masked.join('/')}`
  } catch { return '****' }
}

function validateWebhookUrlSyntax(raw: string): string {
  let u: URL
  try { u = new URL(raw.trim()) } catch { throw httpErr(400, 'Webhook URL 格式非法') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw httpErr(400, 'Webhook URL 仅支持 http/https')
  if (u.username || u.password) throw httpErr(400, 'Webhook URL 严禁内嵌账号密码')
  return u.toString()
}

async function assertSafeWebhookUrl(
  rawUrl: string,
  allowPrivateHost: boolean,
  lookupFn: LookupFn,
): Promise<{ readonly url: URL; readonly addrs?: readonly LookupEntry[] }> {
  const u = new URL(validateWebhookUrlSyntax(rawUrl))
  if (allowPrivateHost) return { url: u }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw httpErr(403, `已拦截私网/本机主机 ${host}`)
  }
  const ipKind = isIP(host)
  if (ipKind !== 0) {
    if (isBlockedIp(host)) throw httpErr(403, `已拦截私网 IP ${host}`)
    return { url: u, addrs: [{ address: host, family: ipKind }] }
  }
  if (!host.includes('.')) throw httpErr(403, `已拦截非公网域名 ${host}`)
  const addrs = await lookupFn(host)
  if (!addrs.length) throw httpErr(403, `DNS 未解析到可用地址: ${host}`)
  for (const a of addrs) {
    if (isBlockedIp(a.address)) throw httpErr(403, `域名 ${host} 解析到受限私网 IP ${a.address}`)
  }
  return { url: u, addrs }
}

function buildPayload(
  ch: StoredNotificationChannel, secret: string | undefined, msg: NotificationDispatchPayload, now: Date,
): Record<string, unknown> {
  if (ch.kind === 'feishu') {
    const template = msg.severity === 'error' ? 'red' : msg.severity === 'warn' ? 'orange' : 'blue'
    const content = msg.workspaceId ? `**工作区**: \`${msg.workspaceId}\`\n${msg.summary}` : msg.summary
    const body: Record<string, unknown> = {
      msg_type: 'interactive',
      card: { header: { template, title: { tag: 'plain_text', content: msg.title } }, elements: [{ tag: 'markdown', content }] },
    }
    if (secret) {
      const timestamp = String(Math.floor(now.getTime() / 1000))
      body.timestamp = timestamp
      body.sign = createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64')
    }
    return body
  }
  if (ch.kind === 'telegram') {
    return { chat_id: ch.chatId ?? '', text: `${msg.title}\n${msg.summary}${msg.workspaceId ? `\n[${msg.workspaceId}]` : ''}` }
  }
  return {
    event: msg.event, severity: msg.severity, title: msg.title, summary: msg.summary,
    ...(msg.workspaceId ? { workspaceId: msg.workspaceId } : {}), at: now.toISOString(), source: 'dsh-secretary',
  }
}

export class NotificationDispatcher {
  private readonly customFetch?: typeof fetch
  private readonly lookupFn: LookupFn
  private readonly now: () => Date
  private readonly logs: NotificationDeliveryLog[] = []
  private readonly dedupKeys: Set<string>

  constructor(private readonly deps: NotificationDispatcherDeps) {
    this.customFetch = deps.fetchImpl
    this.lookupFn = deps.lookupFn ?? (h => dnsLookup(h, { all: true }))
    this.now = deps.now ?? (() => new Date())
    this.dedupKeys = new Set((deps.store.getRaw<string[]>(KV_NOTIFICATION_DEDUP) ?? []).slice(-MAX_DEDUP))
  }

  private load(): StoredNotificationChannel[] { return this.deps.store.getRaw<StoredNotificationChannel[]>(KV_NOTIFICATIONS) ?? [] }
  private save(list: readonly StoredNotificationChannel[]): void { this.deps.store.setRaw(KV_NOTIFICATIONS, [...list]) }

  private toPublic(c: StoredNotificationChannel): PublicNotificationChannel {
    const rawUrl = this.deps.vault.get(vaultUrlKey(c.id))
    const urlMasked = maskWebhookUrl(rawUrl)
    return {
      id: c.id, name: c.name, kind: c.kind, enabled: c.enabled, allowPrivateHost: c.allowPrivateHost, events: c.events,
      ...(c.chatId ? { chatId: c.chatId } : {}), urlConfigured: Boolean(rawUrl), ...(urlMasked ? { urlMasked } : {}),
      secretConfigured: this.deps.vault.has(vaultSecretKey(c.id)),
      ...(c.lastSentAt ? { lastSentAt: c.lastSentAt } : {}), ...(c.lastError ? { lastError: c.lastError } : {}),
    }
  }

  list(): PublicNotificationChannel[] { return this.load().map(c => this.toPublic(c)) }
  listLogs(): NotificationDeliveryLog[] { return [...this.logs] }

  upsert(id: string, input: UpsertNotificationPayload): PublicNotificationChannel {
    if (!ID_RE.test(id)) throw httpErr(400, '渠道 id 仅允许小写字母开头、2-32 位字母数字/-/_')
    if (!VALID_KINDS.has(input.kind)) throw httpErr(400, 'kind 仅支持 feishu / telegram / generic')
    if (!Array.isArray(input.events)) throw httpErr(400, 'events 必须为数组')
    const events = [...new Set(input.events)].filter(e => VALID_EVENTS.has(e))
    if (input.webhookUrl !== undefined && input.webhookUrl.trim()) this.deps.vault.set(vaultUrlKey(id), validateWebhookUrlSyntax(input.webhookUrl))
    if (input.clearSecret === true) this.deps.vault.delete(vaultSecretKey(id))
    else if (typeof input.secret === 'string' && input.secret.trim()) this.deps.vault.set(vaultSecretKey(id), input.secret.trim())
    const list = this.load()
    const idx = list.findIndex(c => c.id === id)
    const prev = idx >= 0 ? list[idx] : undefined
    const next: StoredNotificationChannel = {
      id, name: input.name?.trim() || prev?.name || id, kind: input.kind,
      enabled: input.enabled ?? prev?.enabled ?? true, allowPrivateHost: input.allowPrivateHost ?? prev?.allowPrivateHost ?? false, events,
      ...(input.chatId !== undefined ? (input.chatId.trim() ? { chatId: input.chatId.trim() } : {}) : prev?.chatId ? { chatId: prev.chatId } : {}),
      ...(prev?.lastSentAt ? { lastSentAt: prev.lastSentAt } : {}), ...(prev?.lastError ? { lastError: prev.lastError } : {}),
    }
    if (idx >= 0) list[idx] = next
    else list.push(next)
    this.save(list)
    return this.toPublic(next)
  }

  remove(id: string): boolean {
    const list = this.load()
    const next = list.filter(c => c.id !== id)
    if (next.length === list.length) return false
    this.save(next)
    this.deps.vault.delete(vaultUrlKey(id))
    this.deps.vault.delete(vaultSecretKey(id))
    return true
  }

  private recordStatus(id: string, ok: boolean, at: string, error?: string): void {
    const list = this.load(), idx = list.findIndex(c => c.id === id), cur = idx >= 0 ? list[idx] : undefined
    if (!cur) return
    const { lastError: _prevErr, ...rest } = cur
    list[idx] = ok ? { ...rest, lastSentAt: at } : { ...cur, ...(error ? { lastError: error } : {}) }
    this.save(list)
  }

  private pushLog(entry: NotificationDeliveryLog): void {
    this.logs.unshift(entry)
    if (this.logs.length > MAX_LOGS) this.logs.pop()
  }

  private async deliverOne(ch: StoredNotificationChannel, msg: NotificationDispatchPayload, logEvent: NotificationEventKind | 'test') {
    const started = Date.now(), at = this.now().toISOString(), rawUrl = this.deps.vault.get(vaultUrlKey(ch.id))
    if (!rawUrl) {
      const error = '未配置 Webhook URL'
      this.recordStatus(ch.id, false, at, error)
      this.pushLog({ id: randomUUID(), channelId: ch.id, channelName: ch.name, event: logEvent, title: msg.title, ok: false, error, latencyMs: 0, at })
      return { ok: false, latencyMs: 0, error }
    }
    let status: number | undefined
    try {
      const { url, addrs } = await assertSafeWebhookUrl(rawUrl, ch.allowPrivateHost, this.lookupFn)
      const body = buildPayload(ch, this.deps.vault.get(vaultSecretKey(ch.id)), msg, this.now())
      const headers = { 'content-type': 'application/json' }
      const rawBody = JSON.stringify(body)
      const signal = AbortSignal.timeout(TIMEOUT_MS)
      const res = this.customFetch
        ? await this.customFetch(url.toString(), { method: 'POST', headers, body: rawBody, redirect: 'manual', signal })
        : await outboundHttpRequest(url, {
          method: 'POST', headers, body: rawBody, signal,
          ...(addrs ? { addrs } : {}),
          ...(ch.allowPrivateHost ? {} : { validateIp: ip => { if (isBlockedIp(ip)) throw httpErr(403, `已拦截私网 IP ${ip}`) } }),
        })
      status = res.status
      await res.body?.cancel().catch(() => undefined)
      if (res.status >= 300 && res.status < 400) throw new Error(`禁止重定向 (${res.status})`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const latencyMs = Date.now() - started
      this.recordStatus(ch.id, true, at)
      this.pushLog({ id: randomUUID(), channelId: ch.id, channelName: ch.name, event: logEvent, title: msg.title, ok: true, status, latencyMs, at })
      return { ok: true, status, latencyMs }
    } catch (err) {
      const latencyMs = Date.now() - started
      const error = scrubSecretsFromText(err instanceof Error ? err.message : String(err), this.deps.vault.allValues())
      this.recordStatus(ch.id, false, at, error)
      this.pushLog({ id: randomUUID(), channelId: ch.id, channelName: ch.name, event: logEvent, title: msg.title, ok: false, ...(status !== undefined ? { status } : {}), error, latencyMs, at })
      return { ok: false, ...(status !== undefined ? { status } : {}), latencyMs, error }
    }
  }

  async dispatch(payload: NotificationDispatchPayload): Promise<void> {
    if (isSilentNoReply(payload.summary)) return
    if (payload.dedupKey) {
      if (this.dedupKeys.has(payload.dedupKey)) return
      this.dedupKeys.add(payload.dedupKey)
      if (this.dedupKeys.size > MAX_DEDUP) {
        const oldest = this.dedupKeys.values().next().value
        if (oldest !== undefined) this.dedupKeys.delete(oldest)
      }
      this.deps.store.setRaw(KV_NOTIFICATION_DEDUP, [...this.dedupKeys])
    }
    const targets = this.load().filter(c => c.enabled && c.events.includes(payload.event))
    await Promise.allSettled(targets.map(ch => this.deliverOne(ch, payload, payload.event)))
  }

  async testChannel(id: string): Promise<{ ok: boolean; status?: number; latencyMs: number; error?: string }> {
    const ch = this.load().find(c => c.id === id)
    if (!ch) throw httpErr(404, `未找到通知渠道: ${id}`)
    return this.deliverOne(ch, { event: 'ruling_queued', severity: 'info', title: 'DSH 通知连通性测试', summary: `渠道 ${ch.name} (${ch.kind}) 测试推送` }, 'test')
  }

  attachBus(bus: RuntimeEventBus): () => void {
    return bus.subscribe(ev => {
      if (ev.type === 'ruling.queued') {
        const d = ev.data as { id?: string; question?: string; reason?: string; workspaceId?: string } | undefined
        if (d?.id) void this.dispatch({ event: 'ruling_queued', severity: 'warn', title: '待裁决事项', summary: d.question || d.reason || '有新的待裁决请求', workspaceId: d.workspaceId, dedupKey: `ruling:${d.id}` })
      } else if (ev.type === 'workitem.updated') {
        const wi = ev.data as { id?: string; title?: string; workspaceId?: string; latestAcceptanceReport?: { haltedReason?: string; at?: string } } | undefined
        const reason = wi?.latestAcceptanceReport?.haltedReason, at = wi?.latestAcceptanceReport?.at
        if (wi?.id && reason && at && HALTED_REASONS.has(reason)) void this.dispatch({ event: 'acceptance_halted', severity: 'error', title: `验收中止 (${reason})`, summary: wi.title || wi.id, workspaceId: wi.workspaceId, dedupKey: `acc:${wi.id}:${at}` })
      } else if (ev.type === 'thread.updated') {
        const th = ev.data as { id?: string; title?: string; workspaceId?: string; lastReport?: { needsBoss?: boolean; turnId?: string; brief?: string } } | undefined
        if (th?.id && th.lastReport?.needsBoss === true && th.lastReport.turnId) void this.dispatch({ event: 'thread_needs_boss', severity: 'warn', title: '线程需要老板介入', summary: th.lastReport.brief || th.title || th.id, workspaceId: th.workspaceId, dedupKey: `th:${th.id}:${th.lastReport.turnId}` })
      } else if (ev.type === 'watch.updated') {
        const w = ev.data as { id?: string; title?: string; status?: string; workspaceId?: string; lastTriggeredAt?: string; updatedAt?: string; lastObservation?: string } | undefined
        const ts = w?.lastTriggeredAt ?? w?.updatedAt
        if (w?.id && w.status === 'triggered' && ts) void this.dispatch({ event: 'watch_triggered', severity: 'info', title: `关注事项触发: ${w.title || w.id}`, summary: w.lastObservation || w.title || w.id, workspaceId: w.workspaceId, dedupKey: `watch:${w.id}:${ts}` })
      } else if (ev.type === 'inbound.signal') {
        const sig = ev.data as { channelId?: string; channelName?: string; signalId?: string; priority?: string; chatName?: string; title?: string; summary?: string } | undefined
        if (sig?.channelId && sig.signalId && sig.priority === 'P0') {
          void this.dispatch({ event: 'inbound_signal', severity: 'warn', title: `群聊高优信号: ${sig.chatName || sig.channelName || sig.channelId}`, summary: sig.summary || sig.title || sig.signalId, dedupKey: `inbsig:${sig.channelId}:${sig.signalId}` })
        }
      }
    })
  }
}
