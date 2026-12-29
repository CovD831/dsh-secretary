import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_COMPACTION_SETTINGS, shouldCompact } from '@earendil-works/pi-coding-agent'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../src/policy.ts'
import { runExternalWorker } from '../src/runtime/cli-adapters/registry.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import {
  executeExternalTask,
  gitChangedFiles,
  mergeTokenUsage,
  toTaskTokenUsage,
} from '../src/runtime/external-worker-exec.ts'
import {
  computeEffectiveContextWindow,
  computeSoftCompactionBudget,
  hydrateByokModelMetadata,
  SOFT_COMPACTION_CAP_TOKENS,
} from '../src/runtime/model-catalog.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import type { TaskRecord, TaskTokenUsage } from '../src/runtime/worker-guard.ts'
import type { SpineAppender } from '../src/spine/types.ts'

const tempRoots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function writeMockCli(dir: string, name: string, body: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/usr/bin/env node\n${body}\n`, 'utf8')
  chmodSync(p, 0o755)
  return p
}

function initGitWorktree(root: string): { repoDir: string; wtDir: string; branch: string } {
  const repoDir = join(root, 'repo')
  const wtDir = join(root, 'wt')
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'base.ts'), 'export const v = 1\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
  const baseSha = execFileSync('git', ['rev-parse', 'main'], { cwd: repoDir, encoding: 'utf8' }).trim()
  const branch = 'sec/tk-fork-test'
  execFileSync('git', ['worktree', 'add', '--no-track', '-b', branch, wtDir, 'main'], { cwd: repoDir })
  execFileSync('git', ['config', `branch.${branch}.base`, baseSha], { cwd: repoDir })
  return { repoDir, wtDir, branch }
}

const noopAppender: SpineAppender = {
  append: () => new Date().toISOString(),
} as unknown as SpineAppender

const baseSettings = (overrides: NonNullable<Settings['harnesses']>['overrides']): Settings => ({
  paused: false,
  approvalMode: 'smart-auto',
  briefingMode: 'auto',
  models: {},
  workspaces: [],
  harnesses: { overrides },
})

afterAll(() => {
  for (const d of tempRoots) rmSync(d, { recursive: true, force: true })
})

describe('Stage 5A P0-4 + P0-5b: BYOK model catalog, CLI usage math, immediate onSessionId, fork-point diff', () => {
  it('BYOK 目录补全：OpenRouter Anthropic 补齐真实 cost/compat(cacheControlFormat)/promptCache 与 ≤180K 软压缩上限', async () => {
    const dir = makeTempDir('s5a-catalog-')
    const pm = await ProviderManager.create(join(dir, 'state'))

    pm.upsertProvider({
      id: 'my-openrouter',
      name: 'My OpenRouter',
      api: 'openai-completions',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-test',
      models: [
        { id: 'anthropic/claude-sonnet-4-6', name: '' },
        { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
        { id: 'custom-small-model', name: 'Small Local', contextWindow: 64_000, maxTokens: 4096 },
        { id: 'explicit-1m-model', name: 'Explicit 1M', contextWindow: 1_000_000, maxTokens: 32_000, cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } },
      ],
    })

    const claude = pm.runtime.getModel('my-openrouter', 'anthropic/claude-sonnet-4-6')
    expect(claude).toBeDefined()
    expect(claude!.cost.input).toBeGreaterThan(0)
    expect(claude!.cost.output).toBeGreaterThan(0)
    expect(claude!.cost.cacheRead).toBeGreaterThan(0)
    expect(claude!.cost.cacheWrite).toBeGreaterThan(0)
    expect((claude!.compat as { cacheControlFormat?: string; thinkingFormat?: string } | undefined)?.cacheControlFormat).toBe('anthropic')
    expect((claude!.compat as { thinkingFormat?: string } | undefined)?.thinkingFormat).toBe('openrouter')
    expect(claude!.promptCache).toEqual({ short: 300, long: 3600 })
    expect(claude!.maxTokens).toBe(128_000)

    // Pi 1.8.0 shouldCompact 严格在 180K 触发，低于 Anthropic 200K 2× 悬崖
    expect(claude!.contextWindow).toBe(SOFT_COMPACTION_CAP_TOKENS + DEFAULT_COMPACTION_SETTINGS.reserveTokens)
    expect(claude!.contextWindow).toBeLessThan(200_000)
    expect(shouldCompact(SOFT_COMPACTION_CAP_TOKENS, claude!.contextWindow, DEFAULT_COMPACTION_SETTINGS)).toBe(false)
    expect(shouldCompact(SOFT_COMPACTION_CAP_TOKENS + 1, claude!.contextWindow, DEFAULT_COMPACTION_SETTINGS)).toBe(true)

    // 非 Anthropic 模型不应误加 Anthropic cacheControlFormat
    const ds = pm.runtime.getModel('my-openrouter', 'deepseek/deepseek-v4-pro')
    expect(ds).toBeDefined()
    expect(ds!.cost.input).toBeGreaterThan(0)
    expect((ds!.compat as { cacheControlFormat?: string; thinkingFormat?: string } | undefined)?.cacheControlFormat).toBeUndefined()
    expect((ds!.compat as { thinkingFormat?: string } | undefined)?.thinkingFormat).toBe('openrouter')

    // 小窗口与显式覆写不受破坏；OpenRouter 下未知非 Anthropic 模型不加 Anthropic cacheControlFormat
    const small = pm.runtime.getModel('my-openrouter', 'custom-small-model')
    expect(small!.contextWindow).toBe(64_000)
    expect(small!.maxTokens).toBe(4096)
    expect((small!.compat as { cacheControlFormat?: string } | undefined)?.cacheControlFormat).toBeUndefined()

    // 本地非 OpenRouter 未知模型保持 compat=undefined 与默认 128K
    pm.upsertProvider({
      id: 'local-custom',
      name: 'Local Custom',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:11434/v1',
      models: [{ id: 'my-unlisted-model', name: 'Local' }],
    })
    const localModel = pm.runtime.getModel('local-custom', 'my-unlisted-model')
    expect(localModel!.contextWindow).toBe(128_000)
    expect(localModel!.maxTokens).toBe(6144)
    expect(localModel!.compat).toBeUndefined()

    const explicit1m = pm.runtime.getModel('my-openrouter', 'explicit-1m-model')
    expect(explicit1m!.contextWindow).toBe(196_384)
    expect(explicit1m!.maxTokens).toBe(32_000)
    expect(explicit1m!.cost).toEqual({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 })

    // 剥离第三方中转前缀 + 括号后缀仍可命中目录并保留原始 1M 元数据
    const proxyHydrated = hydrateByokModelMetadata(
      { id: 'relay', api: 'openai-completions', baseUrl: 'https://relay.example.com/v1' },
      { id: 'sixoner/claude-opus-4-6[1m]', name: 'Opus Relay' },
    )
    expect(proxyHydrated.rawContextWindow).toBe(1_000_000)
    expect(proxyHydrated.softCompactionBudget).toBe(SOFT_COMPACTION_CAP_TOKENS)
    expect(proxyHydrated.contextWindow).toBe(196_384)
    expect(proxyHydrated.cost.input).toBeGreaterThan(0)
    expect((proxyHydrated.compat as { cacheControlFormat?: string } | undefined)?.cacheControlFormat).toBe('anthropic')
    expect(proxyHydrated.promptCache).toEqual({ short: 300, long: 3600 })

    // 小窗口边界函数安全无负数、无膨胀
    expect(computeEffectiveContextWindow(32_000)).toBe(32_000)
    expect(computeSoftCompactionBudget(32_000)).toBe(15_616)
    expect(computeSoftCompactionBudget(16_000)).toBe(12_000)
    expect(computeSoftCompactionBudget(1_000_000)).toBe(180_000)
  })

  it('claude-adapter: 拆分 cache_creation_input_tokens → cacheWrite，total 计入全部读写缓存，并核验 TaskTokenUsage 计费口径', async () => {
    const dir = makeTempDir('s5a-cl-usage-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const mockClaude = writeMockCli(dir, 'mock-claude', `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-u-1' }));
      console.log(JSON.stringify({ type: 'assistant', session_id: 'cl-u-1', message: { content: [{ type: 'text', text: 'ok' }] } }));
      console.log(JSON.stringify({
        type: 'result', subtype: 'success', is_error: false, session_id: 'cl-u-1', result: 'done',
        usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 500, cache_creation_input_tokens: 200 }
      }));
    `)

    const seenIds: string[] = []
    const res = await runExternalWorker({
      harness: 'claude',
      taskId: 't-cl-usage',
      mode: 'readonly',
      workDir,
      prompt: 'hi',
      config: { command: mockClaude },
      onSessionId: sid => seenIds.push(sid),
    })

    expect(res.exitCode).toBe(0)
    expect(seenIds).toEqual(['cl-u-1']) // 同 ID 去重只触发 1 次
    expect(res.tokens).toEqual({ input: 120, output: 45, cachedInput: 500, cacheWrite: 200, total: 865 })

    const taskUsage = toTaskTokenUsage(res.tokens)
    expect(taskUsage).toEqual({ input: 120, output: 45, cacheRead: 500, cacheWrite: 200, total: 865, billable: 365 })

    const merged = mergeTokenUsage(res.tokens, { input: 30, output: 15, cachedInput: 600, cacheWrite: 50, total: 695 })
    expect(merged).toEqual({ input: 150, output: 60, cachedInput: 1100, cacheWrite: 250, total: 1560 })
    expect(toTaskTokenUsage(merged)?.billable).toBe(460)
  })

  it('codex-adapter: input 扣减 cached_input_tokens，跨 2 次 turn.completed 累加而非覆盖，并立即回调 onSessionId', async () => {
    const dir = makeTempDir('s5a-cx-usage-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const mockCodex = writeMockCli(dir, 'mock-codex', `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } }));
        else if (msg.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-acc-1' } } }));
        else if (msg.method === 'turn/start') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-acc-1', turnId: 'turn-1', tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 30, totalTokens: 130 } } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'step2' } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-acc-1', turnId: 'turn-1', tokenUsage: { total: { inputTokens: 350, cachedInputTokens: 220, outputTokens: 80, totalTokens: 430 } } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-acc-1', turn: { id: 'turn-1', status: 'completed' } } }));
        }
      });
    `)

    const seenIds: string[] = []
    const res = await runExternalWorker({
      harness: 'codex',
      taskId: 't-cx-acc',
      mode: 'readonly',
      workDir,
      prompt: 'hi',
      config: { command: mockCodex },
      onSessionId: tid => seenIds.push(tid),
    })

    expect(res.exitCode).toBe(0)
    expect(seenIds).toEqual(['th-acc-1'])
    // Turn1: non-cached=60, out=30, cached=40, total=130; Turn2: non-cached=70, out=50, cached=180, total=300
    expect(res.tokens).toEqual({ input: 130, output: 80, cachedInput: 220, total: 430 })
    expect(toTaskTokenUsage(res.tokens)?.billable).toBe(210)
  })

  it('首行即持久化 externalSessionId：claude / codex / acp 与 executeExternalTask 在进程退出前立即落盘', async () => {
    const dir = makeTempDir('s5a-live-sid-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const slowClaude = writeMockCli(dir, 'slow-claude', `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-stream-early' }));
      setTimeout(() => {
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cl-stream-early', result: 'done' }));
      }, 3000);
    `)

    // 1. claude-adapter: 收到 session_id 立即 abort，证明无需等进程自然退出即回调
    const ac1 = new AbortController()
    let gotClaudeSid = ''
    const t0 = Date.now()
    const clRes = await runExternalWorker({
      harness: 'claude',
      taskId: 't-early-cl',
      mode: 'readonly',
      workDir,
      prompt: 'hi',
      signal: ac1.signal,
      config: { command: slowClaude },
      onSessionId: sid => {
        gotClaudeSid = sid
        ac1.abort()
      },
    })
    expect(gotClaudeSid).toBe('cl-stream-early')
    expect(clRes.externalSessionId).toBe('cl-stream-early')
    expect(Date.now() - t0).toBeLessThan(2000)

    // 2. codex-adapter: 首行 thread_id 立即回调，不等子进程退出
    const slowCodex = writeMockCli(dir, 'slow-codex', `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } }));
        else if (msg.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-stream-early' } } }));
        else if (msg.method === 'turn/start') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } }));
          setTimeout(() => console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-stream-early', turn: { id: 'turn-1', status: 'completed' } } })), 3000);
        }
      });
    `)
    const ac2 = new AbortController()
    let gotCodexSid = ''
    const t1 = Date.now()
    const cxRes = await runExternalWorker({
      harness: 'codex',
      taskId: 't-early-cx',
      mode: 'readonly',
      workDir,
      prompt: 'hi',
      signal: ac2.signal,
      config: { command: slowCodex },
      onSessionId: sid => {
        gotCodexSid = sid
        ac2.abort()
      },
    })
    expect(gotCodexSid).toBe('th-stream-early')
    expect(cxRes.externalSessionId).toBe('th-stream-early')
    expect(Date.now() - t1).toBeLessThan(2000)

    // 3. acp-adapter: session/new 返回后在 session/prompt 完成前立即回调 onSessionId
    const slowAcp = writeMockCli(dir, 'slow-acp', `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
        else if (msg.method === 'session/new') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-early-99' } }));
        else if (msg.method === 'session/prompt') setTimeout(() => console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })), 3000);
      });
    `)
    const ac3 = new AbortController()
    let gotAcpSid = ''
    const t2 = Date.now()
    const acpRes = await runExternalWorker({
      harness: 'opencode',
      taskId: 't-early-acp',
      mode: 'readonly',
      workDir,
      prompt: 'hi',
      signal: ac3.signal,
      config: { command: slowAcp },
      onSessionId: sid => {
        gotAcpSid = sid
        ac3.abort()
      },
    })
    expect(gotAcpSid).toBe('acp-early-99')
    expect(acpRes.externalSessionId).toBe('acp-early-99')
    expect(Date.now() - t2).toBeLessThan(2000)

    // 4. executeExternalTask: 首行到达时即调用 ctx.upsert 持久化 externalSessionId（早于退出/中止）
    const ac4 = new AbortController()
    const task: TaskRecord = {
      id: 'tk-live-persist',
      mode: 'readonly',
      title: 'Live Persist',
      prompt: 'hi',
      workDir,
      editMode: 'readonly',
      harness: 'claude',
      status: 'running',
      createdAt: new Date().toISOString(),
    }
    let stored: TaskRecord = task
    const upsertedSnapshots: Array<{ status: string; externalSessionId?: string }> = []
    const resExec = await executeExternalTask({
      task,
      prompt: 'hi',
      verifyCommands: [],
      signal: ac4.signal,
      stateDir: join(dir, 'state'),
      bus: new RuntimeEventBus(),
      appender: noopAppender,
      getSettings: () => baseSettings({ claude: { command: slowClaude } }),
      getTask: () => stored,
      upsert: rec => {
        stored = rec
        upsertedSnapshots.push({ status: rec.status, externalSessionId: rec.externalSessionId })
        if (rec.status === 'running' && rec.externalSessionId === 'cl-stream-early') ac4.abort()
        return rec
      },
      finishFailed: (initial, error) => ({ ...initial, status: 'failed', error }),
      isClosed: () => false,
      now: () => new Date(),
    })

    expect(upsertedSnapshots.some(s => s.status === 'running' && s.externalSessionId === 'cl-stream-early')).toBe(true)
    expect(resExec.status).toBe('cancelled')
    expect(resExec.externalSessionId).toBe('cl-stream-early')

    // 5. executeExternalTask 优雅关闭 (isClosed=true) 时若捕获到新 sessionId 仍安全尝试持久化且不崩溃
    const fastClaude = writeMockCli(dir, 'fast-claude-close', `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-close-sid' }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cl-close-sid', result: 'ok' }));
    `)
    let closedUpsertSid: string | undefined
    const resClosed = await executeExternalTask({
      task: { ...task, id: 'tk-close-persist' },
      prompt: 'hi',
      verifyCommands: [],
      signal: new AbortController().signal,
      stateDir: join(dir, 'state'),
      bus: new RuntimeEventBus(),
      appender: noopAppender,
      getSettings: () => baseSettings({ claude: { command: fastClaude } }),
      getTask: () => task,
      upsert: rec => {
        if (rec.externalSessionId) closedUpsertSid = rec.externalSessionId
        return rec
      },
      finishFailed: (initial, error) => ({ ...initial, status: 'failed', error }),
      isClosed: () => true,
      now: () => new Date(),
    })
    expect(resClosed.status).toBe('cancelled')
    expect(resClosed.externalSessionId).toBe('cl-close-sid')
    expect(closedUpsertSid).toBe('cl-close-sid')
  })

  it('gitChangedFiles 分叉点感知已提交改动，且无 sessionId 时仍执行 runDiffReview 并诚实暴露阻断', async () => {
    const root = makeTempDir('s5a-fork-diff-')
    const { wtDir, branch } = initGitWorktree(root)

    // 在 worktree 分支提交改动（工作树完全干净：git status --porcelain === ''）
    writeFileSync(join(wtDir, 'committed.ts'), 'export const x = 42\n', 'utf8')
    execFileSync('git', ['add', 'committed.ts'], { cwd: wtDir })
    execFileSync('git', ['commit', '-m', 'add committed file'], { cwd: wtDir })
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: wtDir, encoding: 'utf8' }).trim()).toBe('')

    // 额外放置未跟踪文件与瞬态垃圾，核验并集采集与垃圾过滤
    writeFileSync(join(wtDir, 'untracked.ts'), 'export const u = 1\n', 'utf8')
    mkdirSync(join(wtDir, '__pycache__'), { recursive: true })
    writeFileSync(join(wtDir, '__pycache__', 'junk.pyc'), 'x', 'utf8')
    writeFileSync(join(wtDir, '.DS_Store'), 'x', 'utf8')

    const files = await gitChangedFiles(wtDir)
    expect(files).toContain('committed.ts')
    expect(files).toContain('untracked.ts')
    expect(files.some(f => f.includes('__pycache__') || f.includes('.DS_Store'))).toBe(false)

    // 清理未跟踪文件，保留纯已提交改动验证无 sessionId 的外部 CLI 仍触发 runDiffReview
    rmSync(join(wtDir, 'untracked.ts'))
    rmSync(join(wtDir, '__pycache__'), { recursive: true, force: true })
    rmSync(join(wtDir, '.DS_Store'))
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: wtDir, encoding: 'utf8' }).trim()).toBe('')

    const mockNoSidClaude = writeMockCli(root, 'mock-nosid-claude', `
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'SpawnMarker', input: {} }] } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'committed ok' }));
    `)

    const runDiffReview = vi.fn(async req => ({
      status: 'ok' as const,
      verdict: 'request_changes' as const,
      summary: 'Found security bug',
      findings: [{ severity: 'high' as const, file: 'committed.ts', line: 1, issue: 'missing validation', evidence: 'line 1' }],
      checkedPaths: [...req.changedPaths],
    }))

    const task: TaskRecord = {
      id: 'tk-nosid-review',
      mode: 'coding',
      title: 'Committed Work No SID',
      prompt: 'implement committed.ts',
      workDir: wtDir,
      editMode: 'worktree',
      branch,
      harness: 'claude',
      status: 'running',
      createdAt: new Date().toISOString(),
    }
    let stored: TaskRecord = task
    let spawnCount = 0
    const bus = new RuntimeEventBus()
    bus.subscribe(ev => { if (ev.type === 'task.tool') spawnCount += 1 })
    const failedOutcome = await executeExternalTask({
      task,
      prompt: task.prompt,
      verifyCommands: [],
      signal: new AbortController().signal,
      stateDir: join(root, 'state'),
      bus,
      appender: noopAppender,
      getSettings: () => baseSettings({ claude: { command: mockNoSidClaude } }),
      getTask: () => stored,
      upsert: rec => { stored = rec; return rec },
      finishFailed: (initial, error, _sid, _sf, tokens?: TaskTokenUsage) => {
        stored = { ...initial, status: 'failed', error, ...(tokens ? { tokens } : {}) }
        return stored
      },
      isClosed: () => false,
      now: () => new Date(),
      runDiffReview,
    })

    expect(runDiffReview).toHaveBeenCalledTimes(1)
    expect(runDiffReview.mock.calls[0]?.[0]?.changedPaths).toContain('committed.ts')
    expect(spawnCount).toBe(1) // 无 sessionId 不得盲目 --resume
    expect(failedOutcome.status).toBe('failed') // 不得静默通过
    expect(failedOutcome.error).toContain('missing validation')
    expect(failedOutcome.delivery?.summary).toContain('missing validation')
    expect(failedOutcome.delivery?.changedFiles).toContain('committed.ts')

    // 若无 sessionId 但 Diff 复核通过，应正常 completed
    const approveReview = vi.fn(async req => ({
      status: 'ok' as const,
      verdict: 'approve' as const,
      summary: 'LGTM',
      findings: [],
      checkedPaths: [...req.changedPaths],
    }))
    let storedOk: TaskRecord = { ...task, id: 'tk-nosid-ok' }
    const okOutcome = await executeExternalTask({
      task: storedOk,
      prompt: task.prompt,
      verifyCommands: [],
      signal: new AbortController().signal,
      stateDir: join(root, 'state'),
      bus: new RuntimeEventBus(),
      appender: noopAppender,
      getSettings: () => baseSettings({ claude: { command: mockNoSidClaude } }),
      getTask: () => storedOk,
      upsert: rec => { storedOk = rec; return rec },
      finishFailed: (initial, error) => ({ ...initial, status: 'failed', error }),
      isClosed: () => false,
      now: () => new Date(),
      runDiffReview: approveReview,
    })
    expect(approveReview).toHaveBeenCalledTimes(1)
    expect(okOutcome.status).toBe('completed')
    expect(okOutcome.delivery?.changedFiles).toContain('committed.ts')
  })
})
