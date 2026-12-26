import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { attachPiTurnSubscription } from '../src/runtime/direct-threads/pi-driver-helpers.ts'
import { PiDirectDriver } from '../src/runtime/direct-threads/pi-driver.ts'
import type { DirectTurnCallbacks, ThreadRecord } from '../src/runtime/direct-threads/types.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { type TaskRecord } from '../src/runtime/worker-guard.ts'
import { executePiTask } from '../src/runtime/worker-pi-exec.ts'

const temps: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

async function startMockUpstream(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res))
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  const close = () => { srv.closeAllConnections?.(); return new Promise<void>(r => srv.close(() => r())) }
  cleanups.push(close)
  return { url: `http://127.0.0.1:${port}`, close }
}

function sendOaiToolCallSse(res: ServerResponse, model: string, id: string, name: string, args: Record<string, unknown>): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({
    id: 'c-tc', object: 'chat.completion.chunk', created: 1, model,
    choices: [{
      index: 0,
      delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
      finish_reason: null,
    }],
  })}\n\n`)
  res.write(`data: ${JSON.stringify({
    id: 'c-tc', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function sendOaiTextSse(res: ServerResponse, model: string, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify({ id: 'c-txt', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c-txt', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ id: 'c-txt', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!() } catch { /* ignore */ }
  }
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('v8.14 W17 Cluster 2: 直连 Pi 流式错与审批拒绝零改动三态诚实 [MECH-045]', () => {
  it('attachPiTurnSubscription 捕获 assistant message_end stopReason=error/aborted 与 auto_retry_end 失败并在真实 PiDirectDriver 429 时返回 error', async () => {
    let listener: ((ev: unknown) => void) | undefined
    const fakeSession = { subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => {} } } as never
    const cbs: DirectTurnCallbacks = {
      onSessionMeta: () => undefined, onAssistantDelta: () => undefined, onReasoningDelta: () => undefined,
      onToolStart: () => undefined, onToolEnd: () => undefined, onUsage: () => undefined,
    }
    const sub = attachPiTurnSubscription(fakeSession, cbs) as ReturnType<typeof attachPiTurnSubscription> & {
      getError?: () => string | undefined; isAborted?: () => boolean
    }
    listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'pinhaozhan API error (429)' } })
    expect(sub.getError?.()).toBe('pinhaozhan API error (429)')
    expect(sub.isAborted?.()).toBe(false)

    listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } })
    expect(sub.getError?.()).toBeUndefined()

    listener?.({ type: 'auto_retry_end', success: false, finalError: 'rate_limit_exceeded' })
    expect(sub.getError?.()).toBe('rate_limit_exceeded')

    listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted' } })
    expect(sub.isAborted?.()).toBe(true)

    const dir = makeTmp('v814-pi-429-')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const up = await startMockUpstream((_req, _body, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'pinhaozhan API error (429): rate_limit_exceeded', code: 'rate_limit_exceeded' } }))
    })
    const host = await SecretaryHost.create({ stateDir: join(dir, 'state') })
    cleanups.push(() => host.close())
    host.providers.upsertProvider({
      id: 'dom', name: 'Dom', api: 'openai-completions', baseUrl: `${up.url}/v1`, apiKey: 'sk-test-1234',
      models: [{ id: 'doubao-test', name: 'Doubao' }],
    })
    host.updateSettings(SettingsSchema.parse({ models: { codingWorker: { provider: 'dom', model: 'doubao-test' } } }))
    const thread: ThreadRecord = {
      id: 'th-429', title: '429', harness: 'pi', provider: 'dom', model: 'doubao-test',
      workDir: repo, editMode: 'in-place', status: 'idle', canSteer: true, queuedMessages: [],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }
    const driver = new PiDirectDriver({
      thread, stateDir: host.stateDir, sessionsDir: host.sessionsDir, providers: host.providers,
      bus: host.bus, appender: host.appender, rulings: host.rulings, getSettings: () => host.getSettings(),
    })
    cleanups.push(() => driver.dispose())

    const res = await driver.sendTurn({ prompt: '分析代码' }, cbs)
    expect(res.aborted).toBe(false)
    expect(res.error).toBeTruthy()
    expect(res.error).toMatch(/429|rate_limit/i)
  }, 15_000)

  it('executePiTask 在老板拒绝 tool_approval 且零文件修改时诚实失败（非 completed），而在拒绝后安全改写文件时允许完成', async () => {
    const dir = makeTmp('v814-reject-')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'a.txt'), 'init\n', 'utf8')

    let scenario: 'abort-no-edit' | 'pivot-with-edit' = 'abort-no-edit'
    let turn = 0
    const up = await startMockUpstream((_req, _body, res) => {
      turn += 1
      if (turn === 1) {
        sendOaiToolCallSse(res, 'm-test', 'call_bash_1', 'bash', { command: 'rm -rf a.txt' })
        return
      }
      if (scenario === 'pivot-with-edit' && turn === 2) {
        sendOaiToolCallSse(res, 'm-test', 'call_write_2', 'write', { path: 'safe.txt', content: 'safe output\n' })
        return
      }
      sendOaiTextSse(res, 'm-test', scenario === 'abort-no-edit' ? '任务已中止，未执行清理。' : '已改用安全写入完成。')
    })

    const host = await SecretaryHost.create({ stateDir: join(dir, 'state') })
    cleanups.push(() => host.close())
    host.providers.upsertProvider({
      id: 'dom', name: 'Dom', api: 'openai-completions', baseUrl: `${up.url}/v1`, apiKey: 'sk-test-1234',
      models: [{ id: 'm-test', name: 'M' }],
    })
    host.updateSettings(SettingsSchema.parse({ approvalMode: 'always-ask', models: { codingWorker: { provider: 'dom', model: 'm-test' } } }))

    const unsub = host.bus.subscribe(ev => {
      if (ev.type === 'ruling.queued') {
        const d = ev.data as { id?: string; toolName?: string } | undefined
        if (d?.id) queueMicrotask(() => {
          try {
            if (d.toolName === 'write') host.rulings.resolve(d.id!, { decision: 'approve', note: '允许安全写入' })
            else host.rulings.resolve(d.id!, { decision: 'reject', note: '禁止删除' })
          } catch { /* ignore */ }
        })
      }
    })
    cleanups.push(unsub)

    const runCase = (id: string) => executePiTask({
      task: {
        id, mode: 'coding', title: id, prompt: '清理旧文件', workDir: repo,
        editMode: 'in-place', status: 'running', createdAt: new Date().toISOString(),
      } as TaskRecord,
      prompt: '清理旧文件', approvalMode: 'always-ask', verifyCommands: [],
      signal: new AbortController().signal, shutdownSignal: new AbortController().signal,
      maxTurns: 4, maxTokens: 50_000, stateDir: host.stateDir, sessionsDir: host.sessionsDir, memoryDir: host.memoryDir,
      bus: host.bus, appender: host.appender, providers: host.providers, rulings: host.rulings,
      getSettings: () => host.getSettings(), getTask: tid => host.tasks.get(tid),
      upsert: r => r, finishFailed: (init, error) => ({ ...init, status: 'failed', error }),
      isClosed: () => false, now: () => new Date(), diffReviewStage: 'disabled',
      runDiffReview: async () => ({ status: 'ok', verdict: 'approve', summary: 'skip', findings: [] }),
      registerPiSession: () => {}, unregisterPiSession: () => {},
    })

    scenario = 'abort-no-edit'; turn = 0
    const rejectedOut = await runCase('tk-reject-halt')
    expect(rejectedOut.status).toBe('failed')
    expect(rejectedOut.error).toContain('老板拒绝')

    scenario = 'pivot-with-edit'; turn = 0
    const pivotOut = await runCase('tk-reject-pivot')
    expect(pivotOut.status).toBe('completed')
  }, 15_000)
})
