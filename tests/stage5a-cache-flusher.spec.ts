/** Stage 5A Track 3 (P0-3) 红绿验收：秘书 KV Cache 稳定尾注、Mid-Epoch 常驻冻结与 Compaction、静态 Coding Prompt、SpineFlusher 防抖合并及自注入过滤。 */
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSecretaryMemoryPolicy, EpochMemoryInjector, isInjectedSystemContext, MemoryFtsIndex, MemoryWriter,
  readUnextractedSessionWindow,
} from '../src/memory/index.ts'
import type { Settings } from '../src/policy.ts'
import {
  buildStaticSecretaryAppendPrompt, clipPendingTaskContext, createSecretaryMemoryExtension,
  MAX_PENDING_TASK_CONTEXT_CHARS, SECRETARY_TURN_CONTEXT_HEADER, SECRETARY_TURN_CONTEXT_TYPE,
} from '../src/runtime/secretary-context.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { buildCodingEnvPrompt, type TaskRecord } from '../src/runtime/worker-guard.ts'
import { enqueuePendingTaskContext } from '../src/runtime/workitem-wiring.ts'
import { createMemoryRoutes } from '../src/server/memory-routes.ts'
import {
  createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock,
} from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import type { TraceEvent, TracePersistenceLike } from '../src/trace/types.ts'

const temps: string[] = []
const servers: Server[] = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  while (servers.length) await new Promise<void>(r => servers.pop()!.close(() => r()))
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function makeTask(id: string, summary: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    mode: 'readonly',
    title: `Task ${id}`,
    prompt: 'check',
    workDir: '/tmp/repo',
    editMode: 'readonly',
    status: 'completed',
    createdAt: '2026-12-08T10:00:00.000Z',
    endedAt: '2026-12-08T10:01:00.000Z',
    delivery: {
      summary,
      changedFiles: [],
      patches: [],
      verifyResults: [],
      durationMs: 120,
      tokens: { input: 20, output: 10, total: 30 },
      costTotal: 0,
    },
    ...overrides,
  }
}

function mountExtension(ext: ReturnType<typeof createSecretaryMemoryExtension>) {
  const handlers = new Map<string, (ev: unknown) => Promise<unknown>>()
  const fn = typeof ext === 'function' ? ext : ext.factory
  fn({ on: (name: string, cb: (ev: unknown) => Promise<unknown>) => { handlers.set(name, cb) } } as never)
  return handlers
}

describe('Stage 5A P0-3: KV Cache 稳定尾注、常驻冻结与 SpineFlusher 防抖', () => {
  it('CB-1: before_agent_start 返回尾部 custom_message 且不覆写 systemPrompt，支持并发预热、300ms 提炼上限兜底、1200 字截断与工作区增量 diff', async () => {
    const store = new StateStore(':memory:')
    try {
      const longBrief = `核心发现：${'细节内容'.repeat(450)}`
      const taskMap = new Map<string, TaskRecord>([
        ['tk-big', makeTask('tk-big', 'raw summary', { delivery: { ...makeTask('tk-big', '').delivery!, brief: longBrief, briefStatus: 'ready' } })],
        ['tk-slow', makeTask('tk-slow', '慢提炼的原始摘要保留不丢')],
      ])
      let workspaces: Settings['workspaces'] = [
        { id: 'alpha', repository: '/tmp/alpha', baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' },
      ]
      let deltaText = ''
      const overlapEvents: string[] = []
      let distillDelayMs = 0

      const ext = createSecretaryMemoryExtension({
        epochInjector: {
          residentSection: () => '[Memory notes]\n- 结论先行',
          prepareTurnDelta: async () => {
            overlapEvents.push('delta:start')
            if (distillDelayMs > 0) await new Promise(r => setTimeout(r, 80))
            overlapEvents.push('delta:end')
            return { text: deltaText, includedIds: deltaText ? ['m1'] : [], droppedIds: [], timedOut: false, latencyMs: 1 }
          },
          onCompactionEnded: async () => ({
            residentText: '[Memory notes]\n- 结论先行\n- 新常驻条目',
            anchorText: '[Epoch state anchor — live runtime facts]\nWorkspaces: alpha(main)',
            epoch: 1,
          }),
        },
        store,
        tasks: { get: id => taskMap.get(id), list: () => [...taskMap.values()] },
        rulings: { list: () => [] },
        waitForPendingDistill: async () => {
          overlapEvents.push('distill:start')
          if (distillDelayMs > 0) await new Promise(r => setTimeout(r, distillDelayMs))
          overlapEvents.push('distill:end')
        },
        getWorkspaces: () => workspaces,
        getSessionId: () => 'sess-sec-1',
        distillWaitMs: 120,
      })

      const handlers = mountExtension(ext)
      const beforeStart = handlers.get('before_agent_start')!

      // 无任何动态上下文时返回 undefined（零尾部污染、零 systemPrompt 覆盖）
      const emptyRes = await beforeStart({ type: 'before_agent_start', messageType: 'user', prompt: '你好' })
      expect(emptyRes).toBeUndefined()

      // delta + 超长 pendingTasks：返回 custom_message 且 systemPrompt === undefined，pendingTasks 截断在 <=1200 字
      deltaText = '[Memory delta — turn recall]\n## Retrieved\n- [m1] 汇报禁用寒暄\n[/Memory delta]'
      enqueuePendingTaskContext(store, 'tk-big')
      const res1 = await beforeStart({ type: 'before_agent_start', messageType: 'user', prompt: '看看进度' }) as {
        systemPrompt?: string
        message?: { customType: string; content: string; display: boolean }
      }
      expect(res1.systemPrompt).toBeUndefined()
      expect(res1.message?.customType).toBe(SECRETARY_TURN_CONTEXT_TYPE)
      expect(res1.message?.display).toBe(false)
      expect(res1.message?.content.startsWith(SECRETARY_TURN_CONTEXT_HEADER)).toBe(true)
      expect(res1.message?.content).toContain('汇报禁用寒暄')
      expect(res1.message?.content).toContain('[后台刚完成任务')
      expect(res1.message?.content).toContain('已截断')
      const pendingPart = res1.message!.content.slice(res1.message!.content.indexOf('[后台刚完成任务'))
      expect(pendingPart.length).toBeLessThanOrEqual(MAX_PENDING_TASK_CONTEXT_CHARS)
      expect(clipPendingTaskContext(longBrief).length).toBeLessThanOrEqual(MAX_PENDING_TASK_CONTEXT_CHARS)

      // 并发预热 + 慢提炼超时上限：prepareTurnDelta 与 waitForPendingDistill 并行执行，慢提炼 1500ms 在 120ms 上限截断且不丢上下文
      deltaText = ''
      overlapEvents.length = 0
      distillDelayMs = 1500
      enqueuePendingTaskContext(store, 'tk-slow')
      const t0 = Date.now()
      const resSlow = await beforeStart({ type: 'before_agent_start', messageType: 'user', prompt: '慢任务完了吗' }) as {
        systemPrompt?: string
        message?: { customType: string; content: string; display: boolean }
      }
      const elapsed = Date.now() - t0
      expect(elapsed).toBeLessThan(450)
      expect(overlapEvents.slice(0, 2).sort()).toEqual(['delta:start', 'distill:start'])
      expect(resSlow.systemPrompt).toBeUndefined()
      expect(resSlow.message?.content).toContain('慢提炼的原始摘要保留不丢')

      // 工作区仅在变更当轮注入 [工作区变动]，下一轮无变动不再重复注入
      distillDelayMs = 0
      workspaces = [
        ...workspaces,
        { id: 'beta', repository: '/tmp/beta', baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' },
      ]
      const resWsChanged = await beforeStart({ type: 'before_agent_start', messageType: 'user', prompt: '工作区变了' }) as {
        systemPrompt?: string
        message?: { customType: string; content: string; display: boolean }
      }
      expect(resWsChanged.systemPrompt).toBeUndefined()
      expect(resWsChanged.message?.content).toContain('[工作区变动]')
      expect(resWsChanged.message?.content).toContain('beta(')
      expect(await beforeStart({ type: 'before_agent_start', messageType: 'user', prompt: '再问一次' })).toBeUndefined()

      // 静态 appendSystemPrompt 构造包含工作区快照与常驻记忆
      const staticAppend = buildStaticSecretaryAppendPrompt(workspaces, '\n\n[Memory notes]\n- 规则1')
      expect(staticAppend).toHaveLength(2)
      expect(staticAppend[0]).toContain('beta(')
      expect(staticAppend[1]).toContain('规则1')
    } finally {
      store.close()
    }
  })

  it('CB-1 端到端: SecretaryHost 多轮对话期间发往 LLM 的 system prompt 字节级稳定，动态召回仅走尾部消息', async () => {
    const dir = mkTmp('stage5a-host-kv-')
    const capturedRequests: Array<{ system: string; userMessages: string[] }> = []
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const msgs = body.messages ?? []
        const system = msgs.filter(m => m.role === 'system').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
        const userMessages = msgs.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
        capturedRequests.push({ system, userMessages })
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: '收到。' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(srv)
    const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    const host = await SecretaryHost.create({ stateDir: join(dir, 'state') })
    try {
      const ref = host.appender.append({
        id: 'ev-kv-seed', at: new Date().toISOString(), stream: 'memory:m2', type: 'trigger.received',
        source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {},
      })
      await host.memory.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_direct', resident: true,
        sourceRef: ref, author: 'user', statement: '固定常驻铁律：永远先报核心结论',
        verbatimQuote: '永远先报核心结论', evidenceText: '老板要求：永远先报核心结论',
      })
      await host.memory.propose({
        layer: 'm1', slug: 'deploy-port', scope: 'global', sourceType: 'session', resident: false,
        sourceRef: ref, author: 'secretary', statement: '灰度发布网关监听 9443 端口',
      })
      await host.ftsIndex.rebuild()
      await host.epochInjector.refreshResidentCache()

      host.providers.upsertProvider({
        id: 'mock', name: 'Mock', api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test-kv',
        models: [{ id: 'sec', name: 'Sec' }],
      })
      host.updateSettings({ models: { secretary: { provider: 'mock', model: 'sec' } } })

      await host.chat('今天天气如何')
      // 第 2 轮触发动态 delta 召回（灰度发布网关 9443）+ mid-epoch 标脏常驻，system prompt 必须字节级一致
      host.epochInjector.markResidentDirty()
      await host.chat('灰度发布网关监听哪个端口')

      expect(capturedRequests).toHaveLength(2)
      expect(capturedRequests[0]!.system).toContain('固定常驻铁律：永远先报核心结论')
      expect(capturedRequests[1]!.system).toBe(capturedRequests[0]!.system)
      expect(capturedRequests[1]!.system).not.toContain('9443')
      expect(capturedRequests[1]!.userMessages.some(u => u.includes('9443') && u.includes(SECRETARY_TURN_CONTEXT_HEADER))).toBe(true)
    } finally {
      await host.close()
    }
  })

  it('CB-2: markResidentDirty() 保持 Mid-Epoch 常驻冻结，onCompactionEnded() / session_compact 才刷新常驻并触发做梦与锚点注入', async () => {
    const dir = mkTmp('stage5a-cb2-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    const now = () => new Date('2026-12-08T12:00:00.000Z')
    try {
      ensureSpineSchema(store.db)
      const lock = new GitRepoLock()
      const memDir = join(dir, 'mem')
      const appender = createSpineAppender(store, { kick: () => {} })
      const writer = new MemoryWriter({ dir: memDir, lock, now })
      const ftsIndex = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(dir, 'fts.sqlite'), now })
      await writer.init()

      const r1 = appender.append({
        id: 'cb2-1', at: now().toISOString(), stream: 'memory:m2', type: 'trigger.received',
        source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {},
      })
      await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_ruling', m2Kind: 'preference', resident: true,
        sourceRef: r1, author: 'user', statement: '旧常驻偏好：简洁汇报',
      })
      await ftsIndex.rebuild()

      const injector = new EpochMemoryInjector({
        memoryDir: memDir, memoryRepoLock: lock, policy: createSecretaryMemoryPolicy('sec-cb2'),
        ftsIndex, memory: writer, appender, now,
      })
      await injector.refreshResidentCache()
      const frozenBefore = injector.residentSection()
      expect(frozenBefore).toContain('旧常驻偏好：简洁汇报')
      expect(injector.isResidentDirty).toBe(false)

      // Mid-epoch 写入新常驻并调用 markResidentDirty：常驻前缀严格冻结不变化
      await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_ruling', m2Kind: 'veto', resident: true,
        sourceRef: r1, author: 'user', statement: '新常驻铁律：严禁跳过测试',
      })
      injector.markResidentDirty()
      expect(injector.isResidentDirty).toBe(true)
      expect(injector.residentSection()).toBe(frozenBefore)
      expect(injector.residentSection()).not.toContain('严禁跳过测试')

      // 验证 memory-routes POST /api/memory/dream 也只标脏不热改常驻前缀
      const fakeHost = {
        memoryDir: memDir,
        traceStore: { listSessions: () => [{ sessionId: 'sess-1' }] },
        getActiveSecretarySessionId: () => 'sess-1',
        dreamer: { runNow: async () => ({ status: 'completed' }), status: () => ({ running: false, cursors: {} }) },
        ftsIndex,
        epochInjector: injector,
      } as unknown as SecretaryHost
      const route = createMemoryRoutes(fakeHost)
      let routeStatus = 0
      await route(
        { method: 'POST' } as never,
        {} as never,
        new URL('http://127.0.0.1/api/memory/dream'),
        async () => ({ force: true }) as never,
        status => { routeStatus = status },
      )
      expect(routeStatus).toBe(200)
      expect(injector.residentSection()).toBe(frozenBefore)
      expect(injector.isResidentDirty).toBe(true)

      // session_compact 触发 epochInjector.onCompactionEnded 与 onCompactionDream，并刷新常驻
      const dreamedSessions: string[] = []
      const ext = createSecretaryMemoryExtension({
        epochInjector: injector,
        store,
        tasks: { get: () => undefined, list: () => [makeTask('tk-open', 'doing', { status: 'running', workspaceId: 'pay' })] },
        rulings: { list: () => [{ id: 'rl-1', kind: 'secretary_ask', status: 'pending', question: '确认上线吗？', createdAt: now().toISOString() }] },
        waitForPendingDistill: async () => {},
        getWorkspaces: () => [{ id: 'pay', repository: '/tmp/pay', baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        getSessionId: () => 'sess-compact-1',
        onCompactionDream: sid => { dreamedSessions.push(sid) },
      })
      const handlers = mountExtension(ext)
      await handlers.get('session_compact')!({ type: 'session_compact' })

      expect(dreamedSessions).toEqual(['sess-compact-1'])
      expect(injector.epoch).toBe(1)
      expect(injector.isResidentDirty).toBe(false)
      expect(injector.residentSection()).toContain('严禁跳过测试')

      // Compaction 后下一轮尾部注入实时锚点与更新后的常驻（且不覆盖 systemPrompt）
      const postCompact = await handlers.get('before_agent_start')!({ type: 'before_agent_start', messageType: 'user', prompt: '继续' }) as {
        systemPrompt?: string
        message?: { customType: string; content: string; display: boolean }
      }
      expect(postCompact.systemPrompt).toBeUndefined()
      expect(postCompact.message?.content).toContain('[Epoch state anchor')
      expect(postCompact.message?.content).toContain('tk-open')
      expect(postCompact.message?.content).toContain('严禁跳过测试')
      ftsIndex.close()
    } finally {
      store.close()
    }
  })

  it('CB-3: buildCodingEnvPrompt 不嵌入随机 worktree 路径，跨任务前缀字节级一致', () => {
    const p1 = buildCodingEnvPrompt('/tmp/worktrees/tk-abc123')
    const p2 = buildCodingEnvPrompt('/var/folders/xx/worktrees/tk-xyz999')
    expect(p1).not.toContain('tk-abc123')
    expect(p1).not.toContain('/tmp/worktrees')
    expect(p1).toContain('隔离 git worktree')
    expect(p1).toBe(p2)
  })

  it('SpineFlusher 防抖：10 次连续 kick() 合并为 1 次落盘，flushNow() 取消防抖立即落盘', async () => {
    const dir = mkTmp('stage5a-flusher-')
    const store = new StateStore(join(dir, 'spine.sqlite'))
    try {
      ensureSpineSchema(store.db)
      const sink = createGitShardSink({ dir: join(dir, 'mem-git') })
      const appendSpy = vi.spyOn(sink, 'append')
      const commitSpy = vi.spyOn(sink, 'commit')

      const flusher = createSpineFlusher(store.db, sink, { debounceMs: 80 })
      const appender = createSpineAppender(store, flusher)

      for (let i = 1; i <= 10; i++) {
        appender.append({
          id: `burst-${i}`,
          stream: 'ticket:burst',
          type: 'ticket.event',
          source: { kind: 'system', ref: 'test' },
          evidence: [],
          taint: 'trusted',
          payload: { i },
        })
      }
      expect(appendSpy).toHaveBeenCalledTimes(0)
      expect(commitSpy).toHaveBeenCalledTimes(0)

      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        const row = store.db.prepare('SELECT COUNT(*) AS c FROM event_spine').get() as { c: number }
        if (row.c === 0) break
        await new Promise(r => setTimeout(r, 25))
      }
      expect(appendSpy).toHaveBeenCalledTimes(1)
      expect(commitSpy).toHaveBeenCalledTimes(1)
      expect(store.db.prepare('SELECT COUNT(*) AS c FROM event_spine').get()).toEqual({ c: 0 })

      // 长防抖窗口下调用 flushNow() 必须立即取消防抖并零延迟落盘
      const slowFlusher = createSpineFlusher(store.db, sink, { debounceMs: 5000 })
      const slowAppender = createSpineAppender(store, slowFlusher)
      slowAppender.append({
        id: 'immediate-1',
        stream: 'ticket:imm',
        type: 'ticket.event',
        source: { kind: 'system', ref: 'test' },
        evidence: [],
        taint: 'trusted',
        payload: { fast: true },
      })
      const t0 = Date.now()
      const report = await slowFlusher.flushNow()
      expect(Date.now() - t0).toBeLessThan(1000)
      expect(report.to).toBe(11)
      expect(store.db.prepare('SELECT COUNT(*) AS c FROM event_spine').get()).toEqual({ c: 0 })
      await slowFlusher.stop()
    } finally {
      store.close()
    }
  })

  it('session-window 过滤 [后台刚完成任务、[工作区变动] 与 [本轮动态上下文] 尾部注入头，不污染做梦窗口', async () => {
    const mkEv = (seq: number, text: string): TraceEvent => ({
      seq,
      time: 1_700_000_000_000 + seq * 1000,
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    })

    const injectedSamples = [
      '[后台刚完成任务（提炼简报已同步至右侧汇报台）]\n- [只读·已完成] 扫描仓 (tk-1)',
      '[工作区变动]\n已配置工作区：alpha(worktree@main:/tmp/alpha)',
      `${SECRETARY_TURN_CONTEXT_HEADER}\n[Memory delta — turn recall]\n- [m1] 规则`,
      '[系统硬校验拦截：你刚才未调用工具]',
    ]
    for (const [i, sample] of injectedSamples.entries()) {
      expect(isInjectedSystemContext(mkEv(i, sample), sample)).toBe(true)
    }
    expect(isInjectedSystemContext(mkEv(99, '老板真实发言：帮我查一下支付模块'), '老板真实发言：帮我查一下支付模块')).toBe(false)

    const events: TraceEvent[] = [
      ...injectedSamples.map((text, idx) => mkEv(idx, text)),
      mkEv(10, '真正需要记住的老板偏好：发布前必做灰度回滚演练'),
    ]
    const persistence: TracePersistenceLike = {
      flush: async () => undefined,
      open: async () => ({
        async read(offset: number, limit: number) {
          const slice = events.slice(offset, offset + limit)
          return { events: slice, eof: offset + slice.length >= events.length }
        },
        async [Symbol.asyncDispose]() {},
      }),
    }
    const win = await readUnextractedSessionWindow(persistence, 's-filter', { afterSeq: -1 })
    expect(win.lines).toHaveLength(1)
    expect(win.lines[0]?.text).toContain('灰度回滚演练')
  })
})
