// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, HarnessProbe, ProviderSummary, WorkspaceDef } from '../app/src/types.ts'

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

async function mountComp(Comp: unknown, props: Record<string, unknown>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const renderWith = async (next: Record<string, unknown>) => {
    await React.act(async () => { root.render(React.createElement(Comp, next)) })
  }
  await renderWith(props)
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, renderWith }
}

function setInputVal(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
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
    if (url.includes('/api/routing/pools')) return new Response(JSON.stringify({ items: [] }), { status: 200 })
    return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 })
  }))
  return calls
}

const sampleProviders: ProviderSummary[] = [
  { id: 'p1', name: 'P1', api: 'openai-completions', baseUrl: 'https://example.com/v1', keyConfigured: true, models: [{ id: 'gpt-5', name: 'GPT-5' }] },
]
const sampleHarnesses: HarnessProbe[] = [
  { id: 'pi', label: 'Pi', available: true, readiness: 'ready', authSource: 'byok' },
]

describe('v88 subagent settings UI & workspaces declutter', () => {
  it('SettingsRoutingPanel persists subagent concurrency/depth including zero, blocks invalid bounds, and clears to null', async () => {
    const calls = stubFetch()
    const { SettingsRoutingPanel } = await loadMod<{ SettingsRoutingPanel: unknown }>(
      'app/src/components/governance/SettingsRoutingPanel.tsx',
    )
    const onMessage = vi.fn(), onRefresh = vi.fn()
    const baseSettings: AppSettings = { workspaces: [] }
    const { host, renderWith } = await mountComp(SettingsRoutingPanel, {
      settings: baseSettings, providers: sampleProviders, harnesses: sampleHarnesses, onMessage, onRefresh,
    })

    const subagentSections = host.querySelectorAll('[data-setting-id="routing-subagents"]')
    expect(subagentSections).toHaveLength(1)
    expect([...subagentSections[0]!.querySelectorAll('button')].some(b => b.textContent?.includes('保存'))).toBe(false)

    const concInput = host.querySelector('[data-testid="routing-subagent-concurrency"]') as HTMLInputElement
    const depthInput = host.querySelector('[data-testid="routing-subagent-depth"]') as HTMLInputElement
    expect(concInput.value).toBe('2')
    expect(depthInput.value).toBe('1')

    await React.act(async () => {
      concInput.focus()
      setInputVal(concInput, '4')
      concInput.blur()
    })
    await React.act(async () => {
      depthInput.focus()
      setInputVal(depthInput, '0')
      depthInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })

    const patches1 = calls.filter(c => c.method === 'PATCH' && c.url.endsWith('/api/settings'))
    expect(patches1).toHaveLength(2)
    expect(patches1[0]?.body).toEqual({ maxConcurrentSubagents: 4 })
    expect(patches1[1]?.body).toEqual({ maxSubagentDepth: 0 })

    await renderWith({
      settings: { workspaces: [], maxConcurrentSubagents: 4, maxSubagentDepth: 0 },
      providers: sampleProviders, harnesses: sampleHarnesses, onMessage, onRefresh,
    })
    expect(concInput.value).toBe('4')
    expect(depthInput.value).toBe('0')

    const beforeBad = calls.filter(c => c.method === 'PATCH').length
    for (const [el, bad] of [[concInput, '0'], [concInput, '20'], [depthInput, '-1'], [depthInput, '5']] as const) {
      await React.act(async () => {
        el.focus()
        setInputVal(el, bad)
        el.blur()
      })
      expect(host.querySelector('[role="alert"]')).toBeTruthy()
    }
    expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(beforeBad)

    await React.act(async () => {
      concInput.focus()
      setInputVal(concInput, '')
      concInput.blur()
    })
    await React.act(async () => {
      depthInput.focus()
      setInputVal(depthInput, '')
      depthInput.blur()
    })
    const clearPatches = calls.filter(c => c.method === 'PATCH').slice(beforeBad)
    expect(clearPatches.map(p => p.body)).toEqual([
      { maxConcurrentSubagents: null },
      { maxSubagentDepth: null },
    ])
    expect(concInput.value).toBe('2')
    expect(depthInput.value).toBe('1')
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('SettingsWorkspacesPanel declutters add/card rows, defaults to worktree without maxConcurrentCoding, moves editMode to advanced, and jumps to routing', async () => {
    const calls = stubFetch()
    const { SettingsWorkspacesPanel } = await loadMod<{ SettingsWorkspacesPanel: unknown }>(
      'app/src/components/governance/SettingsWorkspacesPanel.tsx',
    )
    const onNavigate = vi.fn()
    const workspaces: WorkspaceDef[] = [
      { id: 'repo-a', repository: '/tmp/repo-a', baseBranch: 'main', editMode: 'worktree' },
    ]
    const { host } = await mountComp(SettingsWorkspacesPanel, {
      workspaces, onNavigate, onMessage: vi.fn(), onRefresh: vi.fn(),
    })

    expect(host.querySelector('[data-testid="ws-add-conc"]')).toBeNull()
    expect(host.querySelector('[data-testid="ws-add-editmode"]')).toBeNull()
    expect(host.querySelector('[data-testid="ws-conc-repo-a"]')).toBeNull()
    expect(host.querySelector('.gov-card-head [data-testid="ws-editmode-repo-a"]')).toBeNull()
    expect(host.querySelector('.gov-section-title')?.textContent).toBe('工作区（1）')

    await React.act(async () => {
      ;(host.querySelector('[data-testid="ws-jump-subagents"]') as HTMLButtonElement).click()
    })
    expect(onNavigate).toHaveBeenCalledWith('routing', 'routing-subagents')

    const idInput = host.querySelector('input[placeholder*="工作区别名"]') as HTMLInputElement
    const repoInput = host.querySelector('input[placeholder="仓库绝对路径"]') as HTMLInputElement
    await React.act(async () => {
      setInputVal(idInput, 'repo-b')
      setInputVal(repoInput, '/tmp/repo-b')
    })
    await React.act(async () => { findBtn(host, '添加').click() })
    const addPut = calls.find(c => c.method === 'PUT' && c.url.endsWith('/api/workspaces'))
    const created = (addPut?.body?.workspaces as Array<Record<string, unknown>>)[1]
    expect(created).toEqual({ id: 'repo-b', repository: '/tmp/repo-b', baseBranch: 'main', editMode: 'worktree' })
    expect('maxConcurrentCoding' in (created ?? {})).toBe(false)

    const details = host.querySelector('[data-testid="ws-advanced-repo-a"]') as HTMLDetailsElement
    details.open = true
    await React.act(async () => {
      ;(details.querySelector('[data-testid="ws-editmode-repo-a-in-place"]') as HTMLButtonElement).click()
    })
    expect(details.textContent).toContain('强制单任务互斥')
    await React.act(async () => { findBtn(details, '保存高级配置').click() })
    const editPut = calls.filter(c => c.method === 'PUT' && c.url.endsWith('/api/workspaces'))[1]
    expect((editPut?.body?.workspaces as Array<Record<string, unknown>>)[0]?.editMode).toBe('in-place')
  })

  it('searchSettingsCatalog ranks routing-subagents first for 并发, 子代理, and 递归', async () => {
    const { searchSettingsCatalog } = await loadMod<{
      searchSettingsCatalog: (q: string) => ReadonlyArray<{ sectionId: string; id: string }>
    }>('app/src/lib/settings-catalog.ts')
    for (const q of ['并发', '子代理', '递归']) {
      const top = searchSettingsCatalog(q)[0]
      expect(top?.sectionId, `query=${q}`).toBe('routing')
      expect(top?.id, `query=${q}`).toBe('routing-subagents')
    }
  })
})
