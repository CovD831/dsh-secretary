// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FeedEntry, ThreadRecord, ThreadTimelineItem } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...a: unknown[]) => unknown
  useState: <T>(init: T) => [T, (next: T | ((prev: T) => T)) => void]
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void }
}

const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const timelineRenderSpy = vi.fn()
vi.mock('../app/src/hooks/useDisclosureHold.ts', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../app/src/hooks/useDisclosureHold.ts')
  const origHook = actual.useTimelineScrollController as (...args: unknown[]) => unknown
  return {
    ...actual,
    useTimelineScrollController: (...args: unknown[]) => {
      timelineRenderSpy()
      return origHook(...args)
    },
  }
})

const cleanups: Array<() => void | Promise<void>> = []

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, root }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Element.prototype.scrollIntoView = vi.fn()
  document.documentElement.style.removeProperty('--composer-h')
  timelineRenderSpy.mockClear()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  document.documentElement.style.removeProperty('--composer-h')
  vi.restoreAllMocks()
})

describe('Wave 15: Frontend INP, lazy TurnCollapseGroup, ANSI sanitization & giant user paste collapse', () => {
  it('scopes --composer-h to .composer-area and skips layout reads/writes on unchanged single-line keystrokes', async () => {
    const { RichComposer } = await loadMod<{ RichComposer: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RichComposer.tsx')
    let setDraft!: (v: string) => void
    function Harness() {
      const [draft, _setDraft] = React.useState('')
      setDraft = _setDraft
      return React.createElement(RichComposer, {
        mode: 'thread', threadId: 'th-inp', workspaceId: 'ws-1', harnessLabel: 'Pi', busy: false, canSteer: true,
        queuedMessages: [], pendingRulings: [], draftValue: draft, onDraftChange: _setDraft,
        onSend: vi.fn(async () => undefined), onAbort: vi.fn(async () => undefined),
        onSlashAction: vi.fn(async () => false), onHashSwitch: vi.fn(async () => undefined), onResolveRuling: vi.fn(async () => undefined),
      })
    }
    const { host } = await mountEl(React.createElement(Harness))
    const ta = host.querySelector('textarea') as HTMLTextAreaElement
    const area = host.querySelector('.composer-area') as HTMLElement
    const setPropSpy = vi.spyOn(area.style, 'setProperty')
    let measuredHeight = 44
    const scrollHeightSpy = vi.fn(() => measuredHeight)
    Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: scrollHeightSpy })

    expect(document.documentElement.style.getPropertyValue('--composer-h')).toBe('')

    for (const next of ['a', 'ab', 'abc', 'abcd', 'abcde']) {
      await React.act(async () => { setDraft(next) })
    }
    expect(document.documentElement.style.getPropertyValue('--composer-h')).toBe('')
    expect(scrollHeightSpy).toHaveBeenCalledTimes(0)
    expect(setPropSpy).toHaveBeenCalledTimes(0)

    measuredHeight = 96
    await React.act(async () => { setDraft('line1\nline2\nline3') })
    expect(document.documentElement.style.getPropertyValue('--composer-h')).toBe('')
    expect(area.style.getPropertyValue('--composer-h')).toBe('96px')

    setPropSpy.mockClear()
    await React.act(async () => { setDraft('line1\nline2\nline3x') })
    expect(setPropSpy).toHaveBeenCalledTimes(0)

    await React.act(async () => { setDraft('') })
    expect(area.style.getPropertyValue('--composer-h')).toBe('44px')
    expect(document.documentElement.style.getPropertyValue('--composer-h')).toBe('')
  })

  it('DesktopSessionStage stabilizes inline callbacks so typing in composer preserves React.memo(TimelineList)', async () => {
    const { DesktopSessionStage } = await loadMod<{ DesktopSessionStage: (p: Record<string, unknown>) => unknown }>('app/src/components/DesktopSessionStage.tsx')
    const th: ThreadRecord = {
      id: 'th-memo', title: 'Memo test', harness: 'pi', editMode: 'in-place',
      workDir: '/tmp', status: 'idle', canSteer: true,
      createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z',
    }
    const items: ThreadTimelineItem[] = [
      { id: 'u-1', kind: 'user_message', createdAt: '2026-12-25T00:00:01Z', text: 'hi' },
      { id: 'a-1', kind: 'assistant_message', createdAt: '2026-12-25T00:00:02Z', text: 'hello' },
    ]
    const feed: FeedEntry[] = []
    const tasks = [] as const
    const threads = [th] as const
    const secTools = [] as const
    const rulings = [] as const
    const workflows = [] as const
    const connectors = [] as const
    const noop = vi.fn()
    const noopAsync = vi.fn(async () => undefined)
    const noopSlash = vi.fn(async () => false)
    let setDraft!: (v: string) => void

    function StageHarness() {
      const [draft, _setDraft] = React.useState('')
      setDraft = _setDraft
      return React.createElement(DesktopSessionStage, {
        desktopView: 'chat', activeThread: th, threads, timeline: items, feed, tasks,
        secBusy: false, secStream: '', secTools, hasMore: false, rulings, workflows, connectors,
        draftValue: draft, onDraftChange: _setDraft, onLoadMore: noop, onSend: noopAsync, onAbort: noopAsync,
        onPromoteQueue: noopAsync, onRemoveQueue: noopAsync, onSlashAction: noopSlash, onHashSwitch: noopAsync,
        onResolveRuling: noopAsync, onOpenTask: noop, onOpenThread: noop, onOpenFocus: noop,
        onConnectPrompt: noop, onThreadUpdated: noop, onInsertFileRef: noop, onToast: noop,
      })
    }

    await mountEl(React.createElement(StageHarness))
    const initialRenders = timelineRenderSpy.mock.calls.length
    expect(initialRenders).toBe(1)

    await React.act(async () => { setDraft('h') })
    await React.act(async () => { setDraft('he') })
    await React.act(async () => { setDraft('hel') })
    expect(timelineRenderSpy.mock.calls.length).toBe(initialRenders)
  })

  it('TurnCollapseGroup lazy-mounts children only when opened (0 hidden nodes on initial closed render)', async () => {
    const { TurnCollapseGroup } = await loadMod<{ TurnCollapseGroup: (p: Record<string, unknown>) => unknown }>('app/src/components/timeline/TurnCollapseGroup.tsx')
    const steps: Extract<ThreadTimelineItem, { kind: 'reasoning' | 'tool_call' }>[] = [
      { id: 'r1', kind: 'reasoning', createdAt: '2026-12-25T00:00:00Z', text: 'thinking...', streaming: false },
      { id: 't1', kind: 'tool_call', createdAt: '2026-12-25T00:00:01Z', name: 'read', category: 'read', status: 'completed', durationMs: 10, inputPreview: '{"p":"a.ts"}' },
    ]
    const { host } = await mountEl(React.createElement(TurnCollapseGroup, { items: steps }))
    const trigger = host.querySelector('.turn-collapse-trigger') as HTMLButtonElement
    const body = host.querySelector('.turn-collapse-body') as HTMLDivElement

    expect(body.hidden).toBe(true)
    expect(body.children.length).toBe(0)
    expect(body.querySelectorAll('*').length).toBe(0)

    await React.act(async () => { trigger.click() })
    expect(body.hidden).toBe(false)
    expect(body.children.length).toBe(2)
  })

  it('strips genuine ANSI CSI/OSC sequences on paste and display while preserving literal markdown [0m]', async () => {
    const { RichComposer } = await loadMod<{ RichComposer: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RichComposer.tsx')
    let latestDraft = ''
    function ComposerHarness() {
      const [draft, setDraft] = React.useState('')
      latestDraft = draft
      return React.createElement(RichComposer, {
        mode: 'thread', threadId: 'th-ansi', workspaceId: 'ws-1', harnessLabel: 'Pi', busy: false, canSteer: true,
        queuedMessages: [], pendingRulings: [], draftValue: draft, onDraftChange: setDraft,
        onSend: vi.fn(async () => undefined), onAbort: vi.fn(async () => undefined),
        onSlashAction: vi.fn(async () => false), onHashSwitch: vi.fn(async () => undefined), onResolveRuling: vi.fn(async () => undefined),
      })
    }
    const cMount = await mountEl(React.createElement(ComposerHarness))
    const ta = cMount.host.querySelector('textarea') as HTMLTextAreaElement
    const rawAnsi = '\x1b[31mFAIL\x1b[0m \x1b[?25l\u009b32mOK\u009b0m \x1b]8;;https://example.com\x07link\x1b]8;;\x07 [0m]'
    const pasteEv = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown }
    pasteEv.clipboardData = {
      items: [],
      getData: (type: string) => (type === 'text/plain' ? rawAnsi : ''),
    }
    await React.act(async () => { ta.dispatchEvent(pasteEv) })
    expect(pasteEv.defaultPrevented).toBe(true)
    expect(latestDraft).toBe('FAIL OK link [0m]')

    const { SecretaryFeed } = await loadMod<{ SecretaryFeed: (p: Record<string, unknown>) => unknown }>('app/src/components/timeline/SecretaryFeed.tsx')
    const feed: FeedEntry[] = [{ id: 'f-ansi', role: 'boss', kind: 'message', text: rawAnsi, at: '2026-12-25T00:00:00Z' }]
    const sMount = await mountEl(React.createElement(SecretaryFeed, { feed, secretaryStreamText: '', secretaryTools: [] }))
    expect(sMount.host.querySelector('.msg-user-text')?.textContent).toBe('FAIL OK link [0m]')

    const { TimelineList } = await loadMod<{ TimelineList: (p: Record<string, unknown>) => unknown }>('app/src/components/timeline/TimelineList.tsx')
    const items: ThreadTimelineItem[] = [{ id: 'u-ansi', kind: 'user_message', createdAt: '2026-12-25T00:00:00Z', text: rawAnsi }]
    const tMount = await mountEl(React.createElement(TimelineList, { mode: 'thread', items, feed: [], secretaryStreamText: '', secretaryTools: [] }))
    expect(tMount.host.querySelector('.msg-user-text')?.textContent).toBe('FAIL OK link [0m]')
  })

  it('collapses giant user pastes (>18 lines or >1200 chars) in both SecretaryFeed and TimelineList', async () => {
    const { SecretaryFeed } = await loadMod<{ SecretaryFeed: (p: Record<string, unknown>) => unknown }>('app/src/components/timeline/SecretaryFeed.tsx')
    const { TimelineList } = await loadMod<{ TimelineList: (p: Record<string, unknown>) => unknown }>('app/src/components/timeline/TimelineList.tsx')

    const longLines = Array.from({ length: 25 }, (_, i) => `row-${i + 1}`).join('\n')
    const longSingle = 'x'.repeat(1400)
    const feed: FeedEntry[] = [
      { id: 'f-short', role: 'boss', kind: 'message', text: 'short msg', at: '2026-12-25T00:00:00Z' },
      { id: 'f-lines', role: 'boss', kind: 'message', text: longLines, at: '2026-12-25T00:00:01Z' },
    ]
    const sMount = await mountEl(React.createElement(SecretaryFeed, { feed, secretaryStreamText: '', secretaryTools: [] }))
    const sArticles = sMount.host.querySelectorAll('article.msg-user')
    expect(sArticles[0]!.querySelector('[data-testid="msg-user-toggle"]')).toBeNull()
    const sBtn = sArticles[1]!.querySelector('[data-testid="msg-user-toggle"]') as HTMLButtonElement
    expect(sBtn.textContent).toBe('展开全部 (25 行)')
    expect(sArticles[1]!.querySelector('.msg-user-text')?.textContent).not.toContain('row-25')
    await React.act(async () => { sBtn.click() })
    expect(sBtn.textContent).toBe('收起')
    expect(sArticles[1]!.querySelector('.msg-user-text')?.textContent).toContain('row-25')
    await React.act(async () => { sBtn.click() })
    expect(sBtn.textContent).toBe('展开全部 (25 行)')

    const items: ThreadTimelineItem[] = [
      { id: 'u-lines', kind: 'user_message', createdAt: '2026-12-25T00:00:00Z', text: longLines },
      { id: 'u-chars', kind: 'user_message', createdAt: '2026-12-25T00:00:01Z', text: longSingle },
    ]
    const tMount = await mountEl(React.createElement(TimelineList, { mode: 'thread', items, feed: [], secretaryStreamText: '', secretaryTools: [] }))
    const tArticles = tMount.host.querySelectorAll('article.msg-user')
    const tLinesBtn = tArticles[0]!.querySelector('[data-testid="msg-user-toggle"]') as HTMLButtonElement
    const tCharsBtn = tArticles[1]!.querySelector('[data-testid="msg-user-toggle"]') as HTMLButtonElement
    expect(tLinesBtn.textContent).toBe('展开全部 (25 行)')
    expect(tCharsBtn.textContent).toBe('展开全部 (1 行)')
    expect((tArticles[1]!.querySelector('.msg-user-text')?.textContent ?? '').length).toBeLessThan(1400)
    await React.act(async () => { tCharsBtn.click() })
    expect((tArticles[1]!.querySelector('.msg-user-text')?.textContent ?? '').length).toBe(1400)
  })
})
