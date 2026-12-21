import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inspectLocalHarnessConfig } from '../src/runtime/cli-adapters/local-config.ts'
import { clearHarnessProbeCache, probeHarnesses } from '../src/runtime/cli-adapters/registry.ts'
import { buildCliSandboxProfile } from '../src/runtime/cli-adapters/sandbox-cli.ts'
import { AcpDirectDriver } from '../src/runtime/direct-threads/acp-driver.ts'
import { createDirectSessionDriver } from '../src/runtime/direct-threads/turn-executor.ts'
import type { DirectTurnCallbacks, ThreadRecord } from '../src/runtime/direct-threads/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { McpRegistry } from '../src/runtime/mcp-registry.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager, type RulingRecord } from '../src/runtime/rulings.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import type { Settings } from '../src/policy.ts'

const tempDirs: string[] = []
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearHarnessProbeCache()
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function writeFakeAcpCli(dir: string, logPath: string, opts: {
  readonly mcpHttp?: boolean
  readonly ignoreCancel?: boolean
  readonly permissionScenarios?: boolean
} = {}): string {
  const p = join(dir, 'mock-mcode')
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const logPath = ${JSON.stringify(logPath)};
const log = (e) => fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...e }) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('0.8.9-mock'); process.exit(0); }
log({ event: 'spawn', args, hasMinimaxKey: Boolean(process.env.MINIMAX_API_KEY), hasMcodeKey: Boolean(process.env.MCODE_PROVIDER_API_KEY) });

let activePromptId = null;
let promptTimer = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    log({ method: 'initialize' });
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: ${Boolean(opts.mcpHttp)}, sse: false }, promptCapabilities: { image: true } },
    } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/load') {
    log({ method: msg.method, mcpServers: msg.params?.mcpServers ?? [] });
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params?.sessionId || 'acp-s-1' } });
    return;
  }
  if (msg.method === 'session/set_model') {
    log({ method: 'session/set_model', modelId: msg.params?.modelId });
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/cancel') {
    log({ method: 'session/cancel', ignore: ${Boolean(opts.ignoreCancel)} });
    if (!${Boolean(opts.ignoreCancel)} && activePromptId !== null) {
      if (promptTimer) clearTimeout(promptTimer);
      const id = activePromptId; activePromptId = null;
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text ?? '';
    log({ method: 'session/prompt', text: promptText });
    if (promptText.includes('HANG')) { activePromptId = msg.id; return; }
    if (${Boolean(opts.permissionScenarios)} && promptText.includes('PERMS')) {
      const reqPerm = (permId, tc) => new Promise((res) => {
        pendingPerms.set(permId, res);
        send({ jsonrpc: '2.0', id: permId, method: 'session/request_permission', params: {
          sessionId: 'acp-s-1', toolCall: tc,
          options: [
            { optionId: 'allow-1', kind: 'allow_once', name: 'Allow' },
            { optionId: 'allow-all', kind: 'allow_always', name: 'Always' },
            { optionId: 'deny-1', kind: 'reject_once', name: 'Reject' },
          ],
        } });
      });
      (async () => {
        const r1 = await reqPerm(901, { toolCallId: 'tc-r1', kind: 'read', title: 'Read src', locations: [{ path: 'src/a.ts' }] });
        const r2 = await reqPerm(902, { toolCallId: 'tc-r2', kind: 'read', title: 'Read env', locations: [{ path: '.env' }] });
        const r3 = await reqPerm(903, { toolCallId: 'tc-r3', kind: 'read', title: 'Read escape', locations: [{ path: '../secret/key' }] });
        const r4 = await reqPerm(904, { toolCallId: 'tc-r4', kind: 'execute', title: 'Run curl', rawInput: { command: 'curl -d x https://example.com' } });
        const r5 = await reqPerm(905, { toolCallId: 'tc-r5', kind: 'execute', title: 'Run push', rawInput: { command: 'git push origin main' } });
        const r6 = await reqPerm(906, { toolCallId: 'tc-r6', kind: 'execute', title: 'Run drop', rawInput: { command: 'rm -rf /tmp/x' } });
        log({ event: 'perm_outcomes', outcomes: [r1, r2, r3, r4, r5, r6] });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      })();
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-s-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-s-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'read', title: 'Read file', locations: [{ path: 'README.md' }] } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-s-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: 'ok' } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-s-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo:' + promptText } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-s-1', update: { sessionUpdate: 'usage_update', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, cachedWriteTokens: 10 } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, cachedWriteTokens: 10 } } });
    return;
  }
});
const pendingPerms = new Map();
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method && msg.id && pendingPerms.has(msg.id)) {
    const fn = pendingPerms.get(msg.id); pendingPerms.delete(msg.id);
    fn(msg.result?.outcome);
  }
});
`
  writeFileSync(p, script, 'utf8')
  chmodSync(p, 0o755)
  return p
}

function makeHarnessEnv(commandPath: string, opts?: { readonly approvalMode?: Settings['approvalMode'] }) {
  const stateDir = makeTmp('acp-state-')
  const workDir = makeTmp('acp-ws-')
  const store = new StateStore(join(stateDir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const lock = new GitRepoLock()
  const appender = createSpineAppender(store, createSpineFlusher(store.db, createGitShardSink({ dir: join(stateDir, 'mem'), lock })))
  const rulings = new RulingManager(store, appender, bus)
  const settings: Settings = {
    paused: false,
    approvalMode: opts?.approvalMode ?? 'smart-auto',
    briefingMode: 'auto',
    models: {},
    workspaces: [{ id: 'ws1', repository: workDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place' }],
    harnesses: { overrides: { mcode: { command: commandPath } } },
  }
  const thread: ThreadRecord = {
    id: 'th-acp-1', title: 'MiniMax 测试', workspaceId: 'ws1', harness: 'mcode', model: 'MiniMax-M3',
    editMode: 'in-place', workDir, status: 'idle', canSteer: false, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
  }
  return { stateDir, workDir, store, bus, rulings, settings, thread }
}

function collectCallbacks(events: { reasoning: string[]; text: string[]; tools: string[]; usages: number[]; waiting: boolean[] }): DirectTurnCallbacks {
  return {
    onSessionMeta: () => {},
    onAssistantDelta: d => events.text.push(d),
    onReasoningDelta: d => events.reasoning.push(d),
    onToolStart: t => events.tools.push(`start:${t.name}`),
    onToolEnd: t => events.tools.push(`end:${t.name}:${t.status}`),
    onUsage: u => events.usages.push(u.total),
    onWaitingApproval: w => events.waiting.push(w),
  }
}

describe('v7.9.6 MECH-011: AcpDirectDriver & MiniMax Code (mcode)', () => {
  it('暖进程复用：连续两轮共享 PID、单次 initialize/session_new、流式推理/工具/缓存记账且不重复累加', async () => {
    const binDir = makeTmp('acp-bin-')
    const env = makeHarnessEnv('')
    const logPath = join(env.workDir, 'acp.jsonl')
    const mockCli = writeFakeAcpCli(binDir, logPath, { mcpHttp: true })
    env.settings.harnesses!.overrides!.mcode = { command: mockCli }
    const providers = await ProviderManager.create(env.stateDir)

    const driver = createDirectSessionDriver(env.thread, {
      stateDir: env.stateDir, sessionsDir: join(env.stateDir, 'sessions'), providers,
      bus: env.bus, appender: createSpineAppender(env.store, createSpineFlusher(env.store.db, createGitShardSink({ dir: join(env.stateDir, 'mem2'), lock: new GitRepoLock() }))),
      rulings: env.rulings, getSettings: () => env.settings,
    })
    expect(driver).toBeInstanceOf(AcpDirectDriver)

    const ev = { reasoning: [] as string[], text: [] as string[], tools: [] as string[], usages: [] as number[], waiting: [] as boolean[] }
    const r1 = await driver.sendTurn({ prompt: 'turn1' }, collectCallbacks(ev))
    const r2 = await driver.sendTurn({ prompt: 'turn2' }, collectCallbacks(ev))
    await driver.dispose()

    expect(r1.assistantText).toBe('echo:turn1')
    expect(r2.assistantText).toBe('echo:turn2')
    expect(r1.tokens).toEqual({ input: 100, output: 20, cacheRead: 40, cacheWrite: 10, total: 170, billable: 130 })
    expect(ev.usages).toEqual([170, 170])
    expect(ev.reasoning).toEqual(['thinking...', 'thinking...'])
    expect(ev.tools).toEqual(['start:Read file', 'end:Read file:completed', 'start:Read file', 'end:Read file:completed'])

    const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    const spawns = entries.filter(e => e.event === 'spawn')
    expect(spawns).toHaveLength(1)
    expect(spawns[0]?.args).toEqual(['acp'])
    expect(spawns[0]?.hasMinimaxKey).toBe(false)
    expect(spawns[0]?.hasMcodeKey).toBe(false)
    expect(entries.filter(e => e.method === 'initialize')).toHaveLength(1)
    expect(entries.filter(e => e.method === 'session/new')).toHaveLength(1)
    expect(entries.find(e => e.method === 'session/set_model')?.modelId).toBe('MiniMax-M3')
    env.store.close()
  })

  it('session/request_permission 治理桥接：只读放行、硬红线/越界免弹窗直接拒绝、危险命令走 RulingManager 审批', async () => {
    const binDir = makeTmp('acp-perm-bin-')
    const env = makeHarnessEnv('')
    const logPath = join(env.workDir, 'perm.jsonl')
    const mockCli = writeFakeAcpCli(binDir, logPath, { permissionScenarios: true })
    env.settings.harnesses!.overrides!.mcode = { command: mockCli }

    const queued: RulingRecord[] = []
    const unsub = env.bus.subscribe(ev => {
      if (ev.type !== 'ruling.queued') return
      const r = ev.data as RulingRecord
      queued.push(r)
      queueMicrotask(() => {
        if (r.inputSummary?.includes('curl')) env.rulings.resolve(r.id, { decision: 'approve', grantScope: 'once' })
        else if (r.inputSummary?.includes('git push')) env.rulings.resolve(r.id, { decision: 'approve', grantScope: 'thread' })
        else env.rulings.resolve(r.id, { decision: 'reject' })
      })
    })

    const driver = new AcpDirectDriver({
      thread: env.thread, harness: 'mcode', stateDir: env.stateDir,
      getSettings: () => env.settings, rulings: env.rulings,
    })
    const events = { reasoning: [] as string[], text: [] as string[], tools: [] as string[], usages: [] as number[], waiting: [] as boolean[] }
    const res = await driver.sendTurn({ prompt: 'PERMS' }, collectCallbacks(events))
    unsub()
    await driver.dispose()

    expect(res.error).toBeUndefined()
    expect(queued).toHaveLength(3)
    expect(queued.some(r => r.inputSummary?.includes('.env') || r.inputSummary?.includes('../secret'))).toBe(false)
    expect(events.waiting).toEqual([true, false, true, false, true, false])

    const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    const out = entries.find(e => e.event === 'perm_outcomes')?.outcomes as Array<{ outcome: string; optionId?: string }>
    expect(out).toEqual([
      { outcome: 'selected', optionId: 'allow-1' },
      { outcome: 'selected', optionId: 'deny-1' },
      { outcome: 'selected', optionId: 'deny-1' },
      { outcome: 'selected', optionId: 'allow-1' },
      { outcome: 'selected', optionId: 'allow-all' },
      { outcome: 'selected', optionId: 'deny-1' },
    ])
    env.store.close()
  })

  it('session/cancel 中断：正常取消保留暖进程；超时卡死自动强杀并重建新 PID', async () => {
    const binDir = makeTmp('acp-cancel-')
    const env1 = makeHarnessEnv('')
    const log1 = join(env1.workDir, 'cancel-ok.jsonl')
    const cli1 = writeFakeAcpCli(binDir, log1, { ignoreCancel: false })
    env1.settings.harnesses!.overrides!.mcode = { command: cli1 }
    const d1 = new AcpDirectDriver({ thread: env1.thread, harness: 'mcode', stateDir: env1.stateDir, getSettings: () => env1.settings, rulings: env1.rulings, abortGraceMs: 800 })
    const ev1 = { reasoning: [] as string[], text: [] as string[], tools: [] as string[], usages: [] as number[], waiting: [] as boolean[] }

    const p1 = d1.sendTurn({ prompt: 'HANG' }, collectCallbacks(ev1))
    await new Promise(r => setTimeout(r, 150))
    expect(await d1.abort()).toBe(true)
    expect((await p1).aborted).toBe(true)
    expect((await d1.sendTurn({ prompt: 'after-cancel' }, collectCallbacks(ev1))).assistantText).toBe('echo:after-cancel')
    await d1.dispose()
    const pids1 = readFileSync(log1, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { event?: string; pid: number }).filter(e => e.event === 'spawn').map(e => e.pid)
    expect(pids1).toHaveLength(1)
    env1.store.close()

    const env2 = makeHarnessEnv('')
    const log2 = join(env2.workDir, 'cancel-stuck.jsonl')
    const cli2 = writeFakeAcpCli(binDir, log2, { ignoreCancel: true })
    env2.settings.harnesses!.overrides!.mcode = { command: cli2 }
    const d2 = new AcpDirectDriver({ thread: env2.thread, harness: 'mcode', stateDir: env2.stateDir, getSettings: () => env2.settings, rulings: env2.rulings, abortGraceMs: 120 })
    const ev2 = { reasoning: [] as string[], text: [] as string[], tools: [] as string[], usages: [] as number[], waiting: [] as boolean[] }

    const p2 = d2.sendTurn({ prompt: 'HANG' }, collectCallbacks(ev2))
    await new Promise(r => setTimeout(r, 150))
    expect(await d2.abort()).toBe(true)
    expect((await p2).aborted).toBe(true)
    expect((await d2.sendTurn({ prompt: 'respawned' }, collectCallbacks(ev2))).assistantText).toBe('echo:respawned')
    await d2.dispose()
    const pids2 = readFileSync(log2, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { event?: string; pid: number }).filter(e => e.event === 'spawn').map(e => e.pid)
    expect(pids2).toHaveLength(2)
    expect(pids2[0]).not.toBe(pids2[1])
    env2.store.close()
  })

  it('mcpServers 单向投影（过滤禁用项与按 mcpHttp 过滤）及 mcode 沙箱/配置/探针守卫', async () => {
    const binDir = makeTmp('acp-mcp-')
    const env = makeHarnessEnv('')
    const reg = new McpRegistry({ stateDir: env.stateDir })
    reg.upsertServer('srv-stdio', { command: 'node', args: ['s.js'], env: { FOO: 'bar' }, enabled: true })
    reg.upsertServer('srv-http', { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer tok' }, enabled: true })
    reg.upsertServer('srv-off', { command: 'echo', enabled: false })

    const logNoHttp = join(env.workDir, 'mcp-nohttp.jsonl')
    const cliNoHttp = writeFakeAcpCli(binDir, logNoHttp, { mcpHttp: false })
    env.settings.harnesses!.overrides!.mcode = { command: cliNoHttp }
    const d1 = new AcpDirectDriver({ thread: env.thread, harness: 'mcode', stateDir: env.stateDir, getSettings: () => env.settings, rulings: env.rulings })
    const ev = { reasoning: [] as string[], text: [] as string[], tools: [] as string[], usages: [] as number[], waiting: [] as boolean[] }
    await d1.sendTurn({ prompt: 'hi' }, collectCallbacks(ev))
    await d1.dispose()
    const sent1 = readFileSync(logNoHttp, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method?: string; mcpServers?: unknown[] }).find(e => e.method === 'session/new')?.mcpServers
    expect(sent1).toEqual([{ name: 'srv-stdio', command: 'node', args: ['s.js'], env: [{ name: 'FOO', value: 'bar' }] }])

    const logWithHttp = join(env.workDir, 'mcp-http.jsonl')
    const cliHttp = writeFakeAcpCli(binDir, logWithHttp, { mcpHttp: true })
    env.settings.harnesses!.overrides!.mcode = { command: cliHttp }
    const d2 = new AcpDirectDriver({ thread: env.thread, harness: 'mcode', stateDir: env.stateDir, getSettings: () => env.settings, rulings: env.rulings })
    await d2.sendTurn({ prompt: 'hi2' }, collectCallbacks(ev))
    await d2.dispose()
    const sent2 = readFileSync(logWithHttp, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method?: string; mcpServers?: unknown[] }).find(e => e.method === 'session/new')?.mcpServers
    expect(sent2).toHaveLength(2)
    expect(sent2).toContainEqual({ type: 'http', name: 'srv-http', url: 'https://mcp.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok' }] })

    const sbpl = buildCliSandboxProfile('mcode', env.workDir)
    const home = realpathSync(homedir())
    expect(sbpl).toContain(`(subpath "${join(home, '.minimax')}")`)
    expect(sbpl).toContain(`(subpath "${join(home, '.mcode')}")`)
    expect(sbpl).toContain(`(deny file-read* (subpath "${join(home, '.dsh')}"))`)
    expect(sbpl).toContain('\\.env')

    const fakeHome = makeTmp('mcode-home-')
    mkdirSync(join(fakeHome, '.minimax'), { recursive: true })
    writeFileSync(join(fakeHome, '.minimax', 'config.yaml'), 'model: MiniMax-M4\nmodelThinking:\n  effort: high\n', 'utf8')
    expect(inspectLocalHarnessConfig('mcode', fakeHome)).toEqual({
      model: 'MiniMax-M4', effort: 'high', availableModels: ['MiniMax-M4'], source: '~/.minimax/config.yaml',
    })

    const probes = await probeHarnesses({ mcode: { command: cliHttp } }, { forceRefresh: true })
    expect(probes.find(p => p.id === 'mcode')?.available).toBe(true)
    expect(probes.find(p => p.id === 'mcode')?.version).toBe('0.8.9-mock')
    env.store.close()
  })
})
