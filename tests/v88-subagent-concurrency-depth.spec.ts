import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema, WorkspaceDefSchema } from '../src/policy.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import {
  buildWorkerSubagentTool,
  checkBootCrashLoopGuard,
  KV_HOST_BOOT_STATE,
  KV_OWED_BRIEFINGS,
  KV_OWED_THREAD_BRIEFINGS,
  markCleanHostShutdown,
} from '../src/runtime/subagent-delegation.ts'
import type { TaskRecord } from '../src/runtime/worker-types.ts'
import { WorkspaceSlotCoordinator } from '../src/runtime/workspace-semaphore.ts'
import { attachHostEventWiring } from '../src/runtime/workitem-wiring.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { WorkItemManager } from '../src/runtime/work-items.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createSpineAppender, createSpineFlusher, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'index.ts'), 'export const v = 1\n')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

function writeLatchMockCli(dir: string, latchFile: string): string {
  const p = join(dir, 'mock-cli.mjs')
  writeFileSync(p, `#!/usr/bin/env node
import { existsSync } from 'node:fs'
const args = process.argv.slice(2)
const prompt = args[args.indexOf('--') + 1] || ''
if (prompt.includes('HOLD_LATCH')) {
  while (!existsSync(${JSON.stringify(latchFile)})) await new Promise(r => setTimeout(r, 25))
}
console.log(JSON.stringify({ type: 'result', result: 'ok:' + prompt.slice(0, 20) }))
`, { mode: 0o755 })
  chmodSync(p, 0o755)
  return p
}

async function startMockOai(handler: (body: { messages?: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }> }, reqIdx: number, res: ServerResponse) => void): Promise<string> {
  let reqIdx = 0
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      handler(parsed, reqIdx++, res)
    })
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  cleanups.push(() => { srv.closeAllConnections?.(); return new Promise<void>(r => srv.close(() => r())) })
  return `http://127.0.0.1:${port}/v1`
}

function sendOaiText(res: ServerResponse, text: string, usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock-m', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock-m', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock-m', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function sendOaiToolCall(res: ServerResponse, callId: string, name: string, argsObj: Record<string, unknown>, usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock-m', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: '' } }] }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock-m', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(argsObj) } }] }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock-m', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!() } catch { /* ignore */ } }
  while (temps.length) { try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ } }
})

describe('v88 子代理并发上限、递归深度、防死锁与短命崩溃护栏', () => {
  it('1. SettingsSchema 与 WorkspaceDefSchema 正确校验并发上限与递归深度边界', () => {
    expect(SettingsSchema.parse({}).maxConcurrentSubagents).toBeUndefined()
    expect(SettingsSchema.parse({}).maxSubagentDepth).toBeUndefined()
    expect(SettingsSchema.parse({ maxConcurrentSubagents: 1, maxSubagentDepth: 0 })).toMatchObject({ maxConcurrentSubagents: 1, maxSubagentDepth: 0 })
    expect(SettingsSchema.parse({ maxConcurrentSubagents: 16, maxSubagentDepth: 3 })).toMatchObject({ maxConcurrentSubagents: 16, maxSubagentDepth: 3 })
    expect(SettingsSchema.parse({ maxConcurrentSubagents: null, maxSubagentDepth: '' })).toMatchObject({ maxConcurrentSubagents: undefined, maxSubagentDepth: undefined })
    expect(() => SettingsSchema.parse({ maxConcurrentSubagents: 0 })).toThrow()
    expect(() => SettingsSchema.parse({ maxConcurrentSubagents: 17 })).toThrow()
    expect(() => SettingsSchema.parse({ maxSubagentDepth: -1 })).toThrow()
    expect(() => SettingsSchema.parse({ maxSubagentDepth: 4 })).toThrow()
    expect(WorkspaceDefSchema.parse({ id: 'ws', repository: '/tmp/ws', maxConcurrentCoding: 16 }).maxConcurrentCoding).toBe(16)
    expect(() => WorkspaceDefSchema.parse({ id: 'ws', repository: '/tmp/ws', maxConcurrentCoding: 17 })).toThrow()
  })

  it('2. 全局 maxConcurrentSubagents 控制 worktree 并发，且 in-place 物理强制单仓互斥', async () => {
    const dir = makeTmp('v88-conc-')
    const repoA = join(dir, 'repoA'), repoB = join(dir, 'repoB'), repoIn = join(dir, 'repoIn')
    initRepo(repoA); initRepo(repoB); initRepo(repoIn)
    const latch = join(dir, 'latch')
    const mockCli = writeLatchMockCli(dir, latch)
    const app = await createBackendApp({
      stateDir: join(dir, 'state'), includeBuiltinDeposits: false,
      initialSettings: {
        maxConcurrentSubagents: 3,
        workspaces: [
          { id: 'ws-a', repository: repoA, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' },
          { id: 'ws-b', repository: repoB, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' },
          { id: 'ws-in', repository: repoIn, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place' },
        ],
        harnesses: { defaults: { coding: 'claude', readonly: 'claude' }, overrides: { claude: { command: mockCli } } },
      },
    })
    try {
      const t1 = await app.host.tasks.start({ mode: 'coding', title: 'C1', prompt: 'HOLD_LATCH', workspaceId: 'ws-a' })
      const t2 = await app.host.tasks.start({ mode: 'coding', title: 'C2', prompt: 'HOLD_LATCH', workspaceId: 'ws-a' })
      const t3 = await app.host.tasks.start({ mode: 'coding', title: 'C3', prompt: 'HOLD_LATCH', workspaceId: 'ws-b' })
      const t4 = await app.host.tasks.start({ mode: 'coding', title: 'C4', prompt: 'RUN_4', workspaceId: 'ws-b' })
      expect([t1.status, t2.status, t3.status, t4.status]).toEqual(['running', 'running', 'running', 'queued'])
      writeFileSync(latch, 'go')
      const done = await Promise.all([t1, t2, t3, t4].map(t => app.host.tasks.waitFor(t.id)))
      expect(done.every(d => d?.status === 'completed')).toBe(true)

      const latch2 = join(dir, 'latch2')
      const cliDir2 = join(dir, 'c2')
      mkdirSync(cliDir2, { recursive: true })
      const mockCli2 = writeLatchMockCli(cliDir2, latch2)
      app.host.updateSettings({ maxConcurrentSubagents: 4, harnesses: { defaults: { coding: 'claude', readonly: 'claude' }, overrides: { claude: { command: mockCli2 } } } })
      const i1 = await app.host.tasks.start({ mode: 'coding', title: 'I1', prompt: 'HOLD_LATCH', workspaceId: 'ws-in' })
      const i2 = await app.host.tasks.start({ mode: 'coding', title: 'I2', prompt: 'RUN_I2', workspaceId: 'ws-in' })
      expect([i1.status, i2.status]).toEqual(['running', 'queued'])
      writeFileSync(latch2, 'go')
      expect((await Promise.all([app.host.tasks.waitFor(i1.id), app.host.tasks.waitFor(i2.id)])).every(d => d?.status === 'completed')).toBe(true)
    } finally {
      writeFileSync(latch, 'go')
      await app.close()
    }
  }, 25_000)

  it('3. readonly 独立快道不被 coding 阻塞且超额时受控排队并排空', async () => {
    const dir = makeTmp('v88-ro-')
    const repo = join(dir, 'repo')
    initRepo(repo)
    const latch = join(dir, 'latch')
    const mockCli = writeLatchMockCli(dir, latch)
    const app = await createBackendApp({
      stateDir: join(dir, 'state'), includeBuiltinDeposits: false,
      initialSettings: {
        maxConcurrentSubagents: 1,
        workspaces: [{ id: 'ws', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { defaults: { coding: 'claude', readonly: 'claude' }, overrides: { claude: { command: mockCli } } },
      },
    })
    try {
      const c1 = await app.host.tasks.start({ mode: 'coding', title: 'C1', prompt: 'HOLD_LATCH', workspaceId: 'ws' })
      expect(c1.status).toBe('running')
      const ros = await Promise.all([1, 2, 3, 4, 5].map(n => app.host.tasks.start({ mode: 'readonly', title: `R${n}`, prompt: 'HOLD_LATCH', workspaceId: 'ws' })))
      expect(ros.slice(0, 4).every(r => r.status === 'running')).toBe(true)
      expect(ros[4]!.status).toBe('queued')
      writeFileSync(latch, 'go')
      const all = await Promise.all([c1, ...ros].map(t => app.host.tasks.waitFor(t.id)))
      expect(all.every(d => d?.status === 'completed')).toBe(true)
    } finally {
      writeFileSync(latch, 'go')
      await app.close()
    }
  }, 25_000)

  it('4. 深度硬门拦截 depth=0，且 spawn_subagent 仅在 depth < maxSubagentDepth 时注入', async () => {
    const dir = makeTmp('v88-depth-')
    const repo = join(dir, 'repo')
    initRepo(repo)
    const observedTools: Array<{ prompt: string; tools: string[] }> = []
    const baseUrl = await startMockOai((body, _i, res) => {
      const toolNames = (body.tools ?? []).map(t => t.function?.name ?? '').filter(Boolean)
      const userMsgs = (body.messages ?? []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
      const prompt = userMsgs.join('\n')
      observedTools.push({ prompt, tools: toolNames })
      const hasToolResp = (body.messages ?? []).some(m => m.role === 'tool')
      if (prompt.includes('PARENT_SPAWN') && !hasToolResp) {
        sendOaiToolCall(res, 'call-child-1', 'spawn_subagent', { title: 'Child', prompt: 'CHILD_LEAF', mode: 'readonly' })
        return
      }
      sendOaiText(res, prompt.includes('CHILD_LEAF') ? 'leaf-done' : 'done')
    })

    const host = await SecretaryHost.create({
      stateDir: join(dir, 'state'),
      initialSettings: {
        maxConcurrentSubagents: 1,
        maxSubagentDepth: 0,
        workspaces: [{ id: 'ws', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        models: { fastWorker: { provider: 'mock', model: 'mock-m' }, codingWorker: { provider: 'mock', model: 'mock-m' }, secretary: { provider: 'mock', model: 'mock-m' } },
      },
    })
    try {
      host.providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl, apiKey: 'sk-test', models: [{ id: 'mock-m', name: 'Mock' }] })
      const tools = buildSecretaryTools({
        memoryDir: host.memoryDir, tasks: host.tasks, rulings: host.rulings, workItems: host.workItems, memory: host.memory,
        ftsIndex: host.ftsIndex, transcriptFts: host.transcriptFts, epochInjector: host.epochInjector, appender: host.appender,
        now: () => new Date(), getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: e => host.appendFeed(e),
      })
      const runRo = tools.find(t => t.name === 'run_readonly')!
      const runTask = tools.find(t => t.name === 'run_task')!
      await expect(runRo.execute('c1', { title: 'ro', prompt: 'x', workspace: 'ws' }, undefined, undefined, {} as never)).rejects.toThrow(/严禁重复重试/)
      await expect(runTask.execute('c2', { title: 'tk', prompt: 'x', workspace: 'ws' }, undefined, undefined, {} as never)).rejects.toThrow(/严禁重复重试/)

      host.updateSettings({ maxSubagentDepth: 1 })
      const d1 = await host.tasks.start({ mode: 'readonly', title: 'D1', prompt: 'NO_SPAWN', workspaceId: 'ws', depth: 1, delegated: true })
      expect((await host.tasks.waitFor(d1.id))?.status).toBe('completed')
      expect(observedTools.at(-1)?.tools).not.toContain('spawn_subagent')

      host.updateSettings({ maxSubagentDepth: 2 })
      const p = await host.tasks.start({ mode: 'readonly', title: 'P2', prompt: 'PARENT_SPAWN', workspaceId: 'ws', depth: 1, delegated: true })
      expect((await host.tasks.waitFor(p.id))?.status).toBe('completed')
      const parentReq = observedTools.find(r => r.prompt.includes('PARENT_SPAWN'))
      const childReq = observedTools.find(r => r.prompt.includes('CHILD_LEAF'))
      expect(parentReq?.tools).toContain('spawn_subagent')
      expect(childReq?.tools).not.toContain('spawn_subagent')
    } finally {
      await host.close()
    }
  }, 25_000)

  it('5. 极限防死锁（maxConcurrent=1, depth=2）：双编码父任务嵌套派发全部完成，子任务零孤儿 WorkItem/Feed 且裁决溯源根任务', async () => {
    const dir = makeTmp('v88-deadlock-')
    const repo = join(dir, 'repo')
    initRepo(repo)
    const baseUrl = await startMockOai((body, _i, res) => {
      const prompt = (body.messages ?? []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
      const hasToolResp = (body.messages ?? []).some(m => m.role === 'tool')
      if (prompt.includes('NEST_CODING') && !hasToolResp) {
        sendOaiToolCall(res, 'call-sub', 'spawn_subagent', { title: 'SubCode', prompt: 'CHILD_CODE_OK', mode: 'coding' })
        return
      }
      sendOaiText(res, 'all-ok')
    })

    const host = await SecretaryHost.create({
      stateDir: join(dir, 'state'),
      initialSettings: {
        maxConcurrentSubagents: 1,
        maxSubagentDepth: 2,
        workspaces: [{ id: 'ws', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        models: { fastWorker: { provider: 'mock', model: 'mock-m' }, codingWorker: { provider: 'mock', model: 'mock-m' } },
      },
    })
    try {
      host.providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl, apiKey: 'sk-test', models: [{ id: 'mock-m', name: 'Mock' }] })
      const p1 = await host.tasks.start({ mode: 'coding', title: 'Parent1', prompt: 'NEST_CODING_1', workspaceId: 'ws', depth: 1, delegated: true })
      const p2 = await host.tasks.start({ mode: 'coding', title: 'Parent2', prompt: 'NEST_CODING_2', workspaceId: 'ws', depth: 1, delegated: true })
      const [d1, d2] = await Promise.all([host.tasks.waitFor(p1.id), host.tasks.waitFor(p2.id)])
      expect(d1?.status).toBe('completed')
      expect(d2?.status).toBe('completed')

      const allTasks = host.tasks.list()
      const children = allTasks.filter(t => t.parentTaskId === p1.id || t.parentTaskId === p2.id)
      expect(children).toHaveLength(2)
      expect(children.every(c => c.status === 'completed' && c.depth === 2)).toBe(true)

      const wis = host.workItems.list()
      for (const c of children) {
        expect(host.workItems.findByTask(c.id)).toBeUndefined()
        expect(host.getFeed(100).some(e => e.taskId === c.id && e.kind === 'delivery')).toBe(false)
      }
      expect(wis.some(w => w.taskIds.includes(p1.id))).toBe(true)

      // 验证子任务触发的 ruling.queued 会溯源到根 WorkItem
      const wi1 = host.workItems.findByTask(p1.id)!
      const ruling = host.rulings.enqueueQuestion({ question: 'allow?', taskId: children[0]!.id, options: [{ id: 'allow', label: '允许', consequence: '' }] })
      expect(host.workItems.get(wi1.id)?.rulingIds).toContain(ruling.id)
    } finally {
      await host.close()
    }
  }, 30_000)

  it('6. 权限单调不放大、扇出上限 8、共享 Token 预算与挂起取消竞态安全', async () => {
    const settings = SettingsSchema.parse({ maxSubagentDepth: 2, maxConcurrentSubagents: 1 })
    const makeParent = (overrides: Partial<TaskRecord>): TaskRecord => ({
      id: 'tk-p', mode: 'readonly', title: 'P', prompt: 'p', workspaceId: 'ws-a', workDir: '/tmp/wt-p',
      editMode: 'readonly', status: 'running', depth: 1, createdAt: new Date().toISOString(), ...overrides,
    })
    const runTool = async (parent: TaskRecord, args: Record<string, unknown>, opts: { maxTokens?: number; parentBill?: number; childTokens?: number; fanoutCount?: number } = {}) => {
      const budgetState = { fanoutCount: opts.fanoutCount ?? 0, billable: 0 }
      let started = 0
      const tool = buildWorkerSubagentTool({
        parent, maxTokens: opts.maxTokens ?? 50_000, budgetState, parentSignal: new AbortController().signal,
        getSettings: () => settings, syncParentUsage: () => {}, getParentBillable: () => opts.parentBill ?? 0,
        getWatchdog: () => undefined, suspendParentSlot: () => () => Promise.resolve(),
        startChild: async inp => { started += 1; return { ...makeParent({ id: `tk-c-${started}`, parentTaskId: parent.id, depth: inp.depth, mode: inp.mode }) } },
        waitForChild: async id => ({ ...makeParent({ id, status: 'completed', tokens: { input: opts.childTokens ?? 100, output: 0, total: opts.childTokens ?? 100 } }) }),
        cancelChild: () => true,
      })
      const res = await tool.execute('tc', args as never, undefined, undefined, {} as never)
      return { parsed: JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>, budgetState, started }
    }

    expect((await runTool(makeParent({ mode: 'readonly' }), { title: 'x', prompt: 'y', mode: 'coding' })).parsed.ok).toBe(false)
    expect((await runTool(makeParent({ mode: 'coding', editMode: 'in-place' }), { title: 'x', prompt: 'y', mode: 'coding' })).parsed.ok).toBe(false)
    expect((await runTool(makeParent({ mode: 'coding', editMode: 'worktree' }), { title: 'x', prompt: 'y', mode: 'coding', workspace: 'ws-b' })).parsed.ok).toBe(false)
    expect((await runTool(makeParent({ mode: 'coding', editMode: 'worktree' }), { title: 'x', prompt: 'y' }, { fanoutCount: 8 })).parsed.ok).toBe(false)
    expect((await runTool(makeParent({ mode: 'coding', editMode: 'worktree' }), { title: 'x', prompt: 'y' }, { maxTokens: 5_000, parentBill: 3_500 })).parsed.ok).toBe(false)

    // 验证挂起让槽 + cancelQueued + abort 立即解除等待
    const coord = new WorkspaceSlotCoordinator()
    const limit = () => 1
    expect(coord.tryAcquireOrEnqueue('p', [{ key: '__global_coding__', getLimit: limit }, { key: 'repo:a', getLimit: limit, exclusive: true }], { start: () => {}, cancel: () => {} })).toBe(true)
    const resume = coord.suspend('p', { retainExclusive: true })
    expect(coord.runningCount('__global_coding__')).toBe(0)
    expect(coord.runningCount('repo:a')).toBe(1)
    let childStarted = false
    expect(coord.tryAcquireOrEnqueue('c', [{ key: '__global_coding__', getLimit: limit }], { priority: 1, depth: 2, start: () => { childStarted = true }, cancel: () => {} })).toBe(true)
    expect(childStarted).toBe(false)
    const ctrl = new AbortController()
    const resumePromise = resume(ctrl.signal)
    expect(coord.isQueued('p')).toBe(true)
    ctrl.abort()
    await resumePromise
    expect(coord.isQueued('p')).toBe(false)
    coord.releaseAll('c')
    coord.releaseAll('p')
    expect(coord.runningCount('repo:a')).toBe(0)

    // 验证子代理消耗累加后父任务 turn_end 熔断且不污染父 TaskRecord.tokens
    const dir = makeTmp('v88-budget-')
    const repo = join(dir, 'repo')
    initRepo(repo)
    const baseUrl = await startMockOai((body, _i, res) => {
      const prompt = (body.messages ?? []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
      const hasToolResp = (body.messages ?? []).some(m => m.role === 'tool')
      if (prompt.includes('BUDGET_PARENT') && !hasToolResp) {
        sendOaiToolCall(res, 'call-big', 'spawn_subagent', { title: 'BigChild', prompt: 'CHILD_BIG', mode: 'readonly' }, { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 })
        return
      }
      if (prompt.includes('CHILD_BIG')) {
        sendOaiText(res, 'big', { prompt_tokens: 2800, completion_tokens: 500, total_tokens: 3300 })
        return
      }
      sendOaiText(res, 'should-stop', { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 })
    })
    const host = await SecretaryHost.create({
      stateDir: join(dir, 'state'),
      initialSettings: {
        maxConcurrentSubagents: 1, maxSubagentDepth: 2,
        workspaces: [{ id: 'ws', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        models: { fastWorker: { provider: 'mock', model: 'mock-m' }, codingWorker: { provider: 'mock', model: 'mock-m' } },
      },
    })
    try {
      host.providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl, apiKey: 'sk-test', models: [{ id: 'mock-m', name: 'Mock' }] })
      const p = await host.tasks.start({ mode: 'readonly', title: 'BP', prompt: 'BUDGET_PARENT', workspaceId: 'ws', maxTokens: 3000, depth: 1, delegated: true })
      const done = await host.tasks.waitFor(p.id)
      expect(done?.status).toBe('failed')
      expect(done?.error).toContain('含子代理')
      expect((done?.tokens?.billable ?? 0)).toBeLessThan(1000)
    } finally {
      await host.close()
    }
  }, 25_000)

  it('7. 短命崩溃防死循环护栏：正常 close 与单次崩溃保留队列，连续第 2 次 <30s 崩溃自动熔断清空', async () => {
    const dir = makeTmp('v88-crash-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const appender = createSpineAppender(store, createSpineFlusher(store.db, {
      latest: async () => undefined, repairTorn: async () => 0, append: async () => {}, commit: async () => undefined,
    }))
    try {
      store.setRaw(KV_OWED_BRIEFINGS, ['tk-1'])
      store.setRaw(KV_OWED_THREAD_BRIEFINGS, [{ threadId: 'th-1' }])
      // 首次启动 + 正常关闭 + 重启：保留队列
      expect(checkBootCrashLoopGuard({ store, appender, nowMs: 1_000 }).guarded).toBe(false)
      markCleanHostShutdown(store, 2_000)
      expect(checkBootCrashLoopGuard({ store, appender, nowMs: 3_000 }).guarded).toBe(false)
      expect(store.getRaw<string[]>(KV_OWED_BRIEFINGS)).toEqual(['tk-1'])
      // 第 1 次 <30s 未 close() 崩溃重启：仍保留队列
      expect(checkBootCrashLoopGuard({ store, appender, nowMs: 6_000 })).toMatchObject({ guarded: false, consecutiveShortCrashes: 1 })
      expect(store.getRaw<string[]>(KV_OWED_BRIEFINGS)).toEqual(['tk-1'])
      // 第 2 次 <30s 未 close() 崩溃重启：熔断清空并写 M0 事件
      const guarded = checkBootCrashLoopGuard({ store, appender, nowMs: 9_000 })
      expect(guarded).toMatchObject({ guarded: true, consecutiveShortCrashes: 2, clearedBriefings: 1, clearedThreadBriefings: 1 })
      expect(store.getRaw<string[]>(KV_OWED_BRIEFINGS)).toEqual([])
      expect(store.getRaw<unknown[]>(KV_OWED_THREAD_BRIEFINGS)).toEqual([])
      expect(store.getRaw(KV_HOST_BOOT_STATE)).toMatchObject({ cleanShutdown: false, consecutiveShortCrashes: 0 })
      const rows = store.db.prepare('SELECT value FROM event_spine').all() as Array<{ value: string }>
      expect(rows.some(r => JSON.parse(r.value).type === 'host.crash_loop_guarded')).toBe(true)
    } finally {
      store.close()
    }

    // 端到端 SecretaryHost.create 写入 Feed 提示
    const stateDir = join(dir, 'host-state')
    const h1 = await SecretaryHost.create({ stateDir })
    await h1.close()
    const rawStore = new StateStore(join(stateDir, 'state.sqlite'))
    rawStore.setRaw(KV_OWED_BRIEFINGS, ['tk-poison'])
    rawStore.setRaw(KV_HOST_BOOT_STATE, { bootedAtMs: Date.now() - 1_000, cleanShutdown: false, consecutiveShortCrashes: 1 })
    rawStore.close()
    const h2 = await SecretaryHost.create({ stateDir })
    try {
      expect(h2.store.getRaw<string[]>(KV_OWED_BRIEFINGS)).toEqual([])
      expect(h2.getFeed(20).some(e => e.role === 'system' && e.text.includes('短时异常重启'))).toBe(true)
    } finally {
      await h2.close()
    }

    // 顺便确认 workitem-wiring 忽略子任务但支持无损挂接
    const bus = new RuntimeEventBus()
    const wiStore = new StateStore(':memory:')
    const wiMgr = new WorkItemManager(wiStore, bus, () => new Date())
    const unsub = attachHostEventWiring({
      bus, tasks: { list: () => [] }, rulings: { list: () => [] }, workItems: wiMgr,
      briefing: { trackTask: () => { throw new Error('should not track child') }, trackRuling: () => {}, onRulingDecided: () => {}, onTaskFinished: () => { throw new Error('should not brief child') } } as never,
      appendFeed: () => { throw new Error('should not append child feed') },
    })
    bus.emit('task.started', { id: 'tk-sub', parentTaskId: 'tk-root', mode: 'coding', editMode: 'in-place', title: 'sub', prompt: 'p', workDir: dir, status: 'running', createdAt: new Date().toISOString() })
    bus.emit('task.completed', { id: 'tk-sub', parentTaskId: 'tk-root', mode: 'coding', editMode: 'in-place', title: 'sub', prompt: 'p', workDir: dir, status: 'completed', createdAt: new Date().toISOString() })
    unsub()
    wiStore.close()
  })
})
