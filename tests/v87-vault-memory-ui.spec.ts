// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MemoryListResponse } from '../app/src/types.ts'

interface PrivateVaultItemLike {
  readonly id: string; readonly kind: 'login' | 'note'; readonly name: string; readonly url?: string
  readonly domain?: string; readonly matchRule?: 'base_domain' | 'host' | 'exact' | 'never'; readonly username?: string
  readonly secretConfigured: boolean; readonly secretMasked?: string; readonly totpConfigured?: boolean
  readonly agentPolicy: 'human_only'; readonly createdAt: string; readonly updatedAt: string
}

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...a: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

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
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); while (cleanups.length) await cleanups.pop()!() })

const LOGIN_ITEM: PrivateVaultItemLike = {
  id: 'login-github-ab12', kind: 'login', name: 'github.com', url: 'https://github.com', domain: 'github.com',
  matchRule: 'base_domain', username: 'alice@github.com', secretConfigured: true, secretMasked: '***',
  totpConfigured: true, agentPolicy: 'human_only', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
}
const NOTE_ITEM: PrivateVaultItemLike = {
  id: 'note-bank-cd34', kind: 'note', name: '银行恢复码', secretConfigured: true, secretMasked: '***',
  agentPolicy: 'human_only', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
}

describe('v87 Private Vault & Human Memory UI', () => {
  it('1. 5-class vault supports login create/copy password & TOTP with 30s clipboard clear, note reveal, and collapsed overview', async () => {
    const { api } = await loadMod<{ api: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api.ts')
    const { apiExt } = await loadMod<{ apiExt: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api-ext.ts')
    const { SettingsVaultPanel } = await loadMod<{ SettingsVaultPanel: unknown }>('app/src/components/governance/SettingsVaultPanel.tsx')

    vi.spyOn(api, 'listConnectorPresets').mockResolvedValue([])
    vi.spyOn(api, 'listConnectors').mockResolvedValue([])
    vi.spyOn(apiExt, 'listVaultItems').mockResolvedValue({ items: [LOGIN_ITEM, NOTE_ITEM] })
    vi.spyOn(apiExt, 'getVaultOverview').mockResolvedValue({ entries: [] })
    const saveSpy = vi.spyOn(apiExt, 'saveVaultItem').mockResolvedValue({ item: LOGIN_ITEM, items: [LOGIN_ITEM, NOTE_ITEM] })
    const revealSpy = vi.spyOn(apiExt, 'revealVaultItem').mockImplementation(async (_id, field) =>
      field === 'totp' ? { ok: true, totpCode: '654321', remainingSec: 18 } : { ok: true, value: 's3cr3t!' })
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })

    const msgs: string[] = []
    const host = await mount(React.createElement(SettingsVaultPanel, { onMessage: (m: string) => msgs.push(m) }))
    expect(host.textContent).toContain('alice@github.com · github.com · 两步验证')
    expect(host.textContent).toContain('仅本人')
    expect(host.textContent).not.toContain('📂')
    expect((host.querySelector('[data-testid="vault-managed-overview"]') as HTMLDetailsElement).open).toBe(false)

    vi.useFakeTimers()
    const copyPassBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('复制密码'))!
    await React.act(async () => { copyPassBtn.click(); await Promise.resolve() })
    expect(revealSpy).toHaveBeenCalledWith('login-github-ab12', 'secret')
    expect(writeText).toHaveBeenCalledWith('s3cr3t!')
    expect(msgs.at(-1)).toContain('30 秒后自动清空')

    await React.act(async () => { vi.advanceTimersByTime(30_000); await Promise.resolve() })
    expect(writeText).toHaveBeenLastCalledWith('')
    vi.useRealTimers()

    const copyOtpBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('复制验证码'))!
    await React.act(async () => { copyOtpBtn.click(); await Promise.resolve() })
    expect(revealSpy).toHaveBeenCalledWith('login-github-ab12', 'totp')
    expect(writeText).toHaveBeenCalledWith('654321')

    const search = host.querySelector('input[aria-label="搜索密码、域名或密钥"]') as HTMLInputElement
    await React.act(async () => { setValue(search, '银行') })
    expect(host.textContent).toContain('银行恢复码')
    expect(host.textContent).not.toContain('alice@github.com')
    await React.act(async () => { setValue(search, '') })

    const viewNoteBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('查看/编辑'))!
    await React.act(async () => { viewNoteBtn.click() })
    const showContentBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('显示内容'))!
    await React.act(async () => { showContentBtn.click(); await Promise.resolve() })
    expect(revealSpy).toHaveBeenCalledWith('note-bank-cd34', 'secret')
    await React.act(async () => { (host.querySelector('button[aria-label="关闭"]') as HTMLButtonElement).click() })

    const newBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('新建'))!
    await React.act(async () => { newBtn.click() })
    const loginMenuItem = [...host.querySelectorAll<HTMLButtonElement>('.vault-add-item')].find(b => b.textContent?.includes('网站登录'))!
    await React.act(async () => { loginMenuItem.click() })
    const dialog = host.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('网址')
    expect(dialog.textContent).toContain('账号 / 用户名')
    expect(dialog.textContent).toContain('密码')
    expect((dialog.querySelector('details') as HTMLDetailsElement).open).toBe(false)
    await React.act(async () => {
      setValue(dialog.querySelector('input[aria-label="网址"]') as HTMLInputElement, 'https://www.linear.app/login')
      setValue(dialog.querySelector('input[aria-label="账号 / 用户名"]') as HTMLInputElement, 'me@linear.app')
      setValue(dialog.querySelector('input[aria-label="密码"]') as HTMLInputElement, 'pw-123')
    })
    await React.act(async () => {
      ([...dialog.querySelectorAll('button')].find(b => b.textContent?.includes('加密保存'))!).click()
      await Promise.resolve()
    })
    expect(saveSpy).toHaveBeenCalledWith(expect.stringMatching(/^login-linear-app-/), expect.objectContaining({ kind: 'login', name: 'linear.app', username: 'me@linear.app', secret: 'pw-123' }))
  })

  it('2. MemoryTab supports live search, 1-key add/edit/pin/forget+undo, autoMemorize toggle, conflict resolution & collapsed drawer', async () => {
    const { api } = await loadMod<{ api: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api.ts')
    const { govApi } = await loadMod<{ govApi: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api-gov.ts')
    const { MemoryTab } = await loadMod<{ MemoryTab: unknown }>('app/src/components/governance/MemoryTab.tsx')

    const initialMem: MemoryListResponse = {
      entries: [
        { id: 'm-1', layer: 'm2', scope: 'global', statement: '回复保持简洁', resident: false },
        { id: 'm-2', layer: 'm3', scope: 'workspace:alpha', statement: '测试优先跑 vitest', resident: true },
      ],
      attention: [{ id: 'att-1', kind: 'conflict', status: 'pending', question: '旧「用 npm」vs 新提议「用 pnpm」', proposedStatement: '用 pnpm' }],
      dreamer: { running: false },
      memoryDir: '/tmp/mem',
    }
    vi.spyOn(govApi, 'listMemory').mockResolvedValue(initialMem)
    vi.spyOn(govApi, 'memoryMetrics').mockResolvedValue({ repeatQuestionRate: 0.1, totalQuestions: 10, repeatQuestions: 1, falseRecallCount: 0, weeklyCorrectedMemories: 1 })
    vi.spyOn(govApi, 'memoryHistory').mockResolvedValue({ items: [{ hash: 'abc1234', shortHash: 'abc1234', at: '2026-01-01T00:00:00Z', subject: '新增偏好', files: [], revertable: true }] })
    const createSpy = vi.spyOn(govApi, 'createMemoryEntry').mockResolvedValue({ ok: true })
    const updateSpy = vi.spyOn(govApi, 'updateMemoryEntry').mockResolvedValue({ ok: true })
    const pinSpy = vi.spyOn(govApi, 'pinMemory').mockResolvedValue({ ok: true })
    const unpinSpy = vi.spyOn(govApi, 'unpinMemory').mockResolvedValue({ ok: true })
    const forgetSpy = vi.spyOn(govApi, 'tombstoneMemory').mockResolvedValue({ ok: true })
    const attSpy = vi.spyOn(govApi, 'memoryAttention').mockResolvedValue({ ok: true })
    const patchSpy = vi.spyOn(api, 'patchSettings').mockResolvedValue({ workspaces: [] })

    const host = await mount(React.createElement(MemoryTab, { onMessage: () => {}, settings: { workspaces: [], autoMemorize: true } }))
    expect(host.textContent).not.toContain('workspace:alpha')
    expect(host.textContent).toContain('alpha')
    expect(host.textContent).toContain('新提议：用 pnpm')
    expect((host.querySelector('[data-testid="memory-advanced-drawer"]') as HTMLDetailsElement).open).toBe(false)

    const autoToggle = host.querySelector('input[aria-label="自动记忆"]') as HTMLInputElement
    await React.act(async () => { autoToggle.click(); await Promise.resolve() })
    expect(patchSpy).toHaveBeenCalledWith({ autoMemorize: false })

    const search = host.querySelector('input[aria-label="搜索记忆"]') as HTMLInputElement
    await React.act(async () => { setValue(search, 'vitest') })
    expect(host.textContent).toContain('测试优先跑 vitest')
    expect(host.textContent).not.toContain('回复保持简洁')
    await React.act(async () => { setValue(search, '') })

    const addBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('添加'))!
    await React.act(async () => { addBtn.click() })
    const addInput = host.querySelector('input[aria-label="新记忆内容"]') as HTMLInputElement
    await React.act(async () => { setValue(addInput, '代码提交前跑守门脚本') })
    await React.act(async () => { addInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await Promise.resolve() })
    expect(createSpy).toHaveBeenCalledWith({ statement: '代码提交前跑守门脚本', layer: 'm2' })

    const editBtns = [...host.querySelectorAll('button[aria-label="编辑记忆"]')] as HTMLButtonElement[]
    await React.act(async () => { editBtns[0]!.click() })
    const editInput = host.querySelector('input[aria-label="编辑记忆内容"]') as HTMLInputElement
    await React.act(async () => { setValue(editInput, '回复用直白中文') })
    await React.act(async () => { editInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await Promise.resolve() })
    expect(updateSpy).toHaveBeenCalledWith('m-1', { statement: '回复用直白中文', layer: 'm2', resident: false })

    await React.act(async () => { (host.querySelector('button[aria-label="设为常驻"]') as HTMLButtonElement).click(); await Promise.resolve() })
    expect(pinSpy).toHaveBeenCalledWith('m-1')
    await React.act(async () => { (host.querySelector('button[aria-label="取消常驻"]') as HTMLButtonElement).click(); await Promise.resolve() })
    expect(unpinSpy).toHaveBeenCalledWith('m-2')

    const forgetBtns = [...host.querySelectorAll('button[aria-label="忘掉记忆"]')] as HTMLButtonElement[]
    await React.act(async () => { forgetBtns[0]!.click(); await Promise.resolve() })
    expect(forgetSpy).toHaveBeenCalledWith('m-1')
    expect(host.querySelector('.mem-undo-bar')?.textContent).toContain('撤回')

    const undoBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('撤回'))!
    await React.act(async () => { undoBtn.click(); await Promise.resolve() })
    expect(createSpy).toHaveBeenLastCalledWith({ statement: '回复保持简洁', layer: 'm2', resident: false })

    const adoptBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === '采纳新提议')!
    await React.act(async () => { adoptBtn.click(); await Promise.resolve() })
    expect(attSpy).toHaveBeenCalledWith('att-1', 'approve')
  })

  it('3. unpinMemory sends { id } (matching W1-A POST /api/memory/unpin)', async () => {
    const { govApi } = await loadMod<{ govApi: { unpinMemory: (id: string) => Promise<unknown> } }>('app/src/lib/api-gov.ts')
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => '{"ok":true}' })
    vi.stubGlobal('fetch', fetchMock)
    await govApi.unpinMemory('m-2')
    expect(fetchMock).toHaveBeenCalledWith('/api/memory/unpin', expect.objectContaining({ method: 'POST' }))
    const sentBody = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))
    expect(sentBody.id).toBe('m-2')
    expect(sentBody.entryId).toBeUndefined()
  })

  it('4. long login domain slug <=32 chars, m3 forget+undo preserves workspaceKey, m3 add falls back safely, and conflict error is caught', async () => {
    const { apiExt } = await loadMod<{ apiExt: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api-ext.ts')
    const { govApi } = await loadMod<{ govApi: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api-gov.ts')
    const { VaultItemModal } = await loadMod<{ VaultItemModal: unknown }>('app/src/components/governance/VaultItemModal.tsx')
    const { MemoryTab } = await loadMod<{ MemoryTab: unknown }>('app/src/components/governance/MemoryTab.tsx')

    const saveVaultSpy = vi.spyOn(apiExt, 'saveVaultItem').mockResolvedValue({ item: LOGIN_ITEM, items: [LOGIN_ITEM] })
    const vHost = await mount(React.createElement(VaultItemModal, { kind: 'login', onClose: () => {}, onSaved: () => {} }))
    await React.act(async () => {
      setValue(vHost.querySelector('input[aria-label="网址"]') as HTMLInputElement, 'https://console.cloud.tencent.com/login')
      setValue(vHost.querySelector('input[aria-label="密码"]') as HTMLInputElement, 'pw-long')
    })
    await React.act(async () => {
      ([...vHost.querySelectorAll('button')].find(b => b.textContent?.includes('加密保存'))!).click()
      await Promise.resolve()
    })
    const savedId = String(saveVaultSpy.mock.calls[0]?.[0] ?? '')
    expect(savedId).toMatch(/^[a-z][a-z0-9_-]{1,31}$/)

    vi.spyOn(govApi, 'listMemory').mockResolvedValue({
      entries: [{ id: 'm-3', layer: 'm3', scope: 'workspace:alpha', statement: 'alpha 用 pnpm', resident: true }],
      attention: [{ id: 'att-err', kind: 'conflict', status: 'pending', question: '旧「a」vs 新提议「b」', proposedStatement: 'b' }],
      dreamer: { running: false },
    })
    vi.spyOn(govApi, 'memoryMetrics').mockResolvedValue({})
    vi.spyOn(govApi, 'memoryHistory').mockResolvedValue({ items: [] })
    const createSpy = vi.spyOn(govApi, 'createMemoryEntry').mockResolvedValue({ ok: true })
    vi.spyOn(govApi, 'tombstoneMemory').mockResolvedValue({ ok: true })
    vi.spyOn(govApi, 'memoryAttention').mockRejectedValue(new Error('secret rejected'))

    const msgs: string[] = []
    const mHost = await mount(React.createElement(MemoryTab, { onMessage: (m: string) => msgs.push(m), settings: { workspaces: [] } }))
    await React.act(async () => { (mHost.querySelector('button[aria-label="忘掉记忆"]') as HTMLButtonElement).click(); await Promise.resolve() })
    await React.act(async () => { ([...mHost.querySelectorAll('button')].find(b => b.textContent?.includes('撤回'))!).click(); await Promise.resolve() })
    expect(createSpy).toHaveBeenCalledWith({ statement: 'alpha 用 pnpm', layer: 'm3', workspaceKey: 'alpha', resident: true })

    await React.act(async () => { ([...mHost.querySelectorAll('[role="radio"]')].find(b => b.textContent?.includes('项目档案')) as HTMLButtonElement).click() })
    await React.act(async () => { ([...mHost.querySelectorAll('button')].find(b => b.textContent?.includes('添加'))!).click() })
    const addInput = mHost.querySelector('input[aria-label="新记忆内容"]') as HTMLInputElement
    await React.act(async () => { setValue(addInput, '无工作区回退偏好') })
    await React.act(async () => { addInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await Promise.resolve() })
    expect(createSpy).toHaveBeenLastCalledWith({ statement: '无工作区回退偏好', layer: 'm2' })

    await React.act(async () => { ([...mHost.querySelectorAll('button')].find(b => b.textContent?.trim() === '采纳新提议')!).click(); await Promise.resolve() })
    expect(msgs.at(-1)).toContain('secret rejected')
  })
})
