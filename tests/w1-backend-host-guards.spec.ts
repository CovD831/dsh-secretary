import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSecretaryMemoryPolicy, MemoryDreamer, MemoryFtsIndex, MemoryWriter, readMemoryPage,
} from '../src/memory/index.ts'
import { detectHallucinatedDispatch, promptSessionStreaming } from '../src/runtime/briefing-prompts.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import type { TaskRecord } from '../src/runtime/worker-guard.ts'
import { attachHostEventWiring } from '../src/runtime/workitem-wiring.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'
import { createGitShardSink, createSpineAppender, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import type { SpineDraft } from '../src/spine/types.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { TaskStore } from '../src/storage/task-store.ts'
import { KV } from '../src/kv.ts'
import type { TraceEvent, TracePersistenceLike } from '../src/trace/types.ts'

const temps: string[] = []
const servers: Server[] = []
const apps: BackendApp[] = []
const hosts: SecretaryHost[] = []

afterEach(async () => {
  while (apps.length) await apps.pop()!.close()
  while (hosts.length) await hosts.pop()!.close()
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

const mkTmp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

const makeMockPersistence = (sessionId: string, events: TraceEvent[]): TracePersistenceLike => ({
  flush: async () => undefined,
  open: async () => ({
    read: async (offset: number, limit: number) => ({ events: events.slice(offset, offset + limit), total: events.length }),
    [Symbol.asyncDispose]: async () => undefined,
  }) as never,
  listSessions: () => [sessionId],
} as unknown as TracePersistenceLike)

describe('Packet B backend & host guards', () => {
  it('1. Boot interrupted active tasks emit task.cancelled and append 【中断】 delivery cards in receipt & auto modes', async () => {
    for (const briefingMode of ['receipt', 'auto'] as const) {
      const stateDir = mkTmp(`pb-boot-${briefingMode}-`)
      mkdirSync(stateDir, { recursive: true })
      const seedStore = new StateStore(join(stateDir, 'state.sqlite'))
      const taskStore = new TaskStore(seedStore)
      const base: Omit<TaskRecord, 'id' | 'status' | 'mode' | 'editMode'> = {
        title: '后台任务', prompt: 'p', workDir: stateDir, createdAt: '2026-12-18T09:00:00.000Z',
      }
      taskStore.upsert({ ...base, id: 'tk-run', mode: 'coding', editMode: 'in-place', title: '修复接口', status: 'running' })
      taskStore.upsert({ ...base, id: 'tk-wait', mode: 'readonly', editMode: 'readonly', title: '等待限流恢复', status: 'waiting_quota' })
      taskStore.upsert({ ...base, id: 'tk-done', mode: 'coding', editMode: 'in-place', title: '已完成任务', status: 'completed', endedAt: '2026-12-18T09:01:00.000Z' })
      seedStore.close()

      const host = await SecretaryHost.create({ stateDir, initialSettings: { briefingMode } })
      hosts.push(host)
      const feed = host.getFeed(50)
      const deliveryCards = feed.filter(e => e.kind === 'delivery')
      expect(deliveryCards.map(e => e.taskId)).toEqual(['tk-run', 'tk-wait'])
      expect(deliveryCards[0]!.text).toMatch(/^【中断】修复接口：.*中断/)
      expect(deliveryCards[1]!.text).toMatch(/^【中断】等待限流恢复：.*中断/)
      expect(host.bus.since(0).filter(e => e.type === 'task.cancelled')).toHaveLength(2)

      // Restarting a second time must not duplicate delivery cards
      await host.close()
      hosts.pop()
      const host2 = await SecretaryHost.create({ stateDir, initialSettings: { briefingMode } })
      hosts.push(host2)
      expect(host2.getFeed(50).filter(e => e.kind === 'delivery')).toHaveLength(2)
    }

    // Normal user cancellation without '中断' must NOT emit 【中断】 delivery card
    const bus = new RuntimeEventBus()
    const feed: Array<{ text: string; taskId?: string }> = []
    const unsub = attachHostEventWiring({
      bus,
      tasks: { list: () => [] },
      rulings: { list: () => [] },
      workItems: { syncFromState: () => undefined } as never,
      briefing: { trackTask: () => undefined, trackRuling: () => undefined, onRulingDecided: () => undefined, onTaskFinished: () => undefined } as never,
      getBriefingMode: () => 'auto',
      appendFeed: e => { feed.push({ text: e.text, taskId: e.taskId }) },
    })
    bus.emit('task.cancelled', { id: 'tk-manual', mode: 'readonly', title: '手动停止', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'cancelled', createdAt: '2026-12-18T00:00:00Z' })
    bus.emit('task.cancelled', { id: 'tk-boot', mode: 'readonly', title: '重启中断', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'cancelled', error: '服务重启，原后台任务已中断', createdAt: '2026-12-18T00:00:00Z' })
    unsub()
    expect(feed).toEqual([{ text: '【中断】重启中断：服务重启，原后台任务已中断', taskId: 'tk-boot' }])
  })

  it('2. detectHallucinatedDispatch catches plain-talk zero-tool promises without false positives', async () => {
    const positives = [
      '好，我去看看这两个项目，有结果叫你。',
      '收到，我这就去查清楚并修好，有结果跟你说。',
      '我先去翻一下配置，查完汇报给你。',
      '我马上去跑一遍测试，跑完发你。',
      '我立刻去核对线上日志，稍后答复你。',
      '我先去排查一下，等会儿告诉你。',
      '收到，我这就去试一下，看完发给你。',
      '收到，我这就去查一下。查完马上告诉你。',
    ]
    for (const msg of positives) {
      expect(detectHallucinatedDispatch(msg, new Set()), msg).toBe(true)
      expect(detectHallucinatedDispatch(msg, new Set(['run_readonly'])), msg).toBe(false)
    }

    const negatives = [
      '好的，已记住你的偏好：以后周报统一用表格发送。',
      '记下了，下次我去查项目时都会先看测试结果。',
      '请问要我去查哪个项目？',
      '需要我先去查一下日志，有结果再告诉你吗？',
      '确认下，是要我先去跑一遍、跑完再发你吗？',
      '尚未派发编码任务，请先确认修改范围。',
      '我还没去查，查完再跟你说。',
      '尚未去试，等确认环境后再告诉你。',
    ]
    for (const msg of negatives) {
      expect(detectHallucinatedDispatch(msg, new Set()), msg).toBe(false)
    }

    // End-to-end promptSessionStreaming retry trigger
    const bus = new RuntimeEventBus()
    const prompts: string[] = []
    let listener: ((ev: unknown) => void) | undefined
    const session = {
      subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
      prompt: async (text: string) => {
        prompts.push(text)
        if (prompts.length === 1) {
          listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '好，我去看看这两个项目，有结果叫你。' } })
          listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } })
        } else {
          listener?.({ type: 'tool_execution_start', toolName: 'run_readonly', toolCallId: 'c1' })
          listener?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已去查了。' } })
          listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } })
        }
      },
    } as never
    const out = await promptSessionStreaming(session, '看看两个项目', bus, 'att-nat', 'boss', () => false)
    expect(prompts).toHaveLength(2)
    expect(out).toBe('已去查了。')
  })

  it('3. Dreamer paraphrasing recent user_direct update skips M6 conflict & audit noise while keeping genuine newer conflicts', async () => {
    const dir = mkTmp('pb-dream-paraphrase-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      ensureSpineSchema(store.db)
      const lock = new GitRepoLock(), memDir = join(dir, 'memory')
      const sink = createGitShardSink({ dir: memDir, lock })
      const appender = createSpineAppender(store, { kick: () => {} })
      const audits: SpineDraft<Record<string, unknown>>[] = []
      let now = new Date('2026-12-18T10:00:02.000Z')
      const writer = new MemoryWriter({ dir: memDir, lock, now: () => now, onAuditEvent: d => audits.push(d) })
      const ftsIndex = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(dir, 'fts.sqlite'), now: () => now })
      await writer.init()
      await ftsIndex.open()

      const refDirect = appender.append({
        id: 'ev-ud-1', at: now.toISOString(), stream: 'memory:m2', type: 'trigger.received',
        source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {},
      })
      const ud = await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_direct', m2Kind: 'preference', topicKey: 'weekly-format',
        sourceRef: refDirect, author: 'user', observedAt: '2026-12-18T10:00:01.000Z',
        statement: '周报统一使用飞书表格形式发送',
      })
      expect(ud.kind).toBe('accepted')

      // Older/same-turn user_direct topic: line.at = 10:00:00Z <= 10:00:01Z + 2000ms
      const t0Ms = Date.parse('2026-12-18T10:00:00.000Z')
      const tNewMs = Date.parse('2026-12-18T10:05:00.000Z')
      const rawEvents = [
        { seq: 1, time: t0Ms, type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '以后周报都改成飞书表格发给我' }], source: { kind: 'user' } } },
        { seq: 2, time: tNewMs, type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '新项目数据库还是改用 Postgres 吧' }], source: { kind: 'user' } } },
      ] as unknown as TraceEvent[]

      // Seed an older user_direct entry at 09:00:00Z for db-engine so seq 2 (10:05:00Z) IS a genuine newer conflict
      await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_direct', m2Kind: 'preference', topicKey: 'db-engine',
        sourceRef: refDirect, author: 'user', observedAt: '2026-12-18T09:00:00.000Z',
        statement: '默认数据库使用 SQLite',
      })

      let mode: 'paraphrase' | 'newer' = 'paraphrase'
      const dreamer = new MemoryDreamer({
        memoryDir: memDir, persistence: makeMockPersistence('s-para', rawEvents), ftsIndex, memory: writer, appender,
        policy: createSecretaryMemoryPolicy('s-para'),
        getCursors: () => store.get(KV.governance.dreamCursors) ?? {},
        saveCursors: c => store.set(KV.governance.dreamCursors, c),
        now: () => now,
        extractFn: async () => mode === 'paraphrase'
          ? { ok: true, model: 'mock/d', candidates: [{ layer: 'm2', m2Kind: 'preference', topicKey: 'weekly-format', statement: '老板偏好周报采用飞书表格发送', sourceSeq: 1, verbatimQuote: '周报都改成飞书表格' }] }
          : { ok: true, model: 'mock/d', candidates: [{ layer: 'm2', m2Kind: 'preference', topicKey: 'db-engine', statement: '新项目数据库改用 Postgres', sourceSeq: 2, verbatimQuote: '还是改用 Postgres' }] },
      })

      const auditStart = audits.length
      const rep1 = await dreamer.runNow({ sessionId: 's-para', force: true, runDeep: false })
      expect(rep1.conflicted).toBe(0)
      expect(rep1.accepted).toBe(0)
      expect(audits.slice(auditStart).some(a => a.type === 'memory.rejected')).toBe(false)
      const ledgerAfter1 = await readMemoryPage(memDir, 'm6/ledger.md')
      expect(ledgerAfter1?.layer === 'm6' ? ledgerAfter1.items : []).toHaveLength(0)

      // Direct writer check returns topic-superseded-by-user-direct without M6 or memory.rejected
      const directSkip = await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'inference', m2Kind: 'preference', topicKey: 'weekly-format',
        sourceRef: refDirect, author: 'consolidator', observedAt: '2026-12-18T10:00:00.000Z',
        verbatimQuote: '周报都改成飞书表格', evidenceText: '以后周报都改成飞书表格发给我',
        statement: '老板偏好周报用飞书表格',
      })
      expect(directSkip).toMatchObject({ kind: 'rejected', reason: 'topic-superseded-by-user-direct' })

      // Newer line vs older user_direct (09:00:00Z < 10:05:00Z - 2s) MUST still raise M6 conflict
      mode = 'newer'
      store.set(KV.governance.dreamCursors, {})
      now = new Date('2026-12-18T10:05:05.000Z')
      const rep2 = await dreamer.runNow({ sessionId: 's-para', force: true, runDeep: false })
      expect(rep2.conflicted).toBe(1)
      const ledgerAfter2 = await readMemoryPage(memDir, 'm6/ledger.md')
      expect(ledgerAfter2?.layer === 'm6' ? ledgerAfter2.items.filter(i => i.kind === 'conflict') : []).toHaveLength(1)
      ftsIndex.close()
    } finally {
      store.close()
    }
  })

  it('4. Proposals use plain Chinese without jargon and dream/attention routes & host hooks emit memory.updated', async () => {
    let dreamPayload = JSON.stringify({ candidates: [] })
    const llmSrv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const textOf = (c: unknown): string => typeof c === 'string'
          ? c
          : Array.isArray(c) ? c.map(b => (b && typeof b === 'object' ? String((b as { text?: unknown }).text ?? '') : '')).join('\n') : ''
        const body = JSON.parse(raw || '{}') as { model?: string; stream?: boolean; messages?: Array<{ role?: string; content?: unknown }> }
        const sys = textOf(body.messages?.find(m => m.role === 'system' || m.role === 'developer')?.content)
        const respondSse = (content: string) => {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
        }
        if (sys.includes('consolidate durable memories') || body.model === 'mock-dream') {
          const userMsg = textOf(body.messages?.find(m => m.role === 'user')?.content)
          const matches = [...userMsg.matchAll(/\[seq=(\d+)[^\]]*\]\s*([^\n]+)/g)]
          const picked = matches.at(-1)
          const reply = picked ? JSON.stringify({
            candidates: [{ layer: 'm1', slug: 'obs', statement: `记录观察：${picked[2]!.trim().slice(0, 18)}`, sourceSeq: Number(picked[1]), verbatimQuote: picked[2]!.trim().slice(0, 6) }],
          }) : dreamPayload
          if (body.stream !== false) { respondSse(reply); return }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'd1', object: 'chat.completion', created: 1, model: 'mock-dream', choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }))
          return
        }
        respondSse('已完成排查：一切配置和依赖均已核对无误。'.repeat(230))
      })
    })
    servers.push(llmSrv)
    const port = await new Promise<number>(r => llmSrv.listen(0, '127.0.0.1', () => r((llmSrv.address() as { port: number }).port)))

    const stateDir = mkTmp('pb-prop-sse-')
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    apps.push(app)
    await app.start(0)
    const baseUrl = app.server.baseUrl()

    // Seed 2 worker.tool_finished error events -> cluster category worker.tool_error -> check proposals summary hides jargon
    app.host.appender.append({
      id: 'err-1', at: '2026-12-18T10:00:00.000Z', stream: 'ticket:t1', type: 'worker.tool_finished',
      source: { kind: 'system', ref: 'trace' }, evidence: [], taint: 'trusted',
      payload: { toolName: 'bash', isError: true, reason: 'command failed', ticketId: 't1' },
    })
    app.host.appender.append({
      id: 'err-2', at: '2026-12-18T10:01:00.000Z', stream: 'ticket:t2', type: 'worker.tool_finished',
      source: { kind: 'system', ref: 'trace' }, evidence: [], taint: 'trusted',
      payload: { toolName: 'bash', isError: true, reason: 'command failed', ticketId: 't2' },
    })
    const propRes = await fetch(`${baseUrl}/api/eval/proposals?minSeen=2`)
    expect(propRes.status).toBe(200)
    const propBody = await propRes.json() as { proposals: Array<{ kind: string; summary: string }> }
    const cand = propBody.proposals.find(p => p.kind === 'deposit_candidate')
    expect(cand).toBeTruthy()
    expect(cand!.summary).toContain('工具执行报错')
    expect(cand!.summary).toContain('建议先以只读观察规则试跑')
    expect(cand!.summary).not.toMatch(/worker\.tool_error|Rung 1|高频摩擦|严禁自动安装/)

    // Track memory.updated bus events
    const memUpdates: Array<Record<string, unknown>> = []
    app.host.bus.subscribe(ev => { if (ev.type === 'memory.updated') memUpdates.push(ev.data as Record<string, unknown>) })

    // POST /api/memory/dream with empty session -> 0 updates -> should NOT emit memory.updated
    const emptyDream = await fetch(`${baseUrl}/api/memory/dream`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'no-such-sess', force: true }),
    })
    expect(emptyDream.status).toBe(200)
    expect(memUpdates).toHaveLength(0)

    // POST /api/memory/attention/:id -> MUST emit memory.updated
    const ref = app.host.appender.append({ id: 'att-seed', stream: 'memory:m6', type: 'trigger.received', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {} })
    const { item } = await app.host.memory.upsertAttention({ kind: 'conflict', question: '确认保留哪一条？', sourceRefs: [ref] })
    const attRes = await fetch(`${baseUrl}/api/memory/attention/${item.id}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'approve' }),
    })
    expect(attRes.status).toBe(200)
    expect(memUpdates).toHaveLength(1)

    // Wire mock LLM & test onTaskDream, onCompactionDream, and POST /api/memory/dream + SSE replay
    app.host.providers.upsertProvider({
      id: 'local', name: 'Local', baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'sk-test',
      models: [{ id: 'mock-coder', name: 'Coder' }, { id: 'mock-dream', name: 'Dream' }],
    })
    app.host.updateSettings({ models: { secretary: { provider: 'local', model: 'mock-coder' }, codingWorker: { provider: 'local', model: 'mock-coder' }, dreamer: { provider: 'local', model: 'mock-dream' } } })
    const workDir = mkTmp('pb-repo-')
    const rec = await app.host.tasks.start({ mode: 'coding', title: '测试做梦推送', prompt: '这是一个足够长的编码提示用于做梦提取验证', cwd: workDir, editMode: 'in-place' })
    const done = await app.host.tasks.waitFor(rec.id)
    expect(done?.status).toBe('completed')
    for (let i = 0; i < 60 && !memUpdates.some(u => u.trigger === 'ticket_end'); i++) await new Promise(r => setTimeout(r, 50))
    expect(memUpdates.some(u => u.trigger === 'ticket_end')).toBe(true)

    const countBeforeManual = memUpdates.length
    app.host.store.set(KV.governance.dreamCursors, {})
    const manualDream = await fetch(`${baseUrl}/api/memory/dream`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: done?.sessionId ?? rec.sessionId, force: true }),
    })
    expect(manualDream.status).toBe(200)
    expect(memUpdates.length).toBeGreaterThan(countBeforeManual)
    expect(memUpdates.at(-1)).toMatchObject({ source: 'dream', trigger: 'manual' })

    // Trigger real session_compact -> onCompactionDream -> memory.updated (trigger: 'compaction')
    await app.host.chat('请记住我的项目代码规范：全部采用严格类型检查与边界校验。')
    await app.host.chat(`第二轮补充说明：${'全部服务依赖配置均已检查完毕。'.repeat(6500)}`)
    await (app.host as unknown as { secretarySession?: { compact: () => Promise<unknown> } }).secretarySession?.compact()
    for (let i = 0; i < 60 && !memUpdates.some(u => u.trigger === 'compaction'); i++) await new Promise(r => setTimeout(r, 50))
    expect(memUpdates.some(u => u.trigger === 'compaction')).toBe(true)

    // Verify SSE endpoint replays memory.updated events
    const ac = new AbortController()
    const sseRes = await fetch(`${baseUrl}/api/events/stream?sinceSeq=0`, { signal: ac.signal })
    const reader = sseRes.body!.getReader()
    const { value } = await reader.read()
    ac.abort()
    const sseText = Buffer.from(value ?? []).toString('utf8')
    expect(sseText).toContain('event: memory.updated')
  })
})
