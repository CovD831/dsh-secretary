import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { clearHarnessProbeCache, probeHarnesses, runExternalWorker } from '../src/runtime/cli-adapters/registry.ts'
import { detectQuotaError } from '../src/runtime/cli-adapters/sandbox-cli.ts'
import type { ExternalTokenUsage, ExternalToolEvent } from '../src/runtime/cli-adapters/types.ts'
import { createExternalTraceRecorder } from '../src/trace/external-recorder.ts'
import { PiSessionTraceStore } from '../src/trace/pi-adapter.ts'

const temps: string[] = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function writeMockCli(dir: string, name: string, body: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/usr/bin/env node\n${body}\n`, 'utf8')
  chmodSync(p, 0o755)
  return p
}

afterEach(() => {
  clearHarnessProbeCache()
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Stage 5B P1-3: 外部 CLI 瘦身、实时流、限流/PGID、轨迹落盘与 60s 探测缓存', () => {
  it('claude-adapter: 瘦身参数、无 --max-turns、BYOK 不自动 --bare（strictIsolation 显式开启）、增量流与 tool_result', async () => {
    const dir = mkTmp('s5b-cl-flags-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    const argsLog = join(dir, 'args.json')

    const mockClaude = writeMockCli(dir, 'mock-claude', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-s5b-1' }));
      console.log(JSON.stringify({ type: 'stream_event', session_id: 'cl-s5b-1', event: { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } } }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'src/a.ts' } } } }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hel' } } }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'src/a.ts' } },
        { type: 'text', text: 'hello' },
      ] } }));
      console.log(JSON.stringify({ type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'tu-1', is_error: false, content: 'file content ok' },
      ] } }));
      console.log(JSON.stringify({
        type: 'result', subtype: 'success', is_error: false, session_id: 'cl-s5b-1',
        result: 'hello', total_cost_usd: 0.02,
        usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 15, cache_creation_input_tokens: 30 },
      }));
    `)

    const tools: ExternalToolEvent[] = []
    const texts: string[] = []
    const usages: ExternalTokenUsage[] = []
    const pgids: number[] = []
    const sessionIds: string[] = []

    const roRes = await runExternalWorker({
      harness: 'claude',
      taskId: 't-ro',
      mode: 'readonly',
      workDir,
      tempDir: dir,
      prompt: 'inspect',
      maxTurns: 3,
      env: { ANTHROPIC_API_KEY: 'sk-ant-test-key' },
      config: { command: mockClaude },
      onTool: e => tools.push(e),
      onText: t => texts.push(t),
      onUsage: u => usages.push(u),
      onPgid: p => pgids.push(p),
      onSessionId: s => sessionIds.push(s),
    })

    const roArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[]
    expect(roArgs).not.toContain('--strict-mcp-config')
    expect(roArgs).not.toContain('--disable-slash-commands')
    expect(roArgs).toContain('--include-partial-messages')
    expect(roArgs).toContain('--no-session-persistence')
    expect(roArgs[roArgs.indexOf('--tools') + 1]).toBe('Read,Grep,Glob')
    expect(roArgs).not.toContain('--bare')
    expect(roArgs).not.toContain('--max-turns')

    expect(pgids.length).toBe(1)
    expect(pgids[0]).toBeGreaterThan(0)
    expect(sessionIds).toEqual(['cl-s5b-1'])
    expect(texts.join('')).toBe('hello')
    expect(tools).toEqual([
      { phase: 'start', name: 'Read', summary: 'src/a.ts' },
      { phase: 'end', name: 'Read', summary: 'file content ok', isError: false },
    ])
    expect(roRes.tokens).toEqual({ input: 100, output: 25, cachedInput: 15, cacheWrite: 30, total: 170 })
    expect(usages.at(-1)).toEqual(roRes.tokens)

    // OAuth 订阅或 --settings overlay 不得传入 --bare，coding 模式不传 --tools / --no-session-persistence
    await runExternalWorker({
      harness: 'claude',
      taskId: 't-oauth',
      mode: 'coding',
      workDir,
      tempDir: dir,
      prompt: 'code',
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-tok', ANTHROPIC_API_KEY: 'ignored' },
      config: { command: mockClaude },
    })
    const oauthArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[]
    expect(oauthArgs).not.toContain('--bare')
    expect(oauthArgs).not.toContain('--tools')
    expect(oauthArgs).not.toContain('--no-session-persistence')

    await runExternalWorker({
      harness: 'claude',
      taskId: 't-overlay',
      mode: 'coding',
      workDir,
      tempDir: dir,
      prompt: 'overlay',
      env: { ANTHROPIC_BASE_URL: 'https://relay.example.com', ANTHROPIC_AUTH_TOKEN: 'tok' },
      config: { command: mockClaude },
    })
    const overlayArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[]
    expect(overlayArgs).toContain('--settings')
    expect(overlayArgs).not.toContain('--bare')
  })

  it('claude-adapter: 流式 maxTurns 与 maxTokens 超限触发进程组中止并返回熔断状态', async () => {
    const dir = mkTmp('s5b-cl-guard-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const mockLoop = writeMockCli(dir, 'mock-claude-loop', `
      const prompt = process.argv[process.argv.length - 1];
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-guard-1' }));
      if (prompt === 'many-turns') {
        for (let i = 1; i <= 5; i++) {
          console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'turn' + i + ' ' }], usage: { input_tokens: 10, output_tokens: 5 } } }));
        }
        setTimeout(() => process.exit(0), 5000);
      } else {
        console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'heavy' }], usage: { input_tokens: 300, output_tokens: 250 } } }));
        setTimeout(() => process.exit(0), 5000);
      }
    `)

    const turnRes = await runExternalWorker({
      harness: 'claude',
      taskId: 't-turns',
      mode: 'readonly',
      workDir,
      prompt: 'many-turns',
      maxTurns: 2,
      config: { command: mockLoop },
    })
    expect(turnRes.turnsExceeded).toBe(true)
    expect(turnRes.exitCode).not.toBe(0)
    expect(turnRes.summary).toContain('turn1')
    expect(turnRes.tokens?.total).toBeGreaterThan(0)

    const budgetRes = await runExternalWorker({
      harness: 'claude',
      taskId: 't-budget',
      mode: 'readonly',
      workDir,
      prompt: 'heavy-budget',
      maxTokens: 400,
      config: { command: mockLoop },
    })
    expect(budgetRes.budgetExceeded).toBe(true)
    expect(budgetRes.exitCode).not.toBe(0)
    expect(budgetRes.tokens?.total).toBe(550)

    // message_start + message_delta + 同 message.id 多条 assistant 不重计回合/Token，且 cachedInput 不误触发 maxTokens
    const mockDedup = writeMockCli(dir, 'mock-claude-dedup', `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-dedup-1' }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 5000 } } } }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 20 } } }));
      console.log(JSON.stringify({ type: 'assistant', message: { id: 'msg-1', content: [{ type: 'text', text: 'part1' }], usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5000 } } }));
      console.log(JSON.stringify({ type: 'assistant', message: { id: 'msg-1', content: [{ type: 'tool_use', id: 'tu-d1', name: 'Read', input: { file_path: 'a.ts' } }], usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5000 } } }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 80, output_tokens: 1, cache_read_input_tokens: 5000 } } } }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 30 } } }));
      console.log(JSON.stringify({ type: 'assistant', message: { id: 'msg-2', content: [{ type: 'text', text: ' part2' }], usage: { input_tokens: 80, output_tokens: 30, cache_read_input_tokens: 5000 } } }));
    `)
    const dedupRes = await runExternalWorker({
      harness: 'claude',
      taskId: 't-dedup',
      mode: 'readonly',
      workDir,
      prompt: 'dedup',
      maxTurns: 2,
      maxTokens: 300,
      config: { command: mockDedup },
    })
    expect(dedupRes.exitCode).toBe(0)
    expect(dedupRes.turnsExceeded).toBeUndefined()
    expect(dedupRes.budgetExceeded).toBeUndefined()
    expect(dedupRes.tokens).toEqual({ input: 180, output: 50, cachedInput: 10000, total: 10230 })
  })

  it('detectQuotaError 与 codex/acp 适配器限流、PGID、onUsage、预算熔断联动', async () => {
    expect(detectQuotaError('HTTP 429 Too Many Requests; retry-after: 12')).toEqual({
      retryAfterMs: 12_000,
      reason: 'HTTP 429 Too Many Requests; retry-after: 12',
    })
    expect(detectQuotaError('529 overloaded_error retry-after-ms: 1500')).toEqual({
      retryAfterMs: 1500,
      reason: '529 overloaded_error retry-after-ms: 1500',
    })
    expect(detectQuotaError('rate_limit reached, try again in 5s')).toEqual({
      retryAfterMs: 5000,
      reason: 'rate_limit reached, try again in 5s',
    })
    expect(detectQuotaError('normal syntax error')).toBeUndefined()

    const dir = mkTmp('s5b-cx-acp-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const mockCodex = writeMockCli(dir, 'mock-codex-s5b', `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } }));
        else if (msg.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-s5b' } } }));
        else if (msg.method === 'turn/start') {
          const text = msg.params.input[0].text;
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } }));
          if (text === 'rate-limit') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-s5b', turn: { id: 'turn-1', status: 'failed', error: { message: '429 rate_limit exceeded, retry-after: 8' } } } }) + '\\n', () => process.exit(1));
            return;
          }
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'ok' } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-s5b', turnId: 'turn-1', tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 30, outputTokens: 20, totalTokens: 120 } } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-s5b', turnId: 'turn-1', tokenUsage: { total: { inputTokens: 150, cachedInputTokens: 40, outputTokens: 30, totalTokens: 180 } } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-s5b', turn: { id: 'turn-1', status: 'completed' } } }));
        }
      });
    `)

    const cxUsages: ExternalTokenUsage[] = []
    const cxPgids: number[] = []
    const cxOk = await runExternalWorker({
      harness: 'codex',
      taskId: 't-cx-ok',
      mode: 'readonly',
      workDir,
      prompt: 'run',
      config: { command: mockCodex },
      onUsage: u => cxUsages.push(u),
      onPgid: p => cxPgids.push(p),
    })
    expect(cxPgids.length).toBe(1)
    expect(cxUsages.length).toBe(2)
    expect(cxOk.tokens).toEqual({ input: 110, output: 30, cachedInput: 40, total: 180 })

    const cxQuota = await runExternalWorker({
      harness: 'codex',
      taskId: 't-cx-429',
      mode: 'readonly',
      workDir,
      prompt: 'rate-limit',
      config: { command: mockCodex },
    })
    expect(cxQuota.quotaLimited?.retryAfterMs).toBe(8000)

    const mockAcp = writeMockCli(dir, 'mock-acp-s5b', `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
        } else if (msg.method === 'session/new') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-s5b-1' } }));
        } else if (msg.method === 'session/prompt') {
          const text = msg.params.prompt[0].text;
          if (text === 'overloaded') {
            console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: '529 overloaded retry-after: 3' } }));
            return;
          }
          console.log(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'acp-ok' } } },
          }));
          console.log(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 15 } },
          }));
        }
      });
    `)

    const acpUsages: ExternalTokenUsage[] = []
    const acpPgids: number[] = []
    const acpOk = await runExternalWorker({
      harness: 'opencode',
      taskId: 't-acp-ok',
      mode: 'readonly',
      workDir,
      prompt: 'hello',
      config: { command: mockAcp },
      onUsage: u => acpUsages.push(u),
      onPgid: p => acpPgids.push(p),
    })
    expect(acpPgids.length).toBe(1)
    expect(acpOk.exitCode).toBe(0)
    expect(acpOk.tokens).toEqual({ input: 40, output: 15, total: 55 })
    expect(acpUsages).toEqual([{ input: 40, output: 15, total: 55 }])

    const acpQuota = await runExternalWorker({
      harness: 'opencode',
      taskId: 't-acp-529',
      mode: 'readonly',
      workDir,
      prompt: 'overloaded',
      config: { command: mockAcp },
    })
    expect(acpQuota.exitCode).not.toBe(0)
    expect(acpQuota.quotaLimited?.retryAfterMs).toBe(3000)
  })

  it('ExternalTraceRecorder: 落盘 JSONL 兼容 PiSessionTraceStore 并脱敏密钥', async () => {
    const dir = mkTmp('s5b-trace-')
    const traceFile = join(dir, 'ext-sess-1.jsonl')
    const rec = createExternalTraceRecorder({
      sessionId: 'ext-sess-1',
      workDir: dir,
      harness: 'claude',
      model: 'claude-sonnet-4-6',
      filePath: traceFile,
    })

    rec.recordUserPrompt('check sk-ant-secret-1234567890abcdef')
    rec.recordToolEvent({ phase: 'start', name: 'Read', summary: 'README.md' })
    rec.recordToolEvent({ phase: 'end', name: 'Read', summary: 'ok', isError: false })
    rec.recordFinish({
      summary: 'all good',
      exitCode: 0,
      externalSessionId: 'cl-ext-1',
      tokens: { input: 50, output: 10, cachedInput: 5, cacheWrite: 15, total: 80 },
      costTotal: 0.005,
    })

    const rawText = readFileSync(traceFile, 'utf8')
    expect(rawText).not.toContain('sk-ant-secret-1234567890abcdef')

    const store = new PiSessionTraceStore(dir)
    const events = await store.readAll('ext-sess-1')
    expect(events).toBeDefined()
    expect(events!.some(e => e.type === 'session/header' && e.data?.['id'] === 'ext-sess-1')).toBe(true)
    expect(events!.some(e => e.type === 'user/message')).toBe(true)
    expect(events!.some(e => e.type === 'trace/trace_tool_call' && e.data?.['toolName'] === 'Read')).toBe(true)
    expect(events!.some(e => e.type === 'tool/result')).toBe(true)
    expect(events!.some(e => e.type === 'assistant/message')).toBe(true)
    expect(events!.some(e => e.type === 'session/usage')).toBe(true)
    expect(events!.some(e => e.type === 'trace/trace_external_finish' && e.data?.['exitCode'] === 0)).toBe(true)
  })

  it('probeHarnesses: 60s TTL 缓存命中、不同 overrides 隔离与 forceRefresh 穿透', async () => {
    const dir = mkTmp('s5b-probe-')
    const countFile = join(dir, 'probe-count.txt')
    writeFileSync(countFile, '0', 'utf8')

    const mockProbe = writeMockCli(dir, 'mock-probe-cli', `
      const fs = require('node:fs');
      const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1;
      fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
      console.log('1.0.' + n);
    `)

    const overrides = {
      claude: { command: mockProbe },
      codex: { enabled: false },
      dsh: { enabled: false },
      opencode: { enabled: false },
      agy: { enabled: false },
      gemini: { enabled: false },
    }

    const r1 = await probeHarnesses(overrides)
    expect(r1.find(h => h.id === 'claude')?.version).toBe('1.0.1')
    expect(readFileSync(countFile, 'utf8')).toBe('1')

    // 命中 60s 缓存，不再执行子进程探测
    const r2 = await probeHarnesses(overrides)
    expect(r2.find(h => h.id === 'claude')?.version).toBe('1.0.1')
    expect(readFileSync(countFile, 'utf8')).toBe('1')

    // forceRefresh: true 强制重新探测
    const r3 = await probeHarnesses(overrides, { forceRefresh: true })
    expect(r3.find(h => h.id === 'claude')?.version).toBe('1.0.2')
    expect(readFileSync(countFile, 'utf8')).toBe('2')

    // clearHarnessProbeCache 清空后重新探测
    clearHarnessProbeCache()
    const r4 = await probeHarnesses(overrides)
    expect(r4.find(h => h.id === 'claude')?.version).toBe('1.0.3')
  })

  it('B2 & M2: 成功退出不标 quotaLimited，且 claude 迟到 message_delta 不重复叠加', async () => {
    const dir = mkTmp('s5b-b2-m2-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const mockClaudeOk = writeMockCli(dir, 'mock-cl-retry-ok', `
      console.error('Attempt 1 failed with status 429. Retrying...');
      console.log(JSON.stringify({ type: 'system', subtype: 'api_retry', attempt: 1, error: '429 rate_limit' }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-late-1', usage: { input_tokens: 100, output_tokens: 1 } } } }));
      console.log(JSON.stringify({ type: 'assistant', message: { id: 'msg-late-1', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 100, output_tokens: 20 } } }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 999 } } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 100, output_tokens: 20 } }));
    `)
    const clUsages: ExternalTokenUsage[] = []
    const clRes = await runExternalWorker({
      harness: 'claude',
      taskId: 't-b2-cl',
      mode: 'readonly',
      workDir,
      prompt: 'ok',
      maxTokens: 500,
      config: { command: mockClaudeOk },
      onUsage: u => clUsages.push(u),
    })
    expect(clRes.exitCode).toBe(0)
    expect(clRes.quotaLimited).toBeUndefined()
    expect(clRes.budgetExceeded).toBeUndefined()
    expect(clUsages.every(u => (u.total ?? 0) <= 120)).toBe(true)

    const mockCodexOk = writeMockCli(dir, 'mock-cx-retry-ok', `
      console.error('429 rate_limit transient warning, retrying');
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } }));
        else if (msg.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-ok' } } }));
        else if (msg.method === 'turn/start') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'ok' } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-ok', turnId: 'turn-1', tokenUsage: { total: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-ok', turn: { id: 'turn-1', status: 'completed' } } }));
        }
      });
    `)
    const cxRes = await runExternalWorker({ harness: 'codex', taskId: 't-b2-cx', mode: 'readonly', workDir, prompt: 'ok', config: { command: mockCodexOk } })
    expect(cxRes.exitCode).toBe(0)
    expect(cxRes.quotaLimited).toBeUndefined()

    const mockAcpOk = writeMockCli(dir, 'mock-acp-retry-ok', `
      console.error('Attempt 1 failed with status 429. Retrying...');
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
        else if (msg.method === 'session/new') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-ok' } }));
        else if (msg.method === 'session/prompt') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
      });
    `)
    const acpRes = await runExternalWorker({ harness: 'gemini', taskId: 't-b2-acp', mode: 'readonly', workDir, prompt: 'ok', config: { command: mockAcpOk } })
    expect(acpRes.exitCode).toBe(0)
    expect(acpRes.quotaLimited).toBeUndefined()
  })
})
