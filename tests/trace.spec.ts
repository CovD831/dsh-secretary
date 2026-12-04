/** Pi 1.8.0 无损轨迹采集、JSONL 持久化转码与记忆/RSI 桥接端到端红绿测试。 */
import { createServer, type Server } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it } from 'vitest'
import { readUnextractedSessionWindow, TranscriptFtsIndex } from '../src/memory/index.ts'
import { createPersistenceSessionReader, joinNativeSessionMetrics } from '../src/rsi/index.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { createTraceRecorderExtension, PiSessionTraceStore } from '../src/trace/index.ts'

const tempDirs: string[] = []
const servers: Server[] = []
afterEach(async () => {
  while (servers.length) await new Promise<void>(r => servers.pop()!.close(() => r()))
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function startMockSseServer(): Promise<{ port: number }> {
  return new Promise(resolve => {
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string }> }
        const toolResults = (body.messages ?? []).filter(m => m.role === 'tool').length
        const send = (chunks: unknown[]) => {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
        }
        const toolChunk = (id: string, callId: string, name: string, args: unknown) => [
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 } },
        ]
        const textChunk = (id: string, text: string) => [
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
          { id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } },
        ]
        if (toolResults === 0) return send(toolChunk('c1', 'call_bad', 'bash', { command: 'rm -rf /tmp/forbidden' }))
        if (toolResults === 1) return send(toolChunk('c2', 'call_edit', 'edit', { path: 'notes.txt', edits: [{ oldText: 'old-val', newText: 'new-val' }] }))
        return send(textChunk('c3', '已完成 notes.txt 修改，密钥不会泄露。'))
      })
    })
    servers.push(srv)
    srv.listen(0, '127.0.0.1', () => resolve({ port: (srv.address() as { port: number }).port }))
  })
}

describe('src/trace Pi 1.8.0 无损轨迹采集与核心资产桥接', () => {
  it('真实 Pi 会话落盘 -> 补全发包与拦截轨迹 -> 无缝桥接 RSI 指标与 Transcript FTS5 召回', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-trace-'))
    tempDirs.push(dir)
    const agentDir = join(dir, 'agent'), workDir = join(dir, 'work'), sessionsDir = join(dir, 'sessions')
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })
    writeFileSync(join(workDir, 'notes.txt'), 'key: old-val\n', 'utf8')

    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const appender = createSpineAppender(store)
    const { port } = await startMockSseServer()

    try {
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, 'auth.json'),
        modelsPath: join(agentDir, 'models.json'),
        allowModelNetwork: false,
        refreshOnCreate: false,
      })
      modelRuntime.registerProvider('mock-byok', {
        name: 'Mock BYOK',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'local-test-key',
        api: 'openai-completions',
        models: [{ id: 'mock-coder', name: 'Mock Coder', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 2048 }],
      })

      const blockExt = {
        name: 'test-blocker',
        factory(pi: { on: Function }) {
          pi.on('tool_call', (ev: { toolName: string; input?: { command?: string } }) => {
            if (ev.toolName === 'bash' && /\brm\s+-rf\b/.test(ev.input?.command ?? '')) {
              return { block: true, reason: 'blocked rm -rf' }
            }
            return undefined
          })
        },
      }
      const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } })
      const loader = new DefaultResourceLoader({
        cwd: workDir, agentDir, settingsManager: settings,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [
          blockExt as never,
          createTraceRecorderExtension({ appender, streamId: 'task:trace-1' }),
        ],
      })
      await loader.reload()

      const sm = SessionManager.create(workDir, sessionsDir)
      const { session } = await createAgentSession({
        cwd: workDir, agentDir, modelRuntime, model: modelRuntime.getModel('mock-byok', 'mock-coder')!,
        tools: ['read', 'edit', 'bash'], resourceLoader: loader, sessionManager: sm, settingsManager: settings,
      })
      await session.prompt('请把 notes.txt 中的 old-val 改为 new-val，并记下码头吊机负责人张工')
      const sessionId = sm.getSessionId()
      session.dispose()

      // 1) PiSessionTraceStore 无损读取并保留 system toolsAdded、edit patch、provider_req、tool_blocked
      const traceStore = new PiSessionTraceStore(sessionsDir)
      const events = await traceStore.readAll(sessionId)
      expect(events).toBeDefined()
      expect(events!.some(e => e.type === 'system/message' && Array.isArray(e.data?.['toolsAdded']))).toBe(true)
      expect(events!.some(e => e.type === 'trace/trace_provider_req')).toBe(true)
      expect(events!.some(e => e.type === 'trace/trace_tool_blocked' && e.data?.['blocked'] === true)).toBe(true)
      const editRes = events!.find(e => e.type === 'tool/result' && (e.data?.['message'] as { toolName?: string } | undefined)?.toolName === 'edit')
      expect((editRes?.data?.['meta'] as { patch?: string } | undefined)?.patch).toContain('+key: new-val')

      // 2) 无缝桥接 RSI joinNativeSessionMetrics
      const reader = createPersistenceSessionReader(traceStore)
      const joined = await joinNativeSessionMetrics([{
        seq: 1, id: 'ev-done', at: new Date().toISOString(), stream: 'task:trace-1', type: 'ticket.ended',
        evidence: [{ kind: 'event', ref: `session:${sessionId}` }], payload: { outcome: 'completed' },
      }], reader)
      expect(joined[0]?.toolCalls).toBe(2)
      expect(joined[0]?.tokens?.totalTokens).toBeGreaterThanOrEqual(180)
      expect(joined[0]?.steps?.some(s => s.phase === 'edit')).toBe(true)

      // 3) 无缝桥接 Memory session-window 与 TranscriptFtsIndex 检索
      const windowSlice = await readUnextractedSessionWindow(traceStore, sessionId, { afterSeq: -1 })
      expect(windowSlice.lines.some(l => l.text.includes('张工'))).toBe(true)
      const tFts = new TranscriptFtsIndex({ dbPath: join(dir, 'tfts.sqlite') })
      const synced = await tFts.syncSession(traceStore, sessionId, 'private')
      expect(synced.indexed).toBeGreaterThanOrEqual(2)
      const hits = await tFts.search('张工 吊机', { role: 'secretary', maxClearance: 'private' })
      expect(hits.length).toBeGreaterThanOrEqual(1)
      tFts.close()
    } finally {
      store.close()
    }
  })
})
