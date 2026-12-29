// @vitest-environment jsdom
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachPiTurnSubscription } from '../src/runtime/direct-threads/pi-driver-helpers.ts'
import { executeDirectTurn } from '../src/runtime/direct-threads/turn-executor.ts'
import type { DirectSessionDriver, DirectTurnCallbacks } from '../src/runtime/direct-threads/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { createSpineAppender, createSpineFlusher, ensureSpineSchema, type ShardSink } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { ThreadStore } from '../src/storage/thread-store.ts'
import { formatHumanError, scrubErrorDetailText, summarizeErrorBrief } from '../app/src/lib/feed-digest.ts'
import { renderSafeMarkdown, repairDanglingMarkdown } from '../app/src/lib/streaming-markdown.ts'
import type { FeedEntry } from '../app/src/types.ts'

const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { Fragment: unknown; createElement: (...args: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void } }

const cleanups: Array<() => void | Promise<void>> = []
const temps: string[] = []
const noopSink: ShardSink = { latest: async () => undefined, repairTorn: async () => 0, append: async () => undefined, commit: async () => undefined }

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => {
    await React.act(async () => { root.unmount() })
    host.remove()
  })
  return { host }
}

describe('v8.15 W19-W23 UI, SSE Retry & Mobile Hitbox Fixes [MECH-046]', () => {
  it('P0: sanitizes 429/503 JSON, truncated JSON, internal IP, trace_id, secrets, and UND_ERR_SOCKET across all surfaces', () => {
    const raw503 = '503: {"message":"Upstream service temporarily overloaded (trace_id=0xdeadbeef, internal_node=10.20.30.40:8080)","org":"org-secret-9981"} /var/folders/ab/tmp/x'
    const clean = formatHumanError(raw503)
    expect(clean).toContain('503')
    expect(clean).not.toContain('{')
    expect(clean).not.toContain('10.20.30.40')
    expect(clean).not.toContain('0xdeadbeef')
    expect(clean).not.toContain('org-secret-9981')
    expect(clean).not.toContain('/var/folders/')

    const brief = summarizeErrorBrief(raw503)
    expect(brief.hasRaw).toBe(true)
    expect(brief.lead).toBe(clean)

    const scrubbedRaw = scrubErrorDetailText(raw503)
    expect(scrubbedRaw).not.toContain('10.20.30.40')
    expect(scrubbedRaw).not.toContain('org-secret-9981')
    expect(scrubbedRaw).not.toContain('0xdeadbeef')
    expect(scrubbedRaw).not.toContain('/var/folders/')

    const halfJson = '503: {"message":"Upstream service temporarily over'
    const cleanHalf = formatHumanError(halfJson)
    expect(cleanHalf).toContain('503')
    expect(cleanHalf).not.toContain('{')

    expect(formatHumanError('TypeError: terminated (UND_ERR_SOCKET)')).toContain('上游连接意外中断')
  })

  it('P0: useSecretarySend turns HTTP 502 into human toast and error delivery card so boss bubble is never orphaned', async () => {
    const { ApiHttpError, api } = await loadMod<{ ApiHttpError: new (s: number, m: string) => Error; api: { sendSecretaryChat: (t: string, o?: Record<string, unknown>) => Promise<unknown> } }>('app/src/lib/api.ts')
    const { useSecretarySend } = await loadMod<{ useSecretarySend: (d: Record<string, unknown>) => (p: Record<string, unknown>) => Promise<void> }>('app/src/hooks/useSecretarySend.ts')

    let feedState: FeedEntry[] = []
    const flashToast = vi.fn()
    const secBusyRef = { current: false }
    let sendFn!: (p: Record<string, unknown>) => Promise<void>
    function Harness() {
      sendFn = useSecretarySend({
        secBusyRef, setSecBusy: vi.fn(), setSecStream: vi.fn(), setSecTools: vi.fn(),
        setFeed: ((u: FeedEntry[] | ((p: FeedEntry[]) => FeedEntry[])) => { feedState = typeof u === 'function' ? u(feedState) : u }) as never,
        flashToast,
      })
      return null
    }
    await mountEl(React.createElement(Harness))

    vi.spyOn(api, 'sendSecretaryChat').mockRejectedValueOnce(new ApiHttpError(502, '502: {"message":"Upstream bad gateway 10.20.30.40:8080"}'))
    await sendFn({ text: '触发 502 测试', delivery: 'auto', files: [], attachmentIds: [] })
    expect(flashToast).toHaveBeenCalledTimes(1)
    const toastMsg = String(flashToast.mock.calls[0]![0])
    expect(toastMsg).toContain('502')
    expect(toastMsg).not.toContain('{')
    expect(toastMsg).not.toContain('10.20.30.40')
    expect(feedState).toHaveLength(2)
    expect(feedState[1]?.kind).toBe('delivery')
    expect(feedState[1]?.meta?.status).toBe('error')
  })

  it('P1: half-SSE drop auto_retry_start resets unsealed draft in-place so timeline has 1 clean bubble and dangling ** closes cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v815-sse-retry-'))
    temps.push(dir)
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const threadStore = new ThreadStore(store)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, noopSink)
    const appender = createSpineAppender(store, flusher)
    cleanups.push(() => store.close())

    const rec = threadStore.upsertThread({
      id: 'th-retry-1', title: 'Retry Test', harness: 'pi', editMode: 'in-place',
      workDir: dir, status: 'running', canSteer: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    })

    const driver: DirectSessionDriver = {
      harness: 'pi', canSteer: true, isBusy: () => false, abort: async () => true, dispose: async () => undefined,
      async sendTurn(_input, callbacks: DirectTurnCallbacks) {
        let listener: ((ev: unknown) => void) | undefined
        const fakeSession = { subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => {} } } as never
        const sub = attachPiTurnSubscription(fakeSession, callbacks)
        listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '**未闭合加粗与半包断流' } })
        await new Promise(r => setTimeout(r, 50))
        listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'UND_ERR_SOCKET' } })
        listener?.({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 10, errorMessage: 'UND_ERR_SOCKET' })
        listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '**完整加粗结论**，重试成功。' } })
        listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } })
        sub.unsub()
        return { assistantText: sub.getText(), error: sub.getError(), aborted: sub.isAborted() }
      },
    }

    await executeDirectTurn({
      rec, driver, input: { prompt: '测试半包重传' }, threadStore, bus, appender,
      now: () => new Date(), isClosed: () => false, getThread: id => threadStore.getThread(id),
      emitUpdated: r => threadStore.upsertThread(r),
      appendAndEmit: (tid, it) => threadStore.appendItem(tid, it).item,
      onDrainNext: () => undefined,
    })

    const timeline = threadStore.listItems('th-retry-1').rows.map(r => r.item)
    const assistantRows = timeline.filter(it => it.kind === 'assistant_message')
    expect(assistantRows).toHaveLength(1)
    expect(assistantRows[0]?.kind === 'assistant_message' && assistantRows[0].text).toBe('**完整加粗结论**，重试成功。')

    expect(repairDanglingMarkdown('glob **/*.ts')).toBe('glob **/*.ts')
    expect(repairDanglingMarkdown('2 * 3 * 4')).toBe('2 * 3 * 4')
    const fixedBold = renderSafeMarkdown('**未闭合加粗与半包断流测试')
    expect(fixedBold).toContain('<strong>未闭合加粗与半包断流测试</strong>')
    expect(fixedBold).not.toContain('**')
    const fixedFence = renderSafeMarkdown('```ts\nconst ok = 1')
    expect(fixedFence).toContain('<pre class="code-pre">')
  })

  it('P1: Escape inside nested ConnectorConnectModal only closes child modal without closing parent GovernanceModal', async () => {
    const { api } = await loadMod<{ api: { listConnectors: () => Promise<unknown[]> } }>('app/src/lib/api.ts')
    const { govApi } = await loadMod<{ govApi: { listRoutingPools: () => Promise<unknown[]> } }>('app/src/lib/api-gov.ts')
    vi.spyOn(api, 'listConnectors').mockResolvedValue([])
    vi.spyOn(govApi, 'listRoutingPools').mockResolvedValue([])

    const { GovernanceModal } = await loadMod<{ GovernanceModal: unknown }>('app/src/components/governance/GovernanceModal.tsx')
    const { ConnectorConnectModal } = await loadMod<{ ConnectorConnectModal: unknown }>('app/src/components/governance/ConnectorConnectModal.tsx')

    const onCloseGov = vi.fn()
    const onCloseChild = vi.fn()
    function Wrapper() {
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(GovernanceModal as never, {
          initialTab: 'connectors',
          settings: { approvalMode: 'smart-auto', briefingMode: 'auto', workspaces: [] },
          providers: [], harnesses: [], workflows: [], draftRecipe: null,
          onConsumeDraft: vi.fn(), onStartedWorkflow: vi.fn(), onClose: onCloseGov, onRefresh: vi.fn(),
        }),
        React.createElement(ConnectorConnectModal as never, {
          initial: { mode: 'url', kind: 'http' }, presets: [],
          onClose: onCloseChild, onConnected: vi.fn(),
        }),
      )
    }

    await mountEl(React.createElement(Wrapper))
    await React.act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onCloseChild).toHaveBeenCalledTimes(1)
    expect(onCloseGov).not.toHaveBeenCalled()
  })

  it('P2: searchSettingsCatalog hits remote/Tailscale queries and mobile/governance CSS enforce 44px touch targets without raw hex', async () => {
    const { searchSettingsCatalog } = await loadMod<{ searchSettingsCatalog: (q: string) => Array<{ id: string; sectionId: string }> }>('app/src/lib/settings-catalog.ts')
    for (const q of ['Tailscale', '远程', '中继', '手机配对']) {
      const hits = searchSettingsCatalog(q)
      expect(hits.some(h => h.id === 'ops-remote-access' && h.sectionId === 'remote'), `query=${q}`).toBe(true)
    }
    const mobileCss = readFileSync(join(process.cwd(), 'app/src/styles/mobile.css'), 'utf8')
    const govCss = readFileSync(join(process.cwd(), 'app/src/styles/governance.css'), 'utf8')
    expect(mobileCss).toContain('.modal-head .btn-xs')
    expect(mobileCss).toMatch(/\.mob-quick-plus\s*\{[^}]*min-height:\s*44px/)
    expect(mobileCss).toMatch(/\.mob-crumb\s*\{[^}]*min-height:\s*44px/)
    expect(govCss).toContain('.gov-main-actions .btn-xs { min-height: 44px; min-width: 44px; height: auto; }')
    expect(govCss).toMatch(/\.gov-seg-btn\s*\{[^}]*min-height:\s*44px/)
  })
})
