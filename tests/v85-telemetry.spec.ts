// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fmtCompactTokens,
  fmtDurationCompact,
  formatMessageTelemetryParts,
  resolveComposerTelemetry,
} from '../app/src/lib/context-telemetry.ts'
import type { FeedEntry, ThreadRecord, ThreadTimelineItem, TurnTelemetrySnapshot } from '../app/src/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import {
  createTurnTelemetryClock,
  diffSecretarySessionStats,
  startSecretaryTurnTelemetry,
} from '../src/runtime/turn-telemetry.ts'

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

async function mountComp(Comp: unknown, props: Record<string, unknown>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(React.createElement(Comp, props)) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return { host }
}

function makeThread(over: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: 'th-1', title: 'Test', harness: 'pi', editMode: 'worktree', workDir: '/tmp/repo',
    status: 'idle', canSteer: true, createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:01:00Z',
    ...over,
  }
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('v85 dual-level honest telemetry', () => {
  it('enforces anti-burst honesty in createTurnTelemetryClock and supports reset()', () => {
    const single = createTurnTelemetryClock(1000)
    single.onChunk('hello world', 2400)
    const s1 = single.finalize({ endedAtMs: 3000, model: 'claude-4', tokens: { input: 100, output: 150, total: 250 } })
    expect(s1.ttftMs).toBe(1400)
    expect(s1.durationMs).toBe(2000)
    expect(s1.tokPerSec).toBeUndefined()

    const shortWin = createTurnTelemetryClock(1000)
    shortWin.onChunk('a', 1500)
    shortWin.onChunk('b', 1650)
    const s2 = shortWin.finalize({ endedAtMs: 1700, tokens: { input: 100, output: 50, total: 150 } })
    expect(s2.ttftMs).toBe(500)
    expect(s2.tokPerSec).toBeUndefined()

    const tinyOut = createTurnTelemetryClock(1000)
    tinyOut.onChunk('a', 1500)
    tinyOut.onChunk('b', 2500)
    const s3 = tinyOut.finalize({ endedAtMs: 2600, tokens: { input: 100, output: 9, total: 109 } })
    expect(s3.tokPerSec).toBeUndefined()

    const honest = createTurnTelemetryClock(1000)
    honest.onChunk('', 1100)
    honest.onChunk('a', 2400)
    honest.onChunk('b', 3400)
    const s4 = honest.finalize({ endedAtMs: 3500, model: 'claude-4', tokens: { input: 100, output: 151, total: 251 }, costTotal: 0.012 })
    expect(s4.ttftMs).toBe(1400)
    expect(s4.tokPerSec).toBe(151)
    expect(s4.costTotal).toBe(0.012)

    honest.reset(5000)
    honest.onChunk('x', 5300)
    honest.onChunk('y', 6300)
    const s5 = honest.finalize({ endedAtMs: 6400, tokens: { input: 20, output: 12, total: 32 } })
    expect(s5.ttftMs).toBe(300)
    expect(s5.durationMs).toBe(1400)
    expect(s5.tokPerSec).toBe(12)
  })

  it('diffs secretary session stats and resets on model fallback via startSecretaryTurnTelemetry', () => {
    const diff = diffSecretarySessionStats(
      { tokens: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 0, total: 1700 }, cost: 0.01 },
      { tokens: { input: 1500, output: 350, cacheRead: 2500, cacheWrite: 100, total: 4450 }, cost: 0.03 },
    )
    expect(diff.turnTokens).toEqual({ input: 500, output: 150, cacheRead: 2000, cacheWrite: 100, billable: 750, total: 2750 })
    expect(diff.costDelta).toBeCloseTo(0.02)
    expect(diff.sessionTokens.total).toBe(4450)

    let nowMs = 10_000
    let stats = { tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120 }, cost: 0 }
    const bus = new RuntimeEventBus()
    const tel = startSecretaryTurnTelemetry({ getSessionStats: () => stats, model: { id: 'sec-m' } }, bus, 'att-1', () => new Date(nowMs))
    expect(tel.hasStreamed()).toBe(false)
    bus.emit('chat.delta', { attemptId: 'other', delta: 'ignore' })
    expect(tel.hasStreamed()).toBe(false)

    nowMs = 10_500
    tel.reset()
    nowMs = 11_900
    bus.emit('chat.delta', { attemptId: 'att-1', delta: 'hi' })
    nowMs = 12_900
    bus.emit('chat.delta', { attemptId: 'att-1', delta: ' there' })
    stats = { tokens: { input: 300, output: 171, cacheRead: 800, cacheWrite: 0, total: 1271 }, cost: 0.02 }
    expect(tel.hasStreamed()).toBe(true)
    expect(tel.finish(true)).toEqual({})
    const finished = tel.finish(false)
    tel.dispose()
    expect(finished.telemetry?.ttftMs).toBe(1400)
    expect(finished.telemetry?.tokPerSec).toBe(151)
    expect(finished.sessionTokens?.total).toBe(1271)

    const sepBus = new RuntimeEventBus()
    let sepNow = 20_000
    let sepStats = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 }
    const sepTel = startSecretaryTurnTelemetry({ getSessionStats: () => sepStats, model: { id: 'sec-m' } }, sepBus, 'att-sep', () => new Date(sepNow))
    sepNow = 20_100
    sepBus.emit('chat.delta', { attemptId: 'att-sep', delta: '\n\n' })
    expect(sepTel.hasStreamed()).toBe(false)
    sepNow = 20_400
    sepBus.emit('chat.delta', { attemptId: 'att-sep', delta: 'single burst' })
    sepNow = 21_200
    sepBus.emit('chat.delta', { attemptId: 'att-sep', delta: '\n\n' })
    sepStats = { tokens: { input: 100, output: 80, cacheRead: 0, cacheWrite: 0, total: 180 }, cost: 0 }
    const sepFinished = sepTel.finish(false)
    sepTel.dispose()
    expect(sepFinished.telemetry?.ttftMs).toBe(400)
    expect(sepFinished.telemetry?.tokPerSec).toBeUndefined()
  })

  it('preserves prior valid lastTelemetry on zero-token error turns and avoids buffered post-exit ttftMs', async () => {
    const { executeDirectTurn } = await loadMod<{ executeDirectTurn: (d: Record<string, unknown>) => Promise<void> }>('src/runtime/direct-threads/turn-executor.ts')
    const priorTel: TurnTelemetrySnapshot = { model: 'pi-m', durationMs: 1200, ttftMs: 300, tokPerSec: 80, tokens: { input: 100, output: 50, total: 150 } }
    let current = makeThread({ lastTelemetry: priorTel })
    const makeDeps = (sendTurn: (_in: unknown, cb: { onUsage: (t: unknown) => void; onAssistantDelta: (d: string) => void }) => Promise<unknown>) => ({
      rec: current,
      driver: { sendTurn },
      input: { prompt: 'hi' },
      threadStore: { updateItem: vi.fn(), upsertThread: vi.fn() },
      bus: new RuntimeEventBus(),
      appender: { append: vi.fn() },
      now: () => new Date('2026-12-24T00:02:00Z'),
      isClosed: () => false,
      getThread: () => current,
      emitUpdated: (rec: ThreadRecord) => { current = rec; return rec },
      appendAndEmit: (_id: string, item: ThreadTimelineItem) => item,
      onDrainNext: vi.fn(),
    })

    await executeDirectTurn(makeDeps(async () => ({ assistantText: '', error: 'network down' })))
    expect(current.status).toBe('error')
    expect(current.lastTelemetry).toEqual(priorTel)

    current = makeThread()
    await executeDirectTurn(makeDeps(async (_in: unknown, cb: { onUsage: (t: unknown) => void; onAssistantDelta: (d: string) => void }) => {
      cb.onUsage({ input: 50, output: 40, total: 90 })
      cb.onAssistantDelta('buffered summary')
      return { assistantText: 'buffered summary' }
    }))
    expect(current.lastTelemetry?.ttftMs).toBeUndefined()
    expect(current.lastTelemetry?.tokens?.total).toBe(90)
  })

  it('formats tokens, duration, message parts, and resolves thread & secretary telemetry across sys-reset', () => {
    expect(fmtCompactTokens(950)).toBe('950')
    expect(fmtCompactTokens(20_900)).toBe('20.9k')
    expect(fmtCompactTokens(45_000)).toBe('45k')
    expect(fmtCompactTokens(20_900_000)).toBe('20.9M')
    expect(fmtDurationCompact(420)).toBe('420ms')
    expect(fmtDurationCompact(1400)).toBe('1.4s')
    expect(fmtDurationCompact(72_000)).toBe('1m 12s')

    expect(formatMessageTelemetryParts(undefined, 'gpt-5')).toEqual([])
    const snap: TurnTelemetrySnapshot = {
      model: 'anthropic/claude-sonnet-4',
      durationMs: 2400,
      ttftMs: 1400,
      tokPerSec: 151,
      tokens: { input: 400, output: 200, cacheRead: 9600, total: 10_200 },
    }
    expect(formatMessageTelemetryParts(snap)).toEqual(['claude-sonnet-4', '2.4s', 'TTFT 1.4s', '151 token/s', '10.2k tok (缓存 96%)'])

    const timeline: ThreadTimelineItem[] = [
      { id: 'u1', kind: 'user_message', createdAt: '', text: 'hi' },
      { id: 'a1', kind: 'assistant_message', createdAt: '', text: 'yo', telemetry: snap },
    ]
    const thView = resolveComposerTelemetry({
      mode: 'thread',
      thread: makeThread({ tokens: { input: 800, output: 100, cacheRead: 20_000, total: 20_900, billable: 900 }, costTotal: 0.05 }),
      timeline,
      maxTaskTokens: 100_000,
    })
    expect(thView?.ttftText).toBe('TTFT 1.4s')
    expect(thView?.speedText).toBe('151 token/s')
    expect(thView?.totalTokText).toBe('20.9k tok')
    expect(thView?.cacheHitText).toBe('缓存命中 96%')
    expect(thView?.warn).toBe(false)

    const feed: FeedEntry[] = [
      { id: 'b0', at: '', role: 'boss', kind: 'message', text: 'old' },
      { id: 's0', at: '', role: 'secretary', kind: 'message', text: 'old-r', meta: { telemetry: { durationMs: 5000, ttftMs: 900, tokens: { input: 50000, output: 5000, total: 55000 } } } },
      { id: 'sys-reset-abc', at: '', role: 'system', kind: 'message', text: 'reset' },
      { id: 'b1', at: '', role: 'boss', kind: 'message', text: 'new' },
      { id: 's1', at: '', role: 'secretary', kind: 'message', text: 'new-r', meta: { telemetry: { durationMs: 1800, ttftMs: 600, tokPerSec: 88, tokens: { input: 1000, output: 200, cacheRead: 3000, total: 4200 } } } },
    ]
    const secView = resolveComposerTelemetry({ mode: 'secretary', feed })
    expect(secView?.ttftText).toBe('TTFT 600ms')
    expect(secView?.speedText).toBe('88 token/s')
    expect(secView?.totalTokText).toBe('4.2k tok')
    expect(secView?.cacheHitText).toBe('缓存命中 75%')
    expect(secView?.detailRows.find(([k]) => k === '对话轮数')?.[1]).toBe('1 轮')

    const resetOnly: FeedEntry[] = [feed[0]!, feed[1]!, feed[2]!]
    expect(resolveComposerTelemetry({ mode: 'secretary', feed: resetOnly })).toBeNull()
  })

  it('mounts ComposerTelemetryBar and MessageTelemetryFooter with popover, legacy omission, and copy feedback', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const { ComposerTelemetryBar } = await loadMod<{ ComposerTelemetryBar: unknown }>('app/src/components/composer/ComposerTelemetryBar.tsx')
    const { MessageTelemetryFooter } = await loadMod<{ MessageTelemetryFooter: unknown }>('app/src/components/timeline/MessageTelemetryFooter.tsx')

    const onSuggestHandoff = vi.fn()
    const barMount = await mountComp(ComposerTelemetryBar, {
      mode: 'thread',
      thread: makeThread({
        tokens: { input: 15_000, output: 5_900, cacheRead: 100_000, total: 120_900, billable: 20_900 },
        lastTelemetry: { model: 'claude-4', durationMs: 2400, ttftMs: 1400, tokPerSec: 151 },
      }),
      maxTaskTokens: 100_000,
      onSuggestHandoff,
    })
    const bar = barMount.host.querySelector('[data-testid="composer-telemetry-bar"]') as HTMLButtonElement
    expect(bar.textContent).toContain('TTFT 1.4s')
    expect(bar.textContent).toContain('151 token/s')
    expect(bar.textContent).toContain('121k tok')
    expect(bar.textContent).toContain('缓存命中')
    expect(bar.className).toContain('is-warn')

    await React.act(async () => { bar.click() })
    const pop = barMount.host.querySelector('[data-testid="composer-telemetry-popover"]')
    expect(pop?.textContent).toContain('首包延迟 (TTFT)')
    expect(pop?.textContent).toContain('/handoff 交接会话')

    await React.act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(barMount.host.querySelector('[data-testid="composer-telemetry-popover"]')).toBeNull()

    await React.act(async () => { bar.click() })
    await React.act(async () => { document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(barMount.host.querySelector('[data-testid="composer-telemetry-popover"]')).toBeNull()

    const legacyMount = await mountComp(MessageTelemetryFooter, { text: '历史回复内容' })
    expect(legacyMount.host.querySelector('.msg-telemetry-stats')).toBeNull()
    const copyBtn = legacyMount.host.querySelector('[data-testid="msg-copy-btn"]') as HTMLButtonElement
    expect(copyBtn.textContent).toContain('复制')
    await React.act(async () => { copyBtn.click() })
    expect(writeText).toHaveBeenCalledWith('历史回复内容')
    expect(copyBtn.textContent).toContain('已复制')

    const liveMount = await mountComp(MessageTelemetryFooter, {
      text: '新回复',
      telemetry: { model: 'gpt-5', durationMs: 1200, ttftMs: 400, tokPerSec: 95, tokens: { input: 500, output: 100, cacheRead: 1400, total: 2000 } },
    })
    expect(liveMount.host.querySelector('.msg-telemetry-stats')?.textContent).toContain('95 token/s')
    expect(liveMount.host.querySelector('.msg-telemetry-stats')?.textContent).toContain('缓存 74%')
  })
})
