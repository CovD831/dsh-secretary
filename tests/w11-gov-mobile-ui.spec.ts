// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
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

function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

beforeEach(() => { ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

describe('w11 governance search, vault notes clearing & mobile responsive wrapping', () => {
  it('1. searchSettingsCatalog hits Chinese/full-pinyin queries and returns [] for gibberish', async () => {
    const { searchSettingsCatalog } = await loadMod<{
      searchSettingsCatalog: (q: string, opts?: { includeRecipes?: boolean }) => Array<{ id: string }>
    }>('app/src/lib/settings-catalog.ts')

    expect(searchSettingsCatalog('密码').some(h => h.id === 'vault-panel')).toBe(true)
    expect(searchSettingsCatalog('密码库').some(h => h.id === 'vault-panel')).toBe(true)
    expect(searchSettingsCatalog('mm').some(h => h.id === 'vault-panel')).toBe(true)
    expect(searchSettingsCatalog('mima').some(h => h.id === 'vault-panel')).toBe(true)
    expect(searchSettingsCatalog('mim').some(h => h.id === 'vault-panel')).toBe(true)
    expect(searchSettingsCatalog('jiyi').some(h => h.id === 'memory-panel')).toBe(true)
    expect(searchSettingsCatalog('waiguan').some(h => h.id === 'appearance-theme')).toBe(true)
    expect(searchSettingsCatalog('bingfa').some(h => h.id === 'routing-subagents')).toBe(true)
    expect(searchSettingsCatalog('zzzzzz')).toEqual([])
  })

  it('2. VaultItemModal sends clearNotes: true when revealed notes cleared or checkbox toggled, preserving untouched notes', async () => {
    const { apiExt } = await loadMod<{ apiExt: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api-ext.ts')
    const { VaultItemModal } = await loadMod<{ VaultItemModal: unknown }>('app/src/components/governance/VaultItemModal.tsx')

    const existing = {
      id: 'login-github-w11',
      kind: 'login' as const,
      name: 'github.com',
      url: 'https://github.com',
      domain: 'github.com',
      matchRule: 'base_domain' as const,
      username: 'alice@github.com',
      secretConfigured: true,
      totpConfigured: true,
      notesConfigured: true,
      agentPolicy: 'human_only' as const,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }

    const saveSpy = vi.spyOn(apiExt, 'saveVaultItem').mockResolvedValue({ item: existing, items: [existing] })
    const revealSpy = vi.spyOn(apiExt, 'revealVaultItem').mockResolvedValue({ ok: true, value: 'recovery-code-xyz' })

    const h1 = await mount(React.createElement(VaultItemModal, {
      kind: 'login', existing, onClose: vi.fn(), onSaved: vi.fn(),
    }))
    await React.act(async () => {
      ([...h1.querySelectorAll('button')].find(b => b.textContent?.includes('加密保存'))!).click()
      await Promise.resolve()
    })
    const untouchedPayload = saveSpy.mock.calls[0]?.[1] as Record<string, unknown>
    expect(untouchedPayload.clearNotes).toBeUndefined()
    expect(untouchedPayload.notes).toBeUndefined()

    const h2 = await mount(React.createElement(VaultItemModal, {
      kind: 'login', existing, onClose: vi.fn(), onSaved: vi.fn(),
    }))
    const details2 = h2.querySelector('details') as HTMLDetailsElement
    details2.open = true
    const revealNotesBtn = [...h2.querySelectorAll('button')].find(b => b.textContent?.trim() === '显示内容')!
    await React.act(async () => { revealNotesBtn.click(); await Promise.resolve() })
    expect(revealSpy).toHaveBeenCalledWith('login-github-w11', 'notes')
    const notesArea = h2.querySelector('textarea[aria-label="加密备注"]') as HTMLTextAreaElement
    expect(notesArea.value).toBe('recovery-code-xyz')

    await React.act(async () => { setValue(notesArea, '') })
    const clearCheck2 = [...h2.querySelectorAll('label.check-label')]
      .find(l => l.textContent?.includes('清除加密备注'))?.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(clearCheck2).toBeTruthy()
    expect(clearCheck2.checked).toBe(true)

    await React.act(async () => {
      ([...h2.querySelectorAll('button')].find(b => b.textContent?.includes('加密保存'))!).click()
      await Promise.resolve()
    })
    const clearedPayload = saveSpy.mock.calls[1]?.[1] as Record<string, unknown>
    expect(clearedPayload.clearNotes).toBe(true)
    expect(clearedPayload.notes).toBeUndefined()

    const h3 = await mount(React.createElement(VaultItemModal, {
      kind: 'login', existing, onClose: vi.fn(), onSaved: vi.fn(),
    }))
    ;(h3.querySelector('details') as HTMLDetailsElement).open = true
    const clearCheck3 = [...h3.querySelectorAll('label.check-label')]
      .find(l => l.textContent?.includes('清除加密备注'))?.querySelector('input[type="checkbox"]') as HTMLInputElement
    await React.act(async () => { clearCheck3.click() })
    expect(clearCheck3.checked).toBe(true)
    await React.act(async () => {
      ([...h3.querySelectorAll('button')].find(b => b.textContent?.includes('加密保存'))!).click()
      await Promise.resolve()
    })
    const checkboxPayload = saveSpy.mock.calls[2]?.[1] as Record<string, unknown>
    expect(checkboxPayload.clearNotes).toBe(true)
    expect(checkboxPayload.notes).toBeUndefined()
  })

  it('3. governance.css constrains ModelPickerPopover on <768px and SettingsTab wraps preset toolbar cleanly', async () => {
    const css = readFileSync(join(process.cwd(), 'app/src/styles/governance.css'), 'utf8')
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(stripped).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(stripped).not.toMatch(/transition\s*:\s*all\b/i)

    expect(css).toMatch(/\.gov-preset-bar\s*\{[^}]*flex-wrap:\s*wrap/)
    expect(css).toMatch(/\.gov-preset-bar\s*>\s*\.input\s*\{[^}]*min-width:\s*0/)
    expect(css).toMatch(/\.gov-preset-bar\s*>\s*\.check-label\s*\{[^}]*white-space:\s*nowrap/)

    const mobileBlock = css.slice(css.indexOf('@media (max-width: 767px)'))
    expect(mobileBlock).toContain('.gov-main-body .mp-anchor')
    expect(mobileBlock).toContain('.gov-main-body .mp-trigger')
    expect(mobileBlock).toMatch(/\.gov-main-body\s+\.mp-popover\s*\{[^}]*left:\s*0[^}]*right:\s*0[^}]*width:\s*100%/)
    expect(mobileBlock).toMatch(/\.gov-main-body\s+\.topbar-group\s*\{[^}]*flex-wrap:\s*wrap/)

    const { SettingsTab } = await loadMod<{ SettingsTab: unknown }>('app/src/components/governance/SettingsTab.tsx')
    const host = await mount(React.createElement(SettingsTab, {
      initialSubTab: 'harnesses',
      hideSubTabs: true,
      settings: { workspaces: [] },
      providers: [],
      harnesses: [],
      onMessage: vi.fn(),
      onRefresh: vi.fn(),
    }))
    const presetBar = host.querySelector('.topbar-group.gov-preset-bar')
    expect(presetBar).toBeTruthy()
    expect(presetBar?.textContent).toContain('严格沙箱隔离')
    expect(presetBar?.textContent).toContain('+cloudflare')
    expect(presetBar?.textContent).toContain('保存预设')
  })
})
