// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadRecord, ThreadTimelineItem } from '../app/src/types.ts'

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

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  readonly url: string
  onopen: ((ev: Event) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onerror: ((ev: Event) => void) | null = null
  onclose: ((ev: { code?: number }) => void) | null = null
  closed = false

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  close() {
    this.closed = true
  }
}

class FakeEventSource {
  static instances: FakeEventSource[] = []
  readonly url: string
  onopen: ((ev: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: Event) => void) | null = null
  listeners = new Map<string, Array<(ev: MessageEvent) => void>>()
  closed = false

  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, fn: (ev: MessageEvent) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  close() {
    this.closed = true
  }
}

const cleanups: Array<() => void | Promise<void>> = []

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, root }
}

async function waitUntil(pred: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out')
    await React.act(async () => { await new Promise(r => setTimeout(r, 25)) })
  }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Element.prototype.scrollIntoView = vi.fn()
  FakeWebSocket.instances = []
  FakeEventSource.instances = []
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Wave 11: SSE reconnect state resync & Composer caret-0 draft stash', () => {
  it('(a) connectSse resets lastSeq on server restart (latestSeq 85 -> 2) and fires onReconnect only after initial open', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource)

    const { connectSse } = await loadMod<{
      connectSse: (opts: {
        initialSeq?: number
        onState: (s: string) => void
        onEvent: (ev: { seq: number; at: string; type: string; data: unknown }) => void
        onReconnect?: () => void
      }) => () => void
    }>('app/src/lib/sse.ts')

    const states: string[] = []
    const events: Array<{ seq: number; type: string }> = []
    const onReconnect = vi.fn()

    const stop = connectSse({
      initialSeq: 80,
      onState: s => states.push(s),
      onEvent: ev => events.push({ seq: ev.seq, type: ev.type }),
      onReconnect,
    })

    try {
      expect(FakeWebSocket.instances).toHaveLength(1)
      const ws1 = FakeWebSocket.instances[0]!
      expect(ws1.url).toContain('sinceSeq=80')

      ws1.onopen?.(new Event('open'))
      ws1.onmessage?.({ data: JSON.stringify({ kind: 'connected', latestSeq: 80 }) })
      expect(states).toContain('open')
      expect(onReconnect).toHaveBeenCalledTimes(0)

      ws1.onmessage?.({ data: JSON.stringify({ seq: 85, at: 't1', type: 'feed.appended', data: { id: 'f1' } }) })
      expect(events).toEqual([{ seq: 85, type: 'feed.appended' }])

      ws1.onclose?.({ code: 1006 })
      await vi.advanceTimersByTimeAsync(850)
      expect(FakeWebSocket.instances).toHaveLength(2)

      const ws2 = FakeWebSocket.instances[1]!
      expect(ws2.url).toContain('sinceSeq=85')
      ws2.onopen?.(new Event('open'))
      expect(onReconnect).toHaveBeenCalledTimes(1)

      ws2.onmessage?.({ data: JSON.stringify({ kind: 'connected', latestSeq: 2 }) })
      ws2.onmessage?.({ data: JSON.stringify({ seq: 3, at: 't2', type: 'feed.appended', data: { id: 'f2' } }) })
      expect(events).toEqual([
        { seq: 85, type: 'feed.appended' },
        { seq: 3, type: 'feed.appended' },
      ])

      ws2.onclose?.({ code: 1006 })
      await vi.advanceTimersByTimeAsync(850)
      expect(FakeWebSocket.instances).toHaveLength(3)
      expect(FakeWebSocket.instances[2]!.url).toContain('sinceSeq=3')
    } finally {
      stop()
    }
  })

  it('(a2) connectSse initial WS->SSE fallback does not fire onReconnect, and SSE seq regression resets lastSeq', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource)

    const { connectSse } = await loadMod<{
      connectSse: (opts: {
        initialSeq?: number
        onState: (s: string) => void
        onEvent: (ev: { seq: number; at: string; type: string; data: unknown }) => void
        onReconnect?: () => void
      }) => () => void
    }>('app/src/lib/sse.ts')

    const onReconnect = vi.fn()
    const events: number[] = []
    const stop = connectSse({
      initialSeq: 40,
      onState: () => undefined,
      onEvent: ev => events.push(ev.seq),
      onReconnect,
    })

    try {
      const ws1 = FakeWebSocket.instances[0]!
      ws1.onclose?.({ code: 1006 })
      expect(FakeEventSource.instances).toHaveLength(1)
      const es1 = FakeEventSource.instances[0]!
      es1.onopen?.(new Event('open'))
      expect(onReconnect).toHaveBeenCalledTimes(0)

      es1.onerror?.(new Event('error'))
      await vi.advanceTimersByTimeAsync(850)
      expect(FakeWebSocket.instances).toHaveLength(2)

      const ws2 = FakeWebSocket.instances[1]!
      ws2.onopen?.(new Event('open'))
      expect(onReconnect).toHaveBeenCalledTimes(1)

      ws2.onmessage?.({ data: JSON.stringify({ seq: 2, at: 't', type: 'feed.appended', data: { id: 'f3' } }) })
      expect(events).toEqual([2])

      ws2.onclose?.({ code: 1006 })
      await vi.advanceTimersByTimeAsync(850)
      expect(FakeWebSocket.instances).toHaveLength(3)
      expect(FakeWebSocket.instances[2]!.url).toContain('sinceSeq=2')
    } finally {
      stop()
    }
  })

  it('(b) useWorkbenchData reconciles Direct Thread status, clears stale streaming item & secBusy/secStream on WS reconnect without manual reload', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource)

    const { api } = await loadMod<{ api: Record<string, (...args: unknown[]) => Promise<unknown>> }>('app/src/lib/api.ts')
    const { govApi } = await loadMod<{ govApi: Record<string, (...args: unknown[]) => Promise<unknown>> }>('app/src/lib/api-gov.ts')
    const { apiExt } = await loadMod<{ apiExt: Record<string, (...args: unknown[]) => Promise<unknown>> }>('app/src/lib/api-ext.ts')
    const { useWorkbenchData } = await loadMod<{
      useWorkbenchData: (
        activeId: string,
        onSelectActiveId: (fn: (cur: string) => string) => void,
        flashToast: (msg: string) => void,
        enabled?: boolean,
      ) => {
        bootstrapped: boolean
        threads: ThreadRecord[]
        timeline: ThreadTimelineItem[]
        secBusy: boolean
        secStream: string
        secBusyRef: { current: boolean }
        bossTurnInFlightRef: { current: boolean }
      }
    }>('app/src/hooks/useWorkbenchData.ts')

    const runningThread: ThreadRecord = {
      id: 'th-1', title: 'Direct Thread', harness: 'pi', editMode: 'in-place',
      workDir: '/tmp', status: 'running', canSteer: true,
      createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z',
    }
    const idleThread: ThreadRecord = { ...runningThread, status: 'idle', updatedAt: '2026-12-25T00:01:00Z' }
    const staleStreamItem: ThreadTimelineItem = {
      id: 'asst-1', kind: 'assistant_message', createdAt: '2026-12-25T00:00:01Z',
      text: '正在执行到一半...', streaming: true,
    }
    const reconciledItem: ThreadTimelineItem = {
      id: 'asst-1', kind: 'assistant_message', createdAt: '2026-12-25T00:00:01Z',
      text: '服务重启，已恢复空闲。', streaming: false,
    }

    let restarted = false
    vi.spyOn(govApi, 'listMemory').mockResolvedValue(null)
    vi.spyOn(govApi, 'evalProposals').mockResolvedValue(null)
    vi.spyOn(govApi, 'getDoctor').mockResolvedValue(null)
    vi.spyOn(apiExt, 'listSkills').mockResolvedValue({ skills: [], workspaces: [] })
    vi.spyOn(apiExt, 'listMcpServers').mockResolvedValue({ servers: [], errors: [] })
    vi.spyOn(api, 'getSettings').mockResolvedValue({ workspaces: [] })
    vi.spyOn(api, 'listProviders').mockResolvedValue([])
    vi.spyOn(api, 'listHarnesses').mockResolvedValue([])
    vi.spyOn(api, 'listTasks').mockResolvedValue([])
    vi.spyOn(api, 'listRulings').mockResolvedValue([])
    vi.spyOn(api, 'listGrants').mockResolvedValue([])
    vi.spyOn(api, 'listWatches').mockResolvedValue([])
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([])
    vi.spyOn(api, 'listWorkflowRuns').mockResolvedValue([])
    vi.spyOn(api, 'listWorkItems').mockResolvedValue([])
    vi.spyOn(api, 'listConnectors').mockResolvedValue([])
    vi.spyOn(api, 'listConnectorPresets').mockResolvedValue([])
    vi.spyOn(api, 'listSwarms').mockResolvedValue({ swarms: [] })
    vi.spyOn(api, 'health').mockImplementation(async () =>
      restarted ? { ok: true, latestSeq: 1, chatInFlight: false } : { ok: true, latestSeq: 10, chatInFlight: true },
    )
    vi.spyOn(api, 'getFeed').mockImplementation(async () => ({ items: [], latestSeq: restarted ? 1 : 10 }))
    vi.spyOn(api, 'listThreads').mockImplementation(async () => [restarted ? idleThread : runningThread])
    vi.spyOn(api, 'getThread').mockImplementation(async () =>
      restarted
        ? { thread: idleThread, rows: [{ seq: 1, item: reconciledItem }], hasMore: false }
        : { thread: runningThread, rows: [{ seq: 1, item: staleStreamItem }], hasMore: false },
    )

    const stableSelect = vi.fn()
    const stableToast = vi.fn()
    let wbRes!: ReturnType<typeof useWorkbenchData>
    function Harness() {
      wbRes = useWorkbenchData('th-1', stableSelect, stableToast, true)
      return null
    }
    await mountEl(React.createElement(Harness))
    await waitUntil(() => wbRes.bootstrapped && FakeWebSocket.instances.length === 1 && wbRes.timeline.length === 1)

    const ws1 = FakeWebSocket.instances[0]!
    await React.act(async () => {
      ws1.onopen?.(new Event('open'))
      ws1.onmessage?.({ data: JSON.stringify({ kind: 'connected', latestSeq: 10 }) })
      ws1.onmessage?.({ data: JSON.stringify({ seq: 11, at: 't', type: 'chat.started', data: { attemptId: 'att-1', source: 'boss' } }) })
      ws1.onmessage?.({ data: JSON.stringify({ seq: 12, at: 't', type: 'chat.delta', data: { delta: '总秘残留流式输出' } }) })
    })

    expect(wbRes.threads.find(t => t.id === 'th-1')?.status).toBe('running')
    expect(wbRes.timeline[0]?.kind === 'assistant_message' && wbRes.timeline[0].streaming).toBe(true)
    expect(wbRes.secBusy).toBe(true)
    expect(wbRes.secStream).toBe('总秘残留流式输出')

    restarted = true
    await React.act(async () => { ws1.onclose?.({ code: 1006 }) })
    await waitUntil(() => FakeWebSocket.instances.length >= 2)
    const ws2 = FakeWebSocket.instances[1]!

    await React.act(async () => {
      ws2.onopen?.(new Event('open'))
      ws2.onmessage?.({ data: JSON.stringify({ kind: 'connected', latestSeq: 1 }) })
    })
    await waitUntil(() =>
      wbRes.threads.find(t => t.id === 'th-1')?.status === 'idle'
      && wbRes.timeline[0]?.kind === 'assistant_message'
      && wbRes.timeline[0].streaming === false
      && !wbRes.secBusy,
    )

    expect(wbRes.threads.find(t => t.id === 'th-1')?.status).toBe('idle')
    expect(wbRes.timeline).toEqual([reconciledItem])
    expect(wbRes.secBusy).toBe(false)
    expect(wbRes.secStream).toBe('')
    expect(wbRes.secBusyRef.current).toBe(false)
    expect(wbRes.bossTurnInFlightRef.current).toBe(false)
    expect(FakeWebSocket.instances).toHaveLength(2)

    await React.act(async () => {
      ws2.onmessage?.({ data: JSON.stringify({ seq: 2, at: 't2', type: 'thread.item', data: { threadId: 'th-1', item: { id: 'u-next', kind: 'user_message', createdAt: 't2', text: '重连后新消息' } } }) })
    })
    expect(wbRes.timeline.some(it => it.id === 'u-next')).toBe(true)
  })

  it('(c) RichComposer with unsent draft at caret 0 recalls history on ArrowUp and restores draft on ArrowDown, while non-zero caret keeps draft', async () => {
    const { RichComposer } = await loadMod<{ RichComposer: (p: Record<string, unknown>) => unknown }>('app/src/components/composer/RichComposer.tsx')
    let setExternalLast!: (v: string | undefined) => void

    function Harness() {
      const [draft, setDraft] = React.useState('')
      const [lastPrompt, _setLastPrompt] = React.useState<string | undefined>(undefined)
      setExternalLast = _setLastPrompt
      return React.createElement(RichComposer, {
        mode: 'thread', threadId: 'th-draft', workspaceId: 'ws-1', harnessLabel: 'Pi', busy: false, canSteer: true,
        queuedMessages: [], pendingRulings: [], draftValue: draft, lastUserPrompt: lastPrompt,
        onDraftChange: setDraft, onSend: vi.fn(async () => undefined), onAbort: vi.fn(async () => undefined),
        onSlashAction: vi.fn(async () => false), onHashSwitch: vi.fn(async () => undefined), onResolveRuling: vi.fn(async () => undefined),
      })
    }

    const { host } = await mountEl(React.createElement(Harness))
    const ta = host.querySelector('textarea') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set

    await React.act(async () => {
      setter?.call(ta, '无历史草稿')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    ta.setSelectionRange(0, 0)
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })) })
    expect(ta.value).toBe('无历史草稿')

    await React.act(async () => { setExternalLast('历史第一问') })
    await React.act(async () => {
      setter?.call(ta, '草稿不丢失')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })

    ta.setSelectionRange(2, 2)
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })) })
    expect(ta.value).toBe('草稿不丢失')

    ta.setSelectionRange(0, 0)
    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })) })
    expect(ta.value).toBe('历史第一问')

    await React.act(async () => { ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
    expect(ta.value).toBe('草稿不丢失')
  })
})
