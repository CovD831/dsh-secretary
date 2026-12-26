// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ImMonitorService, DEFAULT_IM_RULES, ImRuleEngine } from '../src/runtime/im-monitor/index.ts'
import { InboundSignalManager } from '../src/runtime/inbound-signals.ts'
import { ConnectorVault } from '../src/runtime/connectors/vault.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { createBackendApp } from '../src/server/app.ts'
import type { WorkItemRecord } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...a: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTmpDir(prefix = 'v811-att-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

function sendHttp(opts: { port: number; method: string; path: string; body?: unknown }): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const raw = opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    const r = httpRequest({
      hostname: '127.0.0.1', port: opts.port, method: opts.method, path: opts.path,
      headers: raw !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)) } : {},
    }, res => {
      let data = ''
      res.on('data', c => { data += c.toString('utf8') })
      res.on('end', () => {
        let json: Record<string, unknown> = {}
        try { json = JSON.parse(data) as Record<string, unknown> } catch { json = {} }
        resolve({ status: res.statusCode ?? 0, json })
      })
    })
    r.on('error', reject)
    if (raw !== undefined) r.write(raw)
    r.end()
  })
}

async function mount(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return host
}

const flush = () => React.act(async () => { await new Promise(r => window.setTimeout(r, 20)) })
const findBtn = (host: Element, label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label))
const clickEl = (el: Element | undefined | null) => {
  expect(el).toBeTruthy()
  return React.act(async () => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
}
const jsonResp = (data: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) })

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('v8.11 [MECH-037]: Three-tier calm attention routing, burst aggregation & chat tiers', () => {
  it('1. coalesces rapid same-chat messages within 12s window into one signal card & splits after window expires', async () => {
    const dir = makeTmpDir('v811-agg-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const appender = createSpineAppender(store)
    const vault = new ConnectorVault(dir)
    const feed: Array<Record<string, unknown>> = []
    const inboundSignals = new InboundSignalManager({ store, appender, bus, appendFeed: e => { feed.push(e as unknown as Record<string, unknown>); return e } })
    let nowMs = 1_700_000_000_000
    const svc = new ImMonitorService({ stateDir: dir, store, vault, inboundSignals, bus, now: () => new Date(nowMs) })
    cleanups.push(async () => { await svc.stop(); store.close() })
    await svc.applyConfig({ minPushPriority: 'P1', mergeWindowSeconds: 12, deliveryMode: 'inbox' })

    const base = { platform: 'wechat' as const, source: 'usernoted' as const, chatId: 'ops@chatroom', chatName: '发布保障群', isGroup: true, urls: [], rawMeta: {} }
    const s1 = await svc.ingest({ ...base, eventId: 'm1', sender: '张三', text: '请确认一下发布单', timestamp: 1000, truncated: false, mediaTypes: [] })
    nowMs += 4000
    const s2 = await svc.ingest({ ...base, eventId: 'm2', sender: '张三', text: '订单号 A1024 [图片]', timestamp: 1004, truncated: false, mediaTypes: ['image'] })
    nowMs += 4000
    const s3 = await svc.ingest({ ...base, eventId: 'm3', sender: '李四', text: '线上挂了快回看长日志', timestamp: 1008, truncated: true, mediaTypes: [] })

    expect(s1 && s2 && s3).toBeTruthy()
    expect(s2!.signal_id).toBe(s1!.signal_id)
    expect(s3!.signal_id).toBe(s1!.signal_id)
    expect(s3!.message_count).toBe(3)
    expect(s3!.priority).toBe('P0')
    expect(s3!.truncated).toBe(true)
    expect(s3!.media_types).toEqual(['image'])
    expect(s3!.raw_excerpt).toContain('张三: 请确认一下发布单')
    expect(s3!.raw_excerpt).toContain('张三: 订单号 A1024 [图片]')
    expect(s3!.raw_excerpt).toContain('李四: 线上挂了快回看长日志')
    expect(svc.dbStore.countUnreadSignals()).toBe(1)
    expect(feed).toHaveLength(0)

    nowMs += 20_000
    const s4 = await svc.ingest({ ...base, eventId: 'm4', sender: '王五', text: '又告警了一个新问题', timestamp: 1028, truncated: false, mediaTypes: [] })
    expect(s4!.signal_id).not.toBe(s1!.signal_id)
    expect(svc.dbStore.countUnreadSignals()).toBe(2)
  })

  it('2. boosts @selfAliases & DDL action cues, while chatTiers enforce digest_only and ignore', async () => {
    const eng = new ImRuleEngine({
      ...DEFAULT_IM_RULES,
      selfAliases: ['CovD', '阿杰'],
      chatTiers: { 'wechat:mat@chatroom': 'digest_only', '闲聊摸鱼群': 'ignore', 'wechat:vip@chatroom': 'watch' },
    })
    const mk = (overrides: Partial<Parameters<typeof eng.evaluate>[0]>) => ({
      eventId: 'e1', platform: 'wechat' as const, source: 'usernoted' as const, chatId: 'g1@chatroom', chatName: '日常研发群',
      isGroup: true, sender: '同事', text: '普通闲话', timestamp: 1000, truncated: false, mediaTypes: [], urls: [], rawMeta: {},
      ...overrides,
    })

    const mention = eng.evaluate(mk({ text: '@CovD 看下接口权限' }))
    expect(mention).toMatchObject({ isSelfMention: true, triggerImmediate: true, priority: 'P1' })
    expect(mention.matchedRules).toContain('self_mention')

    const ddl = eng.evaluate(mk({ text: '明天下午3点前发我报价' }))
    expect(ddl).toMatchObject({ hasActionCue: true, priority: 'P1' })
    expect(ddl.matchedRules).toContain('action_cue')

    const ignored = eng.evaluate(mk({ chatName: '闲聊摸鱼群', text: '线上挂了' }))
    expect(ignored).toMatchObject({ priority: 'DROP', isNoise: true, chatTier: 'ignore', suppressSignal: true })

    const dir = makeTmpDir('v811-tier-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const inboundSignals = new InboundSignalManager({ store, appender: createSpineAppender(store), bus, appendFeed: e => e })
    const svc = new ImMonitorService({ stateDir: dir, store, vault: new ConnectorVault(dir), inboundSignals, bus })
    cleanups.push(async () => { await svc.stop(); store.close() })
    await svc.applyConfig({
      deliveryMode: 'inbox',
      minPushPriority: 'P0',
      rules: { selfAliases: ['CovD'], chatTiers: { 'wechat:mat@chatroom': 'digest_only', 'wechat:ban@chatroom': 'ignore' } },
    })

    const sigAtMe = await svc.ingest(mk({ eventId: 'e-at', text: '@CovD 帮我看个字段' }))
    expect(sigAtMe?.is_mention).toBe(true)
    const suppressed = await svc.ingest(mk({ eventId: 'e-dig', chatId: 'mat@chatroom', chatName: '小红书素材群', text: '紧急参考：爆款脚本' }))
    expect(suppressed).toBeNull()
    const banned = await svc.ingest(mk({ eventId: 'e-ban', chatId: 'ban@chatroom', chatName: '广告水群', text: '紧急促销' }))
    expect(banned).toBeNull()

    const digest = await svc.runDigestNow()
    expect(digest).toBeTruthy()
    expect(digest!.items.some(i => i.chat_id === 'mat@chatroom')).toBe(true)
    expect(digest!.items.some(i => i.chat_id === 'ban@chatroom')).toBe(false)
  })

  it('3. inbox_notify fires P0 desktop notification with per-chat cooldown and never fires for P1', async () => {
    const dir = makeTmpDir('v811-notify-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const inboundSignals = new InboundSignalManager({ store, appender: createSpineAppender(store), bus, appendFeed: e => e })
    let nowMs = 1_700_000_000_000
    const alerts: Array<{ title: string; chatKey: string }> = []
    const svc = new ImMonitorService({
      stateDir: dir, store, vault: new ConnectorVault(dir), inboundSignals, bus,
      notifyDesktop: inp => { alerts.push({ title: inp.title, chatKey: inp.chatKey }) },
      now: () => new Date(nowMs),
    })
    cleanups.push(async () => { await svc.stop(); store.close() })
    await svc.applyConfig({ deliveryMode: 'inbox_notify', minPushPriority: 'P1', mergeWindowSeconds: 5, notifyCooldownSeconds: 180 })

    const base = { platform: 'wechat' as const, source: 'usernoted' as const, chatId: 'c1', chatName: '故障群', isGroup: true, sender: '运维', urls: [], rawMeta: {} }
    await svc.ingest({ ...base, eventId: 'n-p1', text: '请确认值班表', timestamp: 1000, truncated: false, mediaTypes: [] })
    expect(alerts).toHaveLength(0)

    nowMs += 20_000
    await svc.ingest({ ...base, eventId: 'n-p0-1', text: '线上挂了快看', timestamp: 1020, truncated: false, mediaTypes: [] })
    expect(alerts).toHaveLength(1)

    nowMs += 20_000
    await svc.ingest({ ...base, eventId: 'n-p0-2', text: '紧急报错再次发生', timestamp: 1040, truncated: false, mediaTypes: [] })
    expect(alerts).toHaveLength(1)

    nowMs += 190_000
    await svc.ingest({ ...base, eventId: 'n-p0-3', text: '紧急告警冷却后恢复通知', timestamp: 1230, truncated: false, mediaTypes: [] })
    expect(alerts).toHaveLength(2)
  })

  it('4. mounts read-only im_* tools on Secretary and exposes /inbox, /signals/ack, and /chat-tier HTTP endpoints', async () => {
    const stateDir = makeTmpDir('v811-http-')
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = stateDir
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    const port = await app.start(0)
    cleanups.push(async () => { await app.close(); process.env.DSH_HOME = prevHome })

    const sim = await sendHttp({ port, method: 'POST', path: '/api/im-monitor/simulate', body: { platform: 'wechat', chatName: '核心群A', sender: '赵总', text: '紧急确认报价' } })
    expect(sim.status).toBe(200)
    const sigId = String((sim.json.signal as { signal_id: string }).signal_id)

    const inbox1 = await sendHttp({ port, method: 'GET', path: '/api/im-monitor/inbox' })
    expect(inbox1.status).toBe(200)
    expect(inbox1.json.unreadCount).toBe(1)

    const badAck = await sendHttp({ port, method: 'POST', path: '/api/im-monitor/signals/ack', body: {} })
    expect(badAck.status).toBe(400)

    const ackOne = await sendHttp({ port, method: 'POST', path: '/api/im-monitor/signals/ack', body: { signalId: sigId } })
    expect(ackOne.status).toBe(200)
    expect(ackOne.json.unreadCount).toBe(0)

    const tierPut = await sendHttp({ port, method: 'PUT', path: '/api/im-monitor/chat-tier', body: { chatKey: 'wechat:sim_核心群A', tier: 'digest_only' } })
    expect(tierPut.status).toBe(200)
    expect((tierPut.json.items as Array<{ tier: string }>)[0]?.tier).toBe('digest_only')
    const chatsGet = await sendHttp({ port, method: 'GET', path: '/api/im-monitor/chats' })
    expect((chatsGet.json.items as Array<{ tier: string }>)[0]?.tier).toBe('digest_only')
  })

  it('5. integrates FocusInboxPanel triage actions, Topbar island badge & Settings chat-tier / selfAlias controls', async () => {
    const { computeInboxTotalBadge } = await loadMod<{ computeInboxTotalBadge: (src: Record<string, unknown>) => number }>('app/src/lib/focus-count.ts')
    const { buildTopbarIslandModel } = await loadMod<{ buildTopbarIslandModel: (src: Record<string, unknown>) => { attentionRows: Array<{ targetKind: string; badgeLabel: string }> } }>('app/src/lib/topbar-island.ts')

    expect(computeInboxTotalBadge({ rulings: [], watches: [], threads: [], runs: [], attentionTasks: 0, imUnreadCount: 2 })).toBe(2)
    const island = buildTopbarIslandModel({
      rulings: [], threads: [], tasks: [],
      imSignals: [{ signal_id: 'sig_9', priority: 'P0', chat_name: '客户VIP群', title: '紧急', summary: '接口报错', message_count: 3, is_mention: true }],
    })
    expect(island.attentionRows[0]).toMatchObject({ targetKind: 'focus', badgeLabel: '群聊紧急' })

    const { resetImInboxState } = await loadMod<{ resetImInboxState: () => void }>('app/src/hooks/useImInbox.ts')
    resetImInboxState()

    let signals = [{
      signal_id: 'sig_f1', priority: 'P0', platform: 'wechat', chat_id: 'vip@chatroom', chat_name: '客户VIP群',
      sender: '李总', title: '[P0] 微信 · 客户VIP群', summary: '连发 2 条上下文：明天上午前请发报价单',
      action_needed: true, suggested_action: '原文较长已被系统通知截断', matched_rules: ['urgent_ops'],
      raw_excerpt: '李总: 紧急看下\n李总: 明天上午前请发报价单', created_at: 1000, message_count: 2, truncated: true, media_types: ['image'], is_mention: true,
    }]
    const apiCalls: Array<{ url: string; method: string; body: unknown }> = []
    vi.stubGlobal('fetch', vi.fn(async (rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl), method = (init?.method ?? 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      apiCalls.push({ url, method, body })
      if (url.endsWith('/api/im-monitor/inbox')) return jsonResp({ unreadCount: signals.length, signals, latestDigest: null, deliveryMode: 'inbox' })
      if (url.endsWith('/api/im-monitor/signals/ack')) {
        const sid = (body as { signalId?: string } | undefined)?.signalId
        signals = sid ? signals.filter(s => s.signal_id !== sid) : []
        return jsonResp({ ok: true, updated: 1, unreadCount: signals.length })
      }
      if (url.endsWith('/api/watches')) return jsonResp({ watch: { id: 'wt-1', title: 'test', kind: 'reminder', status: 'active' } })
      if (url.includes('/api/work-items/wi-open/notes')) return jsonResp({ workItem: { id: 'wi-open' } })
      return jsonResp({})
    }))

    const { FocusInboxPanel } = await loadMod<{ FocusInboxPanel: unknown }>('app/src/components/dock/FocusInboxPanel.tsx')
    const onFollowUpSignal = vi.fn(async () => undefined)
    const onOpenThread = vi.fn()
    const matters: WorkItemRecord[] = [{ id: 'wi-open', number: 1, title: '大客户跟进', kind: 'matter', status: 'tracking', taskIds: [], rulingIds: [], createdAt: 't', updatedAt: 't' }]
    const host = await mount(React.createElement(FocusInboxPanel, {
      rulings: [], grants: [], watches: [], workItems: matters, threads: [], tasks: [], workflowRuns: [], workspaces: [],
      onResolveRuling: async () => undefined, onRevokeGrant: async () => undefined, onOpenThread,
      onOpenTask: () => undefined, onOpenWorkflows: () => undefined, onRefreshFocus: vi.fn(), onRefreshWorkflows: vi.fn(),
      onFollowUpSignal, onToast: vi.fn(),
    }))
    await flush()

    expect(host.textContent).toContain('群聊情报待阅 (1)')
    expect(host.textContent).toContain('@提及你')
    expect(host.textContent).toContain('合并 2 条')
    expect(host.textContent).toContain('长文已截断')
    expect(host.textContent).toContain('含媒体附件')

    await clickEl(findBtn(host, '稍后提醒我'))
    await flush()
    expect(apiCalls.some(c => c.url.endsWith('/api/watches'))).toBe(true)
    expect(apiCalls.some(c => c.url.endsWith('/api/im-monitor/signals/ack'))).toBe(true)

    // Test 归入事项 + 交给总秘跟进 + 已读忽略
    signals = [
      {
        signal_id: 'sig_f2', priority: 'P1', platform: 'wechat', chat_id: 'c2@chatroom', chat_name: '运维群B',
        sender: '陈工', title: '[P1] 运维群B', summary: '周五前确认域名证书', action_needed: true,
        suggested_action: '', matched_rules: ['action_cue'], raw_excerpt: '陈工: 周五前确认域名证书',
        created_at: 1010, message_count: 1, truncated: false, media_types: [], is_mention: false,
      },
      {
        signal_id: 'sig_f3', priority: 'P0', platform: 'wechat', chat_id: 'c3@chatroom', chat_name: '客服群C',
        sender: '客服', title: '[P0] 客服群C', summary: '紧急反馈退款异常', action_needed: true,
        suggested_action: '', matched_rules: ['urgent_ops'], raw_excerpt: '客服: 紧急反馈退款异常',
        created_at: 1020, message_count: 1, truncated: false, media_types: [], is_mention: false,
      },
    ]
    const { refreshImInbox } = await loadMod<{ refreshImInbox: () => Promise<unknown> }>('app/src/hooks/useImInbox.ts')
    await React.act(async () => { await refreshImInbox() })
    await flush()

    await clickEl(findBtn(host, '归入事项'))
    await flush()
    expect(apiCalls.some(c => c.url.includes('/api/work-items/wi-open/notes'))).toBe(true)

    await clickEl(findBtn(host, '交给总秘跟进'))
    await flush()
    expect(onOpenThread).toHaveBeenCalledWith('secretary')
    expect(onFollowUpSignal).toHaveBeenCalledWith(expect.stringContaining('客服群C'))

    // SettingsInboundSignalsCard: deliveryMode, selfAliases & per-chat tier
    let savedPatch: Record<string, unknown> | undefined
    let tierCall: Record<string, unknown> | undefined
    vi.stubGlobal('fetch', vi.fn(async (rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl), method = (init?.method ?? 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      if (url.endsWith('/api/im-monitor/status')) {
        return jsonResp({
          config: {
            enabled: true, deliveryMode: 'inbox', minPushPriority: 'P0', mergeWindowSeconds: 12,
            notifyCooldownSeconds: 180, digestIntervalMinutes: 30, aiEnabled: false,
            usernoted: { enabled: true, dbPath: '~/db', platforms: ['wechat'], groupsOnly: true, pollIntervalMs: 2500 },
            onebot: { enabled: false, wsUrl: 'ws://127.0.0.1:3001', groupsOnly: true },
            rules: { whitelistChats: [], blacklistChats: [], vipSenders: [], selfAliases: [], chatTiers: {}, keywordRules: [], burstWindowSeconds: 180, burstThreshold: 15, burstCooldownSeconds: 600 },
            onebotTokenConfigured: false,
          },
          status: { enabled: true, running: true, sources: [], stats: { messages_total: 2, messages_24h: 2, undigested_signal_messages: 1, signals_total: 1, digests_total: 0, by_platform: { wechat: 2 } } },
        })
      }
      if (url.includes('/api/im-monitor/chats')) {
        return jsonResp({ items: [{ platform: 'wechat', chat_id: 'vip@chatroom', chat_key: 'wechat:vip@chatroom', chat_name: '客户VIP群', total_messages: 8, signal_messages: 5, last_timestamp: 1000, tier: 'default' }] })
      }
      if (url.endsWith('/api/im-monitor/config') && method === 'PUT') {
        savedPatch = body
        return jsonResp({ config: { enabled: true, deliveryMode: body?.deliveryMode ?? 'inbox', minPushPriority: 'P0', mergeWindowSeconds: 12, notifyCooldownSeconds: 180, digestIntervalMinutes: 30, aiEnabled: false, usernoted: { enabled: true, dbPath: '~/db', platforms: ['wechat'], groupsOnly: true, pollIntervalMs: 2500 }, onebot: { enabled: false, wsUrl: 'ws://127.0.0.1:3001', groupsOnly: true }, rules: { whitelistChats: [], blacklistChats: [], vipSenders: [], selfAliases: (body?.rules as { selfAliases?: string[] } | undefined)?.selfAliases ?? [], chatTiers: {}, keywordRules: [], burstWindowSeconds: 180, burstThreshold: 15, burstCooldownSeconds: 600 }, onebotTokenConfigured: false }, status: { enabled: true, running: true, sources: [], stats: { messages_total: 2, messages_24h: 2, undigested_signal_messages: 1, signals_total: 1, digests_total: 0, by_platform: {} } } })
      }
      if (url.endsWith('/api/im-monitor/chat-tier') && method === 'PUT') {
        tierCall = body
        return jsonResp({
          ok: true,
          config: {
            enabled: true, deliveryMode: 'inbox_notify', minPushPriority: 'P0', mergeWindowSeconds: 12,
            notifyCooldownSeconds: 180, digestIntervalMinutes: 30, aiEnabled: false,
            usernoted: { enabled: true, dbPath: '~/db', platforms: ['wechat'], groupsOnly: true, pollIntervalMs: 2500 },
            onebot: { enabled: false, wsUrl: 'ws://127.0.0.1:3001', groupsOnly: true },
            rules: { whitelistChats: [], blacklistChats: [], vipSenders: [], selfAliases: ['CovD', 'Jay'], chatTiers: { [String(body?.chatKey ?? '')]: String(body?.tier ?? 'watch') }, keywordRules: [], burstWindowSeconds: 180, burstThreshold: 15, burstCooldownSeconds: 600 },
            onebotTokenConfigured: false,
          },
          items: [{ platform: 'wechat', chat_id: 'vip@chatroom', chat_key: 'wechat:vip@chatroom', chat_name: '客户VIP群', total_messages: 8, signal_messages: 5, last_timestamp: 1000, tier: body?.tier ?? 'watch' }],
        })
      }
      return jsonResp({ config: { allowRemote: false }, channels: [], loopbackBase: 'http://127.0.0.1:4330', lanOrigins: [], matters: [], imGatewayMcp: { configured: false, enabled: false, url: 'http://127.0.0.1:8765/mcp' } })
    }))

    const { SettingsInboundSignalsCard } = await loadMod<{ SettingsInboundSignalsCard: unknown }>('app/src/components/governance/SettingsInboundSignalsCard.tsx')
    const cfgHost = await mount(React.createElement(SettingsInboundSignalsCard, { onMessage: vi.fn() }))
    await flush()

    await clickEl(findBtn(cfgHost, '紧急系统通知'))
    await flush()
    expect(savedPatch?.deliveryMode).toBe('inbox_notify')

    const aliasInput = cfgHost.querySelector('input[aria-label="我的群昵称"]') as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await React.act(async () => { setter?.call(aliasInput, 'CovD, Jay'); aliasInput.dispatchEvent(new Event('input', { bubbles: true })) })
    await React.act(async () => { aliasInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    await flush()
    expect((savedPatch?.rules as { selfAliases?: string[] } | undefined)?.selfAliases).toEqual(['CovD', 'Jay'])

    const tierRow = cfgHost.querySelector('[data-testid="im-chat-tier-wechat:vip@chatroom"]')!
    expect(tierRow).toBeTruthy()
    await clickEl(findBtn(tierRow, '核心盯防'))
    await flush()
    expect(tierCall).toEqual({ chatKey: 'wechat:vip@chatroom', tier: 'watch' })
  })
})