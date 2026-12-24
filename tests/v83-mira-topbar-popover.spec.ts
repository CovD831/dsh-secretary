// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IslandAttentionView, IslandGateView, IslandRulingView } from '../app/src/lib/topbar-island.ts'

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

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, root }
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  await React.act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function clickEl(el: Element | null) {
  expect(el).toBeTruthy()
  await React.act(async () => {
    ;(el as HTMLElement).click()
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.restoreAllMocks()
})

describe('v83 Mira TopbarFocusPopover', () => {
  it('1. renders dialog with aria-modal="true" and triggers isComposerCovered(document)', async () => {
    const { isComposerCovered } = await loadMod<{ isComposerCovered: (doc?: Document | null) => boolean }>('app/src/components/composer/useRulingDockGuard.ts')
    const { TopbarFocusPopover } = await loadMod<{ TopbarFocusPopover: (p: Record<string, unknown>) => unknown }>('app/src/components/TopbarFocusPopover.tsx')
    expect(isComposerCovered(document)).toBe(false)
    const { host } = await mountEl(React.createElement(TopbarFocusPopover, {
      rulings: [],
      gates: [],
      attentionRows: [],
      onResolveRuling: vi.fn(async () => undefined),
      onOpenFocusDock: vi.fn(),
      onClose: vi.fn(),
    }))
    const pop = host.querySelector('[data-testid="topbar-focus-popover"]')
    expect(pop).toBeTruthy()
    expect(pop?.getAttribute('role')).toBe('dialog')
    expect(pop?.getAttribute('aria-modal')).toBe('true')
    expect(isComposerCovered(document)).toBe(true)
  })

  it('2. tool_approval & secretary_ask forward exact params to onResolveRuling', async () => {
    const { TopbarFocusPopover } = await loadMod<{ TopbarFocusPopover: (p: Record<string, unknown>) => unknown }>('app/src/components/TopbarFocusPopover.tsx')
    const onResolveRuling = vi.fn(async () => undefined)
    const rulings: IslandRulingView[] = [
      {
        id: 'rl-tool',
        kind: 'tool_approval',
        question: '允许执行 git push？',
        toolName: 'bash',
        inputSummary: 'git push origin main',
        maxGrantScope: 'persistent',
      },
      {
        id: 'rl-ask',
        kind: 'secretary_ask',
        question: '先跑单测还是直接构建？',
        options: [
          { id: 'opt-test', label: '先跑单测', consequence: '快速验证回归', recommended: true },
          { id: 'opt-build', label: '直接构建', consequence: '跳过单测' },
        ],
      },
    ]
    const { host } = await mountEl(React.createElement(TopbarFocusPopover, {
      rulings,
      gates: [],
      attentionRows: [],
      onResolveRuling,
      onOpenFocusDock: vi.fn(),
      onClose: vi.fn(),
    }))

    await clickEl(host.querySelector('[data-testid="island-approve-once-rl-tool"]'))
    expect(onResolveRuling).toHaveBeenLastCalledWith('rl-tool', 'approve', false, 'once')

    await clickEl(host.querySelector('[data-testid="island-approve-thread-rl-tool"]'))
    expect(onResolveRuling).toHaveBeenLastCalledWith('rl-tool', 'approve', false, 'thread')

    await clickEl(host.querySelector('[data-testid="island-approve-persistent-rl-tool"]'))
    expect(onResolveRuling).toHaveBeenLastCalledWith('rl-tool', 'approve', false, 'persistent')

    const noteInput = host.querySelector('[data-testid="island-note-rl-tool"]') as HTMLInputElement
    const rejectBtn = host.querySelector('[data-testid="island-reject-rl-tool"]') as HTMLButtonElement
    expect(rejectBtn.textContent).toBe('拒绝')
    await setInputValue(noteInput, '先检查 diff')
    expect(rejectBtn.textContent).toBe('带理由拒绝')
    await clickEl(rejectBtn)
    expect(onResolveRuling).toHaveBeenLastCalledWith('rl-tool', 'reject', false, undefined, undefined, '先检查 diff')
    expect(noteInput.value).toBe('')

    const askCard = host.querySelector('[data-testid="island-ruling-rl-ask"]')
    const optBtn = askCard?.querySelectorAll('button.task-row')[0] ?? null
    await clickEl(optBtn)
    expect(onResolveRuling).toHaveBeenLastCalledWith('rl-ask', 'approve', false, undefined, 'opt-test')
  })

  it('3. workflow.gate passes note on approve/reject and triggers focus & workflow refresh', async () => {
    const { TopbarFocusPopover } = await loadMod<{ TopbarFocusPopover: (p: Record<string, unknown>) => unknown }>('app/src/components/TopbarFocusPopover.tsx')
    const onResolveRuling = vi.fn(async () => undefined)
    const onFocusRefresh = vi.fn()
    const onWorkflowRefresh = vi.fn()
    const gates: IslandGateView[] = [
      { key: 'g1', recipeLabel: '发布前审查', stepTitle: '人工终审门禁', gateNote: '确认测试全绿', rulingId: 'rl-gate-1' },
      { key: 'g2', recipeLabel: '工作流门禁', stepTitle: '默认门禁不重复副标题', rulingId: 'rl-gate-2' },
    ]
    const { host } = await mountEl(React.createElement(TopbarFocusPopover, {
      rulings: [],
      gates,
      attentionRows: [],
      onResolveRuling,
      onFocusRefresh,
      onWorkflowRefresh,
      onOpenFocusDock: vi.fn(),
      onClose: vi.fn(),
    }))

    expect(host.querySelector('[data-testid="island-gate-g1"] .topbar-island-label')?.textContent).toBe('发布前审查')
    expect(host.querySelector('[data-testid="island-gate-g2"] .topbar-island-label')).toBeNull()

    const noteInput = host.querySelector('[data-testid="island-gate-note-g1"]') as HTMLInputElement
    await setInputValue(noteInput, '补充灰度校验')
    await clickEl(host.querySelector('[data-testid="island-gate-approve-g1"]'))
    expect(onResolveRuling).toHaveBeenLastCalledWith('rl-gate-1', 'approve', false, undefined, undefined, '补充灰度校验')
    expect(onFocusRefresh).toHaveBeenCalledTimes(1)
    expect(onWorkflowRefresh).toHaveBeenCalledTimes(1)

    await setInputValue(noteInput, '测试未通过，中止')
    const rejectBtn = host.querySelector('[data-testid="island-gate-reject-g1"]') as HTMLButtonElement
    expect(rejectBtn.textContent).toBe('带理由中止')
    await clickEl(rejectBtn)
    expect(onResolveRuling).toHaveBeenLastCalledWith('rl-gate-1', 'reject', false, undefined, undefined, '测试未通过，中止')
    expect(onFocusRefresh).toHaveBeenCalledTimes(2)
    expect(onWorkflowRefresh).toHaveBeenCalledTimes(2)
  })

  it('4. source jump visibility respects activeThreadId and calls onClose before navigation', async () => {
    const { TopbarFocusPopover } = await loadMod<{ TopbarFocusPopover: (p: Record<string, unknown>) => unknown }>('app/src/components/TopbarFocusPopover.tsx')
    const order: string[] = []
    const onClose = vi.fn(() => { order.push('close') })
    const onOpenThread = vi.fn((id: string) => { order.push(`thread:${id}`) })
    const onOpenTask = vi.fn((id: string) => { order.push(`task:${id}`) })
    const onOpenFocusDock = vi.fn(() => { order.push('dock') })

    const rulings: IslandRulingView[] = [
      { id: 'r-same', kind: 'tool_approval', question: '当前会话', source: { kind: 'thread', id: 'th-active', title: '当前工位' } },
      { id: 'r-other', kind: 'tool_approval', question: '其他会话', source: { kind: 'thread', id: 'th-other', title: '修登录超时' } },
    ]
    const attentionRows: IslandAttentionView[] = [
      { key: 'att-same', kind: 'thread', targetKind: 'thread', targetId: 'th-active', badgeTone: 'rust', badgeLabel: '会话异常', title: '当前工位', detail: '自身异常' },
      { key: 'att-1', kind: 'task', targetKind: 'task', targetId: 'tk-9', badgeTone: 'brass', badgeLabel: '等待配额', title: '任务已交付', detail: '全部单测通过' },
    ]

    const { host } = await mountEl(React.createElement(TopbarFocusPopover, {
      rulings,
      gates: [],
      attentionRows,
      activeThreadId: 'th-active',
      hiddenCount: 2,
      extraInboxCount: 1,
      onResolveRuling: vi.fn(async () => undefined),
      onOpenThread,
      onOpenTask,
      onOpenFocusDock,
      onClose,
    }))

    expect(host.querySelector('[data-testid="island-jump-r-same"]')).toBeNull()
    const jumpBtn = host.querySelector('[data-testid="island-jump-r-other"]') as HTMLButtonElement | null
    expect(jumpBtn?.textContent).toBe('修登录超时')
    expect(jumpBtn?.className).toContain('topbar-island-jump')
    expect(jumpBtn?.querySelector('.topbar-island-jump-text')?.textContent).toBe('修登录超时')
    expect(jumpBtn?.getAttribute('title')).toBe('修登录超时')
    expect(host.querySelector('[data-testid="island-attn-jump-att-same"]')).toBeNull()
    expect(host.querySelector('[data-testid="island-attn-att-same"] .pill')?.className).toContain('pill-rust')
    expect(host.querySelector('[data-testid="island-attn-att-1"] .pill')?.className).toContain('pill-brass')
    expect(host.textContent).toContain('另有 3 项追踪/待办')

    await clickEl(host.querySelector('[data-testid="island-jump-r-other"]'))
    await clickEl(host.querySelector('[data-testid="island-attn-jump-att-1"]'))
    await clickEl(host.querySelector('[data-testid="island-open-dock"]'))

    expect(order).toEqual(['close', 'thread:th-other', 'close', 'task:tk-9', 'close', 'dock'])
  })

  it('5. static guard: line count <= 195, comment ratio <= 15%, no inline style, no #hex, no transition: all', () => {
    const tsx = readFileSync(join(process.cwd(), 'app/src/components/TopbarFocusPopover.tsx'), 'utf8')
    const nonEmpty = tsx.split(/\r?\n/).filter(l => l.trim().length > 0)
    const comments = nonEmpty.filter(l => /^\s*(?:\/\/|\/\*|\*)/.test(l))
    expect(nonEmpty.length).toBeLessThanOrEqual(195)
    expect(comments.length / nonEmpty.length).toBeLessThanOrEqual(0.15)
    expect(tsx).not.toMatch(/(?:style=\{\{|style="|cssText)/)
    expect(tsx).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(tsx).not.toMatch(/\bwindow\.(?:alert|confirm)\s*\(/)

    const css = readFileSync(join(process.cwd(), 'app/src/styles/layout.css'), 'utf8')
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(css).not.toMatch(/transition\s*:\s*all\b/i)
    expect(css).toContain('.topbar-island-jump {')
    expect(css).toContain('.topbar-island-jump-text {')
    expect(css).toContain('text-overflow: ellipsis')

    const appLines = readFileSync(join(process.cwd(), 'app/src/App.tsx'), 'utf8').split(/\r?\n/).filter(l => l.trim().length > 0)
    const topbarLines = readFileSync(join(process.cwd(), 'app/src/components/Topbar.tsx'), 'utf8').split(/\r?\n/).filter(l => l.trim().length > 0)
    expect(appLines.length).toBeLessThanOrEqual(290)
    expect(topbarLines.length).toBeLessThanOrEqual(225)
  })

  it('6. Topbar secretary view: opens popover when rulings exist, closes on dock jump or quickCount->0, falls back to inspector when idle', async () => {
    const { Topbar } = await loadMod<{ Topbar: (p: Record<string, unknown>) => unknown }>('app/src/components/Topbar.tsx')
    const onToggleInspector = vi.fn()
    const onOpenFocusDock = vi.fn()
    const onResolveRuling = vi.fn(async () => undefined)
    const baseProps = {
      toast: '',
      desktopView: 'chat',
      dockOpen: false,
      dockTab: 'studio',
      theme: 'dark',
      focusBadgeCount: 1,
      advancedMode: false,
      onToggleViewport: vi.fn(),
      onToggleSidebar: vi.fn(),
      onChangeDesktopView: vi.fn(),
      onToggleInspector,
      onOpenSwarms: vi.fn(),
      onOpenRace: vi.fn(),
      onToggleTheme: vi.fn(),
      onOpenGov: vi.fn(),
      onBackToSecretary: vi.fn(),
      onToast: vi.fn(),
      onResolveRuling,
      onOpenFocusDock,
      rulings: [{ id: 'rl-1', kind: 'tool_approval', status: 'pending', question: '允许写入？', toolName: 'write_file' }],
      threads: [],
      tasks: [],
    }
    const { host, root } = await mountEl(React.createElement(Topbar, baseProps))
    const bellBtn = host.querySelector('button[aria-label="切换待办面板"]')
    await clickEl(bellBtn)
    expect(host.querySelector('[data-testid="topbar-focus-popover"]')).toBeTruthy()
    expect(onToggleInspector).not.toHaveBeenCalled()

    await clickEl(host.querySelector('[data-testid="island-open-dock"]'))
    expect(host.querySelector('[data-testid="topbar-focus-popover"]')).toBeNull()
    expect(onOpenFocusDock).toHaveBeenCalledTimes(1)

    await clickEl(bellBtn)
    expect(host.querySelector('[data-testid="topbar-focus-popover"]')).toBeTruthy()

    await React.act(async () => { root.render(React.createElement(Topbar, { ...baseProps, focusBadgeCount: 0, rulings: [] })) })
    expect(host.querySelector('[data-testid="topbar-focus-popover"]')).toBeNull()

    await clickEl(host.querySelector('button[aria-label="切换待办面板"]'))
    expect(onToggleInspector).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="topbar-focus-popover"]')).toBeNull()
  })

  it('7. Topbar thread view: hides bell when idle, shows conditional bell alongside Diff button when stalled/pending', async () => {
    const { Topbar } = await loadMod<{ Topbar: (p: Record<string, unknown>) => unknown }>('app/src/components/Topbar.tsx')
    const activeThread = {
      id: 'th-1', title: '测试工位', harness: 'pi', editMode: 'worktree', workDir: '/tmp/repo',
      status: 'idle', canSteer: true, createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z',
    }
    const baseProps = {
      activeThread,
      toast: '',
      desktopView: 'chat',
      dockOpen: false,
      dockTab: 'diff',
      theme: 'dark',
      focusBadgeCount: 0,
      advancedMode: false,
      onToggleViewport: vi.fn(),
      onToggleSidebar: vi.fn(),
      onChangeDesktopView: vi.fn(),
      onToggleInspector: vi.fn(),
      onOpenSwarms: vi.fn(),
      onOpenRace: vi.fn(),
      onToggleTheme: vi.fn(),
      onOpenGov: vi.fn(),
      onBackToSecretary: vi.fn(),
      onToast: vi.fn(),
      onResolveRuling: vi.fn(async () => undefined),
      rulings: [],
      threads: [activeThread],
      tasks: [],
      livePulseItems: [],
    }
    const { host, root } = await mountEl(React.createElement(Topbar, baseProps))
    expect(host.querySelector('button[aria-label="并排切换 Diff 面板"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="topbar-thread-focus-btn"]')).toBeNull()

    await React.act(async () => {
      root.render(React.createElement(Topbar, {
        ...baseProps,
        livePulseItems: [{
          key: 'task:tk-1', kind: 'task', targetId: 'tk-1', title: '后台编译', actionLabel: '执行中', elapsedSec: 45, tone: 'running',
          stalled: { quietSec: 32, cause: 'model_wait', label: '等待模型', detail: '32s 无输出' },
        }],
      }))
    })
    expect(host.querySelector('button[aria-label="并排切换 Diff 面板"]')).toBeTruthy()
    const threadBell = host.querySelector('[data-testid="topbar-thread-focus-btn"]')
    expect(threadBell).toBeTruthy()
    expect(host.querySelector('[data-testid="topbar-stalled-count"]')?.textContent).toBe('慢 1')

    await clickEl(threadBell)
    expect(host.querySelector('[data-testid="topbar-focus-popover"]')).toBeTruthy()

    const bubbleSpy = vi.fn()
    document.addEventListener('keydown', bubbleSpy)
    cleanups.push(() => { document.removeEventListener('keydown', bubbleSpy) })
    await React.act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(host.querySelector('[data-testid="topbar-focus-popover"]')).toBeNull()
    expect(bubbleSpy).not.toHaveBeenCalled()
  })
})
