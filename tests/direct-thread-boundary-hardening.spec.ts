import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { DirectThreadManager } from '../src/runtime/direct-threads/manager.ts'
import { executeDirectTurn } from '../src/runtime/direct-threads/turn-executor.ts'
import type { DirectSessionDriver, DirectTurnCallbacks, DirectTurnInput, DirectTurnResult, ThreadRecord } from '../src/runtime/direct-threads/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { ThreadStore } from '../src/storage/thread-store.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

async function createTestHarness(extraSettings?: Record<string, unknown>, extraDeps?: Record<string, unknown>) {
  const dir = makeTempDir('dt-bound-state-')
  const wsDir = makeTempDir('dt-bound-ws-')
  const store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
  const appender = createSpineAppender(store, flusher)
  const providers = await ProviderManager.create(dir)
  const rulings = new RulingManager(store, appender, bus)
  const attachments = new AttachmentStore(dir)
  const settings = SettingsSchema.parse({
    workspaces: [{ id: 'demo', repository: wsDir, baseBranch: 'main', editMode: 'in-place' }],
    ...(extraSettings ?? {}),
  })
  const mgr = new DirectThreadManager({
    stateDir: dir,
    sessionsDir: join(dir, 'sessions'),
    store,
    appender,
    bus,
    providers,
    rulings,
    attachments,
    getSettings: () => settings,
    ...(extraDeps ?? {}),
  } as ConstructorParameters<typeof DirectThreadManager>[0])
  return { dir, wsDir, store, bus, appender, mgr }
}

function writeExecutableScript(dir: string, name: string, body: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!${process.execPath}\n${body}`)
  chmodSync(p, 0o755)
  return p
}

async function waitForCondition(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`waitForCondition timed out after ${timeoutMs}ms`)
    await new Promise(r => setTimeout(r, 20))
  }
}

describe('DirectThread boundary hardening (interrupt, stream EOF, ACP stop, crash sealing)', () => {
  it('Flaw 1: ClaudeDirectDriver mid-turn exit(0) without result frame marks error (outcome unknown) and holds queued messages', async () => {
    const scriptDir = makeTempDir('dt-mock-claude-')
    const mockClaude = writeExecutableScript(scriptDir, 'mock-claude.mjs', `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.once('line', () => {
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-eof', model: 'claude-sonnet' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial output before pipe drop' } } }) + '\\n')
  setTimeout(() => process.exit(0), 120)
})
`)
    const { mgr, store } = await createTestHarness({
      harnesses: { overrides: { claude: { command: mockClaude } } },
    })
    try {
      const th = await mgr.create({ workspaceId: 'demo', harness: 'claude', editMode: 'in-place' })
      await mgr.sendMessage(th.id, { text: '第一轮任务' })
      const q = await mgr.sendMessage(th.id, { text: '排队的第二轮（断流后绝不能自动发出去）', delivery: 'queue' })
      expect(q.appliedDelivery).toBe('queue')

      await waitForCondition(() => mgr.get(th.id)?.status !== 'running')
      const settled = mgr.get(th.id)!
      expect(settled.status).toBe('error')
      expect(settled.lastError).toMatch(/终态|outcome unknown/i)
      expect(settled.queuedMessages).toHaveLength(1)
    } finally {
      await mgr.close()
      store.close()
    }
  })

  it('Flaw 2: interrupt and promoteQueued refuse overlapping Turn B when wedged Turn A does not exit in grace window', async () => {
    let sendCalls = 0
    let releaseWedged!: () => void
    const wedgedDriver: DirectSessionDriver = {
      harness: 'pi',
      canSteer: false,
      isBusy: () => sendCalls === 1,
      sendTurn: async () => {
        sendCalls += 1
        await new Promise<void>(r => { releaseWedged = r })
        return { assistantText: '', aborted: true }
      },
      abort: async () => true,
      dispose: async () => { releaseWedged?.() },
    }
    const { mgr, store } = await createTestHarness(undefined, {
      createDriverOverride: () => wedgedDriver,
      interruptWaitMs: 80,
    })
    try {
      const th = await mgr.create({ workspaceId: 'demo', harness: 'pi', editMode: 'in-place' })
      await mgr.sendMessage(th.id, { text: 'Turn A (wedged)' })
      await new Promise(r => setTimeout(r, 15))

      const q = await mgr.sendMessage(th.id, { text: 'Queued item', delivery: 'queue' })
      expect(q.queued?.id).toBeTruthy()

      await expect(mgr.sendMessage(th.id, { text: 'Turn B interrupt', delivery: 'interrupt' }))
        .rejects.toThrow(/尚未确认退出|outcome unknown/i)
      expect(sendCalls).toBe(1)
      expect(mgr.get(th.id)?.queueHeld).toBe(true)

      await expect(mgr.promoteQueued(th.id, q.queued!.id))
        .rejects.toThrow(/尚未确认退出|outcome unknown/i)
      expect(sendCalls).toBe(1)
      expect(mgr.get(th.id)?.queuedMessages?.some(m => m.id === q.queued!.id)).toBe(true)
    } finally {
      releaseWedged?.()
      await mgr.close()
      store.close()
    }
  })

  it('Flaw 3: ExternalDirectDriver ACP manual abort settles cleanly to idle (no ErrorItem) and seals overlapping tool calls accurately', async () => {
    const scriptDir = makeTempDir('dt-mock-acp-')
    const mockAcp = writeExecutableScript(scriptDir, 'mock-opencode.mjs', `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n')
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } })
  else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'acp-s1' } })
  else if (msg.method === 'session/prompt') {
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', title: 'read', kind: 'src/a.ts' } } })
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', title: 'read', kind: 'src/b.ts' } } })
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', title: 'read', status: 'completed' } } })
    // hang until killed by abort
  }
})
setInterval(() => {}, 1000)
`)
    const { mgr, store } = await createTestHarness({
      harnesses: { overrides: { opencode: { command: mockAcp } } },
    })
    try {
      const th = await mgr.create({ workspaceId: 'demo', harness: 'opencode', editMode: 'in-place' })
      await mgr.sendMessage(th.id, { text: '运行双工具后手动停止' })
      await waitForCondition(() => {
        const tools = mgr.getTimeline(th.id, { limit: 20 }).rows.map(r => r.item).filter(i => i.kind === 'tool_call')
        return tools.length === 2 && tools.some(t => t.kind === 'tool_call' && t.status === 'completed')
      })

      expect(await mgr.abort(th.id)).toBe(true)

      const settled = mgr.get(th.id)!
      expect(settled.status).toBe('idle')
      expect(settled.lastError).toBeUndefined()

      const items = mgr.getTimeline(th.id, { limit: 50 }).rows.map(r => r.item)
      expect(items.filter(i => i.kind === 'error')).toHaveLength(0)
      const tools = items.filter(i => i.kind === 'tool_call')
      expect(tools).toHaveLength(2)
      expect(tools.map(t => t.kind === 'tool_call' ? t.status : '')).toEqual(['completed', 'canceled'])
    } finally {
      await mgr.close()
      store.close()
    }
  })

  it('Flaw 4: executeDirectTurn catches unexpected driver throw & seals running tools; reconcileRunningOnBoot seals dangling timeline items', async () => {
    const dir = makeTempDir('dt-crash-seal-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const threadStore = new ThreadStore(store)

    const rec: ThreadRecord = {
      id: 'th-throw', title: 'throw test', harness: 'pi', editMode: 'in-place',
      workDir: dir, status: 'running', canSteer: true, createdAt: '2026-12-18T00:00:00Z', updatedAt: '2026-12-18T00:00:00Z',
    }
    threadStore.upsertThread(rec)

    const throwingDriver: DirectSessionDriver = {
      harness: 'pi', canSteer: true, isBusy: () => false,
      sendTurn: async (_inp: DirectTurnInput, cb: DirectTurnCallbacks): Promise<DirectTurnResult> => {
        cb.onToolStart({ callId: 'c-hang', name: 'bash', category: 'bash', summary: 'npm test' })
        cb.onAssistantDelta('halfway ')
        throw new Error('simulated driver explosion')
      },
      abort: async () => false,
      dispose: async () => undefined,
    }

    await executeDirectTurn({
      rec, driver: throwingDriver, input: { prompt: 'boom' }, threadStore, bus, appender,
      now: () => new Date(), isClosed: () => false,
      getThread: id => threadStore.getThread(id),
      emitUpdated: r => threadStore.upsertThread(r),
      appendAndEmit: (tid, item) => { threadStore.appendItem(tid, item); return item },
      onDrainNext: () => undefined,
    })

    expect(threadStore.getThread('th-throw')?.status).toBe('error')
    expect(threadStore.getThread('th-throw')?.lastError).toContain('simulated driver explosion')
    const throwItems = threadStore.listItems('th-throw').rows.map(r => r.item)
    const sealedTool = throwItems.find(i => i.kind === 'tool_call')
    expect(sealedTool?.kind === 'tool_call' && sealedTool.status).toBe('failed')

    // Boot reconciliation seals dangling streaming message & running tool_call
    const bootNow = '2026-12-18T01:00:00Z'
    threadStore.upsertThread({
      id: 'th-boot', title: 'boot', harness: 'claude', editMode: 'in-place',
      workDir: dir, status: 'running', canSteer: false, createdAt: bootNow, updatedAt: bootNow,
    })
    threadStore.appendItem('th-boot', { id: 'a-stream', kind: 'assistant_message', createdAt: bootNow, text: 'streaming...', streaming: true })
    threadStore.appendItem('th-boot', { id: 'tc-run', kind: 'tool_call', createdAt: bootNow, name: 'bash', category: 'bash', status: 'running' })

    expect(threadStore.reconcileRunningOnBoot()).toBe(1)
    const bootItems = threadStore.listItems('th-boot').rows.map(r => r.item)
    const bootAssistant = bootItems.find(i => i.id === 'a-stream')
    const bootTool = bootItems.find(i => i.id === 'tc-run')
    expect(bootAssistant?.kind === 'assistant_message' && bootAssistant.streaming).toBe(false)
    expect(bootTool?.kind === 'tool_call' && bootTool.status).toBe('canceled')
    store.close()
  })
})
