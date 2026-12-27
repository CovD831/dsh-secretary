// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RulingItem, TaskRecord, ThreadRecord } from '../app/src/types.ts'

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
  constructor(url: string) { this.url = url; FakeWebSocket.instances.push(this) }
  close() {}
}

class FakeEventSource {
  static instances: FakeEventSource[] = []
  readonly url: string
  onopen: ((ev: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: Event) => void) | null = null
  listeners = new Map<string, Array<(ev: MessageEvent) => void>>()
  constructor(url: string) { this.url = url; FakeEventSource.instances.push(this) }
  addEventListener(type: string, fn: (ev: MessageEvent) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  close() {}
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
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
  }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  FakeWebSocket.instances = []
  FakeEventSource.instances = []
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('v10 P0: SSE EVENT_TYPES, thread.report_ready, patrol.alert & cross-device ruling toast', () => {
  it('1. SSE fallback receives all named events in EVENT_TYPES without dropping silent/patrol/provider/inbound streams', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource)

    const { connectSse } = await loadMod<{
      connectSse: (opts: {
        initialSeq?: number; onState: (s: string) => void
        onEvent: (ev: { seq: number; at: string; type: string; data: unknown }) => void
      }) => () => void
    }>('app/src/lib/sse.ts')

    const received: string[] = []
    const stop = connectSse({ initialSeq: 1, onState: () => undefined, onEvent: ev => received.push(ev.type) })
    try {
      FakeWebSocket.instances[0]!.onclose?.({ code: 1006 })
      const es = FakeEventSource.instances[0]!
      es.onopen?.(new Event('open'))

      const types = [
        'task.text', 'patrol.alert', 'providers.updated', 'inbound.signal',
        'inbound.digest', 'im.inbox.updated', 'workflow.recipes.updated', 'chat.silent_done',
      ]
      types.forEach((type, idx) => {
        const frame = { data: JSON.stringify({ seq: idx + 2, at: '2026-12-28T00:00:00Z', type, data: { idx } }) } as MessageEvent
        for (const fn of es.listeners.get(type) ?? []) fn(frame)
      })
      expect(received).toEqual(types)
    } finally {
      stop()
    }
  })

  it('2. createWorkbenchBusHandler applies thread.report_ready onto matching thread, updates ledger, and forwards to pulse', async () => {
    const { WorkbenchStateLedger } = await loadMod<{ WorkbenchStateLedger: new () => { markThreadMetaWrite: (id: string) => void } }>('app/src/lib/state-ledger.ts')
    const { createWorkbenchBusHandler } = await loadMod<{ createWorkbenchBusHandler: (d: Record<string, unknown>) => (ev: Record<string, unknown>) => void }>('app/src/hooks/workbench-bus-events.ts')

    const ledger = new WorkbenchStateLedger()
    const markSpy = vi.spyOn(ledger, 'markThreadMetaWrite')
    const pulsed: string[] = []
    let threads: ThreadRecord[] = [{
      id: 'th-1', title: 'Auth Fix', harness: 'pi', editMode: 'in-place', workDir: '/tmp',
      status: 'idle', canSteer: true, createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z',
    }]

    const handler = createWorkbenchBusHandler({
      activeIdRef: { current: 'secretary' }, activeAttemptIdRef: { current: null },
      secBusyRef: { current: false }, bossTurnInFlightRef: { current: false },
      onPulseBusEventRef: { current: (ev: { type: string }) => pulsed.push(ev.type) },
      ledger, onSelectActiveId: vi.fn(),
      setSecBusy: vi.fn(), setSecStream: vi.fn(), setSecTools: vi.fn(), setFeed: vi.fn(),
      setThreads: (up: ThreadRecord[] | ((p: ThreadRecord[]) => ThreadRecord[])) => {
        threads = typeof up === 'function' ? up(threads) : up
      },
      setTimeline: vi.fn(), setRulings: vi.fn(), setGrants: vi.fn(), setWatches: vi.fn(),
      setTasks: vi.fn(), setWorkflows: vi.fn(), setWorkflowRuns: vi.fn(), setWorkItems: vi.fn(),
      setSettings: vi.fn(), setConnectors: vi.fn(), setSwarms: vi.fn(), setRecentSwarmPosts: vi.fn(),
      refreshMemoryInbox: vi.fn(async () => undefined),
    })

    handler({
      seq: 12, at: '2026-12-28T00:00:00.000Z', type: 'thread.report_ready',
      data: {
        threadId: 'th-1', title: 'Auth Fix',
        report: { turnId: 't1', at: '2026-12-28T00:00:05.000Z', origin: 'secretary', status: 'completed', brief: '需要确认网关超时阈值', needsBoss: true },
      },
    })

    expect(threads[0]?.lastReport?.needsBoss).toBe(true)
    expect(threads[0]?.lastReport?.brief).toBe('需要确认网关超时阈值')
    expect(markSpy).toHaveBeenCalledWith('th-1')
    expect(pulsed).toEqual(['thread.report_ready'])
  })

  it('3. patrol.alert marks running task as stalled in useLiveActivityPulse, clears on fresh task.text, and providers.updated refreshes providers', async () => {
    const { api } = await loadMod<{ api: { listProviders: () => Promise<unknown[]> } }>('app/src/lib/api.ts')
    const { useLiveActivityPulse } = await loadMod<{ useLiveActivityPulse: (tasks: TaskRecord[], threads: ThreadRecord[]) => { items: Array<{ targetId: string; stalled?: { quietSec: number } | null }>; onBusEvent: (ev: Record<string, unknown>) => void } }>('app/src/hooks/useLiveActivityPulse.ts')
    const { createWorkbenchBusHandler } = await loadMod<{ createWorkbenchBusHandler: (d: Record<string, unknown>) => (ev: Record<string, unknown>) => void }>('app/src/hooks/workbench-bus-events.ts')

    const listProvSpy = vi.spyOn(api, 'listProviders').mockResolvedValue([{ id: 'p-new', name: 'Updated Provider', api: 'openai-completions', models: [] }])
    const tasks: TaskRecord[] = [{ id: 'tk-stale', title: 'Stale Worker', mode: 'coding', status: 'running', workDir: '/tmp', createdAt: new Date().toISOString() }]
    let pulseRef!: ReturnType<typeof useLiveActivityPulse>
    function Harness() { pulseRef = useLiveActivityPulse(tasks, []); return null }
    await mountEl(React.createElement(Harness))

    const alerts: Array<{ jobId: string; itemKey?: string }> = []
    let providers: unknown[] = []
    const handler = createWorkbenchBusHandler({
      activeIdRef: { current: 'secretary' }, activeAttemptIdRef: { current: null },
      secBusyRef: { current: false }, bossTurnInFlightRef: { current: false },
      onPulseBusEventRef: { current: (ev: Record<string, unknown>) => pulseRef.onBusEvent(ev) },
      onSelectActiveId: vi.fn(), setSecBusy: vi.fn(), setSecStream: vi.fn(), setSecTools: vi.fn(), setFeed: vi.fn(),
      setThreads: vi.fn(), setTimeline: vi.fn(), setRulings: vi.fn(), setGrants: vi.fn(), setWatches: vi.fn(),
      setTasks: vi.fn(), setWorkflows: vi.fn(), setWorkflowRuns: vi.fn(), setWorkItems: vi.fn(),
      setSettings: vi.fn(), setConnectors: vi.fn(), setSwarms: vi.fn(), setRecentSwarmPosts: vi.fn(),
      refreshMemoryInbox: vi.fn(async () => undefined),
      setProviders: (up: unknown) => { providers = typeof up === 'function' ? (up as (p: unknown[]) => unknown[])(providers) : up as unknown[] },
      onPatrolAlert: (a: { jobId: string; itemKey?: string }) => alerts.push(a),
    })

    await React.act(async () => {
      handler({ seq: 20, at: '2026-12-28T00:10:00.000Z', type: 'patrol.alert', data: { jobId: 'stale-ticket-patrol', itemKey: 'task:tk-stale', ticketId: 'tk-stale', staleMinutes: 20, at: '2026-12-28T00:10:00.000Z' } })
    })
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.itemKey).toBe('task:tk-stale')
    expect(pulseRef.items[0]?.stalled).not.toBeNull()
    expect(pulseRef.items[0]?.stalled?.quietSec).toBeGreaterThanOrEqual(1200)

    await React.act(async () => {
      handler({ seq: 21, at: '2026-12-28T00:10:05.000Z', type: 'task.text', data: { id: 'tk-stale', delta: 'resumed' } })
    })
    expect(pulseRef.items[0]?.stalled).toBeNull()

    await React.act(async () => {
      handler({ seq: 22, at: '2026-12-28T00:10:06.000Z', type: 'providers.updated', data: {} })
      await Promise.resolve()
    })
    expect(listProvSpy).toHaveBeenCalledTimes(1)
    expect(providers).toHaveLength(1)
  })

  it('4. useWorkbenchData.resolveRuling warns when another device already settled a conflicting decision', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket)
    vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource)

    const { api } = await loadMod<{ api: Record<string, (...args: unknown[]) => Promise<unknown>> }>('app/src/lib/api.ts')
    const { govApi } = await loadMod<{ govApi: Record<string, (...args: unknown[]) => Promise<unknown>> }>('app/src/lib/api-gov.ts')
    const { apiExt } = await loadMod<{ apiExt: Record<string, (...args: unknown[]) => Promise<unknown>> }>('app/src/lib/api-ext.ts')
    const { useWorkbenchData } = await loadMod<{
      useWorkbenchData: (activeId: string, onSelect: (fn: (c: string) => string) => void, flashToast: (m: string) => void, enabled?: boolean) => {
        bootstrapped: boolean; rulings: RulingItem[]; resolveRuling: (id: string, d: 'approve' | 'reject') => Promise<void>
      }
    }>('app/src/hooks/useWorkbenchData.ts')

    vi.spyOn(govApi, 'listMemory').mockResolvedValue(null)
    vi.spyOn(govApi, 'evalProposals').mockResolvedValue(null)
    vi.spyOn(govApi, 'getDoctor').mockResolvedValue(null)
    vi.spyOn(apiExt, 'listSkills').mockResolvedValue({ skills: [], workspaces: [] })
    vi.spyOn(apiExt, 'listMcpServers').mockResolvedValue({ servers: [], errors: [] })
    vi.spyOn(api, 'getSettings').mockResolvedValue({ workspaces: [] })
    vi.spyOn(api, 'listProviders').mockResolvedValue([])
    vi.spyOn(api, 'listHarnesses').mockResolvedValue([])
    vi.spyOn(api, 'listTasks').mockResolvedValue([])
    vi.spyOn(api, 'listRulings').mockResolvedValue([{ id: 'rl-1', status: 'pending', question: 'Allow deploy?', createdAt: '2026-12-28T00:00:00Z' }])
    vi.spyOn(api, 'listGrants').mockResolvedValue([])
    vi.spyOn(api, 'listWatches').mockResolvedValue([])
    vi.spyOn(api, 'listWorkflows').mockResolvedValue([])
    vi.spyOn(api, 'listWorkflowRuns').mockResolvedValue([])
    vi.spyOn(api, 'listWorkItems').mockResolvedValue([])
    vi.spyOn(api, 'listConnectors').mockResolvedValue([])
    vi.spyOn(api, 'listConnectorPresets').mockResolvedValue([])
    vi.spyOn(api, 'listSwarms').mockResolvedValue({ swarms: [] })
    vi.spyOn(api, 'health').mockResolvedValue({ ok: true, latestSeq: 1, chatInFlight: false })
    vi.spyOn(api, 'getFeed').mockResolvedValue({ items: [], latestSeq: 1 })
    vi.spyOn(api, 'listThreads').mockResolvedValue([])
    vi.spyOn(api, 'resolveRuling').mockResolvedValue({ id: 'rl-1', status: 'resolved', decision: 'approve', question: 'Allow deploy?', createdAt: '2026-12-28T00:00:00Z' })

    const flashToast = vi.fn()
    let wbRes!: ReturnType<typeof useWorkbenchData>
    function Harness() { wbRes = useWorkbenchData('secretary', vi.fn(), flashToast, true); return null }
    await mountEl(React.createElement(Harness))
    await waitUntil(() => wbRes.bootstrapped && wbRes.rulings.length === 1)

    await React.act(async () => { await wbRes.resolveRuling('rl-1', 'reject') })
    expect(flashToast).toHaveBeenCalledWith('已在另一台设备拍板：已允许')
    expect(wbRes.rulings).toHaveLength(0)
  })
})
