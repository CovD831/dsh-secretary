// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...a: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void }
}
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const cleanups: Array<() => void | Promise<void>> = []
async function mount(node: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  await React.act(async () => { root.render(node) })
  await React.act(async () => { await Promise.resolve(); await Promise.resolve() })
  return host
}

beforeEach(() => { ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

describe('v8.13 [MECH-042] TailscaleGuideCard 前端引导与节点联动', () => {
  it('未安装态展示下载外链与 Homebrew 安装命令，不伪造在线状态', async () => {
    const { api } = await loadMod<{ api: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api.ts')
    const { TailscaleGuideCard } = await loadMod<{ TailscaleGuideCard: unknown }>('app/src/components/governance/TailscaleGuideCard.tsx')
    vi.spyOn(api, 'getTailscaleStatus').mockResolvedValue({
      cliAvailable: false, state: 'not_installed', peers: [], checkedAt: '2026-12-27T01:00:00.000Z',
    })

    const host = await mount(React.createElement(TailscaleGuideCard, {
      localPort: 4170, busy: false, onToast: vi.fn(), onError: vi.fn(),
    }))
    expect(host.textContent).toContain('未安装')
    const link = host.querySelector('a[href="https://tailscale.com/download"]')
    expect(link).not.toBeNull()
    expect(host.textContent).toContain('brew install --cask tailscale')
  })

  it('运行态支持将同网机器一键写入 SSH 连接器或加为 A2A 出站节点', async () => {
    const { api } = await loadMod<{ api: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api.ts')
    const { interconnectApi } = await loadMod<{ interconnectApi: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api-interconnect.ts')
    const { TailscaleGuideCard } = await loadMod<{ TailscaleGuideCard: unknown }>('app/src/components/governance/TailscaleGuideCard.tsx')

    vi.spyOn(api, 'getTailscaleStatus').mockResolvedValue({
      cliAvailable: true,
      state: 'running',
      tailnetName: 'demo@tailnet',
      self: { hostName: 'mbp', ips: ['100.67.10.2'], os: 'macOS' },
      peers: [
        { id: 'p1', hostName: 'macmini88', dnsName: 'macmini88.tailnet.ts.net', ips: ['100.120.2.88'], os: 'macOS', online: true },
      ],
      checkedAt: '2026-12-27T01:00:00.000Z',
    })
    const saveConnSpy = vi.spyOn(api, 'saveConnector').mockResolvedValue({ connector: {}, items: [] })
    const upsertPeerSpy = vi.spyOn(interconnectApi, 'upsertPeer').mockResolvedValue({ peer: {}, peers: [] })
    const onToast = vi.fn()

    const host = await mount(React.createElement(TailscaleGuideCard, {
      localPort: 4170, busy: false, onToast, onError: vi.fn(),
    }))
    expect(host.textContent).toContain('macmini88')
    expect(host.textContent).toContain('100.120.2.88')

    const sshBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('存为 SSH'))!
    await React.act(async () => { sshBtn.click() })
    const confirmSsh = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('确认写入 SSH'))!
    await React.act(async () => { confirmSsh.click(); await Promise.resolve() })
    expect(saveConnSpy).toHaveBeenCalledWith('ts-macmini88', expect.objectContaining({
      kind: 'ssh', sshHost: '100.120.2.88', sshUser: 'root', sshPort: 22, allowPrivateHost: true,
    }))

    const a2aBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('加为 A2A'))!
    await React.act(async () => { a2aBtn.click() })
    const confirmA2a = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('确认加入 A2A'))!
    await React.act(async () => { confirmA2a.click(); await Promise.resolve() })
    expect(upsertPeerSpy).toHaveBeenCalledWith('ts-macmini88', expect.objectContaining({
      name: 'macmini88',
      cardUrl: 'http://100.120.2.88:4170/.well-known/agent-card.json',
      envoyUrl: 'http://100.120.2.88:4170/a2a',
      allowPrivateHost: true,
    }))
    expect(onToast).toHaveBeenCalledTimes(2)
  })
})
