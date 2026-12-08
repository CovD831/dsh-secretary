import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { packageRoot } from '../src/infra/paths.ts'
import { loadDepositPackage } from '../src/judgement/deposit.ts'
import { buildDepositExtension } from '../src/modules/deposit-runtime.ts'
import type { ModuleInvocationMetric } from '../src/modules/types.ts'
import { buildTaskBriefingPrompt, detectHallucinatedDispatch, promptSessionStreaming, SECRETARY_SYSTEM } from '../src/runtime/briefing-prompts.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { inferModelReasoning } from '../src/runtime/providers.ts'
import type { RulingRecord } from '../src/runtime/rulings.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { TaskBriefingScheduler } from '../src/runtime/task-briefing.ts'
import { buildCodingEnvPrompt, createWorkerGuardExtension, DEFAULT_READONLY_WRAPUP_TURN } from '../src/runtime/worker-guard.ts'
import { computeBillableTaskTokens, type TaskRecord } from '../src/runtime/workers.ts'

describe('Pilot dogfood waist fixes (v3)', () => {
  it('computeBillableTaskTokens 排除 cacheRead 重复累加并在无分项时回退 total', () => {
    expect(computeBillableTaskTokens({ input: 12_000, output: 1_500, cacheWrite: 500, total: 194_000 })).toBe(14_000)
    expect(computeBillableTaskTokens({ input: 0, output: 0, cacheWrite: 0, total: 950 })).toBe(950)
  })

  it('run_task 工具不向秘书暴露 editMode 且提示词强制透传只读侦察结论', async () => {
    const startSpy = vi.fn(async input => ({
      id: 'tk-1', mode: 'coding', title: input.title, prompt: input.prompt,
      workDir: '/tmp/wt', editMode: 'worktree', branch: 'sec/tk-1', status: 'running', createdAt: new Date().toISOString(),
    }))
    const tools = buildSecretaryTools({
      memoryDir: '/tmp/m',
      tasks: { start: startSpy, get: () => undefined, list: () => [] } as never,
      rulings: {} as never, memory: {} as never, ftsIndex: {} as never, transcriptFts: {} as never,
      epochInjector: {} as never, appender: {} as never, now: () => new Date(),
      getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
    })
    const runTask = tools.find(t => t.name === 'run_task')!
    expect(runTask).toBeTruthy()
    const props = (runTask.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect('editMode' in props).toBe(false)
    expect(runTask.description).toContain('run_readonly')
    expect(SECRETARY_SYSTEM).toContain('run_readonly')

    await runTask.execute('call-1', { title: '修 Bug', prompt: '改 a.ts', workspace: 'ws-a', editMode: 'in-place' } as never, undefined as never, undefined as never, undefined as never)
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect((startSpy.mock.calls[0]![0] as Record<string, unknown>)['editMode']).toBeUndefined()
  })

  it('TaskBriefingScheduler.resetSessionEpoch 彻底隔离旧会话简报与裁决追问且不 requeue 被抢占旧任务', async () => {
    const briefed: string[] = []
    const followed: string[] = []
    let releaseInFlight!: () => void
    let firstBriefingStarted!: () => void
    const inFlightGate = new Promise<void>(r => { releaseInFlight = r })
    const startedGate = new Promise<void>(r => { firstBriefingStarted = r })

    const makeTask = (id: string): TaskRecord => ({
      id, mode: 'coding', title: id, prompt: id, workDir: '/tmp', editMode: 'worktree', status: 'failed', createdAt: new Date().toISOString(),
    })
    const makeRuling = (id: string): RulingRecord => ({
      id, kind: 'secretary_ask', status: 'resolved', question: id, decision: 'approve', createdAt: new Date().toISOString(),
    })

    const sched = new TaskBriefingScheduler({
      getTask: () => undefined,
      isBossChatBusy: () => false,
      debounceMs: 5,
      runBriefing: async recs => {
        if (recs.some(r => r.id === 'tk-inflight')) {
          firstBriefingStarted()
          await inFlightGate
          return 'preempted'
        }
        briefed.push(...recs.map(r => r.id))
        return 'done'
      },
      runRulingFollowup: async r => { followed.push(r.id); return 'done' },
    })

    sched.trackTask('tk-inflight')
    sched.trackTask('tk-old-late')
    sched.trackRuling('rl-old')
    sched.onTaskFinished(makeTask('tk-inflight'))
    await startedGate

    // 重置会话纪元并释放被抢占的旧简报，旧任务不应 requeue，晚到的旧任务和旧裁决也不应串入新会话
    sched.resetSessionEpoch()
    releaseInFlight()
    sched.onTaskFinished(makeTask('tk-old-late'))
    sched.onRulingDecided(makeRuling('rl-old'))

    // 新纪元的任务和裁决必须正常触发
    sched.trackTask('tk-new')
    sched.trackRuling('rl-new')
    sched.onTaskFinished(makeTask('tk-new'))
    sched.onRulingDecided(makeRuling('rl-new'))

    await new Promise(r => setTimeout(r, 80))
    sched.dispose()
    expect(briefed).toEqual(['tk-new'])
    expect(followed).toEqual(['rl-new'])
  })

  it('promptSessionStreaming 在上游 stopReason=error 且空正文时抛出 502 错误而非静默返回空串', async () => {
    const bus = new RuntimeEventBus()
    const makeFakeSession = (events: unknown[]) => {
      let listener: ((ev: unknown) => void) | undefined
      return {
        subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
        prompt: async () => { for (const ev of events) listener?.(ev) },
      } as never
    }

    const errSession = makeFakeSession([
      { type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Connection error: ECONNRESET' } },
    ])
    await expect(promptSessionStreaming(errSession, 'hi', bus, 'att-1', 'boss', () => false))
      .rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining('ECONNRESET') })

    const recoveredSession = makeFakeSession([
      { type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'transient ECONNRESET' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '恢复成功' } },
      { type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } },
    ])
    await expect(promptSessionStreaming(recoveredSession, 'hi', bus, 'att-2', 'boss', () => false))
      .resolves.toBe('恢复成功')
  })

  it('packageRoot 正确解析当前 dsh-secretary 仓库根目录', () => {
    const root = packageRoot()
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: string }
    expect(pkg.name).toBe('dsh-secretary')
  })

  it('inferModelReasoning 为常见推理模型启用 reasoning.effort 控制并尊重显式覆盖，简报允许只读接力编码', () => {
    expect(inferModelReasoning('glm-5.3-flash')).toBe(true)
    expect(inferModelReasoning('deepseek-v4.1-flash')).toBe(true)
    expect(inferModelReasoning('gpt-image-2.0-X')).toBe(false)
    expect(inferModelReasoning('glm-5.3-flash', false)).toBe(false)
    expect(inferModelReasoning('custom-plain-model', true)).toBe(true)
    const prompt = buildTaskBriefingPrompt([{
      id: 'tk-ro', mode: 'readonly', title: '定位', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'completed', createdAt: new Date().toISOString(),
    }])
    expect(prompt).toContain('可直接调 run_task 接力')
  })

  it('detectHallucinatedDispatch 与 promptSessionStreaming 拦截零工具调用的口头假派发并单次自动纠偏', async () => {
    expect(detectHallucinatedDispatch('已派发编码任务到 ws-2ed（taskId 见上）', new Set())).toBe(true)
    expect(detectHallucinatedDispatch('收到拍板「同意」。立刻派编码探针实测拦截。', new Set())).toBe(true)
    expect(detectHallucinatedDispatch('已向老板发出决策卡，待您选定方案后即派编码任务实施。', new Set())).toBe(true)
    expect(detectHallucinatedDispatch('已派发编码任务到 ws-2ed', new Set(['run_task']))).toBe(false)
    expect(detectHallucinatedDispatch('任务已在后台启动运行中', new Set(['task_status']))).toBe(false)
    expect(detectHallucinatedDispatch('CLI 参数解析修复完成，214/214 通过', new Set())).toBe(false)
    expect(detectHallucinatedDispatch('尚未派发编码任务，请先确认范围', new Set())).toBe(false)

    const bus = new RuntimeEventBus()
    const retryEvents: unknown[] = []
    bus.subscribe(ev => { if (ev.type === 'chat.retry') retryEvents.push(ev.data) })

    const prompts: string[] = []
    let listener: ((ev: unknown) => void) | undefined
    const fakeSession = {
      subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
      prompt: async (text: string) => {
        prompts.push(text)
        if (prompts.length === 1) {
          listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已派发编码任务到 ws-2ed，Worker 将开始修复。' } })
          listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '已派发编码任务到 ws-2ed' }] } })
        } else {
          listener?.({ type: 'tool_execution_start', toolName: 'run_task', toolCallId: 'c1' })
          listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已真实派发编码任务 tk-real-1。' } })
          listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'toolCall', name: 'run_task' }] } })
        }
      },
    } as never

    const finalReply = await promptSessionStreaming(fakeSession, '请派编码任务修复 maxTaskTokens', bus, 'att-h1', 'boss', () => false)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('实际工具调用次数为 0')
    expect(retryEvents).toHaveLength(1)
    expect(finalReply).toBe('已真实派发编码任务 tk-real-1。')

    // 若首轮真实调用了 run_task，绝不重复追问
    const cleanPrompts: string[] = []
    let cleanListener: ((ev: unknown) => void) | undefined
    const cleanSession = {
      subscribe: (fn: (ev: unknown) => void) => { cleanListener = fn; return () => { cleanListener = undefined } },
      prompt: async (text: string) => {
        cleanPrompts.push(text)
        cleanListener?.({ type: 'tool_execution_start', toolName: 'run_task', toolCallId: 'c2' })
        cleanListener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已派发编码任务 tk-ok-2。' } })
        cleanListener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } })
      },
    } as never
    const okReply = await promptSessionStreaming(cleanSession, '请派编码任务', bus, 'att-h2', 'boss', () => false)
    expect(cleanPrompts).toHaveLength(1)
    expect(okReply).toBe('已派发编码任务 tk-ok-2。')
  })

  it('createWorkerGuardExtension 在编码任务连续探索达阈值且零修改时注入转向提醒，已修改或只读模式不误触', () => {
    const bus = new RuntimeEventBus()
    const mount = (mode: 'coding' | 'readonly') => {
      const handlers = new Map<string, (ev: unknown) => unknown>()
      const ext = createWorkerGuardExtension({
        task: { id: 'tk-n', mode, title: 't', prompt: 'p', workDir: '/tmp', editMode: mode === 'coding' ? 'worktree' : 'readonly', status: 'running', createdAt: new Date().toISOString() },
        approvalMode: 'smart-auto', verifyCommands: [], signal: new AbortController().signal,
        bus, rulings: {} as never, setStatus: () => undefined, patches: [], verifyResults: [],
        readNudgeTurns: [3, 5],
      })
      const fn = typeof ext === 'function' ? ext : ext.factory
      fn({ on: (name: string, cb: (ev: unknown) => unknown) => { handlers.set(name, cb) } } as never)
      return handlers
    }

    const hNoEdit = mount('coding')
    const turnEnd = hNoEdit.get('turn_end')!
    expect(turnEnd({})).toBeUndefined()
    expect(turnEnd({})).toBeUndefined()
    const nudge3 = turnEnd({}) as { entries?: Array<{ customType: string; content: string }> }
    expect(nudge3?.entries?.[0]?.customType).toBe('coding_edit_nudge')
    expect(nudge3?.entries?.[0]?.content).toContain('3 轮')
    expect(turnEnd({})).toBeUndefined()
    const nudge5 = turnEnd({}) as { entries?: Array<{ customType: string; content: string }> }
    expect(nudge5?.entries?.[0]?.content).toContain('5 轮')

    const hEdited = mount('coding')
    hEdited.get('turn_end')!({})
    hEdited.get('tool_result')!({ toolName: 'edit', isError: false, input: { path: 'src/a.ts' }, details: {} })
    expect(hEdited.get('turn_end')!({})).toBeUndefined()
    expect(hEdited.get('turn_end')!({})).toBeUndefined()

    const hReadonly = mount('readonly')
    const roDefaultTurnEnd = hReadonly.get('turn_end')
    expect(roDefaultTurnEnd).toBeTypeOf('function')
    for (let i = 1; i < DEFAULT_READONLY_WRAPUP_TURN; i += 1) {
      expect(roDefaultTurnEnd!({})).toBeUndefined()
    }
    const defaultWrapUp = roDefaultTurnEnd!({}) as { entries?: Array<{ type: string; customType: string; content: string; display: boolean }> }
    expect(defaultWrapUp?.entries?.[0]).toMatchObject({
      type: 'custom_message',
      customType: 'readonly_wrapup_nudge',
      display: false,
    })
    expect(defaultWrapUp?.entries?.[0]?.content).toContain(`${DEFAULT_READONLY_WRAPUP_TURN} 轮`)
    expect(roDefaultTurnEnd!({})).toBeUndefined()

    const prompt = buildCodingEnvPrompt('/tmp/wt')
    expect(prompt).toContain('node_modules/')
    expect(prompt).toContain('git stash')
    expect(prompt).toContain('| tail')
    expect(prompt).toContain('| head')
    expect(prompt).toContain('; echo')
    expect(prompt).toContain('吞掉非零退出码')
  })

  it('createWorkerGuardExtension 在只读模式按 readonlyWrapUpTurn 一次性触发收口提醒，传 0 时不挂载 turn_end', () => {
    const bus = new RuntimeEventBus()
    const mountReadonly = (readonlyWrapUpTurn?: number) => {
      const handlers = new Map<string, (ev: unknown) => unknown>()
      const ext = createWorkerGuardExtension({
        task: { id: 'tk-ro', mode: 'readonly', title: 't', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'running', createdAt: new Date().toISOString() },
        approvalMode: 'smart-auto', verifyCommands: [], signal: new AbortController().signal,
        bus, rulings: {} as never, setStatus: () => undefined, patches: [], verifyResults: [],
        readNudgeTurns: [1, 2, 3],
        ...(readonlyWrapUpTurn !== undefined ? { readonlyWrapUpTurn } : {}),
      })
      const fn = typeof ext === 'function' ? ext : ext.factory
      fn({ on: (name: string, cb: (ev: unknown) => unknown) => { handlers.set(name, cb) } } as never)
      return handlers
    }

    expect(DEFAULT_READONLY_WRAPUP_TURN).toBe(8)

    const hCustom = mountReadonly(3)
    const turnEnd = hCustom.get('turn_end')!
    expect(turnEnd({})).toBeUndefined()
    expect(turnEnd({})).toBeUndefined()
    const wrapUp = turnEnd({}) as { entries?: Array<{ type: string; customType: string; content: string; display: boolean }> }
    expect(wrapUp?.entries).toHaveLength(1)
    expect(wrapUp?.entries?.[0]).toMatchObject({
      type: 'custom_message',
      customType: 'readonly_wrapup_nudge',
      display: false,
    })
    expect(wrapUp?.entries?.[0]?.content).toContain('3 轮')
    expect(wrapUp?.entries?.[0]?.customType).not.toBe('coding_edit_nudge')
    expect(turnEnd({})).toBeUndefined()
    expect(turnEnd({})).toBeUndefined()

    const hDisabled = mountReadonly(0)
    expect(hDisabled.get('turn_end')).toBeUndefined()

    const hNegative = mountReadonly(-1)
    expect(hNegative.get('turn_end')).toBeUndefined()
  })

  it('verify.changed-paths 仅在工单显式传入 declaredPaths 时评估，未传时跳过不刷 unmeasured', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'changed-paths-optin-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 't'], { cwd: repo })
      writeFileSync(join(repo, 'a.ts'), 'export const a = 1\n', 'utf8')
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo })
      writeFileSync(join(repo, 'a.ts'), 'export const a = 2\n', 'utf8')

      const pkg = await loadDepositPackage(join(packageRoot(), 'deposits', 'verify-changed-paths'))
      const info = { id: 'verify.changed-paths', name: 'verify.changed-paths', kind: 'deposit' as const, stage: 'observe' as const, path: '', hooks: ['tool_call', 'agent_before_settle'], hasCases: true }

      const runWithCtx = async (declaredPaths?: readonly string[]) => {
        const metrics: ModuleInvocationMetric[] = []
        const handlers = new Map<string, (ev: unknown) => Promise<unknown>>()
        const ext = buildDepositExtension(info, pkg, m => metrics.push(m), { taskId: 'tk-cp', workDir: repo, ...(declaredPaths ? { declaredPaths } : {}) })!
        const fn = typeof ext === 'function' ? ext : ext.factory
        fn({ on: (name: string, cb: (ev: unknown) => Promise<unknown>) => { handlers.set(name, cb) } } as never)
        await handlers.get('tool_call')!({ toolName: 'edit', toolCallId: 'e1', input: { path: 'a.ts' } })
        await handlers.get('tool_call')!({ toolName: 'bash', toolCallId: 'b1', input: { command: 'npx vitest run' } })
        await handlers.get('agent_before_settle')!({})
        return metrics
      }

      expect(await runWithCtx(undefined)).toHaveLength(0)
      const explicitMetrics = await runWithCtx(['a.ts'])
      expect(explicitMetrics).toHaveLength(1)
      expect(explicitMetrics[0]!.outcome).toBe('unmeasured')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('promptSessionStreaming(briefing) 在瞬时断流时自动重试 1 次，持续失败仍抛 502', async () => {
    const bus = new RuntimeEventBus()
    let calls = 0
    let listener: ((ev: unknown) => void) | undefined
    const transientSession = {
      subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
      prompt: async () => {
        calls += 1
        if (calls === 1) {
          listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'OpenAI Responses stream ended before a terminal response event' } })
        } else {
          listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '简报已恢复' } })
          listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } })
        }
      },
    } as never
    await expect(promptSessionStreaming(transientSession, 'brief', bus, 'att-brf', 'briefing', () => false)).resolves.toBe('简报已恢复')
    expect(calls).toBe(2)

    let permCalls = 0
    const permSession = {
      subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
      prompt: async () => {
        permCalls += 1
        listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'HTTP 401 unauthorized' } })
      },
    } as never
    await expect(promptSessionStreaming(permSession, 'brief', bus, 'att-brf-401', 'briefing', () => false)).rejects.toMatchObject({ statusCode: 502 })
    expect(permCalls).toBe(1)
  })

  it('TaskRunner 在 Worker 遭遇上游不可恢复 error 时诚实标 failed，绝不静默假成功 completed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-err-honest-'))
    const workDir = join(dir, 'repo')
    const srv = createServer((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'bad upstream payload' } }))
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port
    let host: SecretaryHost | undefined
    try {
      execFileSync('git', ['init', '-q', workDir])
      host = await SecretaryHost.create({ stateDir: join(dir, 'state') })
      host.providers.upsertProvider({
        id: 'mock-err', name: 'MockErr', api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', models: [{ id: 'm1', name: 'm1' }],
      })
      host.updateSettings({ models: { fastWorker: { provider: 'mock-err', model: 'm1' } } })
      const started = await host.tasks.start({ mode: 'readonly', title: 'err-probe', prompt: 'hi', cwd: workDir })
      const settled = await host.tasks.waitFor(started.id)
      expect(settled?.status).toBe('failed')
      expect(settled?.error).toContain('上游模型请求中断')
      expect(buildCodingEnvPrompt(workDir)).toContain('sandbox-exec')
    } finally {
      await host?.close()
      srv.closeAllConnections()
      await new Promise<void>(r => srv.close(() => r()))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
