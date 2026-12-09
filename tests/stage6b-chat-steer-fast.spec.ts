/** Stage 6B · Wave 1B 红绿验收：Muse 式思考期插队纠偏、chat.tool SSE、<6s 合规只读内联快通道与待裁决参数预览。 */
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { promptSessionStreaming } from '../src/runtime/briefing-prompts.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { runBossChatWithQueueDrain, waitForInlineReadonly } from '../src/runtime/secretary-context.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { peekPendingTaskContext } from '../src/runtime/workitem-wiring.ts'
import { createSpineAppender, createSpineFlusher, ensureSpineSchema, type ShardSink } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const tempDirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

describe('Stage 6B · Muse steer, chat.tool, <6s inline readonly & ruling inputSummary', () => {
  it('steerChat 支持思考期连续 steer/followUp、校验 400/409、多段 \\n\\n 拼接与 chat.tool SSE（含脱敏）', async () => {
    const dir = mkTmp('s6b-steer-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    writeFileSync(join(workDir, 'README.md'), '# hello\n', 'utf8')

    let releaseTurn1!: () => void
    const turn1Gate = new Promise<void>(r => { releaseTurn1 = r })
    let releaseTurn2!: () => void
    const turn2Gate = new Promise<void>(r => { releaseTurn2 = r })

    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const messages = body.messages ?? []
        const userTexts = messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
        const lastUser = userTexts.filter(t => !t.includes('[本轮动态上下文]')).at(-1) ?? ''
        const last = messages.at(-1)

        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        const done = () => { if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end() } }

        if (body.model === 'fast-m') {
          emit({ role: 'assistant', content: '快速只读结果：README 正常' })
          emit({}, 'stop'); done(); return
        }

        if (lastUser.includes('LIVE_STEER_BASE')) {
          emit({ role: 'assistant', content: '第一段思考' })
          void turn1Gate.then(() => { emit({}, 'stop'); done() })
          return
        }
        if (lastUser.includes('LIVE_ABORT_BASE')) {
          emit({ role: 'assistant', content: '待中止思考' })
          void turn2Gate.then(() => { emit({}, 'stop'); done() })
          return
        }
        if (lastUser.includes('插队纠偏A')) {
          emit({ role: 'assistant', content: '第二段已按A纠偏' })
          emit({}, 'stop'); done(); return
        }
        if (lastUser.includes('插队纠偏B')) {
          emit({ role: 'assistant', content: '第三段已按B补充' })
          emit({}, 'stop'); done(); return
        }
        if (lastUser.includes('下轮排队C')) {
          emit({ role: 'assistant', content: '第四段followUp收尾' })
          emit({}, 'stop'); done(); return
        }
        if (lastUser.includes('INLINE_FAST_CHECK')) {
          if (last?.role === 'tool') {
            emit({ role: 'assistant', content: `INLINE_OK:${String(last.content)}` })
            emit({}, 'stop'); done(); return
          }
          emit({
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'call_ro_inline', type: 'function', function: { name: 'run_readonly', arguments: JSON.stringify({ title: '快查README', prompt: 'INLINE_RO', workspace: 'demo', waitInline: true }) } }],
          })
          emit({}, 'tool_calls'); done(); return
        }
        if (lastUser.includes('TOOL_CALL_TEST')) {
          if (last?.role === 'tool') {
            emit({ role: 'assistant', content: '记忆检索完毕，未发现异常。' })
            emit({}, 'stop'); done(); return
          }
          emit({
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'call_mem_1', type: 'function', function: { name: 'memory_recall', arguments: JSON.stringify({ query: 'token=sk-secret1234567890abcdef' }) } }],
          })
          emit({}, 'tool_calls'); done(); return
        }
        emit({ role: 'assistant', content: 'ok' })
        emit({}, 'stop'); done()
      })
    })
    servers.push(srv)
    const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    const host = await SecretaryHost.create({ stateDir })
    try {
      // 未流式时 steerChat 抛 409；空文本或非法 mode 抛 400
      await expect(host.steerChat('   ')).rejects.toMatchObject({ statusCode: 400 })
      await expect(host.steerChat('ok', 'bad' as never)).rejects.toMatchObject({ statusCode: 400 })
      await expect(host.steerChat('现在不在流式')).rejects.toMatchObject({ statusCode: 409 })

      host.providers.upsertProvider({
        id: 'local', name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test-1234',
        models: [{ id: 'sec-m', name: 'Sec' }, { id: 'fast-m', name: 'Fast' }],
      })
      host.updateSettings({
        models: { secretary: { provider: 'local', model: 'sec-m' }, fastWorker: { provider: 'local', model: 'fast-m' } },
        workspaces: [{ id: 'demo', repository: workDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place' }],
      })

      // 1) 发射 chat.tool SSE（含脱敏）
      const toolEvents: Array<{ phase?: string; toolName?: string; toolCallId?: string; summary?: string; isError?: boolean }> = []
      const steeredEvents: Array<{ bossEntryId?: string; mode?: string; text?: string }> = []
      const deltas: string[] = []
      const unsub = host.bus.subscribe(ev => {
        if (ev.type === 'chat.tool') toolEvents.push(ev.data as typeof toolEvents[number])
        if (ev.type === 'chat.steered') steeredEvents.push(ev.data as typeof steeredEvents[number])
        if (ev.type === 'chat.delta') deltas.push(String((ev.data as { delta?: string }).delta ?? ''))
      })

      const toolChat = await host.chat('TOOL_CALL_TEST')
      expect(toolChat.replyEntry.text).toContain('记忆检索完毕')
      expect(toolEvents.some(e => e.phase === 'start' && e.toolName === 'memory_recall' && e.toolCallId === 'call_mem_1' && !e.summary?.includes('sk-secret1234567890abcdef'))).toBe(true)
      expect(toolEvents.some(e => e.phase === 'end' && e.toolName === 'memory_recall' && e.toolCallId === 'call_mem_1' && e.isError === false)).toBe(true)

      const inlineChat = await host.chat('INLINE_FAST_CHECK')
      expect(inlineChat.replyEntry.text).toContain('"inlineFastPath":true')
      expect(inlineChat.replyEntry.text).toContain('快速只读结果：README 正常')
      // Minor 2: <6s 内联快读直返后不得残留进 pendingTaskContext 或 auto 模式重复简报队列
      expect(peekPendingTaskContext(host.store)).toEqual([])
      host.updateSettings({ briefingMode: 'auto' })
      await host.chat('INLINE_FAST_CHECK')
      await new Promise(r => setTimeout(r, 150))
      expect(host.getFeed().some(e => e.meta?.['briefing'] === true)).toBe(false)
      host.updateSettings({ briefingMode: 'receipt' })

      // 2) 发起思考期长对话 -> 连续两次 steer + 一次 followUp -> 并发 chat() 仍 409 -> 放行后多段 \n\n 自然拼接
      deltas.length = 0
      const chatPromise = host.chat('LIVE_STEER_BASE')
      for (let i = 0; i < 80 && !deltas.some(d => d.includes('第一段思考')); i++) await new Promise(r => setTimeout(r, 20))
      expect(host.isChatInFlight()).toBe(true)

      await expect(host.chat('裸并发应被拒')).rejects.toMatchObject({ statusCode: 409 })

      const s1 = await host.steerChat('插队纠偏A', 'steer')
      const s2 = await host.steerChat('插队纠偏B', 'steer')
      const f1 = await host.steerChat('下轮排队C', 'followUp')
      expect(s1.ok).toBe(true)
      expect(s1.mode).toBe('steer')
      expect(s1.bossEntry.meta).toEqual({ delivery: 'steer', inFlight: true })
      expect(s2.bossEntry.text).toBe('插队纠偏B')
      expect(f1.mode).toBe('followUp')
      expect(f1.bossEntry.meta).toEqual({ delivery: 'followUp', inFlight: true })
      expect(steeredEvents).toHaveLength(3)

      releaseTurn1()
      const finished = await chatPromise
      unsub()

      expect(finished.replyEntry.text).toBe('第一段思考\n\n第二段已按A纠偏\n\n第三段已按B补充\n\n第四段followUp收尾')
      expect(deltas.join('')).toBe('第一段思考\n\n第二段已按A纠偏\n\n第三段已按B补充\n\n第四段followUp收尾')
      expect(host.isChatInFlight()).toBe(false)
      expect(host.getFeed().some(e => e.id === s1.bossEntry.id && e.meta?.['delivery'] === 'steer')).toBe(true)

      // 3) Minor 1: 中止后已入队 steer 必须被 clearQueue 清空，绝不污染下一轮对话
      deltas.length = 0
      const abortTurnP = host.chat('LIVE_ABORT_BASE')
      for (let i = 0; i < 80 && !deltas.some(d => d.includes('待中止思考')); i++) await new Promise(r => setTimeout(r, 20))
      await host.steerChat('插队纠偏A', 'steer')
      expect(await host.abortChat()).toBe(true)
      releaseTurn2()
      const abortedRes = await abortTurnP
      expect(abortedRes.aborted).toBe(true)
      const nextCleanTurn = await host.chat('普通下一轮')
      expect(nextCleanTurn.replyEntry.text).toBe('ok')
    } finally {
      await host.close()
    }
  }, 15_000)

  it('promptSessionStreaming 保留 chat.retry 语义并向 bus 发射脱敏 chat.tool', async () => {
    const bus = new RuntimeEventBus()
    const events: Array<{ type: string; data: Record<string, unknown> }> = []
    bus.subscribe(ev => events.push({ type: ev.type, data: ev.data as Record<string, unknown> }))

    let turn = 0
    let listener: ((ev: unknown) => void) | undefined
    const fakeSession = {
      subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
      prompt: async () => {
        turn += 1
        if (turn === 1) {
          listener?.({ type: 'message_start', message: { role: 'assistant' } })
          listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已派发只读任务' } })
          listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } })
          return
        }
        listener?.({ type: 'message_start', message: { role: 'assistant' } })
        listener?.({ type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'run_readonly', args: { title: '查配置', prompt: 'Bearer secret_token_123456' } })
        listener?.({ type: 'tool_execution_end', toolCallId: 'tc-1', toolName: 'run_readonly', isError: false, result: { content: [{ type: 'text', text: '{"taskId":"tk-9"}' }] } })
        listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'toolCall', name: 'run_readonly' }] } })
        listener?.({ type: 'message_start', message: { role: 'assistant' } })
        listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已真实调用 run_readonly。' } })
        listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } })
      },
    } as never

    const out = await promptSessionStreaming(fakeSession, '查一下', bus, 'att-r', 'boss', () => false)
    expect(out).toBe('已真实调用 run_readonly。')
    expect(events.some(e => e.type === 'chat.retry' && e.data['reason'] === 'hallucinated_dispatch')).toBe(true)
    expect(events.some(e => e.type === 'chat.tool' && e.data['phase'] === 'start' && e.data['toolName'] === 'run_readonly')).toBe(true)
    expect(events.some(e => e.type === 'chat.tool' && e.data['phase'] === 'end' && e.data['toolName'] === 'run_readonly')).toBe(true)
  })

  it('run_readonly waitInline: <6s 完工同轮直返（≤4KB 且脱敏），超时无缝转后台回执，默认不阻塞', async () => {
    const baseRec = {
      id: 'tk-fast-1', mode: 'readonly' as const, title: '快速查', prompt: 'p',
      workDir: '/tmp/w', editMode: 'readonly' as const, harness: 'pi' as const,
      status: 'running' as const, createdAt: new Date().toISOString(),
    }

    // 1) < timeout 快速完成 + 超长含密钥输出裁剪 ≤ 4KB
    const bigSummary = `API_KEY=sk-secret9999888877776666 ${'结果详情'.repeat(1600)}`
    const fastTasks = {
      start: vi.fn(async () => baseRec),
      waitFor: vi.fn(async () => ({
        ...baseRec, status: 'completed' as const,
        tokens: { input: 100, output: 40, total: 140 },
        delivery: { summary: bigSummary, changedFiles: [], patches: [], verifyResults: [], durationMs: 12, tokens: { input: 100, output: 40, total: 140 }, costTotal: 0 },
      })),
      get: vi.fn(() => baseRec),
      list: vi.fn(() => []),
    }
    const fastOnDispatched = vi.fn(), fastOnInlineDone = vi.fn()
    const fastTools = buildSecretaryTools({
      memoryDir: '/tmp/m', tasks: fastTasks as never, rulings: {} as never, memory: {} as never,
      ftsIndex: {} as never, transcriptFts: {} as never, epochInjector: {} as never, appender: {} as never,
      now: () => new Date(), getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
      onTaskDispatched: fastOnDispatched, onInlineReadonlyDone: fastOnInlineDone,
      inlineReadonlyTimeoutMs: 500,
    })
    const roFast = fastTools.find(t => t.name === 'run_readonly')!
    const fastRes = await roFast.execute('c1', { title: '快查', prompt: '查 README', waitInline: true } as never, undefined as never, undefined as never, undefined as never)
    expect(fastOnDispatched).not.toHaveBeenCalled()
    expect(fastOnInlineDone).toHaveBeenCalledWith('tk-fast-1')
    const fastJsonText = (fastRes.content[0] as { text: string }).text
    expect(Buffer.byteLength(fastJsonText, 'utf8')).toBeLessThanOrEqual(4096)
    const fastParsed = JSON.parse(fastJsonText) as { taskId: string; status: string; inlineFastPath?: boolean; summary?: string; tokens?: { total: number } }
    expect(fastParsed.taskId).toBe('tk-fast-1')
    expect(fastParsed.status).toBe('completed')
    expect(fastParsed.inlineFastPath).toBe(true)
    expect(fastParsed.summary).not.toContain('sk-secret9999888877776666')
    expect(fastParsed.summary).toContain('[REDACTED]')
    expect(fastParsed.tokens?.total).toBe(140)

    // 2) 超时回退异步回执，后台任务不中断
    let resolveSlow!: (v: unknown) => void
    const slowTasks = {
      start: vi.fn(async () => ({ ...baseRec, id: 'tk-slow-1' })),
      waitFor: vi.fn(() => new Promise(r => { resolveSlow = r })),
      get: vi.fn(() => ({ ...baseRec, id: 'tk-slow-1' })),
      list: vi.fn(() => []),
    }
    const slowOnDispatched = vi.fn(), slowOnInlineDone = vi.fn()
    const slowTools = buildSecretaryTools({
      memoryDir: '/tmp/m', tasks: slowTasks as never, rulings: {} as never, memory: {} as never,
      ftsIndex: {} as never, transcriptFts: {} as never, epochInjector: {} as never, appender: {} as never,
      now: () => new Date(), getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
      onTaskDispatched: slowOnDispatched, onInlineReadonlyDone: slowOnInlineDone,
      inlineReadonlyTimeoutMs: 35,
    })
    const roSlow = slowTools.find(t => t.name === 'run_readonly')!
    const t0 = Date.now()
    const slowRes = await roSlow.execute('c2', { title: '慢查', prompt: '全仓扫描', waitInline: true } as never, undefined as never, undefined as never, undefined as never)
    expect(Date.now() - t0).toBeLessThan(200)
    expect(slowOnDispatched).toHaveBeenCalledWith('tk-slow-1')
    expect(slowOnInlineDone).not.toHaveBeenCalled()
    const slowParsed = JSON.parse((slowRes.content[0] as { text: string }).text) as { taskId: string; status: string; dispatched?: boolean; inlineFastPath?: boolean }
    expect(slowParsed.taskId).toBe('tk-slow-1')
    expect(slowParsed.status).toBe('running')
    expect(slowParsed.dispatched).toBe(true)
    expect(slowParsed.inlineFastPath).toBeUndefined()

    // 3) 默认不传 waitInline 时即使有长 timeout 也不阻塞
    const t1 = Date.now()
    const bgRes = await roSlow.execute('c3', { title: '并行调研', prompt: '查全部' } as never, undefined as never, undefined as never, undefined as never)
    expect(Date.now() - t1).toBeLessThan(20)
    expect(JSON.parse((bgRes.content[0] as { text: string }).text).dispatched).toBe(true)

    // 4) Minor 2: waitForInlineReadonly 收到 AbortSignal 必须立即结束等待并清定时器
    const abortCtrl = new AbortController(), tAbort = Date.now()
    setTimeout(() => abortCtrl.abort(), 15)
    const abortedWait = await waitForInlineReadonly(slowTasks as never, 'tk-slow-1', 5000, abortCtrl.signal)
    expect(abortedWait).toBeUndefined()
    expect(Date.now() - tAbort).toBeLessThan(150)
    resolveSlow({ ...baseRec, id: 'tk-slow-1', status: 'completed' })
  })

  it('Minor 1: runBossChatWithQueueDrain 消化尾部残留 steer 并在中止时清空队列', async () => {
    const bus = new RuntimeEventBus()
    const prompts: string[] = []
    let listener: ((ev: unknown) => void) | undefined
    let steeringQueue = ['TAIL_STEER']
    const fakeSession = {
      subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
      get pendingMessageCount() { return steeringQueue.length },
      clearQueue: () => { const out = { steering: [...steeringQueue], followUp: [] }; steeringQueue = []; return out },
      prompt: async (text: string) => {
        prompts.push(text)
        listener?.({ type: 'message_start', message: { role: 'assistant' } })
        listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text === 'BASE' ? '主回复' : '尾部插队回复' } })
        listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } })
      },
    } as never
    const out = await runBossChatWithQueueDrain(fakeSession, 'BASE', bus, 'att-drain', () => false)
    expect(prompts).toEqual(['BASE', 'TAIL_STEER'])
    expect(out).toBe('主回复\n\n尾部插队回复')
    expect(steeringQueue).toEqual([])
  })

  it('RulingManager.requestApproval 对 inputSummary 自动脱敏并截断至 ≤240 字', async () => {
    const dir = mkTmp('s6b-ruling-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const noopSink: ShardSink = {
      latest: async () => undefined,
      repairTorn: async () => 0,
      append: async () => undefined,
      commit: async () => undefined,
    }
    const flusher = createSpineFlusher(store.db, noopSink)
    const appender = createSpineAppender(store, flusher)
    const bus = new RuntimeEventBus()
    const rulings = new RulingManager(store, appender, bus)

    const queued: Array<{ inputSummary?: string }> = []
    bus.subscribe(ev => { if (ev.type === 'ruling.queued') queued.push(ev.data as { inputSummary?: string }) })

    const rawCmd = `curl -H "Authorization: Bearer tok_super_secret_12345" https://api.test/run && echo ${'x'.repeat(260)}`
    const p1 = rulings.requestApproval({
      question: '允许执行外部 curl 命令？',
      taskId: 'tk-r1',
      workspaceId: 'demo',
      toolName: 'bash',
      callId: 'c-r1',
      rawScore: 0.85,
      reason: '网络外发命令',
      inputSummary: rawCmd,
    })

    const pending = rulings.list({ status: 'pending' })
    expect(pending).toHaveLength(1)
    const summary = pending[0]!.inputSummary!
    expect(summary).toBeTruthy()
    expect(summary.length).toBeLessThanOrEqual(240)
    expect(summary.endsWith('…')).toBe(true)
    expect(summary).not.toContain('tok_super_secret_12345')
    expect(summary).toContain('[REDACTED]')
    expect(queued[0]?.inputSummary).toBe(summary)
    const row = store.db.prepare('SELECT value FROM event_spine ORDER BY seq DESC LIMIT 1').get() as { value: string } | undefined
    expect(JSON.parse(row!.value).payload.inputSummary).toBe(summary)

    rulings.resolve(pending[0]!.id, { decision: 'approve' })
    await expect(p1).resolves.toMatchObject({ decision: 'approve' })

    const p2 = rulings.requestApproval({
      question: '允许写文件？',
      toolName: 'write',
      inputSummary: '  src/runtime/rulings.ts  ',
    })
    const shortItem = rulings.list({ status: 'pending' })[0]!
    expect(shortItem.inputSummary).toBe('src/runtime/rulings.ts')
    rulings.resolve(shortItem.id, { decision: 'reject' })
    await expect(p2).resolves.toMatchObject({ decision: 'reject' })
    store.close()
  })
})
