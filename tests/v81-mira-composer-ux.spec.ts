// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHistoryState, mergeRecalledDraft, pushSentHistory, recallNextPrompt, recallPrevPrompt } from '../app/src/lib/composer-history.ts'
import type { QueuedMessage, ResolveRulingFn, RulingItem } from '../app/src/types.ts'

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

const cleanups: Array<() => void | Promise<void>> = []

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, root }
}

function jsonResp(body: unknown, status = 200) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) })
}

const mkRuling = (id = 'rl-1'): RulingItem => ({
  id, kind: 'tool_approval', status: 'pending', question: '允许写入 src/a.ts？',
  toolName: 'write', maxGrantScope: 'thread', createdAt: '2026-12-24T00:00:00Z',
})

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('v81 Mira Composer UX: + menu, ruling guard, lossless queue recall & ↑/↓ history', () => {
  it('composer-history pure logic: mergeRecalledDraft, per-session cap-20, dedup, ↑/↓ & fallback', () => {
    expect(mergeRecalledDraft('', 'hello')).toBe('hello')
    expect(mergeRecalledDraft('  ', 'hello')).toBe('hello')
    expect(mergeRecalledDraft('prefix hello suffix', 'hello')).toBe('prefix hello suffix')
    expect(mergeRecalledDraft('first line  ', 'second line')).toBe('first line\nsecond line')

    const st = createHistoryState()
    expect(recallPrevPrompt(st, 's1', '', 'from-timeline')).toEqual({ handled: true, text: 'from-timeline' })
    expect(recallNextPrompt(st, 's1', 'from-timeline')).toEqual({ handled: true, text: '' })

    pushSentHistory(st, 's1', '   ')
    for (let i = 1; i <= 22; i++) pushSentHistory(st, 's1', `msg-${i}`)
    pushSentHistory(st, 's1', 'msg-22')
    expect(st.bySession['s1']).toHaveLength(20)
    expect(st.bySession['s1']![0]).toBe('msg-3')

    expect(recallPrevPrompt(st, 's1', 'typed')).toEqual({ handled: false, text: 'typed' })
    expect(recallPrevPrompt(st, 's1', '')).toEqual({ handled: true, text: 'msg-22' })
    expect(recallPrevPrompt(st, 's1', 'msg-22')).toEqual({ handled: true, text: 'msg-21' })
    expect(recallPrevPrompt(st, 's1', 'msg-21 edited')).toEqual({ handled: false, text: 'msg-21 edited' })
    expect(recallNextPrompt(st, 's1', 'msg-21 edited')).toEqual({ handled: false, text: 'msg-21 edited' })
    expect(recallPrevPrompt(st, 's2', '')).toEqual({ handled: false, text: '' })

    expect(recallPrevPrompt(st, 's2', '无历史草稿', undefined, { allowStashDraft: true })).toEqual({ handled: false, text: '无历史草稿' })
    expect(recallPrevPrompt(st, 's1', '草稿待存', undefined, { allowStashDraft: true })).toEqual({ handled: true, text: 'msg-22' })
    expect(recallPrevPrompt(st, 's1', 'msg-22', undefined, { allowStashDraft: true })).toEqual({ handled: true, text: 'msg-21' })
    expect(recallNextPrompt(st, 's1', 'msg-21')).toEqual({ handled: true, text: 'msg-22' })
    expect(recallNextPrompt(st, 's1', 'msg-22')).toEqual({ handled: true, text: '草稿待存' })
    expect(recallPrevPrompt(st, 's-fb', '草稿fb', 'fallback-1', { allowStashDraft: true })).toEqual({ handled: true, text: 'fallback-1' })
    expect(recallNextPrompt(st, 's-fb', 'fallback-1')).toEqual({ handled: true, text: '草稿fb' })
  })

  it('compact + menu keeps DOM invariant, toggles on click/Escape/outside, and integrates QuickCommands', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) =>
      String(url) === '/api/quick-commands'
        ? jsonResp({ items: [{ id: 'qc-1', label: '总结', kind: 'prompt', body: '请总结当前进度', createdAt: '2026-12-24T00:00:00Z' }] })
        : jsonResp({ ok: true })))
    const { RichComposer } = await loadMod<{ RichComposer: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RichComposer.tsx')
    let draft = ''
    function Harness() {
      const [v, setV] = React.useState('')
      draft = v
      return React.createElement(RichComposer, {
        mode: 'thread', threadId: 'th-1', workspaceId: 'ws-1', harnessLabel: 'Pi', busy: false, canSteer: true,
        queuedMessages: [], pendingRulings: [], draftValue: v, onDraftChange: setV,
        onSend: vi.fn(async () => undefined), onAbort: vi.fn(async () => undefined),
        onSlashAction: vi.fn(async () => false), onHashSwitch: vi.fn(async () => undefined), onResolveRuling: vi.fn(async () => undefined),
      })
    }
    const { host } = await mountEl(React.createElement(Harness))
    const plusBtn = host.querySelector('[data-testid="composer-plus-btn"]') as HTMLButtonElement
    const pop = host.querySelector('.composer-plus-popover') as HTMLDivElement
    expect(plusBtn.getAttribute('aria-expanded')).toBe('false')
    expect(pop.hidden).toBe(true)
    expect(host.querySelector('[data-testid="composer-attach-btn"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="composer-at-btn"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="composer-slash-btn"]')).toBeTruthy()
    expect(host.querySelector('.composer-foot-left .pill-slate')).toBeNull()

    await React.act(async () => { plusBtn.click() })
    expect(pop.hidden).toBe(false)
    await React.act(async () => { (host.querySelector('[data-testid="composer-quick-cmds-btn"]') as HTMLButtonElement).click() })
    expect(pop.hidden).toBe(false)
    expect(host.querySelector('.composer-qc-popover')).toBeTruthy()

    const fillBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '填入') as HTMLButtonElement
    await React.act(async () => { fillBtn.click() })
    expect(draft).toBe('请总结当前进度')
    expect(pop.hidden).toBe(true)

    await React.act(async () => { plusBtn.click() })
    expect(pop.hidden).toBe(false)
    await React.act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(pop.hidden).toBe(true)
  })

  it('lossless queue recall, paused hint, [MECH-013] ruling guard protection & ↑/↓ history in RichComposer', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000)
    const { RichComposer } = await loadMod<{ RichComposer: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RichComposer.tsx')
    const { RulingDock } = await loadMod<{ RulingDock: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RulingDock.tsx')

    const legacyDock = await mountEl(React.createElement(RulingDock, {
      pendingRulings: [], queuedMessages: [{ id: 'q0', text: 'old', createdAt: '2026-12-24T00:00:00Z' }],
      queueHeld: false, onResolveRuling: vi.fn(async () => undefined), onRemoveQueue: vi.fn(async () => undefined),
    }))
    expect(legacyDock.host.textContent).toContain('撤回')
    expect(legacyDock.host.textContent).not.toContain('撤回编辑')

    const onSend = vi.fn(async () => undefined)
    const onResolve = vi.fn<ResolveRulingFn>(async () => undefined)
    let failRemove = true
    const onRemoveQueue = vi.fn(async () => { if (failRemove) throw new Error('删除失败') })
    const q1: QueuedMessage = {
      id: 'q1', text: '排队指令', files: ['src/a.ts', 'src/a.ts'],
      attachments: [{ id: 'att-1', name: 'shot.png', mimeType: 'image/png', size: 10, url: '/att/1' }],
      createdAt: '2026-12-24T00:00:00Z',
    }
    let setQueue!: (q: QueuedMessage[]) => void
    let setRulings!: (r: RulingItem[]) => void
    function Harness() {
      const [draft, setDraft] = React.useState('')
      const [queue, _setQueue] = React.useState<QueuedMessage[]>([q1])
      const [rulings, _setRulings] = React.useState<RulingItem[]>([mkRuling('rl-1')])
      setQueue = _setQueue; setRulings = _setRulings
      return React.createElement(RichComposer, {
        mode: 'thread', threadId: 'th-hist', workspaceId: 'ws-1', harnessLabel: 'Pi', busy: false, canSteer: true,
        queueHeld: true, queuedMessages: queue, pendingRulings: rulings, draftValue: draft, lastUserPrompt: '上轮问题',
        onDraftChange: setDraft, onSend, onAbort: vi.fn(async () => undefined), onRemoveQueue,
        onSlashAction: vi.fn(async () => false), onHashSwitch: vi.fn(async () => undefined), onResolveRuling: onResolve,
      })
    }
    const { host } = await mountEl(React.createElement(Harness))
    expect(host.querySelector('.queue-held-hint')?.textContent).toContain('队列已暂停（上轮中断或异常）')

    await React.act(async () => { (host.querySelector('[data-testid="queue-recall-q1"]') as HTMLButtonElement).click() })
    expect(host.textContent).toContain('删除失败')
    expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')

    failRemove = false
    await React.act(async () => {
      (host.querySelector('[data-testid="queue-recall-q1"]') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    await React.act(async () => { setQueue([]) })
    const ta = host.querySelector('textarea') as HTMLTextAreaElement
    expect(ta.value).toBe('排队指令')
    expect(host.querySelectorAll('.composer-chips .chip-pill')).toHaveLength(2)

    // [MECH-013]: recalled queue text must NOT trigger ruling rejection on Enter
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    expect(onResolve).not.toHaveBeenCalled()
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: '排队指令', files: ['src/a.ts'], attachmentIds: ['att-1'] }))

    // ↑/↓ history recall + ruling guard protection
    await React.act(async () => { setRulings([mkRuling('rl-2')]) })
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })) })
    expect(ta.value).toBe('排队指令')
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    expect(onResolve).not.toHaveBeenCalled()
    expect(onSend).toHaveBeenCalledTimes(2)
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })) })
    expect(ta.value).toBe('排队指令')
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
    expect(ta.value).toBe('')
  })

  it('syncs external lastUserPrompt (Starter Card send) into per-session ↑/↓ history before subsequent typed sends', async () => {
    const { RichComposer } = await loadMod<{ RichComposer: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RichComposer.tsx')
    const onSend = vi.fn(async () => undefined)
    let setExternalLast!: (v: string | undefined) => void
    function Harness() {
      const [draft, setDraft] = React.useState('')
      const [lastPrompt, _setLastPrompt] = React.useState<string | undefined>(undefined)
      setExternalLast = _setLastPrompt
      return React.createElement(RichComposer, {
        mode: 'secretary', harnessLabel: '总秘', busy: false, canSteer: false,
        queuedMessages: [], pendingRulings: [], draftValue: draft, lastUserPrompt: lastPrompt,
        onDraftChange: setDraft, onSend, onAbort: vi.fn(async () => undefined),
        onSlashAction: vi.fn(async () => false), onHashSwitch: vi.fn(async () => undefined), onResolveRuling: vi.fn(async () => undefined),
      })
    }
    const { host } = await mountEl(React.createElement(Harness))
    const ta = host.querySelector('textarea') as HTMLTextAreaElement

    // Starter Card dispatches Turn 1 directly, updating feed lastUserPrompt externally
    await React.act(async () => { setExternalLast('起步卡首轮提问') })
    // User types Turn 2 in RichComposer and hits Enter
    await React.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(ta, '手动第二轮追问')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })

    // Empty composer ArrowUp twice recalls Turn 2 then Starter Turn 1
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })) })
    expect(ta.value).toBe('手动第二轮追问')
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })) })
    expect(ta.value).toBe('起步卡首轮提问')
  })
})
