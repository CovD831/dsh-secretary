import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PreToolGuardPolicy } from '../src/modules/flywheel.ts'
import type { Settings } from '../src/policy.ts'
import { CodexAppServerDriver } from '../src/runtime/direct-threads/codex-driver.ts'
import type { DirectTurnCallbacks, ThreadRecord } from '../src/runtime/direct-threads/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { isOsSandboxAvailable } from '../src/runtime/sandbox.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import type { TaskTokenUsage } from '../src/runtime/worker-guard.ts'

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

function writeMockCodexServer(dir: string): string {
  const scriptPath = join(dir, 'mock-codex-app-server.mjs')
  const code = `#!${process.execPath}
import fs from 'node:fs'
import readline from 'node:readline'

const logPath = process.env.MOCK_RPC_LOG
const log = (entry) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + '\\n') }
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n')
let serverReqId = 1000
const pendingServerReqs = new Map()
const serverReq = (method, params) => new Promise((resolve, reject) => {
  const id = serverReqId++
  pendingServerReqs.set(id, { resolve, reject })
  send({ id, method, params })
})

let threadCounter = 0
let turnCounter = 0
let activeThreadId = null
let activeTurnId = null
let cumInput = 0, cumCached = 0, cumOut = 0

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  const msg = JSON.parse(trimmed)
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingServerReqs.get(msg.id)
    if (p) { pendingServerReqs.delete(msg.id); p.resolve(msg.result) }
    return
  }
  log({ method: msg.method, params: msg.params })
  if (msg.method === 'initialize') {
    log({ argv: process.argv.slice(2), envBase: process.env.OPENAI_BASE_URL ?? null, hasEnvKey: Boolean(process.env.OPENAI_API_KEY) })
    send({ id: msg.id, result: { userAgent: 'mock-codex/0.177.4', codexHome: '/tmp/mock', platformFamily: 'unix', platformOs: 'macos' } })
    return
  }
  if (msg.method === 'initialized') return
  if (msg.method === 'thread/start') {
    activeThreadId = 'thr-' + (++threadCounter)
    send({ id: msg.id, result: { thread: { id: activeThreadId }, model: msg.params?.model || 'gpt-5.3-codex', modelProvider: 'openai', serviceTier: null, disabledPluginIds: [], cwd: msg.params?.cwd || '.', instructionSources: [], approvalPolicy: msg.params?.approvalPolicy || 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite' }, reasoningEffort: null } })
    return
  }
  if (msg.method === 'thread/resume') {
    activeThreadId = msg.params.threadId
    send({ id: msg.id, result: { thread: { id: activeThreadId }, model: msg.params?.model || 'gpt-5.3-codex', modelProvider: 'openai', serviceTier: null, disabledPluginIds: [], cwd: msg.params?.cwd || '.', instructionSources: [], approvalPolicy: msg.params?.approvalPolicy || 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite' }, reasoningEffort: null, collaborationMode: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null } })
    return
  }
  if (msg.method === 'turn/steer') {
    log({ steered: msg.params })
    send({ id: msg.id, result: { turnId: msg.params.expectedTurnId } })
    if (activeTurnId) {
      send({ method: 'item/agentMessage/delta', params: { threadId: activeThreadId, turnId: activeTurnId, itemId: 'am-steer', delta: ' [steered:' + (msg.params.input?.[0]?.text || '') + ']' } })
      send({ method: 'turn/completed', params: { threadId: activeThreadId, turn: { id: activeTurnId, status: 'completed', items: [], error: null } } })
      activeTurnId = null
    }
    return
  }
  if (msg.method === 'turn/interrupt') {
    send({ id: msg.id, result: {} })
    if (process.env.MOCK_HANG_INTERRUPT !== '1' && activeTurnId) {
      const tid = activeTurnId
      activeTurnId = null
      send({ method: 'turn/completed', params: { threadId: activeThreadId, turn: { id: tid, status: 'interrupted', items: [], error: null } } })
    }
    return
  }
  if (msg.method === 'turn/start') {
    const turnId = 'turn-' + (++turnCounter)
    activeTurnId = turnId
    const promptText = msg.params?.input?.[0]?.text || ''
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } } })
    send({ method: 'turn/started', params: { threadId: activeThreadId, turn: { id: turnId, status: 'inProgress', items: [], error: null } } })

    if (promptText.includes('[CRASH_MID_TURN]')) {
      process.stderr.write('simulated fatal crash\\n')
      process.exit(2)
    }
    if (promptText.includes('[WAIT_STEER]')) {
      send({ method: 'item/agentMessage/delta', params: { threadId: activeThreadId, turnId, itemId: 'am-1', delta: 'working...' } })
      return
    }
    if (promptText.includes('[WAIT_ABORT]')) {
      send({ method: 'item/agentMessage/delta', params: { threadId: activeThreadId, turnId, itemId: 'am-1', delta: 'partial' } })
      return
    }
    if (promptText.includes('[GOVERNANCE]')) {
      const rEnv = await serverReq('item/commandExecution/requestApproval', { kind: 'command', threadId: activeThreadId, turnId, itemId: 'cmd-env', startedAtMs: Date.now(), environmentId: null, command: 'cat .env', cwd: msg.params.cwd })
      const rPat = await serverReq('item/commandExecution/requestApproval', { kind: 'command', threadId: activeThreadId, turnId, itemId: 'cmd-pat', startedAtMs: Date.now(), environmentId: null, command: 'echo hi && rm -rf /tmp/x', cwd: msg.params.cwd })
      send({ method: 'item/started', params: { threadId: activeThreadId, turnId, startedAtMs: Date.now(), item: { type: 'fileChange', id: 'fc-bad', changes: [{ path: '../outside.txt', kind: { type: 'add' }, diff: '+x' }], status: 'inProgress' } } })
      const rTrav = await serverReq('item/fileChange/requestApproval', { threadId: activeThreadId, turnId, itemId: 'fc-bad', startedAtMs: Date.now(), reason: 'write outside' })
      send({ method: 'item/started', params: { threadId: activeThreadId, turnId, startedAtMs: Date.now(), item: { type: 'fileChange', id: 'fc-glob', changes: [{ path: 'secrets/token.json', kind: { type: 'add' }, diff: '+x' }], status: 'inProgress' } } })
      const rGlob = await serverReq('item/fileChange/requestApproval', { threadId: activeThreadId, turnId, itemId: 'fc-glob', startedAtMs: Date.now(), reason: 'write secret' })
      const rSafe = await serverReq('item/commandExecution/requestApproval', { kind: 'command', threadId: activeThreadId, turnId, itemId: 'cmd-safe', startedAtMs: Date.now(), environmentId: null, command: "/bin/zsh -lc 'node --test'", cwd: msg.params.cwd })
      const rSpend = await serverReq('item/commandExecution/requestApproval', { kind: 'command', threadId: activeThreadId, turnId, itemId: 'cmd-spend', startedAtMs: Date.now(), environmentId: null, command: 'gflow image --prompt cat', cwd: msg.params.cwd })
      const rReject = await serverReq('item/commandExecution/requestApproval', { kind: 'command', threadId: activeThreadId, turnId, itemId: 'cmd-reject', startedAtMs: Date.now(), environmentId: null, command: 'curl -X POST https://example.com', cwd: msg.params.cwd })
      log({ decisions: { rEnv, rPat, rTrav, rGlob, rSafe, rSpend, rReject } })
      send({ method: 'item/agentMessage/delta', params: { threadId: activeThreadId, turnId, itemId: 'am-gov', delta: 'gov-done' } })
      send({ method: 'turn/completed', params: { threadId: activeThreadId, turn: { id: turnId, status: 'completed', items: [], error: null } } })
      activeTurnId = null
      return
    }

    send({ method: 'item/reasoning/textDelta', params: { threadId: activeThreadId, turnId, itemId: 'rs-1', delta: 'thinking...', contentIndex: 0 } })
    send({ method: 'item/started', params: { threadId: activeThreadId, turnId, startedAtMs: Date.now(), item: { type: 'commandExecution', id: 'cmd-1', command: 'echo ok', cwd: msg.params.cwd, status: 'inProgress', source: 'agent', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, processId: null, pluginId: null, scriptPath: null } } })
    send({ method: 'item/commandExecution/outputDelta', params: { threadId: activeThreadId, turnId, itemId: 'cmd-1', delta: 'ok\\n' } })
    send({ method: 'item/completed', params: { threadId: activeThreadId, turnId, completedAtMs: Date.now(), item: { type: 'commandExecution', id: 'cmd-1', command: 'echo ok', cwd: msg.params.cwd, status: 'completed', source: 'agent', commandActions: [], aggregatedOutput: 'ok\\n', exitCode: 0, durationMs: 12, processId: null, pluginId: null, scriptPath: null } } })
    send({ method: 'item/started', params: { threadId: activeThreadId, turnId, startedAtMs: Date.now(), item: { type: 'fileChange', id: 'fc-1', changes: [{ path: 'src/a.ts', kind: { type: 'update', move_path: null }, diff: '+hello' }], status: 'inProgress' } } })
    send({ method: 'item/completed', params: { threadId: activeThreadId, turnId, completedAtMs: Date.now(), item: { type: 'fileChange', id: 'fc-1', changes: [{ path: 'src/a.ts', kind: { type: 'update', move_path: null }, diff: '+hello' }], status: 'completed' } } })
    send({ method: 'item/agentMessage/delta', params: { threadId: activeThreadId, turnId, itemId: 'am-1', delta: 'Hello from ' + activeThreadId + ' turn ' + turnCounter } })
    cumInput += 120; cumCached += 20; cumOut += 30
    send({ method: 'thread/tokenUsage/updated', params: { threadId: activeThreadId, turnId, tokenUsage: { total: { inputTokens: cumInput, cachedInputTokens: cumCached, cacheWriteInputTokens: 0, outputTokens: cumOut, totalTokens: cumInput + cumOut }, last: { inputTokens: 120, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 30, totalTokens: 150 }, modelContextWindow: 200000 } } })
    send({ method: 'turn/completed', params: { threadId: activeThreadId, turn: { id: turnId, status: 'completed', items: [], error: null } } })
    activeTurnId = null
  }
})
`
  writeFileSync(scriptPath, code, { mode: 0o755 })
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

async function setupHarness(opts?: { externalSessionId?: string; preToolPolicy?: PreToolGuardPolicy; mockEnv?: Record<string, string>; abortGraceMs?: number }) {
  const dir = makeTempDir('codex-drv-state-')
  const workDir = makeTempDir('codex-drv-work-')
  const mockPath = writeMockCodexServer(dir)
  const rpcLogPath = join(workDir, 'rpc-log.jsonl')
  const store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
  const appender = createSpineAppender(store, flusher)
  const providers = await ProviderManager.create(dir)
  const rulings = new RulingManager(store, appender, bus)

  const settings: Settings = {
    paused: false,
    approvalMode: 'smart-auto',
    briefingMode: 'auto',
    models: {},
    harnesses: {
      overrides: {
        codex: {
          command: mockPath,
          model: 'gpt-5.3-codex',
          effort: 'high',
          extraArgs: [],
        },
      },
    },
    workspaces: [{
      id: 'ws-1', repository: workDir, baseBranch: 'main', branchPrefix: 'sec/',
      isolation: 'I2', editMode: 'in-place', cowPaths: [], verifyCommands: [], approvalMode: 'smart-auto',
    }],
  }
  const thread: ThreadRecord = {
    id: 'th-codex-1', title: 'Codex 单元测试', workspaceId: 'ws-1', harness: 'codex',
    editMode: 'in-place', workDir, status: 'idle', canSteer: true,
    ...(opts?.externalSessionId ? { externalSessionId: opts.externalSessionId } : {}),
    createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:00:00Z',
  }
  const origEnv = { ...process.env }
  process.env.MOCK_RPC_LOG = rpcLogPath
  if (opts?.mockEnv) Object.assign(process.env, opts.mockEnv)
  const driver = new CodexAppServerDriver({
    thread, stateDir: dir, getSettings: () => settings, providers, rulings,
    ...(opts?.preToolPolicy ? { getPreToolPolicy: () => opts.preToolPolicy } : {}),
    ...(opts?.abortGraceMs !== undefined ? { abortGraceMs: opts.abortGraceMs } : {}),
  })
  const cleanup = async () => {
    await driver.dispose()
    store.close()
    for (const k of Object.keys(opts?.mockEnv ?? {})) {
      if (origEnv[k] === undefined) delete process.env[k]
      else process.env[k] = origEnv[k]
    }
    if (origEnv.MOCK_RPC_LOG === undefined) delete process.env.MOCK_RPC_LOG
    else process.env.MOCK_RPC_LOG = origEnv.MOCK_RPC_LOG
  }
  return { dir, workDir, rpcLogPath, driver, rulings, bus, cleanup }
}

function makeCallbacks() {
  const metas: Array<{ externalSessionId?: string; model?: string }> = []
  const pgids: Array<number | null> = []
  const assistantDeltas: string[] = []
  const reasoningDeltas: string[] = []
  const toolStarts: Array<{ callId: string; name: string }> = []
  const toolEnds: Array<{ callId: string; name: string; status: string; diffPreview?: string; outputPreview?: string }> = []
  const usages: TaskTokenUsage[] = []
  const waitingStates: boolean[] = []
  const callbacks: DirectTurnCallbacks = {
    onSessionMeta: m => metas.push(m),
    onPgid: p => pgids.push(p),
    onAssistantDelta: d => assistantDeltas.push(d),
    onReasoningDelta: d => reasoningDeltas.push(d),
    onToolStart: t => toolStarts.push({ callId: t.callId, name: t.name }),
    onToolEnd: t => toolEnds.push({ callId: t.callId, name: t.name, status: t.status, diffPreview: t.diffPreview, outputPreview: t.outputPreview }),
    onUsage: u => usages.push(u),
    onWaitingApproval: w => waitingStates.push(w),
  }
  return { callbacks, metas, pgids, assistantDeltas, reasoningDeltas, toolStarts, toolEnds, usages, waitingStates }
}

describe('CodexAppServerDriver', () => {
  it('completes handshake, streams text/reasoning/tools, attaches files & images, and reuses warm PID across turns', async () => {
    const h = await setupHarness()
    try {
      const imgPath = join(h.workDir, 'shot.png')
      writeFileSync(imgPath, 'fake-png')
      const cb1 = makeCallbacks()
      const r1 = await h.driver.sendTurn({
        prompt: 'Inspect file',
        files: ['src/a.ts'],
        attachments: [{ id: 'att-1', path: imgPath, mimeType: 'image/png', name: 'shot.png' }],
      }, cb1.callbacks)

      expect(r1.error).toBeUndefined()
      expect(r1.assistantText).toBe('Hello from thr-1 turn 1')
      expect(cb1.metas[0]?.externalSessionId).toBe('thr-1')
      expect(cb1.reasoningDeltas.join('')).toBe('thinking...')
      expect(cb1.toolStarts).toEqual([{ callId: 'cmd-1', name: 'bash' }, { callId: 'fc-1', name: 'apply_patch' }])
      expect(cb1.toolEnds[0]?.outputPreview).toContain('ok')
      expect(cb1.toolEnds[1]?.diffPreview).toBe('+hello')
      expect(cb1.usages).toEqual([{ input: 100, output: 30, cacheRead: 20, cacheWrite: 0, total: 150, billable: 130 }])

      const cb2 = makeCallbacks()
      const r2 = await h.driver.sendTurn({ prompt: 'Second turn' }, cb2.callbacks)
      expect(r2.assistantText).toBe('Hello from thr-1 turn 2')
      expect(cb2.usages).toEqual([{ input: 100, output: 30, cacheRead: 20, cacheWrite: 0, total: 150, billable: 130 }])

      const logEntries = readFileSync(h.rpcLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { pid: number; method?: string; params?: { input?: unknown[] } })
      const pids = new Set(logEntries.map(e => e.pid))
      expect(pids.size).toBe(1)
      expect(logEntries.filter(e => e.method === 'initialize')).toHaveLength(1)
      expect(logEntries.filter(e => e.method === 'thread/start')).toHaveLength(1)
      const firstTurnStart = logEntries.find(e => e.method === 'turn/start')
      const threadStart = logEntries.find(e => e.method === 'thread/start') as { params?: { sandbox?: string; approvalPolicy?: string } } | undefined
      const expectedSandbox = isOsSandboxAvailable() ? 'danger-full-access' : 'workspace-write'
      const expectedApproval = isOsSandboxAvailable() ? 'untrusted' : 'on-request'
      expect(threadStart?.params?.sandbox).toBe(expectedSandbox)
      expect(threadStart?.params?.approvalPolicy).toBe(expectedApproval)
      expect((firstTurnStart?.params as { approvalPolicy?: string } | undefined)?.approvalPolicy).toBe(expectedApproval)
      expect(firstTurnStart?.params?.input).toEqual([
        { type: 'text', text: '相关文件上下文：\n- src/a.ts\n\nInspect file', text_elements: [] },
        { type: 'localImage', path: imgPath },
      ])
    } finally { await h.cleanup() }
  })

  it('calls thread/resume when externalSessionId already exists', async () => {
    const h = await setupHarness({ externalSessionId: 'thr-existing-99' })
    try {
      const cb = makeCallbacks()
      const res = await h.driver.sendTurn({ prompt: 'Resume please' }, cb.callbacks)
      expect(res.assistantText).toBe('Hello from thr-existing-99 turn 1')
      const logEntries = readFileSync(h.rpcLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method?: string; params?: { threadId?: string } })
      expect(logEntries.some(e => e.method === 'thread/resume' && e.params?.threadId === 'thr-existing-99')).toBe(true)
      expect(logEntries.some(e => e.method === 'thread/start')).toBe(false)
    } finally { await h.cleanup() }
  })

  it('supports mid-turn steer() and returns false honestly when no active turnId is in flight', async () => {
    const h = await setupHarness()
    try {
      expect(await h.driver.steer('too early')).toBe(false)
      const cb = makeCallbacks()
      const turnPromise = h.driver.sendTurn({ prompt: '[WAIT_STEER]' }, cb.callbacks)
      await new Promise<void>(resolve => {
        const check = () => (cb.assistantDeltas.length > 0 ? resolve() : setTimeout(check, 20))
        check()
      })
      expect(h.driver.isBusy()).toBe(true)
      expect(await h.driver.steer('focus on tests')).toBe(true)
      const res = await turnPromise
      expect(res.assistantText).toBe('working... [steered:focus on tests]')
      expect(h.driver.isBusy()).toBe(false)
      expect(await h.driver.steer('too late')).toBe(false)
    } finally { await h.cleanup() }
  })

  it('enforces fail-closed hard-redline / PreToolGuardPolicy deny and RulingManager human approval flow', async () => {
    const policy: PreToolGuardPolicy = {
      forbiddenGlobs: ['secrets/**'], allowedPrefixSets: [], rejectTraversal: true,
      forbidPatterns: ['rm -rf'], commandContractEnforce: false,
    }
    const h = await setupHarness({ preToolPolicy: policy })
    try {
      const cb = makeCallbacks()
      const turnPromise = h.driver.sendTurn({ prompt: '[GOVERNANCE]' }, cb.callbacks)

      const waitPending = async (expectedCount: number) => {
        for (let i = 0; i < 100; i++) {
          const pending = h.rulings.list({ status: 'pending' })
          if (pending.length >= expectedCount) return pending
          await new Promise(r => setTimeout(r, 20))
        }
        throw new Error('Timed out waiting for ruling')
      }

      const p1 = await waitPending(1)
      expect(p1[0]?.toolName).toBe('bash')
      expect(p1[0]?.inputSummary).toContain('gflow image')
      expect(cb.waitingStates).toContain(true)
      h.rulings.resolve(p1[0]!.id, { decision: 'approve' })

      const p2 = await waitPending(1)
      expect(p2[0]?.inputSummary).toContain('curl -X POST')
      h.rulings.resolve(p2[0]!.id, { decision: 'reject', note: 'blocked by boss' })

      const res = await turnPromise
      expect(res.assistantText).toBe('gov-done')
      expect(cb.waitingStates).toEqual([true, false, true, false])

      const logEntries = readFileSync(h.rpcLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { decisions?: Record<string, { decision: string }> })
      const dec = logEntries.find(e => e.decisions)?.decisions
      expect(dec?.rEnv?.decision).toBe('decline')
      expect(dec?.rPat?.decision).toBe('decline')
      expect(dec?.rTrav?.decision).toBe('decline')
      expect(dec?.rGlob?.decision).toBe('decline')
      expect(dec?.rSafe?.decision).toBe('accept')
      expect(dec?.rSpend?.decision).toBe('accept')
      expect(dec?.rReject?.decision).toBe('decline')
    } finally { await h.cleanup() }
  })

  it('aborts gracefully via turn/interrupt and falls back to termination when interrupt hangs', async () => {
    const h1 = await setupHarness()
    try {
      const cb = makeCallbacks()
      const p = h1.driver.sendTurn({ prompt: '[WAIT_ABORT]' }, cb.callbacks)
      await new Promise<void>(r => { const tick = () => (cb.assistantDeltas.length ? r() : setTimeout(tick, 20)); tick() })
      expect(await h1.driver.abort()).toBe(true)
      const res = await p
      expect(res.aborted).toBe(true)
      expect(res.assistantText).toBe('partial')
      const rNext = await h1.driver.sendTurn({ prompt: 'After abort' }, makeCallbacks().callbacks)
      expect(rNext.assistantText).toBe('Hello from thr-1 turn 2')
    } finally { await h1.cleanup() }

    const h2 = await setupHarness({ mockEnv: { MOCK_HANG_INTERRUPT: '1' }, abortGraceMs: 80 })
    try {
      const cb = makeCallbacks()
      const p = h2.driver.sendTurn({ prompt: '[WAIT_ABORT]' }, cb.callbacks)
      await new Promise<void>(r => { const tick = () => (cb.assistantDeltas.length ? r() : setTimeout(tick, 20)); tick() })
      expect(await h2.driver.abort()).toBe(true)
      const res = await p
      expect(res.aborted).toBe(true)
      expect(h2.driver.isBusy()).toBe(false)
    } finally { await h2.cleanup() }
  })

  it('recovers cleanly from unexpected process crash by resuming session on next turn', async () => {
    const h = await setupHarness()
    try {
      const r1 = await h.driver.sendTurn({ prompt: 'Turn 1' }, makeCallbacks().callbacks)
      expect(r1.assistantText).toBe('Hello from thr-1 turn 1')
      const rCrash = await h.driver.sendTurn({ prompt: '[CRASH_MID_TURN]' }, makeCallbacks().callbacks)
      expect(rCrash.error).toContain('simulated fatal crash')
      expect(h.driver.isBusy()).toBe(false)

      const rRecovered = await h.driver.sendTurn({ prompt: 'Turn after crash' }, makeCallbacks().callbacks)
      expect(rRecovered.error).toBeUndefined()
      expect(rRecovered.assistantText).toBe('Hello from thr-1 turn 1')
      const logEntries = readFileSync(h.rpcLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method?: string; params?: { threadId?: string } })
      expect(logEntries.some(e => e.method === 'thread/resume' && e.params?.threadId === 'thr-1')).toBe(true)
    } finally { await h.cleanup() }
  })

  it('injects -c model_provider=dsh_byok config overrides when thread uses a BYOK provider', async () => {
    const dir = makeTempDir('codex-byok-state-')
    const workDir = makeTempDir('codex-byok-work-')
    const mockPath = writeMockCodexServer(dir)
    const rpcLogPath = join(workDir, 'rpc-byok.jsonl')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const providers = await ProviderManager.create(dir)
    providers.upsertProvider({
      id: 'pinhaozhan',
      name: 'pinhaozhan',
      baseUrl: 'https://pinhaozhan.vip/v1/',
      apiKey: 'sk-test-byok-only',
      api: 'openai-responses',
      models: [{ id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' }],
    })
    const rulings = new RulingManager(store, appender, bus)
    const settings: Settings = {
      paused: false, approvalMode: 'smart-auto', briefingMode: 'auto', models: {},
      harnesses: { overrides: { codex: { command: mockPath, extraArgs: [] } } },
      workspaces: [{ id: 'ws-1', repository: workDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place', cowPaths: [], verifyCommands: [], approvalMode: 'smart-auto' }],
    }
    const thread: ThreadRecord = {
      id: 'th-codex-byok', title: 'Codex BYOK', workspaceId: 'ws-1', harness: 'codex',
      provider: 'pinhaozhan', model: 'pinhaozhan/deepseek-v4.1-flash',
      editMode: 'in-place', workDir, status: 'idle', canSteer: true,
      createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:00:00Z',
    }
    const origLog = process.env.MOCK_RPC_LOG
    process.env.MOCK_RPC_LOG = rpcLogPath
    const driver = new CodexAppServerDriver({ thread, stateDir: dir, getSettings: () => settings, providers, rulings })
    try {
      const blockedRes = await driver.sendTurn({ prompt: 'Hello BYOK' }, makeCallbacks().callbacks)
      expect(blockedRes.error).toMatch(/回环代签网关未启动/)

      const proxyOrigin = await providers.ensureProxyStarted()
      const expectedBase = `${proxyOrigin}/m/pinhaozhan/v1`
      const res = await driver.sendTurn({ prompt: 'Hello BYOK' }, makeCallbacks().callbacks)
      expect(res.error).toBeUndefined()
      const entries = readFileSync(rpcLogPath, 'utf8').trim().split('\n')
        .map(l => JSON.parse(l) as { method?: string; params?: { model?: string }; argv?: string[]; envBase?: string | null; hasEnvKey?: boolean })
      const initEntry = entries.find(e => Array.isArray(e.argv))
      const startThread = entries.find(e => e.method === 'thread/start')
      const startTurn = entries.find(e => e.method === 'turn/start')
      expect(startThread?.params?.model).toBe('deepseek-v4.1-flash')
      expect(startTurn?.params?.model).toBe('deepseek-v4.1-flash')
      expect(initEntry?.envBase).toBe(expectedBase)
      expect(initEntry?.hasEnvKey).toBe(true)
      expect(initEntry?.argv).toContain('model_provider=dsh_byok')
      expect(initEntry?.argv?.some(a => a.includes('model_providers.dsh_byok=') && a.includes(`base_url="${expectedBase}"`) && a.includes('wire_api="responses"'))).toBe(true)
    } finally {
      await driver.dispose()
      await providers.close()
      store.close()
      if (origLog === undefined) delete process.env.MOCK_RPC_LOG
      else process.env.MOCK_RPC_LOG = origLog
    }
  })
})
