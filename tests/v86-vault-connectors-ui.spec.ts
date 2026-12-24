// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectorPreset, PublicConnectorView } from '../app/src/types.ts'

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

const PRESETS: ConnectorPreset[] = [
  { id: 'github', name: 'GitHub', baseUrl: 'https://api.github.com', authKind: 'bearer', probePath: '/user', permissionsHint: 'read:user' },
  { id: 'cloudflare', name: 'Cloudflare', baseUrl: 'https://api.cloudflare.com/client/v4', authKind: 'bearer', probePath: '/user/tokens/verify' },
  { id: 'vercel', name: 'Vercel', baseUrl: 'https://api.vercel.com', authKind: 'bearer', probePath: '/v2/user' },
  { id: 'custom', name: 'Custom', baseUrl: '', authKind: 'bearer', probePath: '/' },
]

const ITEMS: PublicConnectorView[] = [
  {
    id: 'gh-tok', name: 'GitHub Token', preset: 'custom', kind: 'token',
    baseUrl: 'vault://token/gh-tok', authKind: 'bearer', probePath: '/',
    allowPrivateHost: false, readOnly: true, enabled: true,
    secretConfigured: true, secretMasked: '***1111', envVarName: 'GITHUB_TOKEN',
    tokenFormat: 'token', serviceHint: 'github.com',
    referencedBy: [
      { kind: 'connector', id: 'github', name: 'github' },
      { kind: 'mcp', id: 'context7', name: 'context7' },
    ],
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'orphan-tok', name: 'Unused Token', preset: 'custom', kind: 'token',
    baseUrl: 'vault://token/orphan-tok', authKind: 'bearer', probePath: '/',
    allowPrivateHost: false, readOnly: true, enabled: true,
    secretConfigured: true, secretMasked: '***2222', tokenFormat: 'json',
    referencedBy: [],
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'mtls-prod', name: 'Prod mTLS Cert', preset: 'custom', kind: 'tls',
    baseUrl: 'vault://tls/mtls-prod', authKind: 'none', probePath: '/',
    allowPrivateHost: false, readOnly: true, enabled: true,
    secretConfigured: true, secretMasked: 'key:**33', secondaryConfigured: true, secondaryMasked: 'crt:**44',
    caConfigured: true, caMasked: 'ca:**55', serviceHint: '*.internal.example',
    referencedBy: [],
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'github', name: 'GitHub API', preset: 'github', kind: 'http',
    baseUrl: 'https://api.github.com', authKind: 'bearer', probePath: '/user',
    allowPrivateHost: false, readOnly: true, enabled: true,
    secretConfigured: true, secretMasked: '***1111', secretRefId: 'gh-tok', tlsRefId: 'mtls-prod',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'ssh-hk', name: 'HK Server', preset: 'custom', kind: 'ssh',
    baseUrl: 'ssh://root@10.0.0.1:22', authKind: 'none', probePath: '/',
    allowPrivateHost: true, readOnly: true, enabled: true,
    secretConfigured: true, secretMasked: 'pem:**99',
    sshHost: '10.0.0.1', sshPort: 22, sshUser: 'root', sshAuthType: 'private_key',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  },
]

const cleanups: Array<() => void | Promise<void>> = []

async function mount(node: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  cleanups.push(async () => {
    await React.act(async () => { root.unmount() })
    host.remove()
  })
  await React.act(async () => { root.render(node) })
  await React.act(async () => { await Promise.resolve(); await Promise.resolve() })
  return host
}

function setValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  if (el.tagName === 'INPUT') el.dispatchEvent(new Event('change', { bubbles: true }))
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

describe('v86 Vault & Connectors UI separation', () => {
  it('1. SettingsVaultPanel lists only token/tls, hides vault:// & tls readonly lock, protects referenced delete, and shows overview', async () => {
    const { api } = await loadMod<{ api: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api.ts')
    const { apiExt } = await loadMod<{ apiExt: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api-ext.ts')
    const { SettingsVaultPanel } = await loadMod<{ SettingsVaultPanel: unknown }>('app/src/components/governance/SettingsVaultPanel.tsx')

    vi.spyOn(api, 'listConnectorPresets').mockResolvedValue(PRESETS)
    vi.spyOn(api, 'listConnectors').mockResolvedValue(ITEMS)
    const delSpy = vi.spyOn(api, 'deleteConnector').mockResolvedValue({ ok: true, items: ITEMS.filter(x => x.id !== 'orphan-tok') })
    vi.spyOn(apiExt, 'getVaultOverview').mockResolvedValue({
      entries: [
        { domain: 'vault', ownerId: 'gh-tok', ownerName: 'GitHub Token', slot: 'secret', masked: '***1111', configured: true },
        { domain: 'provider', ownerId: 'openai', ownerName: 'OpenAI', slot: 'apiKey', masked: '***abcd', configured: true },
        { domain: 'mcp', ownerId: 'context7', ownerName: 'Context7', slot: 'Authorization', masked: '***4321', configured: true },
        { domain: 'system', ownerId: 'web-search', ownerName: '联网搜索', slot: 'apiKey', masked: '***8888', configured: true },
      ],
    })

    const messages: string[] = []
    const host = await mount(React.createElement(SettingsVaultPanel, { onMessage: (m: string) => messages.push(m) }))

    expect(host.querySelector('[data-setting-id="vault-panel"]')).toBeTruthy()
    expect(host.textContent).toContain('GitHub Token')
    expect(host.textContent).toContain('Prod mTLS Cert')
    expect(host.textContent).toContain('X.509 双向证书')
    expect(host.textContent).not.toContain('GitHub API')
    expect(host.textContent).not.toContain('HK Server')
    expect(host.textContent).not.toContain('vault://')
    expect(host.innerHTML).not.toContain('vault://')
    expect(host.innerHTML).not.toContain('style=')
    expect(host.textContent).toContain('被引用: github, context7')

    const rows = [...host.querySelectorAll('.gov-row')]
    const tlsRow = rows.find(r => r.textContent?.includes('Prod mTLS Cert'))!
    expect(tlsRow.querySelector('button[title="切换全局只读锁"]')).toBeNull()
    expect(tlsRow.textContent).not.toContain('只读锁')

    const tokRow = rows.find(r => r.textContent?.includes('GitHub Token'))!
    expect(tokRow.querySelector('button[title="切换全局只读锁"]')).toBeTruthy()
    const refDelBtn = tokRow.querySelector('button[aria-label="删除 gh-tok"]') as HTMLButtonElement
    expect(refDelBtn.disabled).toBe(true)

    const overview = host.querySelector('[data-testid="vault-managed-overview"]')!
    expect(overview.textContent).toContain('模型接口')
    expect(overview.textContent).toContain('OpenAI')
    expect(overview.textContent).toContain('MCP 服务')
    expect(overview.textContent).toContain('***abcd')
    expect(overview.textContent).not.toContain('vault://')

    const orphanDelBtn = host.querySelector('button[aria-label="删除 orphan-tok"]') as HTMLButtonElement
    await React.act(async () => { orphanDelBtn.click() })
    const confirmBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === '确认删除')!
    await React.act(async () => { confirmBtn.click(); await Promise.resolve() })
    expect(delSpy).toHaveBeenCalledWith('orphan-tok')

    const importTlsBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('导入证书'))!
    await React.act(async () => { importTlsBtn.click() })
    const dialog = host.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('CA 根证书 PEM')
    expect(dialog.textContent).not.toContain('仅限只读')
    expect(dialog.textContent).not.toContain('API 接口')
    expect(dialog.textContent).not.toContain('SSH 服务器连接')
  })

  it('2. ConnectorsTab separates http/ssh & MCP, modal selects secretRefId/tlsRefId, and McpServersPanel binds secretRefId', async () => {
    const { api } = await loadMod<{ api: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api.ts')
    const { apiExt } = await loadMod<{ apiExt: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api-ext.ts')
    const { ConnectorsTab } = await loadMod<{ ConnectorsTab: unknown }>('app/src/components/governance/ConnectorsTab.tsx')

    vi.spyOn(api, 'listConnectorPresets').mockResolvedValue(PRESETS)
    vi.spyOn(api, 'listConnectors').mockResolvedValue(ITEMS)
    const saveConnSpy = vi.spyOn(api, 'saveConnector').mockResolvedValue({ connector: ITEMS[3]!, items: ITEMS })
    vi.spyOn(api, 'testConnector').mockResolvedValue({ ok: true, status: 200, latencyMs: 12 })
    vi.spyOn(apiExt, 'listMcpServers').mockResolvedValue({
      servers: [{
        name: 'ctx', transport: 'stdio', command: 'npx', args: ['ctx'],
        envMasked: {}, headersMasked: {}, secretRefId: 'gh-tok', secretRefEnv: 'GITHUB_TOKEN',
        enabled: true, exposure: 'deferred',
      }],
      errors: [],
    })
    const saveMcpSpy = vi.spyOn(apiExt, 'saveMcpServer').mockResolvedValue({ server: { name: 'docs' }, servers: [], errors: [] })

    const host = await mount(React.createElement(ConnectorsTab, { onMessage: () => {} }))

    expect(host.textContent).toContain('API 与 SSH 连接器')
    expect(host.textContent).toContain('MCP 外部软件')
    expect(host.textContent).toContain('安全存储')
    expect(host.textContent).toContain('GitHub API')
    expect(host.textContent).toContain('HK Server')
    expect(host.textContent).toContain('引用凭据: gh-tok')
    expect(host.textContent).toContain('mTLS: mtls-prod')
    expect(host.textContent).not.toContain('Prod mTLS Cert')
    expect(host.textContent).not.toContain('Unused Token')
    expect(host.textContent).not.toContain('存入网站 Token')
    expect(host.textContent).not.toContain('存入 TLS 证书私钥对')
    expect(host.innerHTML).not.toContain('style=')

    const urlBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('输入 URL'))!
    await React.act(async () => { urlBtn.click() })
    const dialog = host.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('API 接口 (URL + Key)')
    expect(dialog.textContent).toContain('SSH 服务器连接')
    expect(dialog.textContent).not.toContain('TLS 客户端证书对')

    const urlInput = dialog.querySelector('input[aria-label="API Base URL"]') as HTMLInputElement
    await React.act(async () => { setValue(urlInput, 'https://api.example.com') })

    const refModeBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('复用安全存储凭据'))!
    await React.act(async () => { refModeBtn.click() })
    const refSelect = dialog.querySelector('select[aria-label="复用安全存储凭据"]') as HTMLSelectElement
    await React.act(async () => { setValue(refSelect, 'gh-tok') })

    const tlsSelect = dialog.querySelector('select[aria-label="mTLS 客户端证书"]') as HTMLSelectElement
    await React.act(async () => { setValue(tlsSelect, 'mtls-prod') })

    const submitBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('保存并测连通'))!
    await React.act(async () => { submitBtn.click(); await Promise.resolve(); await Promise.resolve() })
    expect(saveConnSpy).toHaveBeenCalledWith(
      'api-example-com',
      expect.objectContaining({ kind: 'http', secretRefId: 'gh-tok', tlsRefId: 'mtls-prod' }),
    )

    const mcpTabBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'MCP 外部软件')!
    await React.act(async () => { mcpTabBtn.click(); await Promise.resolve() })
    expect(host.textContent).toContain('引用凭据: gh-tok')

    const addMcpBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新增 MCP 服务'))!
    await React.act(async () => { addMcpBtn.click() })
    const nameInput = host.querySelector('input[placeholder*="服务标识"]') as HTMLInputElement
    const cmdInput = host.querySelector('input[placeholder*="command"]') as HTMLInputElement
    const mcpRefSelect = host.querySelector('select[aria-label="绑定安全存储凭据"]') as HTMLSelectElement
    await React.act(async () => {
      setValue(nameInput, 'docs')
      setValue(cmdInput, 'npx')
      setValue(mcpRefSelect, 'gh-tok')
    })
    const saveMcpBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === '保存服务')!
    await React.act(async () => { saveMcpBtn.click(); await Promise.resolve() })
    expect(saveMcpSpy).toHaveBeenCalledWith(
      'docs',
      expect.objectContaining({ secretRefId: 'gh-tok', secretRefEnv: 'GITHUB_TOKEN' }),
    )
  })

  it('3. ConnectorPromptCard renders dual semantics for vault cards vs connector cards', async () => {
    const { ConnectorPromptCard } = await loadMod<{ ConnectorPromptCard: unknown }>('app/src/components/timeline/ConnectorPromptCard.tsx')
    const host = await mount(React.createElement(
      'div',
      null,
      React.createElement(ConnectorPromptCard, {
        prompt: { id: 'new-tok', name: 'OpenRouter Key', kind: 'token', baseUrl: 'vault://token/new-tok', envVarName: 'OPENROUTER_API_KEY' },
        connectors: ITEMS,
        onConnect: () => {},
      }),
      React.createElement(ConnectorPromptCard, {
        prompt: { id: 'mtls-prod', name: 'Prod mTLS', kind: 'tls', baseUrl: 'vault://tls/mtls-prod', serviceHint: '*.prod.local' },
        connectors: ITEMS,
        onConnect: () => {},
      }),
      React.createElement(ConnectorPromptCard, {
        prompt: { id: 'new-api', name: 'Stripe API', kind: 'http', baseUrl: 'https://api.stripe.com/v1' },
        connectors: ITEMS,
        onConnect: () => {},
      }),
      React.createElement(ConnectorPromptCard, {
        prompt: { id: 'ssh-hk', name: 'HK Server', kind: 'ssh', sshHost: '10.0.0.1', sshPort: 22, sshUser: 'root' },
        connectors: ITEMS,
        onConnect: () => {},
      }),
    ))

    const cards = [...host.querySelectorAll('.conn-prompt-card')]
    expect(cards).toHaveLength(4)
    expect(cards[0]!.textContent).toContain('安全存储 · TOKEN')
    expect(cards[0]!.textContent).toContain('存入保险箱')
    expect(cards[0]!.textContent).not.toContain('vault://')

    expect(cards[1]!.textContent).toContain('安全存储 · TLS')
    expect(cards[1]!.textContent).toContain('更换凭据')
    expect(cards[1]!.textContent).not.toContain('vault://')
    expect(cards[1]!.textContent).not.toContain('默认只读')

    expect(cards[2]!.textContent).toContain('API 连接器')
    expect(cards[2]!.textContent).toContain('连接服务')
    expect(cards[2]!.textContent).toContain('https://api.stripe.com')

    expect(cards[3]!.textContent).toContain('SSH 连接器')
    expect(cards[3]!.textContent).toContain('配置连接')
    expect(host.innerHTML).not.toContain('style=')
  })
})
