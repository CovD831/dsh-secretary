// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, ApprovalGrant, PublicConnectorView, WatchItem, WorkflowRecipe } from '../app/src/types.ts'

interface MockMcpServer {
  readonly name: string
  readonly transport: 'stdio' | 'http'
  readonly command?: string
  readonly url?: string
  readonly envMasked: Readonly<Record<string, string>>
  readonly headersMasked: Readonly<Record<string, string>>
  readonly enabled: boolean
  readonly exposure: 'codemode' | 'deferred' | 'direct' | 'hidden'
}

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

interface FetchCall { url: string; method: string; body?: Record<string, unknown> }

function makeFixtures() {
  const grants: ApprovalGrant[] = [
    { id: 'gr-conn', scope: 'persistent', grantKey: 'connector:gh:write', label: 'GitHub 创建 PR', toolName: 'connector_call', createdAt: '2026-12-24T00:00:00Z', hitCount: 3 },
    { id: 'gr-ssh', scope: 'thread', grantKey: 'connector-ssh:prod:exec', label: '生产机执行重启', toolName: 'connector_ssh', createdAt: '2026-12-24T00:00:00Z', hitCount: 1 },
    { id: 'gr-bash', scope: 'thread', grantKey: 'bash:pnpm test', label: '运行 pnpm test', toolName: 'bash', createdAt: '2026-12-24T00:00:00Z', hitCount: 7 },
    { id: 'gr-edit', scope: 'persistent', grantKey: 'edit:src/', label: '编辑 src 目录', toolName: 'edit', createdAt: '2026-12-24T00:00:00Z', hitCount: 4 },
    { id: 'gr-mcp', scope: 'persistent', grantKey: 'tool:mcp__linear__create_issue', label: 'Linear 建单', toolName: 'mcp__linear__create_issue', createdAt: '2026-12-24T00:00:00Z', hitCount: 2 },
  ]
  const connectors: PublicConnectorView[] = [
    { id: 'gh', name: 'GitHub', kind: 'http', preset: 'github', baseUrl: 'https://api.github.com', authKind: 'bearer', probePath: '/user', allowPrivateHost: false, readOnly: true, enabled: true, secretConfigured: true, createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z' },
    { id: 'ssh-off', name: 'Dev SSH', kind: 'ssh', preset: 'custom', baseUrl: 'ssh://dev', authKind: 'none', probePath: '', allowPrivateHost: true, readOnly: false, enabled: false, secretConfigured: true, createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z' },
    { id: 'tok-only', name: 'Vercel Token', kind: 'token', preset: 'vercel', baseUrl: 'vault://token/vercel', authKind: 'bearer', probePath: '', allowPrivateHost: false, readOnly: true, enabled: true, secretConfigured: true, createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z' },
  ]
  const mcpServers: MockMcpServer[] = [
    { name: 'linear', transport: 'http', url: 'https://mcp.linear.app', envMasked: {}, headersMasked: {}, enabled: true, exposure: 'direct' },
    { name: 'figma', transport: 'stdio', command: 'npx', envMasked: {}, headersMasked: {}, enabled: false, exposure: 'deferred' },
  ]
  const watches: WatchItem[] = [
    { id: 'wt-1', title: '盯紧 CI 构建', kind: 'url', status: 'active', urgency: 'now', intervalMs: 60000, triggerCount: 0, createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z' },
    { id: 'wt-done', title: '旧巡检', kind: 'reminder', status: 'done', urgency: 'digest', intervalMs: 60000, triggerCount: 1, createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z' },
  ]
  const workflows: WorkflowRecipe[] = [
    { id: 'wf-1', name: '发版自检', description: '跑测试并生成变更摘要', enabled: true, steps: [] },
    { id: 'wf-off', name: '草稿流程', description: '未启用', enabled: false, steps: [] },
  ]
  return { grants, connectors, mcpServers, watches, workflows }
}

function setupMockServer() {
  const state = makeFixtures()
  const calls: FetchCall[] = []
  const confirmSpy = vi.fn(() => { throw new Error('window.confirm must never be called') })
  vi.stubGlobal('confirm', confirmSpy)
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) as Record<string, unknown> : undefined
    calls.push({ url, method, body })
    if (url.endsWith('/api/grants') && method === 'GET') {
      return new Response(JSON.stringify({ items: state.grants }), { status: 200 })
    }
    if (url.includes('/api/grants?') && method === 'DELETE') {
      const clearedCount = state.grants.length
      state.grants.length = 0
      return new Response(JSON.stringify({ ok: true, items: [], clearedCount, approvalMode: 'smart-auto' }), { status: 200 })
    }
    if (url.endsWith('/api/grants') && method === 'DELETE') {
      const clearedCount = state.grants.length
      state.grants.length = 0
      return new Response(JSON.stringify({ ok: true, items: [], clearedCount }), { status: 200 })
    }
    if (url.includes('/api/grants/') && method === 'DELETE') {
      const id = decodeURIComponent(url.split('/api/grants/')[1] ?? '')
      const idx = state.grants.findIndex(g => g.id === id)
      if (idx >= 0) state.grants.splice(idx, 1)
      return new Response(JSON.stringify({ ok: true, items: [...state.grants] }), { status: 200 })
    }
    if (url.endsWith('/api/connectors') && method === 'GET') {
      return new Response(JSON.stringify({ items: state.connectors }), { status: 200 })
    }
    if (url.includes('/api/connectors/') && method === 'PUT') {
      const id = decodeURIComponent(url.split('/api/connectors/')[1] ?? '')
      const idx = state.connectors.findIndex(c => c.id === id)
      if (idx >= 0 && body) state.connectors[idx] = { ...state.connectors[idx], ...body } as PublicConnectorView
      return new Response(JSON.stringify({ connector: state.connectors[idx], items: [...state.connectors] }), { status: 200 })
    }
    if (url.endsWith('/api/mcp/servers') && method === 'GET') {
      return new Response(JSON.stringify({ servers: state.mcpServers, errors: [] }), { status: 200 })
    }
    if (url.includes('/api/mcp/servers/') && url.endsWith('/enabled') && method === 'POST') {
      const name = decodeURIComponent(url.split('/api/mcp/servers/')[1]!.replace('/enabled', ''))
      const idx = state.mcpServers.findIndex(s => s.name === name)
      const cur = state.mcpServers[idx]
      if (cur && typeof body?.enabled === 'boolean') state.mcpServers[idx] = { ...cur, enabled: body.enabled }
      return new Response(JSON.stringify({ server: state.mcpServers[idx], servers: [...state.mcpServers], errors: [] }), { status: 200 })
    }
    if (url.startsWith('/api/watches') && method === 'GET') {
      return new Response(JSON.stringify({ items: state.watches.filter(w => w.status !== 'done' && w.status !== 'cancelled') }), { status: 200 })
    }
    if (url.includes('/api/watches/') && url.endsWith('/resolve') && method === 'POST') {
      const id = decodeURIComponent(url.split('/api/watches/')[1]!.replace('/resolve', ''))
      const idx = state.watches.findIndex(w => w.id === id)
      const cur = state.watches[idx]
      if (cur) state.watches[idx] = { ...cur, status: 'cancelled' }
      return new Response(JSON.stringify({ watch: state.watches[idx] }), { status: 200 })
    }
    if (url.includes('/api/workflows/') && url.endsWith('/enabled') && method === 'POST') {
      const id = decodeURIComponent(url.split('/api/workflows/')[1]!.replace('/enabled', ''))
      const idx = state.workflows.findIndex(w => w.id === id)
      const cur = state.workflows[idx]
      if (cur && typeof body?.enabled === 'boolean') state.workflows[idx] = { ...cur, enabled: body.enabled }
      return new Response(JSON.stringify({ recipe: state.workflows[idx] }), { status: 200 })
    }
    if (url.endsWith('/api/settings') && method === 'PATCH') {
      return new Response(JSON.stringify({ workspaces: [], ...body }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }))
  return { state, calls, confirmSpy }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function mountPanel(settings: AppSettings, workflows: WorkflowRecipe[]) {
  const { SettingsPermissionsPanel } = await loadMod<{ SettingsPermissionsPanel: (p: Record<string, unknown>) => unknown }>(
    'app/src/components/governance/SettingsPermissionsPanel.tsx',
  )
  const onMessage = vi.fn()
  const onRefresh = vi.fn()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => {
    root.render(React.createElement(SettingsPermissionsPanel, { settings, workflows, onMessage, onRefresh }))
  })
  await React.act(async () => { await new Promise(r => setTimeout(r, 10)) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, onMessage, onRefresh }
}

describe('v86 unified permissions center panel', () => {
  it('displays accurate counts for all 4 execution surfaces and supports expand, toggle readOnly, and single-grant revoke', async () => {
    const { state, calls } = setupMockServer()
    const { host, onRefresh } = await mountPanel({ workspaces: [], approvalMode: 'smart-auto' }, state.workflows)

    expect(host.querySelector('[data-testid="perm-surface-count-connectors"]')?.textContent).toBe('3')
    expect(host.querySelector('[data-testid="perm-surface-count-local"]')?.textContent).toBe('2')
    expect(host.querySelector('[data-testid="perm-surface-count-mcp"]')?.textContent).toBe('2')
    expect(host.querySelector('[data-testid="perm-surface-count-automation"]')?.textContent).toBe('2')

    await React.act(async () => { ;(host.querySelector('[data-testid="perm-surface-toggle-connectors"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="perm-conn-row-tok-only"]')).toBeNull()
    expect(host.querySelector('[data-testid="perm-conn-ro-gh"]')?.textContent).toContain('只读锁')

    await React.act(async () => { ;(host.querySelector('[data-testid="perm-conn-ro-gh"]') as HTMLButtonElement).click() })
    expect(calls.some(c => c.method === 'PUT' && c.url.endsWith('/api/connectors/gh') && c.body?.readOnly === false)).toBe(true)
    expect(host.querySelector('[data-testid="perm-conn-ro-gh"]')?.textContent).toContain('可写')

    await React.act(async () => { ;(host.querySelector('[data-testid="perm-surface-toggle-local"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="perm-grant-row-gr-bash"]')?.textContent).toContain('本会话')
    expect(host.querySelector('[data-testid="perm-grant-row-gr-bash"]')?.textContent).toContain('命中 7 次')
    expect(host.querySelector('[data-testid="perm-grant-row-gr-edit"]')?.textContent).toContain('长期记住')

    await React.act(async () => { ;(host.querySelector('[data-testid="perm-revoke-grant-gr-bash"]') as HTMLButtonElement).click() })
    expect(calls.some(c => c.method === 'DELETE' && c.url.endsWith('/api/grants/gr-bash'))).toBe(true)
    expect(host.querySelector('[data-testid="perm-surface-count-local"]')?.textContent).toBe('1')

    await React.act(async () => { ;(host.querySelector('[data-testid="perm-surface-toggle-mcp"]') as HTMLButtonElement).click() })
    await React.act(async () => { ;(host.querySelector('[data-testid="perm-mcp-en-linear"]') as HTMLButtonElement).click() })
    expect(calls.some(c => c.method === 'POST' && c.url.endsWith('/api/mcp/servers/linear/enabled') && c.body?.enabled === false)).toBe(true)
    expect(host.querySelector('[data-testid="perm-surface-count-mcp"]')?.textContent).toBe('1')

    await React.act(async () => { ;(host.querySelector('[data-testid="perm-surface-toggle-automation"]') as HTMLButtonElement).click() })
    await React.act(async () => { ;(host.querySelector('[data-testid="perm-wf-disable-wf-1"]') as HTMLButtonElement).click() })
    await React.act(async () => { ;(host.querySelector('[data-testid="perm-watch-cancel-wt-1"]') as HTMLButtonElement).click() })
    expect(calls.some(c => c.method === 'POST' && c.url.endsWith('/api/workflows/wf-1/enabled') && c.body?.enabled === false)).toBe(true)
    expect(calls.some(c => c.method === 'POST' && c.url.endsWith('/api/watches/wt-1/resolve') && c.body?.action === 'cancel')).toBe(true)
    expect(host.querySelector('[data-testid="perm-surface-count-automation"]')?.textContent).toBe('0')
    expect(onRefresh).toHaveBeenCalled()
  })

  it('switches global approvalMode via SegmentedControl and saves maxTaskTokens via PATCH /api/settings', async () => {
    const { state, calls } = setupMockServer()
    const { host, onRefresh } = await mountPanel({ workspaces: [], approvalMode: 'smart-auto', maxTaskTokens: 80000 }, state.workflows)

    await React.act(async () => {
      ;(host.querySelector('[data-testid="permissions-approval-seg-full-trust"]') as HTMLButtonElement).click()
    })
    expect(calls.some(c => c.method === 'PATCH' && c.url.endsWith('/api/settings') && c.body?.approvalMode === 'full-trust')).toBe(true)
    expect((host.querySelector('[data-testid="permissions-approval-seg-full-trust"]') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true')
    expect(onRefresh).toHaveBeenCalledTimes(1)

    expect(host.querySelector('[data-testid="permissions-save-tokens"]')).toBeNull()
    const tokenInput = host.querySelector('[data-testid="permissions-max-tokens"]') as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await React.act(async () => {
      tokenInput.focus()
      setter.call(tokenInput, '150000')
      tokenInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await React.act(async () => {
      tokenInput.blur()
    })
    expect(calls.some(c => c.method === 'PATCH' && c.url.endsWith('/api/settings') && c.body?.maxTaskTokens === 150000)).toBe(true)
    expect(onRefresh).toHaveBeenCalledTimes(2)

    await React.act(async () => {
      tokenInput.focus()
      setter.call(tokenInput, '200000')
      tokenInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await React.act(async () => {
      tokenInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await React.act(async () => {
      tokenInput.blur()
    })
    const tokPatches = calls.filter(c => c.method === 'PATCH' && c.url.endsWith('/api/settings') && c.body?.maxTaskTokens === 200000)
    expect(tokPatches).toHaveLength(1)
    expect(onRefresh).toHaveBeenCalledTimes(3)
  })

  it('requires in-place two-step confirmation before calling DELETE /api/grants?resetApprovalMode=1', async () => {
    const { state, calls, confirmSpy } = setupMockServer()
    const { host, onMessage, onRefresh } = await mountPanel({ workspaces: [], approvalMode: 'full-trust' }, state.workflows)

    await React.act(async () => { ;(host.querySelector('[data-testid="permissions-reset-trigger"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="permissions-reset-panel"]')).toBeTruthy()
    expect(calls.filter(c => c.method === 'DELETE')).toHaveLength(0)

    await React.act(async () => { ;(host.querySelector('[data-testid="permissions-reset-cancel"]') as HTMLButtonElement).click() })
    expect(host.querySelector('[data-testid="permissions-reset-panel"]')).toBeNull()
    expect(calls.filter(c => c.method === 'DELETE')).toHaveLength(0)

    await React.act(async () => { ;(host.querySelector('[data-testid="permissions-reset-trigger"]') as HTMLButtonElement).click() })
    const checkbox = host.querySelector('[data-testid="permissions-reset-mode-checkbox"]') as HTMLInputElement
    expect(checkbox.checked).toBe(true)

    await React.act(async () => { ;(host.querySelector('[data-testid="permissions-reset-confirm"]') as HTMLButtonElement).click() })
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(calls.some(c => c.method === 'DELETE' && c.url.endsWith('/api/grants?resetApprovalMode=1'))).toBe(true)
    expect(host.querySelector('[data-testid="perm-surface-count-local"]')?.textContent).toBe('0')
    expect(host.querySelector('[data-testid="perm-surface-count-connectors"]')?.textContent).toBe('1')
    expect(host.querySelector('[data-testid="perm-surface-count-mcp"]')?.textContent).toBe('1')
    expect((host.querySelector('[data-testid="permissions-approval-seg-smart-auto"]') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true')
    expect(onMessage).toHaveBeenCalledWith(expect.stringContaining('已清空 5 条'))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })
})
