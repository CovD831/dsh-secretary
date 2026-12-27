// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computeStallDiagnostic, STALL_THRESHOLD_SEC } from '../app/src/lib/stall-diagnostics.ts'
import type { TaskRecord, ThreadRecord, ThreadTimelineItem } from '../app/src/types.ts'

const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void }
}

const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const render = async (next: unknown) => { await React.act(async () => { root.render(next) }) }
  await render(el)
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host, render }
}

const makeTask = (over: Partial<TaskRecord> & { id: string }): TaskRecord => ({
  title: over.id, mode: 'coding', status: 'running', workDir: '/tmp/repo', createdAt: '2026-12-24T00:00:00.000Z', ...over,
})

const makeThread = (over: Partial<ThreadRecord> & { id: string }): ThreadRecord => ({
  title: over.id, harness: 'pi', editMode: 'worktree', workDir: '/tmp/repo',
  status: 'running', canSteer: true, createdAt: '2026-12-24T00:00:00.000Z', updatedAt: '2026-12-24T00:00:00.000Z', ...over,
})

describe('v8.2 stall diagnostics & ThreadLiveStatusStrip', () => {
  it('1. computeStallDiagnostic covers all 3 causes, <15s null, and non-running three-state honesty', () => {
    expect(STALL_THRESHOLD_SEC).toBe(15)
    expect(computeStallDiagnostic({ status: 'running', quietSec: 14 })).toBeNull()
    for (const status of ['waiting_approval', 'waiting_quota', 'queued', 'resting', 'idle', 'completed', 'error']) {
      expect(computeStallDiagnostic({ status, quietSec: 45, activeTool: 'bash' })).toBeNull()
    }
    const tool = computeStallDiagnostic({ status: 'running', quietSec: 18, activeTool: ' bash · pnpm test ' })
    expect(tool).toMatchObject({ cause: 'tool_running', quietSec: 18 })
    expect(tool?.label).toBe('安静 18s · 仍在执行 bash · pnpm test')
    const first = computeStallDiagnostic({ status: 'running', quietSec: 15, hasTurnOutput: false })
    expect(first).toMatchObject({ cause: 'awaiting_first_token', label: '安静 15s · 等待模型首包' })
    const resume = computeStallDiagnostic({ status: 'running', quietSec: 22, hasTurnOutput: true })
    expect(resume).toMatchObject({ cause: 'awaiting_stream_resume', label: '安静 22s · 等待模型继续生成' })
  })

  it('2. useLiveActivityPulse transitions tool_running -> awaiting_first_token -> awaiting_stream_resume, resets on delta, tracks secDispatchedAt', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-24T07:00:00.000Z'))
    const { useLiveActivityPulse } = await loadMod<{ useLiveActivityPulse: (t: TaskRecord[], th: ThreadRecord[]) => { items: Array<Record<string, unknown>>; onBusEvent: (ev: Record<string, unknown>) => void } }>('app/src/hooks/useLiveActivityPulse.ts')
    const { LiveActivityBar } = await loadMod<{ LiveActivityBar: unknown }>('app/src/components/timeline/LiveActivityBar.tsx')
    const { ThreadLiveStatusStrip } = await loadMod<{ ThreadLiveStatusStrip: unknown }>('app/src/components/timeline/ThreadLiveStatusStrip.tsx')

    let pulseRef!: { items: Array<Record<string, unknown>>; onBusEvent: (ev: Record<string, unknown>) => void }
    const th = makeThread({ id: 'th-stall-1', title: '修脉冲', updatedAt: '2026-12-24T07:00:00.000Z' })
    function Harness(p: { thread: ThreadRecord }) {
      pulseRef = useLiveActivityPulse([], [p.thread])
      return React.createElement(
        'div', null,
        React.createElement(LiveActivityBar, { items: pulseRef.items }),
        React.createElement(ThreadLiveStatusStrip, { thread: p.thread, items: [], pulseItems: pulseRef.items }),
      )
    }

    const { host, render } = await mountEl(React.createElement(Harness, { thread: th }))
    const nowIso = '2026-12-24T07:00:00.000Z'
    await React.act(async () => {
      pulseRef.onBusEvent({ seq: 1, at: nowIso, type: 'thread.item', data: { threadId: 'th-stall-1', item: { id: 'u1', createdAt: '2026-12-24T06:59:58.000Z', kind: 'user_message', origin: 'secretary', text: 'go' } } })
      pulseRef.onBusEvent({ seq: 2, at: nowIso, type: 'thread.item', data: { threadId: 'th-stall-1', item: { id: 'tc1', createdAt: nowIso, kind: 'tool_call', name: 'bash', category: 'bash', status: 'running', summary: 'pnpm test' } } })
    })
    expect(pulseRef.items[0]?.secDispatchedAt).toBe('2026-12-24T06:59:58.000Z')
    await React.act(async () => { vi.advanceTimersByTime(16000) })
    expect((pulseRef.items[0]?.stalled as { cause?: string })?.cause).toBe('tool_running')
    expect(host.querySelector('.live-activity-item.is-stalled')?.getAttribute('title')).toContain('bash · pnpm test')
    expect(host.querySelector('[data-testid="thread-live-status"].is-stalled')?.textContent).toContain('慢响应诊断：')

    await React.act(async () => {
      pulseRef.onBusEvent({ seq: 3, at: nowIso, type: 'thread.item', data: { threadId: 'th-stall-1', item: { id: 'tc1', createdAt: nowIso, kind: 'tool_call', name: 'bash', category: 'bash', status: 'completed' } } })
    })
    await React.act(async () => { vi.advanceTimersByTime(15000) })
    expect((pulseRef.items[0]?.stalled as { cause?: string })?.cause).toBe('awaiting_first_token')

    await React.act(async () => {
      pulseRef.onBusEvent({ seq: 4, at: nowIso, type: 'thread.delta', data: { threadId: 'th-stall-1', itemId: 'a1', delta: 'SECRET_DELTA' } })
    })
    await React.act(async () => { vi.advanceTimersByTime(1000) })
    expect(pulseRef.items[0]?.stalled).toBeNull()
    expect(host.textContent).not.toContain('SECRET_DELTA')
    await React.act(async () => { vi.advanceTimersByTime(15000) })
    expect((pulseRef.items[0]?.stalled as { cause?: string })?.cause).toBe('awaiting_stream_resume')

    await React.act(async () => {
      pulseRef.onBusEvent({ seq: 5, at: nowIso, type: 'thread.updated', data: { id: 'th-stall-1', status: 'running', queuedMessages: [{ id: 'q1', text: 'next' }] } })
    })
    expect(Number(pulseRef.items[0]?.quietSec ?? 0)).toBeGreaterThanOrEqual(15)
    expect((pulseRef.items[0]?.stalled as { cause?: string })?.cause).toBe('awaiting_stream_resume')

    await render(React.createElement(Harness, { thread: { ...th, status: 'waiting_approval' } }))
    expect(pulseRef.items[0]?.stalled).toBeNull()
    expect(host.querySelector('[data-testid="thread-live-status"].is-approval')?.textContent).toContain('等待你拍板确认后继续执行')

    await React.act(async () => {
      pulseRef.onBusEvent({ seq: 6, at: nowIso, type: 'thread.updated', data: { id: 'th-stall-1', status: 'running' } })
    })
    await render(React.createElement(Harness, { thread: { ...th, status: 'running' } }))
    expect(pulseRef.items[0]?.quietSec).toBe(0)
    expect(pulseRef.items[0]?.stalled).toBeNull()
  })

  it('3. workbench-bus-events forwards non-active thread.delta & task events; ThreadLiveStatusStrip fallback & static hygiene', async () => {
    const { createWorkbenchBusHandler } = await loadMod<{ createWorkbenchBusHandler: (d: Record<string, unknown>) => (ev: Record<string, unknown>) => void }>('app/src/hooks/workbench-bus-events.ts')
    const { ThreadLiveStatusStrip } = await loadMod<{ ThreadLiveStatusStrip: unknown }>('app/src/components/timeline/ThreadLiveStatusStrip.tsx')
    const forwarded: string[] = []
    const handler = createWorkbenchBusHandler({
      activeIdRef: { current: 'secretary' }, activeAttemptIdRef: { current: null },
      secBusyRef: { current: false }, bossTurnInFlightRef: { current: false },
      onPulseBusEventRef: { current: (ev: { type: string }) => forwarded.push(ev.type) }, onSelectActiveId: vi.fn(),
      setSecBusy: vi.fn(), setSecStream: vi.fn(), setSecTools: vi.fn(), setFeed: vi.fn(),
      setThreads: vi.fn(), setTimeline: vi.fn(), setRulings: vi.fn(), setGrants: vi.fn(), setWatches: vi.fn(),
      setTasks: vi.fn(), setWorkflows: vi.fn(), setWorkflowRuns: vi.fn(), setWorkItems: vi.fn(),
      setSettings: vi.fn(), setConnectors: vi.fn(), setSwarms: vi.fn(), setRecentSwarmPosts: vi.fn(),
      refreshMemoryInbox: vi.fn(async () => undefined),
    })
    for (const type of ['thread.delta', 'thread.updated', 'task.started', 'task.text', 'task.usage']) {
      handler({ seq: 1, at: 't', type, data: { threadId: 'other-th', id: 'tk-1', delta: 'x' } })
    }
    expect(forwarded).toEqual(['thread.delta', 'thread.updated', 'task.started', 'task.text', 'task.usage'])

    const fallbackItems: ThreadTimelineItem[] = [
      { id: 'tc-fb', createdAt: 't', kind: 'tool_call', name: 'read', category: 'read', status: 'running', summary: 'DESIGN.md' },
    ]
    const { host, render } = await mountEl(React.createElement(ThreadLiveStatusStrip, { thread: makeThread({ id: 'th-fb' }), items: fallbackItems }))
    expect(host.textContent).toContain('正在执行：read · DESIGN.md')
    expect(host.innerHTML).not.toMatch(/style\s*=/)
    await render(React.createElement(ThreadLiveStatusStrip, { thread: makeThread({ id: 'th-fb', status: 'idle' }), items: [] }))
    expect(host.innerHTML).toBe('')

    const limits: Record<string, number> = {
      'app/src/lib/stall-diagnostics.ts': 115,
      'app/src/hooks/useLiveActivityPulse.ts': 260,
      'app/src/hooks/workbench-bus-events.ts': 205,
      'app/src/components/timeline/LiveActivityBar.tsx': 55,
      'app/src/components/timeline/ThreadLiveStatusStrip.tsx': 95,
    }
    for (const [rel, maxLines] of Object.entries(limits)) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8')
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0)
      expect(nonEmpty.length, `${rel} lines`).toBeLessThanOrEqual(maxLines)
      const comments = nonEmpty.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l)).length
      expect(comments / nonEmpty.length, `${rel} comment ratio`).toBeLessThanOrEqual(0.15)
      expect(src, `${rel} inline style`).not.toMatch(/style\s*=|style=\{\{|cssText/)
      expect(src, `${rel} hex color`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    }
  })
})
