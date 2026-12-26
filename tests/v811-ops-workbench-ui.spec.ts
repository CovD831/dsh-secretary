// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FeedEntry } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const cleanups: Array<() => void | Promise<void>> = []

async function mount(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return host
}

function setInputVal(el: HTMLInputElement, val: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(el, val)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

function clickBtn(el: Element | null | undefined) {
  expect(el).toBeTruthy()
  return React.act(async () => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

function findBtn(host: Element, label: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label)) as HTMLButtonElement | undefined
}

const flush = () => React.act(async () => { await new Promise(r => window.setTimeout(r, 20)) })
const jsonResp = (data: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) })

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('v8.11 Stage 3 UI: IM Monitor Center, EgoAccountsPanel & OpsDraftCard', () => {
  it('SettingsInboundSignalsCard toggles native monitor, probes usernoted FDA & simulates message', async () => {
    let monCfg: Record<string, unknown> = {
      enabled: false, minPushPriority: 'P0', digestIntervalMinutes: 30, aiEnabled: false,
      usernoted: { enabled: true, dbPath: '~/Library/Group Containers/group.com.apple.usernoted/db2/db', platforms: ['wechat', 'qq', 'telegram'], groupsOnly: false, pollIntervalMs: 2500 },
      onebot: { enabled: false, wsUrl: 'ws://127.0.0.1:3001', groupsOnly: true },
      rules: {
        whitelistChats: [], blacklistChats: [], vipSenders: [],
        keywordRules: [{ name: 'urgent_ops', patterns: ['紧急'], priority: 'P0' }, { name: 'action_request', patterns: ['确认'], priority: 'P1' }],
        burstWindowSeconds: 180, burstThreshold: 15, burstCooldownSeconds: 600,
      },
      onebotTokenConfigured: false,
    }
    let monStatus: Record<string, unknown> = {
      enabled: false, running: false, sources: [],
      stats: { messages_total: 4, messages_24h: 4, undigested_signal_messages: 1, signals_total: 0, digests_total: 0, by_platform: { wechat: 4 } },
    }
    vi.stubGlobal('fetch', vi.fn(async (rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl), method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/api/im-monitor/status')) return jsonResp({ config: monCfg, status: monStatus })
      if (url.endsWith('/api/im-monitor/config') && method === 'PUT') {
        const patch = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        monCfg = { ...monCfg, ...patch }
        monStatus = { ...monStatus, enabled: Boolean(monCfg.enabled), running: Boolean(monCfg.enabled) }
        return jsonResp({ config: monCfg, status: monStatus })
      }
      if (url.endsWith('/api/im-monitor/probe-usernoted')) {
        return jsonResp({ ok: false, dbPath: '/Users/demo/Library/Group Containers/group.com.apple.usernoted/db2/db', dbExists: true, needsFda: true, error: '缺少完全磁盘访问权限' })
      }
      if (url.endsWith('/api/im-monitor/simulate')) {
        monStatus = { ...monStatus, stats: { ...(monStatus.stats as Record<string, unknown>), signals_total: 1 } }
        return jsonResp({ ok: true, signal: { signal_id: 'sig_ui01' }, status: monStatus })
      }
      if (url.endsWith('/api/im-monitor/digest-now')) return jsonResp({ status: 'ok', digest: { digest_id: 'dig_1' } })
      if (url.endsWith('/api/inbound-signals/overview')) {
        return jsonResp({ config: { allowRemote: false }, channels: [], loopbackBase: 'http://127.0.0.1:3829', lanOrigins: [], matters: [], imGatewayMcp: { configured: false, enabled: false, url: 'http://127.0.0.1:8765/mcp' } })
      }
      return jsonResp({})
    }))

    const { SettingsInboundSignalsCard } = await loadMod<{ SettingsInboundSignalsCard: unknown }>('app/src/components/governance/SettingsInboundSignalsCard.tsx')
    const msgs: string[] = []
    const host = await mount(React.createElement(SettingsInboundSignalsCard, { onMessage: (m: string) => msgs.push(m) }))
    await flush()

    expect(host.textContent).toContain('未启动')
    expect(host.querySelector('.gov-card')).toBeNull()
    const mainToggle = host.querySelector('input[aria-label="启用内置群聊监控"]') as HTMLInputElement
    await React.act(async () => { mainToggle.click() })
    await flush()
    expect(host.textContent).toContain('实时监控中')

    const kwP0Input = host.querySelector('input[aria-label="P0 紧急关键词"]') as HTMLInputElement
    await React.act(async () => { setInputVal(kwP0Input, '紧急, 宕机') })
    await React.act(async () => { kwP0Input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    await flush()
    expect((monCfg.rules as { keywordRules?: Array<{ patterns: string[] }> }).keywordRules?.[0]?.patterns).toEqual(['紧急', '宕机'])

    await clickBtn(findBtn(host, '通知库权限自检'))
    await flush()
    expect(host.textContent).toContain('缺少完全磁盘访问权限')

    const simInput = host.querySelector('input[aria-label="模拟消息内容"]') as HTMLInputElement
    await React.act(async () => { setInputVal(simInput, '紧急：测试触发') })
    await clickBtn(findBtn(host, '模拟群消息自测'))
    await flush()
    expect(host.textContent).toContain('sig_ui01')

    await clickBtn(findBtn(host, '立即生成摘要'))
    await flush()
    expect(msgs.some(m => m.includes('摘要'))).toBe(true)
  })

  it('ConnectorsTab switches to 账号工位 tab and handles preset create, open-login, mark-ready & 2-step delete', async () => {
    let items: Array<Record<string, unknown>> = []
    const presets = [{ id: 'xhs-main', name: '小红书创作号', platform: 'xiaohongshu', homeUrl: 'https://creator.xiaohongshu.com/publish/publish' }]
    vi.stubGlobal('fetch', vi.fn(async (rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl), method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/api/connectors')) return jsonResp({ presets: [], items: [] })
      if (url.endsWith('/api/ego-accounts') && method === 'GET') return jsonResp({ items, presets })
      if (url.includes('/api/ego-accounts/xhs-main') && method === 'PUT') {
        const acct = { id: 'xhs-main', name: '小红书创作号', platform: 'xiaohongshu', homeUrl: presets[0]!.homeUrl, spaceName: 'dsh:acct:xhs-main', health: 'needs_login', createdAt: 't', updatedAt: 't' }
        items = [acct]; return jsonResp({ account: acct, items })
      }
      if (url.endsWith('/open-login')) {
        items = [{ ...items[0], health: 'needs_login' }]; return jsonResp({ ok: true, account: items[0], items })
      }
      if (url.endsWith('/mark-ready')) {
        items = [{ ...items[0], health: 'ready' }]; return jsonResp({ ok: true, account: items[0], items })
      }
      if (url.includes('/api/ego-accounts/xhs-main') && method === 'DELETE') {
        items = []; return jsonResp({ ok: true, items })
      }
      return jsonResp({})
    }))

    const { ConnectorsTab } = await loadMod<{ ConnectorsTab: unknown }>('app/src/components/governance/ConnectorsTab.tsx')
    const host = await mount(React.createElement(ConnectorsTab, { onMessage: vi.fn() }))
    await flush()

    await clickBtn(findBtn(host, '账号工位'))
    await flush()
    const acctPanel = host.querySelector('[data-testid="ego-accounts-panel"]')!
    expect(acctPanel).toBeTruthy()
    expect(acctPanel.querySelector('.gov-card')).toBeNull()

    await clickBtn(findBtn(host, '小红书'))
    expect(host.querySelector('[role="dialog"][aria-label="新建账号工位"]')).toBeTruthy()
    await clickBtn(findBtn(host, '保存工位'))
    await flush()
    expect(host.textContent).toContain('dsh:acct:xhs-main')
    expect(host.textContent).toContain('待扫码登录')

    await clickBtn(findBtn(host, '唤起扫码登录'))
    await flush()
    await clickBtn(findBtn(host, '标为就绪'))
    await flush()
    expect(host.textContent).toContain('登录态就绪')

    await clickBtn(host.querySelector('button[aria-label="删除 小红书创作号"]'))
    await clickBtn(findBtn(host, '确认删除'))
    await flush()
    expect(items).toHaveLength(0)
  })

  it('SecretaryFeed renders OpsDraftCard, loads screenshot via fetchAssetBlob & revokes blob URL cleanly', async () => {
    const createUrlMock = vi.fn(() => 'blob:http://127.0.0.1/ops-preview-1')
    const revokeUrlMock = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: createUrlMock, revokeObjectURL: revokeUrlMock }))
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200, blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
    })))

    const { SecretaryFeed } = await loadMod<{ SecretaryFeed: unknown }>('app/src/components/timeline/SecretaryFeed.tsx')
    const { canRenderDeliveryReceipt } = await loadMod<{ canRenderDeliveryReceipt: (e: FeedEntry) => boolean }>('app/src/components/timeline/DeliveryReceiptCard.tsx')
    const onOpenFocus = vi.fn()
    const onFollowUp = vi.fn()
    const entry: FeedEntry = {
      id: 'f-ops-1', at: '2026-12-26T11:00:00.000Z', role: 'system', kind: 'delivery',
      text: '【待上架预览】小红书创作号：秋日露营装备清单',
      meta: {
        opsDraft: {
          accountId: 'xhs-main', accountName: '小红书创作号', platform: 'xiaohongshu',
          spaceName: 'dsh:acct:xhs-main', title: '秋日露营装备清单', summary: '实拍 6 张图文 + 种草话题标签',
          mediaFiles: ['cover.png', 'clip.mp4'], pageUrl: 'https://creator.xiaohongshu.com/publish/publish',
          screenshotUrl: '/api/browser-checks/ops-123456.png', hasPublishTarget: true,
        },
      },
    }
    expect(canRenderDeliveryReceipt(entry)).toBe(false)

    const host = await mount(React.createElement(SecretaryFeed, {
      feed: [entry], secretaryStreamText: '', secretaryTools: [],
      onOpenFocus, onSendPlanFeedback: onFollowUp,
    }))
    await flush()

    const card = host.querySelector('[data-testid="ops-draft-card"]')
    expect(card).toBeTruthy()
    expect(card!.textContent).toContain('上架前预览拍板')
    expect(card!.textContent).toContain('小红书 · 小红书创作号')
    expect(card!.textContent).toContain('cover.png, clip.mp4')
    const img = card!.querySelector('img.ops-draft-shot') as HTMLImageElement | null
    expect(img).toBeTruthy()
    expect(img!.src).toBe('blob:http://127.0.0.1/ops-preview-1')

    await clickBtn(findBtn(host, '前往审批拍板'))
    expect(onOpenFocus).toHaveBeenCalledTimes(1)
    await clickBtn(findBtn(host, '继续修改文案'))
    expect(onFollowUp).toHaveBeenCalledWith(expect.stringContaining('秋日露营装备清单'))

    await cleanups.pop()!()
    expect(revokeUrlMock).toHaveBeenCalledWith('blob:http://127.0.0.1/ops-preview-1')
  })
})
