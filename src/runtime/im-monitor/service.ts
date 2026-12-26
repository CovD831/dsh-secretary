/** 本机群聊监控统一核心服务：集成 usernoted / OneBot 采集、0-Token 规则筛、滚动聚合与三级注意力分流。 */
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { TextCompletionFn } from '../../memory/dreamer-llm.ts'
import type { StateStore } from '../../storage/state-store.ts'
import type { ConnectorVault } from '../connectors/vault.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import type { InboundSignalManager } from '../inbound-signals.ts'
import { scrubVaultAndRedact } from '../vault-scrub.ts'
import { buildDigestReport, ImIncidentAggregator, type DesktopNotifyFn, type ImDeliveryMode } from './aggregator.ts'
import { OneBotCollector, probeUsernotedDb, UsernotedCollector, type UsernotedProbeResult } from './collectors.ts'
import type { ImPlatform, ImRawMessage } from './parsers.ts'
import { DEFAULT_IM_RULES, ImRuleEngine, resolveChatTier, type ImChatTier, type ImRulesConfig } from './rule-engine.ts'
import { ImMonitorStore, type ImDigestReport, type ImProcessedSignal } from './store.ts'

export interface ImMonitorConfig {
  readonly enabled: boolean
  readonly workItemId?: string
  readonly deliveryMode: ImDeliveryMode
  readonly minPushPriority: 'P0' | 'P1'
  readonly mergeWindowSeconds: number
  readonly notifyCooldownSeconds: number
  readonly digestIntervalMinutes: number
  readonly aiEnabled: boolean
  readonly usernoted: {
    readonly enabled: boolean; readonly dbPath: string; readonly platforms: readonly ImPlatform[]
    readonly groupsOnly: boolean; readonly pollIntervalMs: number
  }
  readonly onebot: { readonly enabled: boolean; readonly wsUrl: string; readonly groupsOnly: boolean }
  readonly rules: ImRulesConfig
}

export interface PublicImMonitorConfig extends ImMonitorConfig {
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
  readonly usernoted?: Partial<ImMonitorConfig['usernoted']>
  readonly onebot?: Partial<ImMonitorConfig['onebot']> & { readonly accessToken?: string; readonly clearAccessToken?: boolean }
  readonly rules?: Partial<ImRulesConfig>
}

export interface ImMonitorServiceDeps {
  readonly stateDir: string
  readonly store: StateStore
  readonly vault: ConnectorVault
  readonly inboundSignals: InboundSignalManager
  readonly bus?: RuntimeEventBus
  readonly notifyDesktop?: DesktopNotifyFn
  readonly getVaultSecrets?: () => readonly string[]
  readonly completeFn?: TextCompletionFn
  readonly now?: () => Date
}

const KV_IM_CONFIG = 'v811-im-monitor-config'
const ONEBOT_VAULT_KEY = 'im-monitor:onebot:token'
const DEFAULT_USERNOTED_DB = '~/Library/Group Containers/group.com.apple.usernoted/db2/db'
const VALID_TIERS = new Set<ImChatTier>(['watch', 'digest_only', 'ignore'])

const DEFAULT_CONFIG: ImMonitorConfig = {
  enabled: false,
  deliveryMode: 'inbox',
  minPushPriority: 'P0',
  mergeWindowSeconds: 12,
  notifyCooldownSeconds: 180,
  digestIntervalMinutes: 30,
  aiEnabled: false,
  usernoted: { enabled: true, dbPath: DEFAULT_USERNOTED_DB, platforms: ['wechat', 'qq', 'telegram'], groupsOnly: false, pollIntervalMs: 2500 },
  onebot: { enabled: false, wsUrl: 'ws://127.0.0.1:3001', groupsOnly: true },
  rules: DEFAULT_IM_RULES,
}

const maskTok = (t?: string) => (!t ? undefined : t.length > 6 ? `***${t.slice(-4)}` : '***')
const cleanArr = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(x => String(x).trim()).filter(Boolean) : undefined)
const cleanTiers = (raw: unknown): Record<string, ImChatTier> | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, ImChatTier> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k.trim() && VALID_TIERS.has(v as ImChatTier)) out[k.trim()] = v as ImChatTier
  }
  return out
}

export class ImMonitorService {
  readonly dbStore: ImMonitorStore
  private readonly deps: ImMonitorServiceDeps
  private readonly now: () => Date
  private readonly aggregator = new ImIncidentAggregator()
  private config: ImMonitorConfig
  private engine: ImRuleEngine
  private usernoted?: UsernotedCollector
  private onebot?: OneBotCollector
  private digestTimer: ReturnType<typeof setInterval> | undefined
  private running = false

  constructor(deps: ImMonitorServiceDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => new Date())
    this.dbStore = new ImMonitorStore(join(deps.stateDir, 'derived', 'im-monitor.sqlite'), deps.getVaultSecrets)
    this.config = this.loadConfig()
    this.engine = new ImRuleEngine(this.config.rules)
  }

  private loadConfig(): ImMonitorConfig {
    const saved = this.deps.store.getRaw<Partial<ImMonitorConfig>>(KV_IM_CONFIG)
    if (!saved) return DEFAULT_CONFIG
    return {
      ...DEFAULT_CONFIG, ...saved,
      usernoted: { ...DEFAULT_CONFIG.usernoted, ...(saved.usernoted ?? {}) },
      onebot: { ...DEFAULT_CONFIG.onebot, ...(saved.onebot ?? {}) },
      rules: { ...DEFAULT_IM_RULES, ...(saved.rules ?? {}) },
    }
  }

  getPublicConfig(): PublicImMonitorConfig {
    const tok = this.deps.vault.get(ONEBOT_VAULT_KEY)
    return { ...this.config, onebotTokenConfigured: Boolean(tok), ...(tok ? { onebotTokenMasked: maskTok(tok) } : {}) }
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    if (this.config.enabled) await this.startCollectors()
  }

  async stop(): Promise<void> {
    this.running = false
    await this.stopCollectors()
    this.dbStore.close()
  }

  private async stopCollectors(): Promise<void> {
    if (this.digestTimer) { clearInterval(this.digestTimer); this.digestTimer = undefined }
    await Promise.all([this.usernoted?.stop(), this.onebot?.stop()])
    this.usernoted = undefined; this.onebot = undefined
  }

  private async startCollectors(): Promise<void> {
    if (this.config.usernoted.enabled) {
      this.usernoted = new UsernotedCollector({
        dbPath: this.config.usernoted.dbPath, platforms: this.config.usernoted.platforms,
        groupsOnly: this.config.usernoted.groupsOnly, pollIntervalMs: this.config.usernoted.pollIntervalMs,
        store: this.dbStore, onMessage: msg => this.ingest(msg).then(() => undefined),
      })
      await this.usernoted.start()
    }
    if (this.config.onebot.enabled && this.config.onebot.wsUrl) {
      const accessToken = this.deps.vault.get(ONEBOT_VAULT_KEY)
      this.onebot = new OneBotCollector({
        wsUrl: this.config.onebot.wsUrl, ...(accessToken ? { accessToken } : {}),
        groupsOnly: this.config.onebot.groupsOnly, onMessage: msg => this.ingest(msg).then(() => undefined),
      })
      await this.onebot.start()
    }
    if (this.config.digestIntervalMinutes > 0) {
      this.digestTimer = setInterval(() => { void this.runDigestNow() }, Math.max(1, this.config.digestIntervalMinutes) * 60_000)
      this.digestTimer.unref?.()
    }
  }

  async applyConfig(patch: ImMonitorConfigPatch): Promise<PublicImMonitorConfig> {
    const cur = this.config
    const nextRules: ImRulesConfig = {
      whitelistChats: cleanArr(patch.rules?.whitelistChats) ?? cur.rules.whitelistChats,
      blacklistChats: cleanArr(patch.rules?.blacklistChats) ?? cur.rules.blacklistChats,
      vipSenders: cleanArr(patch.rules?.vipSenders) ?? cur.rules.vipSenders,
      selfAliases: cleanArr(patch.rules?.selfAliases) ?? (cur.rules.selfAliases ?? []),
      chatTiers: cleanTiers(patch.rules?.chatTiers) ?? (cur.rules.chatTiers ?? {}),
      keywordRules: Array.isArray(patch.rules?.keywordRules) ? patch.rules!.keywordRules : cur.rules.keywordRules,
      noiseExact: cleanArr(patch.rules?.noiseExact) ?? cur.rules.noiseExact,
      burstEnabled: patch.rules?.burstEnabled ?? cur.rules.burstEnabled,
      burstWindowSeconds: Math.max(30, Number(patch.rules?.burstWindowSeconds ?? cur.rules.burstWindowSeconds)),
      burstThreshold: Math.max(3, Number(patch.rules?.burstThreshold ?? cur.rules.burstThreshold)),
      burstCooldownSeconds: Math.max(60, Number(patch.rules?.burstCooldownSeconds ?? cur.rules.burstCooldownSeconds)),
    }
    const nextEngine = new ImRuleEngine(nextRules)
    if (patch.onebot?.clearAccessToken) this.deps.vault.delete(ONEBOT_VAULT_KEY)
    else if (patch.onebot?.accessToken?.trim()) this.deps.vault.set(ONEBOT_VAULT_KEY, patch.onebot.accessToken.trim())

    const wi = patch.workItemId === undefined ? cur.workItemId : (patch.workItemId?.trim() || undefined)
    const dm = patch.deliveryMode === 'inbox' || patch.deliveryMode === 'inbox_notify' || patch.deliveryMode === 'feed' ? patch.deliveryMode : cur.deliveryMode
    const nextCfg: ImMonitorConfig = {
      enabled: patch.enabled ?? cur.enabled,
      ...(wi ? { workItemId: wi } : {}),
      deliveryMode: dm,
      minPushPriority: patch.minPushPriority === 'P1' ? 'P1' : (patch.minPushPriority === 'P0' ? 'P0' : cur.minPushPriority),
      mergeWindowSeconds: Math.max(0, Math.min(120, Math.floor(Number(patch.mergeWindowSeconds ?? cur.mergeWindowSeconds)))),
      notifyCooldownSeconds: Math.max(30, Math.min(3600, Math.floor(Number(patch.notifyCooldownSeconds ?? cur.notifyCooldownSeconds)))),
      digestIntervalMinutes: Math.max(0, Math.min(1440, Math.floor(Number(patch.digestIntervalMinutes ?? cur.digestIntervalMinutes)))),
      aiEnabled: patch.aiEnabled ?? cur.aiEnabled,
      usernoted: {
        enabled: patch.usernoted?.enabled ?? cur.usernoted.enabled,
        dbPath: patch.usernoted?.dbPath?.trim() || cur.usernoted.dbPath,
        platforms: (cleanArr(patch.usernoted?.platforms) as ImPlatform[] | undefined) ?? cur.usernoted.platforms,
        groupsOnly: patch.usernoted?.groupsOnly ?? cur.usernoted.groupsOnly,
        pollIntervalMs: Math.max(1500, Math.min(60_000, Number(patch.usernoted?.pollIntervalMs ?? cur.usernoted.pollIntervalMs))),
      },
      onebot: {
        enabled: patch.onebot?.enabled ?? cur.onebot.enabled,
        wsUrl: patch.onebot?.wsUrl?.trim() || cur.onebot.wsUrl,
        groupsOnly: patch.onebot?.groupsOnly ?? cur.onebot.groupsOnly,
      },
      rules: nextRules,
    }
    this.config = nextCfg; this.engine = nextEngine
    this.deps.store.setRaw(KV_IM_CONFIG, nextCfg)
    if (this.running) {
      await this.stopCollectors()
      if (this.config.enabled) await this.startCollectors()
    }
    return this.getPublicConfig()
  }

  async ingest(msg: ImRawMessage): Promise<ImProcessedSignal | null> {
    const evalRes = this.engine.evaluate(msg)
    if (!this.dbStore.saveMessage(msg, evalRes)) return null
    if (evalRes.priority === 'DROP' || evalRes.suppressSignal) return null

    const nowSec = this.now().getTime() / 1000
    const msgTs = msg.timestamp || nowSec
    const chatKey = `${msg.platform}:${msg.chatId}`
    const mergeTarget = this.aggregator.findMergeTarget(chatKey, msgTs, this.config.mergeWindowSeconds, id => this.dbStore.getSignal(id))
    const shouldTrigger = evalRes.triggerImmediate || (this.config.minPushPriority === 'P1' && evalRes.priority === 'P1')
    if (!shouldTrigger && !mergeTarget) return null

    const sig = await this.aggregator.buildOrMergeSignal({
      msg, evalRes, msgTs, nowSec, ...(mergeTarget ? { mergeTarget } : {}),
      aiEnabled: this.config.aiEnabled, ...(this.deps.completeFn ? { completeFn: this.deps.completeFn } : {}),
      getRecentContext: (p, c, l) => this.dbStore.getRecentChatContext(p, c, l),
    })
    this.dbStore.saveSignal(sig)
    if (!mergeTarget || (mergeTarget.prev.priority !== 'P0' && sig.priority === 'P0')) {
      this.deps.inboundSignals.ingestDirect('本机群聊监控', { type: 'signal', payload: sig }, this.config.workItemId, this.config.deliveryMode !== 'feed')
    }
    this.deps.bus?.emit('im.inbox.updated', { signalId: sig.signal_id, unreadCount: this.dbStore.countUnreadSignals() }, this.now().toISOString())
    await this.aggregator.maybeNotifyDesktopP0(sig, this.config.deliveryMode, this.config.notifyCooldownSeconds, nowSec, this.deps.notifyDesktop)
    return sig
  }

  async runDigestNow(): Promise<ImDigestReport | null> {
    const msgs = this.dbStore.getUndigestedMessages(150)
    if (!msgs.length) return null
    const digest = buildDigestReport(msgs, this.now().getTime() / 1000)
    this.dbStore.saveDigest(digest)
    this.dbStore.markMessagesDigested(msgs.map(m => String(m.event_id)))
    this.deps.inboundSignals.ingestDirect('本机群聊监控', { type: 'digest', payload: digest }, this.config.workItemId, this.config.deliveryMode !== 'feed')
    this.deps.bus?.emit('im.inbox.updated', { digestId: digest.digest_id, unreadCount: this.dbStore.countUnreadSignals() }, this.now().toISOString())
    return digest
  }

  ackInbox(input: { readonly signalId?: string; readonly digestId?: string; readonly all?: boolean }): { readonly updated: number; readonly unreadCount: number } {
    const updated = this.dbStore.ackInbox({ ...input, readAt: this.now().getTime() / 1000 })
    const unreadCount = this.dbStore.countUnreadSignals()
    this.deps.bus?.emit('im.inbox.updated', { ack: true, unreadCount }, this.now().toISOString())
    return { updated, unreadCount }
  }

  async setChatTier(chatKey: string, tier: ImChatTier | 'default'): Promise<PublicImMonitorConfig> {
    const clean = chatKey.trim()
    if (!clean) throw Object.assign(new Error('chatKey 不能为空'), { statusCode: 400 })
    const nextTiers = { ...(this.config.rules.chatTiers ?? {}) }
    for (const k of Object.keys(nextTiers)) {
      if (k.trim().toLowerCase() === clean.toLowerCase()) delete nextTiers[k]
    }
    if (tier !== 'default') nextTiers[clean] = tier
    return this.applyConfig({ rules: { chatTiers: nextTiers } })
  }

  listChatsWithTier(sinceHours = 72, limit = 30): Array<Record<string, unknown>> {
    return this.dbStore.listActiveChats(sinceHours, limit).map(r => {
      const platform = String(r.platform) as ImPlatform
      const chatId = String(r.chat_id)
      const chatName = String(r.chat_name || chatId)
      const tier = resolveChatTier({ platform, chatId, chatName }, this.config.rules.chatTiers)
      return { ...r, chat_key: `${platform}:${chatId}`, tier }
    })
  }

  async simulateMessage(input: { readonly platform?: ImPlatform; readonly chatName: string; readonly sender?: string; readonly text: string }): Promise<{ readonly signal: ImProcessedSignal | null }> {
    const cleanText = scrubVaultAndRedact(input.text.trim(), this.deps.getVaultSecrets)
    const msg: ImRawMessage = {
      eventId: `sim:${randomBytes(6).toString('hex')}`, platform: input.platform ?? 'wechat', source: 'simulate',
      chatId: `sim_${input.chatName.trim() || 'group'}`, chatName: input.chatName.trim() || '模拟群聊',
      isGroup: true, sender: input.sender?.trim() || '测试成员', text: cleanText, timestamp: this.now().getTime() / 1000,
      truncated: false, mediaTypes: [], urls: [], rawMeta: { simulated: true },
    }
    return { signal: await this.ingest(msg) }
  }

  probeUsernoted(dbPath?: string): UsernotedProbeResult { return probeUsernotedDb(dbPath?.trim() || this.config.usernoted.dbPath) }
  async backfillRecent(limit = 30, includeDirect = false): Promise<{ readonly scanned: number; readonly parsed: number; readonly ingested: number }> {
    const col = this.usernoted ?? new UsernotedCollector({
      dbPath: this.config.usernoted.dbPath, platforms: this.config.usernoted.platforms,
      groupsOnly: this.config.usernoted.groupsOnly, pollIntervalMs: this.config.usernoted.pollIntervalMs,
      store: this.dbStore, onMessage: msg => this.ingest(msg).then(() => undefined),
    })
    return col.backfillRecent(limit, includeDirect)
  }
  status(): Record<string, unknown> {
    return {
      enabled: this.config.enabled, running: this.running,
      sources: [this.usernoted?.status() ?? { name: 'usernoted', running: false }, this.onebot?.status() ?? { name: 'onebot11', running: false }],
      stats: this.dbStore.stats(),
    }
  }
}
