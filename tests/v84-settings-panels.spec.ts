// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, HarnessProbe, ProviderSummary } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...a: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host }
}

function setTextVal(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function findBtn(root: Element, text: string): HTMLButtonElement {
  const btn = [...root.querySelectorAll('button')].find(b => b.textContent?.includes(text))
  if (!btn) throw new Error(`Button not found: ${text}`)
  return btn
}

function stubFetch() {
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) as Record<string, unknown> : undefined
    calls.push({ url, method, body })
    if (url.includes('/api/harnesses')) return new Response(JSON.stringify({ items: [] }), { status: 200 })
    if (url.includes('/api/providers/presets') || url.includes('/api/routing/pools')) return new Response(JSON.stringify({ items: [] }), { status: 200 })
    return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 })
  }))
  return calls
}

const sampleProviders: ProviderSummary[] = [
  { id: 'p1', name: 'P1', api: 'openai-completions', baseUrl: 'https://example.com/v1', keyConfigured: true, models: [{ id: 'gpt-5', name: 'GPT-5' }] },
]
const sampleHarnesses: HarnessProbe[] = [
  { id: 'pi', label: 'Pi', available: true, readiness: 'ready', authSource: 'byok' },
  { id: 'claude', label: 'Claude', available: true, version: '2.1.0', readiness: 'ready', authSource: 'native' },
]

describe('v84 settings panels', () => {
  it('SettingsPersonalizationPanel supports explicit save, discard, Cmd+S, and UTF-8 byte-overflow blocking', async () => {
    const calls = stubFetch()
    const { SettingsPersonalizationPanel } = await loadMod<{ SettingsPersonalizationPanel: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/SettingsPersonalizationPanel.tsx',
    )
    const settings: AppSettings = {
      workspaces: [],
      personalization: { nickname: 'Boss', occupation: 'Architect', about: 'Concise', globalInstructions: 'Rule A', applyToWorkers: true },
      review: { deliveryMode: 'always', advisorMode: 'pre-delivery', customRules: 'No any' },
    }
    const onMessage = vi.fn(), onRefresh = vi.fn()
    const { host } = await mountEl(React.createElement(SettingsPersonalizationPanel, { settings, onMessage, onRefresh }))

    expect(host.querySelector('[data-setting-id="personalization-about"]')).toBeTruthy()
    expect(host.querySelector('[data-setting-id="personalization-rules"]')).toBeTruthy()
    expect(host.querySelector('[data-setting-id="personalization-review-rules"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="personalization-dirty-pill"]')).toBeNull()

    const globalTa = host.querySelector('[data-testid="global-rules-input"]') as HTMLTextAreaElement
    const reviewTa = host.querySelector('[data-testid="review-rules-input"]') as HTMLTextAreaElement

    await React.act(async () => { setTextVal(globalTa, '测'.repeat(6000)) })
    expect(host.querySelector('[data-testid="personalization-dirty-pill"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="global-rules-bytes"]')?.textContent).toContain('18,000')
    expect(host.querySelector('[data-testid="personalization-overflow-error"]')).toBeTruthy()
    const saveBtn = findBtn(host, '保存个性化与规则')
    expect(saveBtn.disabled).toBe(true)

    await React.act(async () => { findBtn(host, '放弃修改').click() })
    expect(globalTa.value).toBe('Rule A')
    expect(host.querySelector('[data-testid="personalization-dirty-pill"]')).toBeNull()
    expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(0)

    await React.act(async () => { setTextVal(reviewTa, 'x'.repeat(8193)) })
    expect(findBtn(host, '保存个性化与规则').disabled).toBe(true)

    const workerCb = host.querySelector('input[type="checkbox"]') as HTMLInputElement
    await React.act(async () => {
      setTextVal(globalTa, 'Rule B')
      setTextVal(reviewTa, 'Check types')
      workerCb.click()
    })
    await React.act(async () => {
      globalTa.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }))
    })
    const patch = calls.find(c => c.method === 'PATCH' && c.url.endsWith('/api/settings'))
    expect(patch?.body).toEqual({
      personalization: { nickname: 'Boss', occupation: 'Architect', about: 'Concise', globalInstructions: 'Rule B', applyToWorkers: false },
      review: { deliveryMode: 'always', advisorMode: 'pre-delivery', customRules: 'Check types' },
    })
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('SettingsCompactionPanel validates token bounds, shows bindings, and persists compaction + review settings', async () => {
    const calls = stubFetch()
    const { SettingsCompactionPanel } = await loadMod<{ SettingsCompactionPanel: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/SettingsCompactionPanel.tsx',
    )
    const settings: AppSettings = {
      workspaces: [],
      models: { reviewer: { provider: 'p1', model: 'gpt-5' } },
      harnesses: { defaults: { diffReview: 'claude' } },
      compaction: { enabled: true, reserveTokens: 16384, cacheWarming: 'off' },
      review: { deliveryMode: 'auto', advisorMode: 'off', customRules: 'Keep me' },
    }
    const { host } = await mountEl(React.createElement(SettingsCompactionPanel, { settings, providers: sampleProviders, harnesses: sampleHarnesses, onMessage: vi.fn(), onRefresh: vi.fn() }))

    for (const id of ['compaction-auto', 'compaction-cache', 'review-delivery', 'review-advisor']) {
      expect(host.querySelector(`[data-setting-id="${id}"]`)).toBeTruthy()
    }
    const summary = host.querySelector('[data-testid="review-binding-summary"]')?.textContent ?? ''
    expect(summary).toContain('p1 / gpt-5')
    expect(summary).toContain('Claude')

    const numInputs = host.querySelectorAll('input[type="number"]')
    const reserveInput = numInputs[0] as HTMLInputElement
    const keepInput = numInputs[1] as HTMLInputElement
    expect([...host.querySelectorAll('button')].some(b => b.textContent?.includes('保存上下文与复核配置'))).toBe(false)
    await React.act(async () => {
      reserveInput.focus()
      setTextVal(reserveInput, '512')
      reserveInput.blur()
    })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('1024')
    expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(0)

    await React.act(async () => {
      reserveInput.focus()
      setTextVal(reserveInput, '12000')
      reserveInput.blur()
    })
    await React.act(async () => {
      keepInput.focus()
      setTextVal(keepInput, '24000')
      keepInput.blur()
    })
    await React.act(async () => {
      ;(host.querySelector('[data-testid="compaction-cache-seg-idle"]') as HTMLButtonElement).click()
    })
    await React.act(async () => {
      ;(host.querySelector('[data-testid="review-delivery-seg-always"]') as HTMLButtonElement).click()
    })
    await React.act(async () => {
      ;(host.querySelector('[data-testid="review-advisor-seg-pre-delivery"]') as HTMLButtonElement).click()
    })
    const patches = calls.filter(c => c.method === 'PATCH' && c.url.endsWith('/api/settings'))
    expect(patches.length).toBeGreaterThanOrEqual(4)
    expect(patches[patches.length - 1]?.body).toEqual({
      compaction: { enabled: true, reserveTokens: 12000, keepRecentTokens: 24000, cacheWarming: 'idle' },
      review: { deliveryMode: 'always', advisorMode: 'pre-delivery', customRules: 'Keep me' },
    })
  })

  it('SettingsWorkspacesPanel edits and persists advanced workspace fields via PUT /api/workspaces', async () => {
    const calls = stubFetch()
    const { SettingsWorkspacesPanel } = await loadMod<{ SettingsWorkspacesPanel: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/SettingsWorkspacesPanel.tsx',
    )
    const workspaces = [{ id: 'ws-a', repository: '/tmp/ws-a', baseBranch: 'main', editMode: 'worktree' as const, maxConcurrentCoding: 2 }]
    const { host } = await mountEl(React.createElement(SettingsWorkspacesPanel, { workspaces, onMessage: vi.fn(), onRefresh: vi.fn() }))
    expect(host.querySelector('[data-setting-id="workspaces-advanced"]')).toBeTruthy()

    const details = host.querySelector('[data-testid="ws-advanced-ws-a"]') as HTMLDetailsElement
    details.open = true
    const inputs = details.querySelectorAll('input')
    const textareas = details.querySelectorAll('textarea')
    await React.act(async () => {
      setTextVal(inputs[0] as HTMLInputElement, 'feat/')
      ;(details.querySelector('[data-testid="ws-isolation-ws-a-I3"]') as HTMLButtonElement).click()
      ;(details.querySelector('[data-testid="ws-approval-ws-a-always-ask"]') as HTMLButtonElement).click()
      setTextVal(inputs[1] as HTMLInputElement, 'pnpm install')
      setTextVal(textareas[0] as HTMLTextAreaElement, 'pnpm typecheck\n\npnpm test')
      setTextVal(textareas[1] as HTMLTextAreaElement, 'node_modules, .cache\ndist')
    })
    await React.act(async () => { findBtn(details, '保存高级配置').click() })

    const put = calls.find(c => c.method === 'PUT' && c.url.endsWith('/api/workspaces'))
    expect(put?.body).toEqual({
      workspaces: [{
        id: 'ws-a',
        repository: '/tmp/ws-a',
        baseBranch: 'main',
        editMode: 'worktree',
        maxConcurrentCoding: 2,
        verifyCommands: ['pnpm typecheck', 'pnpm test'],
        branchPrefix: 'feat/',
        isolation: 'I3',
        approvalMode: 'always-ask',
        prepare: 'pnpm install',
        cowPaths: ['node_modules', '.cache', 'dist'],
      }],
    })

    await React.act(async () => {
      ;(details.querySelector('[data-testid="ws-approval-ws-a-default"]') as HTMLButtonElement).click()
    })
    await React.act(async () => { findBtn(details, '保存高级配置').click() })
    const put2 = calls.filter(c => c.method === 'PUT' && c.url.endsWith('/api/workspaces'))[1]
    expect('approvalMode' in (put2?.body?.workspaces as Array<Record<string, unknown>>)[0]!).toBe(false)
  })

  it('SettingsRoutingPanel persists role thinkingLevel and omits it when cleared', async () => {
    const calls = stubFetch()
    const { SettingsRoutingPanel } = await loadMod<{ SettingsRoutingPanel: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/SettingsRoutingPanel.tsx',
    )
    const settings: AppSettings = {
      workspaces: [],
      models: { codingWorker: { provider: 'p1', model: 'gpt-5', thinkingLevel: 'medium' } },
    }
    const { host } = await mountEl(React.createElement(SettingsRoutingPanel, { settings, providers: sampleProviders, harnesses: sampleHarnesses, onMessage: vi.fn(), onRefresh: vi.fn() }))
    expect(host.querySelector('[data-setting-id="routing-approval"]')).toBeNull()
    expect(host.querySelector('[data-setting-id="routing-thinking"]')).toBeTruthy()
    expect([...host.querySelectorAll('button')].some(b => b.textContent?.trim() === '保存路由')).toBe(false)

    expect((host.querySelector('[data-testid="role-thinking-codingWorker-medium"]') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true')
    await React.act(async () => { (host.querySelector('[data-testid="role-thinking-codingWorker-xhigh"]') as HTMLButtonElement).click() })
    const p1 = calls.filter(c => c.method === 'PATCH' && c.url.endsWith('/api/settings'))[0]
    expect((p1?.body?.models as Record<string, Record<string, unknown>>).codingWorker?.thinkingLevel).toBe('xhigh')
    expect('approvalMode' in (p1?.body ?? {})).toBe(false)

    await React.act(async () => { (host.querySelector('[data-testid="role-thinking-codingWorker-default"]') as HTMLButtonElement).click() })
    const p2 = calls.filter(c => c.method === 'PATCH' && c.url.endsWith('/api/settings'))[1]
    expect('thinkingLevel' in (p2?.body?.models as Record<string, Record<string, unknown>>).codingWorker!).toBe(false)
  })

  it('SettingsHarnessesPanel persists advanced overrides and SettingsTab saves profile strictIsolation', async () => {
    const calls = stubFetch()
    const { SettingsHarnessesPanel } = await loadMod<{ SettingsHarnessesPanel: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/SettingsHarnessesPanel.tsx',
    )
    const { SettingsTab } = await loadMod<{ SettingsTab: (p: Record<string, unknown>) => unknown }>(
      'app/src/components/governance/SettingsTab.tsx',
    )
    const settings: AppSettings = {
      workspaces: [],
      harnesses: { overrides: { claude: { isolatedHome: '/tmp/iso-c' } } },
    }
    const { host } = await mountEl(React.createElement(SettingsHarnessesPanel, { settings, providers: sampleProviders, harnesses: sampleHarnesses, onMessage: vi.fn(), onRefresh: vi.fn() }))
    expect(host.querySelector('[data-setting-id="harnesses-advanced"]')).toBeTruthy()

    await React.act(async () => { (host.querySelector('[data-testid="harness-config-claude"]') as HTMLButtonElement).click() })
    const adv = host.querySelector('[data-testid="harness-advanced-claude"]') as HTMLDetailsElement
    adv.open = true
    const cbs = adv.querySelectorAll('input[type="checkbox"]')
    const cmdInput = adv.querySelector('input[type="text"], input:not([type])') as HTMLInputElement
    const argsTa = adv.querySelector('textarea') as HTMLTextAreaElement
    await React.act(async () => {
      ;(cbs[0] as HTMLInputElement).click()
      ;(cbs[1] as HTMLInputElement).click()
      setTextVal(cmdInput, '/opt/bin/claude')
      setTextVal(argsTa, '--sandbox\n--max-turns 10 --prompt "hello world" --tag \'a b\'')
    })
    await React.act(async () => { findBtn(host, '保存配置').click() })
    const patch = calls.find(c => c.method === 'PATCH' && c.url.endsWith('/api/settings'))
    expect(((patch?.body?.harnesses as Record<string, Record<string, unknown>>)?.overrides?.claude)).toEqual({
      isolatedHome: '/tmp/iso-c',
      enabled: false,
      strictIsolation: true,
      command: '/opt/bin/claude',
      extraArgs: ['--sandbox', '--max-turns', '10', '--prompt', 'hello world', '--tag', 'a b'],
    })

    const rtSettings: AppSettings = {
      workspaces: [],
      harnesses: { overrides: { claude: { extraArgs: ['--sandbox', '--msg', 'hi "team"'] } } },
    }
    const rtMount = await mountEl(React.createElement(SettingsHarnessesPanel, { settings: rtSettings, providers: sampleProviders, harnesses: sampleHarnesses, onMessage: vi.fn(), onRefresh: vi.fn() }))
    await React.act(async () => { (rtMount.host.querySelector('[data-testid="harness-config-claude"]') as HTMLButtonElement).click() })
    const rtAdv = rtMount.host.querySelector('[data-testid="harness-advanced-claude"]') as HTMLDetailsElement
    rtAdv.open = true
    expect((rtAdv.querySelector('textarea') as HTMLTextAreaElement).value).toBe('--sandbox\n--msg\n"hi \\"team\\""')

    const tabMount = await mountEl(React.createElement(SettingsTab, { settings, providers: sampleProviders, harnesses: sampleHarnesses, onMessage: vi.fn(), onRefresh: vi.fn() }))
    const profileDetails = [...tabMount.host.querySelectorAll('details')].find(d => d.textContent?.includes('Profiles')) as HTMLDetailsElement
    profileDetails.open = true
    const strictCb = [...profileDetails.querySelectorAll('label')].find(l => l.textContent?.includes('严格沙箱隔离'))?.querySelector('input') as HTMLInputElement
    await React.act(async () => { strictCb.click() })
    await React.act(async () => { findBtn(profileDetails, '保存预设').click() })
    const profPut = calls.find(c => c.method === 'PUT' && c.url.includes('/api/profiles/'))
    expect(profPut?.body?.strictIsolation).toBe(true)
  })

  it('static hygiene: all owned panel files obey <=300 non-empty lines, <=15% comments, zero inline style/hex/alert', () => {
    const files = [
      'app/src/types.ts',
      'app/src/types-collab.ts',
      'app/src/components/governance/SettingsPersonalizationPanel.tsx',
      'app/src/components/governance/SettingsCompactionPanel.tsx',
      'app/src/components/governance/SettingsWorkspacesPanel.tsx',
      'app/src/components/governance/SettingsRoutingPanel.tsx',
      'app/src/components/governance/SubagentRoutingSection.tsx',
      'app/src/components/governance/RoutingProvidersSection.tsx',
      'app/src/components/governance/ProviderModelFilterPicker.tsx',
      'app/src/components/governance/HarnessOverrideEditor.tsx',
      'app/src/components/governance/SegmentedControl.tsx',
      'app/src/components/governance/SettingsHarnessesPanel.tsx',
      'app/src/components/governance/SettingsTab.tsx',
      'app/src/components/model-picker/ModelPickerPopover.tsx',
      'app/src/components/model-picker/model-picker-menu.ts',
      'app/src/components/composer/ComposerTelemetryBar.tsx',
      'app/src/components/timeline/MessageTelemetryFooter.tsx',
      'src/runtime/turn-telemetry.ts',
    ]
    for (const rel of files) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8')
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0)
      expect(nonEmpty.length, `${rel} lines`).toBeLessThanOrEqual(300)
      const comments = nonEmpty.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l)).length
      expect(comments / nonEmpty.length, `${rel} comments`).toBeLessThanOrEqual(0.15)
      expect(src, `${rel} inline style`).not.toMatch(/style=\{\{|style="/)
      expect(src, `${rel} hex color`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(src, `${rel} alert/confirm`).not.toMatch(/\bwindow\.(alert|confirm)\s*\(/)
    }
  })
})
