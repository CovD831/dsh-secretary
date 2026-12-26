// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RulingItem, ThreadRecord, WatchItem } from '../app/src/types.ts'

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

function setInputVal(el: HTMLInputElement | HTMLTextAreaElement, val: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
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

function findButtonByText(host: Element, label: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label)) as HTMLButtonElement | undefined
}

function flush() {
  return React.act(async () => { await new Promise(r => window.setTimeout(r, 15)) })
}

function makeJsonResponse(data: unknown, status = 200) {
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

describe('w16 H1-A/B interconnect & agent-pack UI + H2-1..4 UX/copy/mobile polish', () => {
  it('H1-A/B: api-interconnect sends X-DSH-Human-Reveal on grant issue and confirmed import', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => makeJsonResponse({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)
    const { interconnectApi } = await loadMod<{
      interconnectApi: {
        getOverview: () => Promise<unknown>
        updateConfig: (patch: Record<string, unknown>) => Promise<unknown>
        issueGrant: (body: Record<string, unknown>) => Promise<unknown>
        revokeGrant: (id: string) => Promise<unknown>
        exportAgentPack: (body: Record<string, unknown>) => Promise<unknown>
        importAgentPack: (body: { pack: unknown; dryRun: boolean; confirm?: boolean }) => Promise<unknown>
      }
    }>('app/src/lib/api-interconnect.ts')

    await interconnectApi.getOverview()
    await interconnectApi.updateConfig({ enabled: true })
    await interconnectApi.issueGrant({ name: 'peer-a', envoyId: 'default' })
    await interconnectApi.revokeGrant('gr-1')
    await interconnectApi.exportAgentPack({ name: 'demo-pack' })
    await interconnectApi.importAgentPack({ pack: { format: 'dsh-agent-pack/v1' }, dryRun: true })
    await interconnectApi.importAgentPack({ pack: { format: 'dsh-agent-pack/v1' }, dryRun: false, confirm: true })

    const calls = fetchMock.mock.calls.map(([u, init]) => ({
      url: String(u),
      method: (init?.method ?? 'GET').toUpperCase(),
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      ),
    }))
    expect(calls[0]).toMatchObject({ url: '/api/interconnect/overview', method: 'GET' })
    expect(calls[1]).toMatchObject({ url: '/api/interconnect/config', method: 'PATCH' })
    expect(calls[2]).toMatchObject({ url: '/api/interconnect/grants', method: 'POST' })
    expect(calls[2]!.headers['x-dsh-human-reveal']).toBe('1')
    expect(calls[3]).toMatchObject({ url: '/api/interconnect/grants/gr-1', method: 'DELETE' })
    expect(calls[4]).toMatchObject({ url: '/api/agent-pack/export', method: 'POST' })
    expect(calls[5]).toMatchObject({ url: '/api/agent-pack/import', method: 'POST' })
    expect(calls[5]!.headers['x-dsh-human-reveal']).toBeUndefined()
    expect(calls[6]).toMatchObject({ url: '/api/agent-pack/import', method: 'POST' })
    expect(calls[6]!.headers['x-dsh-human-reveal']).toBe('1')
  })

  it('H1-A/B: SettingsInterconnectCard supports A2A toggle, one-time grant token banner, revoke, and 2-step AgentPack flow', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = []
    let overviewEnabled = false
    let grants = [{
      id: 'gr-existing', name: '旧协作节点', envoyId: 'default', tokenMask: 'dsh_a2a_...1234',
      revoked: false, callsToday: 2, dailyCallLimit: 50,
    }]
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url)
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      )
      const body = typeof init?.body === 'string' ? init.body : undefined
      calls.push({ url: u, method, headers, body })

      if (u.endsWith('/api/interconnect/overview')) {
        return makeJsonResponse({
          config: { enabled: overviewEnabled, maxHops: 4, defaultWaitMs: 15000 },
          envoys: [{ id: 'default', name: '默认外交分身', description: '' }],
          grants,
          peers: [],
          tasks: [],
          agentCardUrl: '/.well-known/agent-card.json',
        })
      }
      if (u.endsWith('/api/interconnect/config') && method === 'PATCH') {
        const parsed = JSON.parse(body ?? '{}') as { enabled?: boolean }
        overviewEnabled = Boolean(parsed.enabled)
        return makeJsonResponse({ config: { enabled: overviewEnabled, maxHops: 4, defaultWaitMs: 15000 } })
      }
      if (u.endsWith('/api/interconnect/grants') && method === 'POST') {
        const g = { id: 'gr-new', name: '新节点', envoyId: 'default', tokenMask: 'dsh_a2a_...9999', revoked: false, callsToday: 0, dailyCallLimit: 50 }
        grants = [...grants, g]
        return makeJsonResponse({ grant: g, plaintextToken: 'dsh_a2a_secret_once_9999' }, 201)
      }
      if (u.includes('/api/interconnect/grants/') && method === 'DELETE') {
        const gid = u.split('/').pop()
        grants = grants.map(g => (g.id === gid ? { ...g, revoked: true } : g))
        return makeJsonResponse({ ok: true })
      }
      if (u.endsWith('/api/agent-pack/export')) {
        return makeJsonResponse({
          pack: { format: 'dsh-agent-pack/v1', name: '团队共享包', skills: [{ slug: 's1', content: 'hi' }], workflows: [], deposits: [], publicMemories: [] },
          summary: { name: '团队共享包', skills: ['s1'], workflows: [], deposits: [], publicMemoriesCount: 0 },
        })
      }
      if (u.endsWith('/api/agent-pack/import')) {
        const parsed = JSON.parse(body ?? '{}') as { dryRun?: boolean; confirm?: boolean }
        if (parsed.dryRun !== false || parsed.confirm !== true) {
          return makeJsonResponse({
            ok: true,
            preview: true,
            summary: { name: '团队共享包', skills: ['s1'], workflows: ['wf-1'], deposits: ['dp-1'], publicMemoriesCount: 2 },
          })
        }
        return makeJsonResponse({ ok: true, preview: false, report: { skillsImported: ['s1'] } })
      }
      return makeJsonResponse({ items: [], entries: [] })
    }))

    const { SettingsInterconnectCard } = await loadMod<{ SettingsInterconnectCard: unknown }>('app/src/components/governance/SettingsInterconnectCard.tsx')
    const onMessage = vi.fn()
    const host = await mount(React.createElement(SettingsInterconnectCard, { onMessage }))
    await flush()

    const root = host.querySelector('[data-setting-id="ops-interconnect"]')
    expect(root).toBeTruthy()
    expect(host.textContent).toContain('外部互联开关')

    const toggle = host.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(toggle.checked).toBe(false)
    await React.act(async () => { toggle.click() })
    await flush()
    expect(calls.some(c => c.url.endsWith('/api/interconnect/config') && c.method === 'PATCH')).toBe(true)

    const grantInput = host.querySelector('input[aria-label="访问令牌名称"]') as HTMLInputElement
    await React.act(async () => { setInputVal(grantInput, '新节点') })
    await clickBtn(findButtonByText(host, '签发访问令牌'))
    await flush()
    expect(host.textContent).toContain('dsh_a2a_secret_once_9999')
    const issueCall = calls.find(c => c.url.endsWith('/api/interconnect/grants') && c.method === 'POST')
    expect(issueCall?.headers['x-dsh-human-reveal']).toBe('1')

    await clickBtn(findButtonByText(host, '关闭'))
    expect(host.textContent).not.toContain('dsh_a2a_secret_once_9999')

    await clickBtn(findButtonByText(host, '撤销'))
    await flush()
    expect(calls.some(c => c.url.includes('/api/interconnect/grants/') && c.method === 'DELETE')).toBe(true)

    const packNameInput = host.querySelector('input[aria-label="能力分享包名称"]') as HTMLInputElement
    await React.act(async () => { setInputVal(packNameInput, '团队共享包') })
    await clickBtn(findButtonByText(host, '导出能力分享包'))
    await flush()
    const ta = host.querySelector('textarea[aria-label="能力分享包内容"]') as HTMLTextAreaElement
    expect(ta.value).toContain('dsh-agent-pack/v1')

    await clickBtn(findButtonByText(host, '校验与预览'))
    await flush()
    expect(host.textContent).toContain('技能 1')
    expect(host.textContent).toContain('工作流 1')
    expect(host.textContent).toContain('护栏沉淀 1')
    expect(host.textContent).toContain('公开记忆 2')

    await clickBtn(findButtonByText(host, '确认安全导入（默认停用）'))
    await flush()
    const confirmCall = calls.filter(c => c.url.endsWith('/api/agent-pack/import')).pop()
    expect(confirmCall?.headers['x-dsh-human-reveal']).toBe('1')
    expect(JSON.parse(confirmCall?.body ?? '{}')).toMatchObject({ dryRun: false, confirm: true })
  })

  it('H1-A/B: settings-catalog registers ops-interconnect under ops with Chinese/English/Pinyin keywords', async () => {
    const { searchSettingsCatalog } = await loadMod<{
      searchSettingsCatalog: (q: string) => ReadonlyArray<{ id: string; sectionId: string }>
    }>('app/src/lib/settings-catalog.ts')
    for (const q of ['a2a', 'interconnect', 'agentpack', '互联', '能力包', '令牌', 'hulian', 'nenglibao']) {
      const hits = searchSettingsCatalog(q)
      expect(hits.some(h => h.id === 'ops-interconnect' && h.sectionId === 'ops'), `query=${q}`).toBe(true)
    }
  })

  it('H1-A/B & H2-3: GovernanceModal mounts ops-interconnect in ops and updates advanced toggle copy with legacy title preserved', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url)
      if (u.includes('/api/patrol')) return makeJsonResponse({ jobs: [], customJobs: [], paused: false })
      if (u.includes('/api/doctor')) return makeJsonResponse({ checkedAt: '2026-12-26T00:00:00Z', summary: { ok: 0, warn: 0, fail: 0 }, checks: [] })
      if (u.includes('/api/storage/scan')) return makeJsonResponse({ generatedAt: '2026-12-26T00:00:00Z', totalBytes: 0, reclaimableBytes: 0, externalBytes: 0, memoryLooseObjects: 0, sqliteBytes: 0, sqliteWalBytes: 0, items: [] })
      if (u.includes('/api/notifications')) return makeJsonResponse({ items: [], logs: [] })
      return makeJsonResponse({ items: [], entries: [], config: { enabled: false }, envoys: [], grants: [], peers: [], tasks: [] })
    }))
    const { GovernanceModal } = await loadMod<{ GovernanceModal: unknown }>('app/src/components/governance/GovernanceModal.tsx')
    const baseProps = {
      initialTab: 'settings' as const,
      settings: { workspaces: [] },
      providers: [],
      harnesses: [],
      workflows: [],
      onToggleAdvanced: vi.fn(),
      onConsumeDraft: vi.fn(),
      onStartedWorkflow: vi.fn(),
      onClose: vi.fn(),
      onRefresh: vi.fn(),
    }

    const hostOff = await mount(React.createElement(GovernanceModal, { ...baseProps, advancedMode: false }))
    const btnOff = findButtonByText(hostOff, '高级工具：关')
    expect(btnOff).toBeTruthy()
    expect(btnOff?.getAttribute('title')).toContain('简洁模式')

    const hostOn = await mount(React.createElement(GovernanceModal, { ...baseProps, advancedMode: true }))
    const btnOn = findButtonByText(hostOn, '高级工具：开')
    expect(btnOn).toBeTruthy()
    expect(btnOn?.getAttribute('title')).toContain('高级工具已开')

    await clickBtn(hostOn.querySelector('[data-testid="gov-nav-ops"]'))
    await flush()
    expect(hostOn.querySelector('[data-setting-id="ops-interconnect"]')).toBeTruthy()
  })

  it('H2-1: ThreadErrorRescueBar suppresses clean server restart idle notice while keeping real errors visible', async () => {
    const { ThreadErrorRescueBar } = await loadMod<{ ThreadErrorRescueBar: unknown }>('app/src/components/timeline/ThreadErrorRescueBar.tsx')
    const baseThread: ThreadRecord = {
      id: 'th-r1', title: '测试', harness: 'pi', status: 'idle', canSteer: true,
      workDir: '/tmp/repo', editMode: 'in-place', createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:01:00Z',
    }
    const common = {
      busy: false, onRetry: vi.fn(async () => undefined), onThreadUpdated: vi.fn(), onToast: vi.fn(),
    }

    const h1 = await mount(React.createElement(ThreadErrorRescueBar, {
      ...common,
      thread: { ...baseThread, lastError: '服务重启，上轮执行已中断，已恢复待命' },
      timeline: [{ id: 'x-1', kind: 'error', createdAt: '2026-12-26T00:01:00Z', message: '服务重启，上轮执行已中断，已恢复待命' }],
    }))
    expect(h1.querySelector('[data-testid="thread-error-rescue-bar"]')).toBeNull()

    const h2 = await mount(React.createElement(ThreadErrorRescueBar, {
      ...common,
      thread: baseThread,
      timeline: [{ id: 'e-boot-123', kind: 'error', createdAt: '2026-12-26T00:01:00Z', message: '上轮中断' }],
    }))
    expect(h2.querySelector('[data-testid="thread-error-rescue-bar"]')).toBeNull()

    const h3 = await mount(React.createElement(ThreadErrorRescueBar, {
      ...common,
      thread: { ...baseThread, status: 'error', lastError: '服务重启，上轮执行已中断' },
      timeline: [{ id: 'e-boot-123', kind: 'error', createdAt: '2026-12-26T00:01:00Z', message: '服务重启，上轮执行已中断' }],
    }))
    expect(h3.querySelector('[data-testid="thread-error-rescue-bar"]')).toBeTruthy()

    const h4 = await mount(React.createElement(ThreadErrorRescueBar, {
      ...common,
      thread: { ...baseThread, status: 'idle', lastError: '模型连接超时' },
      timeline: [{ id: 'e-real-1', kind: 'error', createdAt: '2026-12-26T00:01:00Z', message: '模型连接超时' }],
    }))
    expect(h4.querySelector('[data-testid="thread-error-rescue-bar"]')).toBeTruthy()
  })

  it('H2-2: RulingDock forwards optional rejectReason note on secretary_ask option selection', async () => {
    const { RulingDock } = await loadMod<{ RulingDock: unknown }>('app/src/components/composer/RulingDock.tsx')
    const onResolveRuling = vi.fn(async () => undefined)
    const askRuling: RulingItem = {
      id: 'rl-ask-1',
      status: 'pending',
      kind: 'secretary_ask',
      question: '请选择方案',
      createdAt: '2026-12-26T00:00:00Z',
      options: [
        { id: 'opt-a', label: '保守方案', consequence: '保持现有兼容性' },
        { id: 'opt-b', label: '激进方案', consequence: '直接切换新行为' },
      ],
    }
    const host = await mount(React.createElement(RulingDock, {
      pendingRulings: [askRuling],
      queuedMessages: [],
      rejectReason: '优先保留兼容',
      onResolveRuling,
    }))
    expect(host.textContent).toContain('附带备注：优先保留兼容')
    await clickBtn(findButtonByText(host, '保守方案'))
    expect(onResolveRuling).toHaveBeenCalledWith('rl-ask-1', 'approve', false, undefined, 'opt-a', '优先保留兼容')
  })

  it('H2-4: FocusWatchSection adds aria-labels, mobile.css bumps .delivery-receipt targets to 44px, and orca-parity.css sets 560px starter list', async () => {
    const { FocusWatchSection } = await loadMod<{ FocusWatchSection: unknown }>('app/src/components/dock/FocusWatchSection.tsx')
    const watches: WatchItem[] = [{
      id: 'w-1', title: '盯构建状态', kind: 'reminder', urgency: 'now', status: 'triggered',
      intervalMs: 60_000, triggerCount: 1,
      createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:01:00Z',
    }]
    const host = await mount(React.createElement(FocusWatchSection, {
      watches, workItems: [], threads: [], workspaces: [],
      onOpenThread: vi.fn(), onRefreshFocus: vi.fn(), onToast: vi.fn(),
    }))
    expect(host.querySelector('button[aria-label="立即检查"]')).toBeTruthy()
    expect(host.querySelector('button[aria-label="标记完成"]')).toBeTruthy()
    expect(host.querySelector('button[aria-label="取消追踪"]')).toBeTruthy()

    const mobileCss = readFileSync(join(process.cwd(), 'app/src/styles/mobile.css'), 'utf8')
    const mediaBlock = mobileCss.slice(mobileCss.indexOf('@media (max-width: 767px)'))
    expect(mediaBlock).toContain('.delivery-receipt .btn-xs')
    expect(mediaBlock).toContain('.delivery-receipt-head .btn-xs')
    expect(mediaBlock).toMatch(/\.delivery-receipt[\s\S]*min-height:\s*44px/)
    expect(mediaBlock).toMatch(/\.delivery-receipt[\s\S]*min-width:\s*44px/)

    const orcaCss = readFileSync(join(process.cwd(), 'app/src/styles/orca-parity.css'), 'utf8')
    expect(orcaCss).toMatch(/\.starter-grid\.starter-card-list\s*\{[^}]*width:\s*min\(560px,\s*100%\)/)
  })
})
