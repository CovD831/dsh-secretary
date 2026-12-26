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

function flush() {
  return React.act(async () => { await new Promise(r => window.setTimeout(r, 15)) })
}

function jsonResp(data: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Element.prototype.scrollIntoView = vi.fn()
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn(async () => undefined) },
    configurable: true,
  })
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('v8.11 Plan A UI: SettingsInboundSignalsCard, McpServersPanel preset & InboundSignalCard', () => {
  it('api-inbound-signals sends X-DSH-Human-Reveal only on channel issue & rotate', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResp({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)
    const { inboundSignalsApi } = await loadMod<{
      inboundSignalsApi: {
        getOverview: () => Promise<unknown>
        updateConfig: (p: { allowRemote: boolean }) => Promise<unknown>
        issueChannel: (b: { name: string }) => Promise<unknown>
        rotateChannel: (id: string) => Promise<unknown>
      }
    }>('app/src/lib/api-inbound-signals.ts')

    await inboundSignalsApi.getOverview()
    await inboundSignalsApi.updateConfig({ allowRemote: true })
    await inboundSignalsApi.issueChannel({ name: 'ch-1' })
    await inboundSignalsApi.rotateChannel('ch-1')

    const hdrs = fetchMock.mock.calls.map(([, init]) =>
      Object.fromEntries(Object.entries(((init as RequestInit)?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
    )
    expect(hdrs[0]!['x-dsh-human-reveal']).toBeUndefined()
    expect(hdrs[1]!['x-dsh-human-reveal']).toBeUndefined()
    expect(hdrs[2]!['x-dsh-human-reveal']).toBe('1')
    expect(hdrs[3]!['x-dsh-human-reveal']).toBe('1')
  })

  it('SettingsInboundSignalsCard handles probe, MCP mount, allowRemote, token issuance banner & 2-step delete', async () => {
    let allowRemote = false
    let mcpCfg = { configured: false, enabled: false, url: 'http://127.0.0.1:8765/mcp' }
    let channels: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl), method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/api/inbound-signals/overview') && method === 'GET') {
        return jsonResp({
          config: { allowRemote }, channels, loopbackBase: 'http://127.0.0.1:3829',
          lanOrigins: ['http://192.168.1.10:3829'], matters: [{ id: 'wi-1', title: '客户群监听', status: 'tracking' }],
          imGatewayMcp: mcpCfg,
        })
      }
      if (url.endsWith('/api/inbound-signals/im-gateway/probe')) return jsonResp({ ok: true, status: 200, latencyMs: 8 })
      if (url.endsWith('/api/inbound-signals/im-gateway/setup-mcp')) {
        mcpCfg = { configured: true, enabled: true, url: 'http://127.0.0.1:8765/mcp' }
        return jsonResp({ ok: true, server: { name: 'im-gateway' } })
      }
      if (url.endsWith('/api/inbound-signals/config')) {
        allowRemote = Boolean((JSON.parse(String(init?.body ?? '{}')) as { allowRemote?: boolean }).allowRemote)
        return jsonResp({ config: { allowRemote } })
      }
      if (url.endsWith('/api/inbound-signals/channels') && method === 'POST') {
        const ch = {
          id: 'ch-abc123', name: 'Air 微信', sourceKind: 'im-gateway', tokenMask: 'dsh_sig_****9999',
          enabled: true, dailyLimit: 200, callsToday: 0, receivedCount: 0, createdAt: 't', updatedAt: 't',
        }
        channels = [ch]
        return jsonResp({ channel: ch, plaintextToken: 'dsh_sig_secret_9999', webhookPath: '/inbound/signals/ch-abc123' }, 201)
      }
      if (url.endsWith('/api/inbound-signals/channels/ch-abc123') && method === 'DELETE') {
        channels = []
        return jsonResp({ ok: true })
      }
      return jsonResp({})
    })
    vi.stubGlobal('fetch', fetchMock)

    const { SettingsInboundSignalsCard } = await loadMod<{ SettingsInboundSignalsCard: unknown }>('app/src/components/governance/SettingsInboundSignalsCard.tsx')
    const msgs: string[] = []
    const host = await mount(React.createElement(SettingsInboundSignalsCard, { onMessage: (m: string) => msgs.push(m) }))
    await flush()

    const details = [...host.querySelectorAll('details')].find(d => d.textContent?.includes('跨机局域网接入'))
    if (details) details.open = true

    expect(host.textContent).toContain('未接入')
    await clickBtn(findBtn(host, '测连通'))
    await flush()
    expect(host.textContent).toContain('已连通 8ms')

    await clickBtn(findBtn(host, '一键挂载查群服务'))
    await flush()
    expect(host.textContent).toContain('已挂载')

    const checkbox = host.querySelector('input[aria-label="允许局域网设备推送群聊信号"]') as HTMLInputElement
    await React.act(async () => { checkbox.click() })
    await flush()
    expect(allowRemote).toBe(true)

    const nameInput = host.querySelector('input[aria-label="入站通道名称"]') as HTMLInputElement
    await React.act(async () => { setInputVal(nameInput, 'Air 微信') })
    await clickBtn(findBtn(host, '签发入站令牌'))
    await flush()

    expect(host.textContent).toContain('dsh_sig_secret_9999')
    expect(host.textContent).toContain('http://192.168.1.10:3829/inbound/signals/ch-abc123')

    await clickBtn(host.querySelector('button[aria-label="删除 Air 微信"]'))
    expect(findBtn(host, '确认删除')).toBeTruthy()
    await clickBtn(findBtn(host, '确认删除'))
    await flush()
    expect(channels).toHaveLength(0)
  })

  it('McpServersPanel preset button prefills im-gateway Streamable HTTP deferred configuration', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResp({ servers: [], errors: [] })))
    const { McpServersPanel } = await loadMod<{ McpServersPanel: unknown }>('app/src/components/governance/McpServersPanel.tsx')
    const host = await mount(React.createElement(McpServersPanel, { onMessage: vi.fn(), vaultItems: [] }))
    await flush()

    await clickBtn(findBtn(host, '填入群聊网关预设'))
    const inputs = [...host.querySelectorAll('input')] as HTMLInputElement[]
    expect(inputs.some(i => i.value === 'im-gateway')).toBe(true)
    expect(inputs.some(i => i.value === 'http://127.0.0.1:8765/mcp')).toBe(true)
  })

  it('SecretaryFeed renders InboundSignalCard for P0 signals and digests with untrusted badge and follow-up action', async () => {
    const { SecretaryFeed } = await loadMod<{ SecretaryFeed: unknown }>('app/src/components/timeline/SecretaryFeed.tsx')
    const onSendPlanFeedback = vi.fn()
    const feed: FeedEntry[] = [
      {
        id: 'f-sig', at: '2026-12-26T10:00:00.000Z', role: 'system', kind: 'delivery',
        text: '【群聊信号 · P0】运维群：线上 502',
        meta: {
          inboundKind: 'signal', taint: 'untrusted', priority: 'P0', platform: 'wechat',
          chatName: '核心运维群', sender: '李四', title: '线上 502 报错', summary: '支付接口连续超时',
          rawExcerpt: '原始群聊原文摘录', channelName: 'Air 微信',
        },
      },
      {
        id: 'f-dig', at: '2026-12-26T10:30:00.000Z', role: 'system', kind: 'delivery',
        text: '【群聊摘要】上午 2 个群聊摘要',
        meta: {
          inboundKind: 'digest', taint: 'untrusted', headline: '上午 2 个群聊摘要',
          messageCount: 30, chatCount: 2, markdown: '## 详细汇总\n- 内容',
          items: [{ platform: 'qq', chatName: '发布协调群', messageCount: 18, summary: '周四发版', priority: 'P1' }],
        },
      },
    ]

    const host = await mount(React.createElement(SecretaryFeed, {
      feed, secretaryStreamText: '', secretaryTools: [], onSendPlanFeedback,
    }))

    expect(host.querySelector('[data-testid="inbound-signal-card"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="inbound-digest-card"]')).toBeTruthy()
    expect(host.textContent).toContain('P0 紧急群信号')
    expect(host.textContent).toContain('外部不可信源')
    expect(host.textContent).toContain('核心运维群')
    expect(host.textContent).toContain('群聊时段摘要')

    await clickBtn(findBtn(host, '交给总秘跟进'))
    expect(onSendPlanFeedback).toHaveBeenCalledTimes(1)
    expect(String(onSendPlanFeedback.mock.calls[0]?.[0] ?? '')).toContain('核心运维群')

    await clickBtn(findBtn(host, '让总秘提炼待办'))
    expect(onSendPlanFeedback).toHaveBeenCalledTimes(2)
  })
})
