/** v7.8 切片 A 红绿验收：总秘秒回（先声夺人 + terminate:true 同轮收口）、bossEntry 提前落库与按需延迟 prepare。 */
import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildThreadSecretaryTools } from '../src/runtime/direct-threads/secretary-tools.ts'
import { DirectThreadManager } from '../src/runtime/direct-threads/manager.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { hasAssistantPreamble } from '../src/runtime/secretary-preamble.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { SecretaryHttpServer } from '../src/server/http-server.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'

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

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'README.md'), '# demo\n', 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

describe('v7.8 instant ack preamble, eager boss feed & deferred prepare', () => {
  it('覆盖 hasAssistantPreamble、条件式 terminate:true（6 场景）与后台任务正常完工', async () => {
    expect(hasAssistantPreamble(undefined)).toBe(false)
    expect(hasAssistantPreamble({ sessionManager: { getBranch: () => [{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '  好的  ' }] } }] } })).toBe(false)
    expect(hasAssistantPreamble({ sessionManager: { getBranch: () => [{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '好，我去看看' }] } }] } })).toBe(true)

    const dir = mkTmp('v78-preamble-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'work')
    initGitRepo(workDir)

    let secCalls = 0
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const messages = body.messages ?? []
        const userTexts = messages.filter(m => m.role === 'user').map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        const lastUser = userTexts.filter(t => !t.includes('[本轮动态上下文]')).at(-1) ?? ''
        const last = messages.at(-1)

        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        const done = () => { if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end() } }

        if (body.model === 'fast-m') {
          emit({ role: 'assistant', content: '后台执行完成' })
          emit({}, 'stop'); done(); return
        }

        secCalls++
        if (lastUser.includes('CASE_1_RO_PREAMBLE')) {
          if (last?.role === 'tool') { emit({ role: 'assistant', content: 'SHOULD_NOT_RUN_ROUND_2' }); emit({}, 'stop'); done(); return }
          emit({ role: 'assistant', content: '好，我去帮你看下这个项目。', tool_calls: [{ index: 0, id: 'c_ro_1', type: 'function', function: { name: 'run_readonly', arguments: JSON.stringify({ title: '查项目', prompt: '查看README', workspace: 'demo' }) } }] })
          emit({}, 'tool_calls'); done(); return
        }
        if (lastUser.includes('CASE_2A_TASK_PREAMBLE')) {
          if (last?.role === 'tool') { emit({ role: 'assistant', content: 'SHOULD_NOT_RUN_ROUND_2' }); emit({}, 'stop'); done(); return }
          emit({ role: 'assistant', content: '收到，我这就安排改好它。', tool_calls: [{ index: 0, id: 'c_task_1', type: 'function', function: { name: 'run_task', arguments: JSON.stringify({ title: '改代码', prompt: '更新README', workspace: 'demo' }) } }] })
          emit({}, 'tool_calls'); done(); return
        }
        if (lastUser.includes('CASE_2B_THREAD_PREAMBLE')) {
          if (last?.role === 'tool') { emit({ role: 'assistant', content: 'SHOULD_NOT_RUN_ROUND_2' }); emit({}, 'stop'); done(); return }
          emit({ role: 'assistant', content: '行，我开个工位跟进这件事。', tool_calls: [{ index: 0, id: 'c_th_1', type: 'function', function: { name: 'thread_dispatch', arguments: JSON.stringify({ title: '跟进', prompt: '检查README', workspace: 'demo' }) } }] })
          emit({}, 'tool_calls'); done(); return
        }
        if (lastUser.includes('CASE_3_RO_NO_PREAMBLE')) {
          if (last?.role === 'tool') { emit({ role: 'assistant', content: '已帮你安排查看。' }); emit({}, 'stop'); done(); return }
          emit({ role: 'assistant', tool_calls: [{ index: 0, id: 'c_ro_3', type: 'function', function: { name: 'run_readonly', arguments: JSON.stringify({ title: '无前缀查', prompt: '查看README', workspace: 'demo' }) } }] })
          emit({}, 'tool_calls'); done(); return
        }
        if (lastUser.includes('CASE_4_MIXED_MEM_RO')) {
          if (last?.role === 'tool') { emit({ role: 'assistant', content: '记忆和排查都已安排。' }); emit({}, 'stop'); done(); return }
          emit({
            role: 'assistant',
            tool_calls: [
              { index: 0, id: 'c_mem_4', type: 'function', function: { name: 'memory_recall', arguments: JSON.stringify({ query: 'demo' }) } },
              { index: 1, id: 'c_ro_4', type: 'function', function: { name: 'run_readonly', arguments: JSON.stringify({ title: '混调查', prompt: '查看README', workspace: 'demo' }) } },
            ],
          })
          emit({}, 'tool_calls'); done(); return
        }
        if (lastUser.includes('CASE_5_THREAD_FAIL_PREAMBLE')) {
          if (last?.role === 'tool') { emit({ role: 'assistant', content: '刚才那个工位没找到，我换个方式处理。' }); emit({}, 'stop'); done(); return }
          emit({ role: 'assistant', content: '好，我继续跟进这个工位。', tool_calls: [{ index: 0, id: 'c_th_fail', type: 'function', function: { name: 'thread_dispatch', arguments: JSON.stringify({ threadId: 'th-missing-999', prompt: '继续' }) } }] })
          emit({}, 'tool_calls'); done(); return
        }
        if (lastUser.includes('CASE_6_RO_WAIT_INLINE')) {
          if (last?.role === 'tool') { emit({ role: 'assistant', content: `内联完成：${String(last.content).slice(0, 40)}` }); emit({}, 'stop'); done(); return }
          emit({ role: 'assistant', content: '稍等，我马上帮你看一眼。', tool_calls: [{ index: 0, id: 'c_ro_inline', type: 'function', function: { name: 'run_readonly', arguments: JSON.stringify({ title: '内联查', prompt: '查看README', workspace: 'demo', waitInline: true }) } }] })
          emit({}, 'tool_calls'); done(); return
        }
        emit({ role: 'assistant', content: 'ok' }); emit({}, 'stop'); done()
      })
    })
    servers.push(srv)
    const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    let threads: DirectThreadManager | undefined
    const host = await SecretaryHost.create({
      stateDir,
      getExtraSecretaryTools: () => buildThreadSecretaryTools(() => threads, () => host.getPinnedWorkspaceId()),
    })
    threads = new DirectThreadManager({
      stateDir, sessionsDir: join(stateDir, 'sessions'), store: host.store, appender: host.appender,
      bus: host.bus, providers: host.providers, rulings: host.rulings, attachments: host.attachments,
      getSettings: () => host.getSettings(),
    })
    try {
      host.providers.upsertProvider({
        id: 'local', name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test-1234',
        models: [{ id: 'sec-m', name: 'Sec' }, { id: 'fast-m', name: 'Fast' }],
      })
      host.updateSettings({
        briefingMode: 'receipt',
        models: { secretary: { provider: 'local', model: 'sec-m' }, fastWorker: { provider: 'local', model: 'fast-m' }, codingWorker: { provider: 'local', model: 'fast-m' } },
        workspaces: [{ id: 'demo', repository: workDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place' }],
      })

      // 1) preamble + run_readonly -> 1 LLM call, reply equals preamble, task still completes
      secCalls = 0
      const r1 = await host.chat('CASE_1_RO_PREAMBLE')
      expect(secCalls).toBe(1)
      expect(r1.replyEntry.text).toBe('好，我去帮你看下这个项目。')
      for (let i = 0; i < 60 && host.tasks.list().every(t => t.status === 'running' || t.status === 'queued'); i++) {
        await new Promise(r => setTimeout(r, 40))
      }
      expect(host.tasks.list().some(t => t.title === '查项目' && t.status === 'completed')).toBe(true)

      // 2a) preamble + run_task -> 1 LLM call
      secCalls = 0
      const r2a = await host.chat('CASE_2A_TASK_PREAMBLE')
      expect(secCalls).toBe(1)
      expect(r2a.replyEntry.text).toBe('收到，我这就安排改好它。')

      // 2b) preamble + thread_dispatch(ok: true) -> 1 LLM call
      secCalls = 0
      const r2b = await host.chat('CASE_2B_THREAD_PREAMBLE')
      expect(secCalls).toBe(1)
      expect(r2b.replyEntry.text).toBe('行，我开个工位跟进这件事。')

      // 3) no preamble + run_readonly -> 2 LLM calls
      secCalls = 0
      const r3 = await host.chat('CASE_3_RO_NO_PREAMBLE')
      expect(secCalls).toBe(2)
      expect(r3.replyEntry.text).toBe('已帮你安排查看。')

      // 4) memory_recall + run_readonly -> 2 LLM calls
      secCalls = 0
      const r4 = await host.chat('CASE_4_MIXED_MEM_RO')
      expect(secCalls).toBe(2)
      expect(r4.replyEntry.text).toBe('记忆和排查都已安排。')

      // 5) preamble + thread_dispatch(ok: false) -> 2 LLM calls (never terminate on failure)
      secCalls = 0
      const r5 = await host.chat('CASE_5_THREAD_FAIL_PREAMBLE')
      expect(secCalls).toBe(2)
      expect(r5.replyEntry.text).toBe('好，我继续跟进这个工位。\n\n刚才那个工位没找到，我换个方式处理。')

      // 6) preamble + run_readonly(waitInline: true) completing before timeout -> 2 LLM calls
      secCalls = 0
      const r6 = await host.chat('CASE_6_RO_WAIT_INLINE')
      expect(secCalls).toBe(2)
      expect(r6.replyEntry.text).toContain('内联完成：')
    } finally {
      await threads.close()
      await host.close()
    }
  }, 30_000)

  it('7) clientMsgId 透传到 bossEntry.meta.clientMsgId 且在 ensureSecretarySession 启动前已广播 feed.appended', async () => {
    const dir = mkTmp('v78-eager-feed-')
    const stateDir = join(dir, 'state')
    const srv = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`data: ${JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: 'sec-m', choices: [{ index: 0, delta: { role: 'assistant', content: '收到' }, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(srv)
    const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    let threads: DirectThreadManager | undefined
    const host = await SecretaryHost.create({
      stateDir,
      getExtraSecretaryTools: () => buildThreadSecretaryTools(() => threads, () => host.getPinnedWorkspaceId()),
    })
    threads = new DirectThreadManager({
      stateDir, sessionsDir: join(stateDir, 'sessions'), store: host.store, appender: host.appender,
      bus: host.bus, providers: host.providers, rulings: host.rulings, attachments: host.attachments,
      getSettings: () => host.getSettings(),
    })
    try {
      host.providers.upsertProvider({
        id: 'local', name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test-1234',
        models: [{ id: 'sec-m', name: 'Sec' }],
      })
      host.updateSettings({ models: { secretary: { provider: 'local', model: 'sec-m' } } })

      const events: string[] = []
      let feedAppendedBeforeSession = false
      const origEnsure = (host as unknown as { ensureSecretarySession: () => Promise<unknown> }).ensureSecretarySession.bind(host)
      ;(host as unknown as { ensureSecretarySession: () => Promise<unknown> }).ensureSecretarySession = async () => {
        events.push('ensureSecretarySession')
        feedAppendedBeforeSession = events.includes('feed.appended')
        return origEnsure()
      }

      const unsub = host.bus.subscribe(ev => {
        if (ev.type === 'feed.appended') events.push('feed.appended')
        if (ev.type === 'chat.started') events.push('chat.started')
      })

      const httpSrv = new SecretaryHttpServer({ host, listenHost: '127.0.0.1' })
      await httpSrv.start(0)
      let payload: { bossEntry: { meta?: { clientMsgId?: string } } }
      try {
        const res = await fetch(`${httpSrv.baseUrl()}/api/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: '你好', clientMsgId: 'cli-msg-001' }),
        })
        expect(res.status).toBe(200)
        payload = await res.json() as { bossEntry: { meta?: { clientMsgId?: string } } }
      } finally {
        unsub()
        await httpSrv.close()
      }

      expect(payload.bossEntry.meta?.clientMsgId).toBe('cli-msg-001')
      expect(feedAppendedBeforeSession).toBe(true)
      expect(events.indexOf('feed.appended')).toBeLessThan(events.indexOf('ensureSecretarySession'))
      expect(events.indexOf('ensureSecretarySession')).toBeLessThan(events.indexOf('chat.started'))
    } finally {
      await threads.close()
      await host.close()
    }
  }, 15_000)

  it('8) thread_dispatch 遇慢 ws.prepare (sleep 1.2) 时 <400ms 立即返回，且中途 abort 可干净中止不启动 AI 回合', async () => {
    const dir = mkTmp('v78-defer-prepare-')
    const stateDir = join(dir, 'state')
    const repoDir = join(dir, 'repo')
    initGitRepo(repoDir)
    mkdirSync(stateDir, { recursive: true })

    const store = new StateStore(join(stateDir, 'state.db'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const providers = await ProviderManager.create(stateDir)
    const rulings = new RulingManager(store, appender, bus)
    const attachments = new AttachmentStore(stateDir)
    let prepareCmd = 'sleep 1.2'
    const getSettings = (): Settings => ({
      ...SettingsSchema.parse({}),
      workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', prepare: prepareCmd }],
    })

    let turnStarted = false
    const endedOutcomes: Array<{ status: string; error?: string }> = []
    const mgr = new DirectThreadManager({
      stateDir, sessionsDir: join(stateDir, 'sessions'), store, appender, bus, providers, rulings, attachments,
      getSettings,
      onTurnEnded: (rec, outcome) => { endedOutcomes.push({ status: rec.status, ...(outcome.error ? { error: outcome.error } : {}) }) },
      createDriverOverride: rec => ({
        harness: rec.harness, canSteer: true, isBusy: () => false,
        sendTurn: async () => { turnStarted = true; return { assistantText: 'done' } },
        abort: async () => true, dispose: async () => undefined,
      }),
    })

    try {
      const dispatchTool = buildThreadSecretaryTools(() => mgr, () => 'demo').find(t => t.name === 'thread_dispatch')!
      const t0 = Date.now()
      const res = await dispatchTool.execute('call_td_1', { title: '慢准备工位', prompt: '修一下问题', workspace: 'demo' }, undefined, undefined, undefined as never)
      const elapsedMs = Date.now() - t0
      expect(elapsedMs).toBeLessThan(400)
      const details = res.details as { ok?: boolean; error?: string; thread?: { id: string } }
      expect(details, `thread_dispatch failed: ${details.error}`).toMatchObject({ ok: true })
      const threadId = details.thread!.id

      const aborted = await mgr.abort(threadId)
      expect(aborted).toBe(true)
      await new Promise(r => setTimeout(r, 150))
      expect(turnStarted).toBe(false)
      expect(mgr.get(threadId)?.status).toBe('idle')

      // prepare 失败场景：不启动驱动回合，状态落为 error 且触发 onTurnEnded
      prepareCmd = 'exit 1'
      const failTh = await mgr.create({ title: '失败准备工位', promptHint: '测试失败', workspaceId: 'demo', deferPrepare: true })
      await mgr.sendMessage(failTh.id, { text: '开始执行', delivery: 'auto', origin: 'secretary' })
      for (let i = 0; i < 40 && mgr.get(failTh.id)?.status === 'running'; i++) await new Promise(r => setTimeout(r, 30))
      expect(turnStarted).toBe(false)
      expect(mgr.get(failTh.id)?.status).toBe('error')
      expect(mgr.getTimeline(failTh.id).rows.some(r => r.item.kind === 'error')).toBe(true)
      expect(endedOutcomes.some(o => o.status === 'error' && Boolean(o.error))).toBe(true)
    } finally {
      await mgr.close()
      await flusher.flush().catch(() => undefined)
      store.close()
    }
  }, 15_000)
})
