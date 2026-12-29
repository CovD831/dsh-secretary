import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { inspectLocalHarnessConfig } from '../src/runtime/cli-adapters/local-config.ts'
import { buildCliSandboxProfile, spawnSandboxedCli } from '../src/runtime/cli-adapters/sandbox-cli.ts'
import { probeHarnesses, runExternalWorker } from '../src/runtime/cli-adapters/registry.ts'
import type { ExternalToolEvent } from '../src/runtime/cli-adapters/types.ts'
import { ProviderManager } from '../src/runtime/providers.ts'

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

afterAll(() => {
  for (const d of tempRoots) {
    rmSync(d, { recursive: true, force: true })
  }
})

describe('cli-adapters v3', () => {
  it('claude-adapter: 解析 stream-json、tool_use、session_id、--resume 与失败退出', async () => {
    const dir = makeTempDir('claude-mock-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const mockClaude = writeMockCli(dir, 'mock-claude', `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
      const isReadonly = args.includes('--permission-mode') && args[args.indexOf('--permission-mode') + 1] === 'plan';
      const resumeIdx = args.indexOf('--resume');
      const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
      const prompt = args[args.length - 1];
      if (prompt === 'fail-now') {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-err-1' }));
        console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'], session_id: 'cl-err-1' }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: resumeId || 'cl-sess-1' }));
      console.log(JSON.stringify({
        type: 'assistant',
        message: { content: [
          { type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } },
          { type: 'text', text: 'hello ' + (isReadonly ? 'ro' : 'rw') + (resumeId ? ' resumed:' + resumeId : '') }
        ] }
      }));
      console.log(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: resumeId || 'cl-sess-1',
        result: 'done-' + (resumeId || 'fresh'),
        total_cost_usd: 0.012,
        usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 10 }
      }));
    `)

    const tools: ExternalToolEvent[] = []
    const texts: string[] = []
    const res1 = await runExternalWorker({
      harness: 'claude',
      taskId: 't-cl-1',
      mode: 'readonly',
      workDir,
      prompt: 'inspect repo',
      config: { command: mockClaude },
      onTool: e => tools.push(e),
      onText: t => texts.push(t),
    })

    expect(res1.exitCode).toBe(0)
    expect(res1.externalSessionId).toBe('cl-sess-1')
    expect(res1.summary).toBe('done-fresh')
    expect(res1.costTotal).toBe(0.012)
    expect(res1.tokens).toEqual({ input: 100, output: 40, cachedInput: 10, total: 150 })
    expect(res1.preToolGuardStatus).toBe('unmeasured')
    expect(tools).toEqual([{ phase: 'start', name: 'Read', summary: 'README.md' }])
    expect(texts.join('')).toBe('hello ro')

    const texts2: string[] = []
    const res2 = await runExternalWorker({
      harness: 'claude',
      taskId: 't-cl-2',
      mode: 'coding',
      workDir,
      prompt: 'continue',
      resumeSessionId: res1.externalSessionId,
      config: { command: mockClaude },
      onText: t => texts2.push(t),
    })
    expect(res2.exitCode).toBe(0)
    expect(res2.summary).toBe('done-cl-sess-1')
    expect(texts2.join('')).toContain('resumed:cl-sess-1')

    const errRes = await runExternalWorker({
      harness: 'claude',
      taskId: 't-cl-3',
      mode: 'readonly',
      workDir,
      prompt: 'fail-now',
      config: { command: mockClaude },
    })
    expect(errRes.exitCode).toBe(1)
    expect(errRes.error).toBe('boom')
  })

  it('codex-adapter: 解析 app-server --stdio JSON-RPC、thread/resume 与报错', async () => {
    const dir = makeTempDir('codex-mock-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const mockCodex = writeMockCli(dir, 'mock-codex', `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      let hasRo = false;
      let isResume = false;
      let threadId = 'th-123';
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } }));
        } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
          isResume = msg.method === 'thread/resume';
          hasRo = msg.params.sandbox === 'read-only';
          threadId = msg.params.threadId || 'th-123';
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: threadId } } }));
        } else if (msg.method === 'turn/start') {
          const text = msg.params.input[0].text;
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } }));
          if (text === 'fail-codex') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'failed', error: { message: 'codex failed badly' } } } }) + '\\n', () => process.exit(2));
            return;
          }
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'i1', type: 'commandExecution', command: 'ls -la', status: 'inProgress' } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'i1', type: 'commandExecution', command: 'ls -la', status: 'completed' } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'i2', type: 'agentMessage', text: (hasRo ? 'ro:' : 'rw:') + (isResume ? threadId : 'fresh') } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'turn-1', tokenUsage: { total: { inputTokens: 55, cachedInputTokens: 5, outputTokens: 20, totalTokens: 75 } } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed' } } }));
        }
      });
    `)

    const tools: ExternalToolEvent[] = []
    const texts: string[] = []
    const res1 = await runExternalWorker({
      harness: 'codex',
      taskId: 't-cx-1',
      mode: 'readonly',
      workDir,
      prompt: 'check',
      config: { command: mockCodex },
      onTool: e => tools.push(e),
      onText: t => texts.push(t),
    })

    expect(res1.exitCode).toBe(0)
    expect(res1.externalSessionId).toBe('th-123')
    expect(res1.summary).toBe('ro:fresh')
    expect(res1.tokens).toEqual({ input: 50, output: 20, cachedInput: 5, total: 75 })
    expect(tools).toEqual([
      { phase: 'start', name: 'bash', summary: 'ls -la', isError: false },
      { phase: 'end', name: 'bash', summary: 'ls -la', isError: false },
    ])

    const res2 = await runExternalWorker({
      harness: 'codex',
      taskId: 't-cx-2',
      mode: 'coding',
      workDir,
      prompt: 'next step',
      resumeSessionId: res1.externalSessionId,
      config: { command: mockCodex },
    })
    expect(res2.exitCode).toBe(0)
    expect(res2.summary).toBe('rw:th-123')

    const errRes = await runExternalWorker({
      harness: 'codex',
      taskId: 't-cx-3',
      mode: 'readonly',
      workDir,
      prompt: 'fail-codex',
      config: { command: mockCodex },
    })
    expect(errRes.exitCode).toBe(2)
    expect(errRes.error).toBe('codex failed badly')
  })

  it('acp-adapter: 完整 JSON-RPC 握手/session/update/permission/session/load 与 dsh headless 回退', async () => {
    const dir = makeTempDir('acp-mock-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const mockAcp = writeMockCli(dir, 'mock-acp', `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      let permOutcome = null;
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
        } else if (msg.method === 'session/new') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-s1' } }));
        } else if (msg.method === 'session/load') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } }));
        } else if (msg.method === 'session/prompt') {
          console.log(JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call', title: 'EditFile', kind: 'edit' } }
          }));
          console.log(JSON.stringify({
            jsonrpc: '2.0',
            id: 99,
            method: 'session/request_permission',
            params: {
              sessionId: msg.params.sessionId,
              toolCall: { kind: 'edit', title: 'EditFile' },
              options: [{ optionId: 'allow-1', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }]
            }
          }));
          const promptId = msg.id;
          const sid = msg.params.sessionId;
          const waitPerm = setInterval(() => {
            if (!permOutcome) return;
            clearInterval(waitPerm);
            console.log(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', title: 'EditFile', status: 'completed' } }
            }));
            console.log(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm=' + permOutcome + ' sid=' + sid } } }
            }));
            console.log(JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } }));
          }, 5);
        } else if (msg.id === 99) {
          permOutcome = msg.result?.outcome?.optionId || 'none';
        }
      });
    `)

    const tools: ExternalToolEvent[] = []
    const resRo = await runExternalWorker({
      harness: 'opencode',
      taskId: 't-acp-1',
      mode: 'readonly',
      workDir,
      prompt: 'try edit',
      config: { command: mockAcp },
      onTool: e => tools.push(e),
    })
    expect(resRo.exitCode).toBe(0)
    expect(resRo.externalSessionId).toBe('acp-s1')
    expect(resRo.summary).toBe('perm=deny-1 sid=acp-s1')
    expect(tools).toEqual([
      { phase: 'start', name: 'EditFile', summary: 'edit' },
      { phase: 'end', name: 'EditFile', isError: false },
    ])

    const resLoad = await runExternalWorker({
      harness: 'gemini',
      taskId: 't-acp-2',
      mode: 'coding',
      workDir,
      prompt: 'apply edit',
      resumeSessionId: 'acp-s1',
      config: { command: mockAcp },
    })
    expect(resLoad.exitCode).toBe(0)
    expect(resLoad.summary).toBe('perm=allow-1 sid=acp-s1')

    const mockDsh = writeMockCli(dir, 'mock-dsh', `
      const args = process.argv.slice(2);
      console.log('dsh:' + args[0] + ':home=' + (process.env.DSH_HOME || 'none'));
    `)
    const isoHome = join(dir, 'dsh-home')
    const dshRes = await runExternalWorker({
      harness: 'dsh',
      taskId: 't-dsh-1',
      mode: 'readonly',
      workDir,
      prompt: 'summarize',
      config: { command: mockDsh, isolatedHome: isoHome },
    })
    expect(dshRes.exitCode).toBe(0)
    expect(dshRes.summary).toBe(`dsh:headless:home=${realpathSync(isoHome)}`)
  })

  it('buildCliSandboxProfile: 禁读 ~/.ssh 与 ~/.aws、非 dsh 禁读 ~/.dsh、写限定工作区与状态目录', () => {
    const dir = makeTempDir('sbpl-')
    const workDir = join(dir, 'ws')
    const tmp = join(dir, 'tmp')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(tmp, { recursive: true })
    const home = realpathSync(homedir())

    const claudeProfile = buildCliSandboxProfile('claude', workDir, [tmp])
    expect(claudeProfile).toContain(`(deny file-read* (subpath "${join(home, '.ssh')}"))`)
    expect(claudeProfile).toContain(`(deny file-read* (subpath "${join(home, '.aws')}"))`)
    expect(claudeProfile).toContain(`(deny file-read* (subpath "${join(home, '.dsh')}"))`)
    expect(claudeProfile).toContain(`(subpath "${realpathSync(workDir)}")`)
    expect(claudeProfile).toContain(`(subpath "${realpathSync(tmp)}")`)
    expect(claudeProfile).toContain(`(subpath "${join(home, '.claude')}")`)
    if (typeof process.getuid === 'function') {
      expect(claudeProfile).toContain(`claude-${process.getuid()}`)
    }
    expect(claudeProfile).toContain(`(literal "${join(home, '.claude.json')}")`)
    expect(claudeProfile).toContain('(literal "/dev/null") (literal "/dev/tty")')

    const roClaudeProfile = buildCliSandboxProfile('claude', workDir, [], { readonly: true })
    const allowWriteLine = roClaudeProfile.split('\n').find(l => l.startsWith('(allow file-write*')) ?? ''
    expect(allowWriteLine).not.toContain(realpathSync(workDir))
    expect(allowWriteLine).toContain(`(literal "${join(home, '.claude.json')}")`)

    const opencodeProfile = buildCliSandboxProfile('opencode', workDir)
    expect(opencodeProfile).toContain(join(home, '.local/share/opencode'))
    expect(opencodeProfile).toContain(join(home, '.cache/opencode'))
    expect(opencodeProfile).toContain(`(deny file-read* (subpath "${join(home, '.dsh')}"))`)

    const dshProfile = buildCliSandboxProfile('dsh', workDir, [tmp])
    expect(dshProfile).toContain(`(deny file-read* (subpath "${join(home, '.ssh')}"))`)
    expect(dshProfile).toContain(`(deny file-read* (subpath "${join(home, '.aws')}"))`)
    expect(dshProfile).toContain(`(deny file-read* (subpath "${join(home, '.dsh')}"))`)
    expect(dshProfile).toContain(`(deny file-write* (subpath "${join(home, '.dsh')}"))`)
    const dshLines = dshProfile.split('\n')
    const allowIdx = dshLines.findIndex(l => l.startsWith('(allow file-write*'))
    const dshDenyReadIdx = dshLines.findIndex(l => l === `(deny file-read* (subpath "${join(home, '.dsh')}"))`)
    const dshDenyWriteIdx = dshLines.findIndex(l => l === `(deny file-write* (subpath "${join(home, '.dsh')}"))`)
    expect(allowIdx).toBeGreaterThan(-1)
    expect(dshDenyReadIdx).toBeGreaterThan(allowIdx)
    expect(dshDenyWriteIdx).toBeGreaterThan(allowIdx)

    expect(roClaudeProfile).toContain(`(deny file-write* (subpath "${realpathSync(workDir)}"))`)

    expect(() => spawnSandboxedCli({
      harness: 'dsh',
      command: 'echo',
      args: [],
      workDir,
      isolatedHome: join(home, '.dsh'),
    })).toThrow(/\.dsh/)
  })

  it('probeHarnesses: 返回全部 9 项，pi 恒可用，真实探针区分可用/缺失/禁用', async () => {
    const dir = makeTempDir('probe-')
    const mockOk = writeMockCli(dir, 'mock-ok', `console.log('1.2.3-test');`)

    const results = await probeHarnesses({
      claude: { command: mockOk },
      codex: { command: join(dir, 'nonexistent-binary-xyz') },
      gemini: { enabled: false },
    })

    expect(results).toHaveLength(9)
    const byId = Object.fromEntries(results.map(r => [r.id, r]))
    expect(byId.pi?.available).toBe(true)
    expect(byId.mcode?.protocol).toBe('acp')
    expect(byId.omp?.protocol).toBe('acp')
    expect(byId.pi?.protocol).toBe('embedded')
    expect(byId.claude?.available).toBe(true)
    expect(byId.claude?.version).toBe('1.2.3-test')
    expect(byId.codex?.available).toBe(false)
    expect(byId.codex?.reason).toContain('command not found')
    expect(byId.gemini?.available).toBe(false)
    expect(byId.gemini?.reason).toBe('disabled by config')
  })

  it('回归: claude/codex 退出码 0 但协议报错时规范化 exitCode=1、dsh 缺省自动分配隔离 DSH_HOME、acp 响应 initialize 后立即退出不挂起', async () => {
    const dir = makeTempDir('reg-cli-')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    const mockClaudeZeroErr = writeMockCli(dir, 'mock-cl-zero', `
      const args = process.argv.slice(2);
      if (args[args.length - 2] !== '--') process.exit(9);
      console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['soft fail'] }));
      process.exit(0);
    `)
    const clRes = await runExternalWorker({
      harness: 'claude',
      taskId: 't-reg-cl',
      mode: 'readonly',
      workDir,
      prompt: '-dash-prompt',
      config: { command: mockClaudeZeroErr },
    })
    expect(clRes.exitCode).toBe(1)
    expect(clRes.error).toBe('soft fail')

    const mockCodexZeroErr = writeMockCli(dir, 'mock-cx-zero', `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } }));
        else if (msg.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-zero' } } }));
        else if (msg.method === 'turn/start') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } }));
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-zero', turn: { id: 'turn-1', status: 'failed', error: { message: 'codex soft fail' } } } }) + '\\n', () => process.exit(0));
        }
      });
    `)
    const cxRes = await runExternalWorker({
      harness: 'codex',
      taskId: 't-reg-cx',
      mode: 'readonly',
      workDir,
      prompt: '-dash-prompt',
      config: { command: mockCodexZeroErr },
    })
    expect(cxRes.exitCode).toBe(1)
    expect(cxRes.error).toBe('codex soft fail')

    const mockDshAuto = writeMockCli(dir, 'mock-dsh-auto', `
      console.log('iso=' + (process.env.DSH_HOME || ''));
    `)
    const dshAutoRes = await runExternalWorker({
      harness: 'dsh',
      taskId: 't-reg-dsh-auto',
      mode: 'readonly',
      workDir,
      prompt: 'hi',
      tempDir: join(dir, 'tmp-dsh'),
      config: { command: mockDshAuto },
    })
    expect(dshAutoRes.exitCode).toBe(0)
    expect(dshAutoRes.summary).toBe(`iso=${realpathSync(join(dir, 'tmp-dsh'))}/dsh-home`)

    const mockAcpCrash = writeMockCli(dir, 'mock-acp-crash', `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
          setTimeout(() => process.exit(2), 10);
        }
      });
    `)
    const t0 = Date.now()
    const acpRes = await runExternalWorker({
      harness: 'opencode',
      taskId: 't-reg-acp',
      mode: 'readonly',
      workDir,
      prompt: 'hello',
      timeoutMs: 5000,
      config: { command: mockAcpCrash },
    })
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(acpRes.exitCode).not.toBe(0)
    expect(acpRes.error).toBeDefined()

    const mockClaudeRetry = writeMockCli(dir, 'mock-cl-retry', `
      const tmp = process.env.CLAUDE_CODE_TMPDIR || '';
      if (!tmp) process.exit(8);
      for (let i = 1; i <= 6; i++) {
        console.log(JSON.stringify({ type: 'system', subtype: 'api_retry', attempt: i, error_status: null, error: 'unknown' }));
      }
      setTimeout(() => {}, 10000);
    `)
    const tRetry = Date.now()
    const retryRes = await runExternalWorker({
      harness: 'claude',
      taskId: 't-reg-cl-retry',
      mode: 'readonly',
      workDir,
      tempDir: join(dir, 'tmp-cl-retry'),
      prompt: 'hi',
      timeoutMs: 8000,
      config: { command: mockClaudeRetry },
    })
    expect(Date.now() - tRetry).toBeLessThan(3000)
    expect(retryRes.exitCode).not.toBe(0)
    expect(retryRes.error).toContain('upstream connection error')
  })

  it('Orca 模式: 只读探测本机配置（绝不泄密/绝不读 ~/.dsh）+ 进程级 model/effort/BYOK overlay（--settings 事后清理）', async () => {
    const dir = makeTempDir('orca-overlay-')
    const fakeHome = join(dir, 'home')
    mkdirSync(join(fakeHome, '.claude'), { recursive: true })
    mkdirSync(join(fakeHome, '.codex'), { recursive: true })
    mkdirSync(join(fakeHome, '.dsh'), { recursive: true })
    writeFileSync(join(fakeHome, '.claude', 'settings.json'), JSON.stringify({
      model: 'opus[1m]',
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        ANTHROPIC_AUTH_TOKEN: 'sk-super-secret-must-not-leak',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'sixoner/claude-opus-5-5[1m]',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'pinhaozhan/deepseek-v4.1-flash[1m]',
      },
    }))
    writeFileSync(join(fakeHome, '.codex', 'config.toml'), 'model = "gpt-5.4"\nmodel_reasoning_effort = "high"\nbase_url = "https://relay.example/v1"\n')
    writeFileSync(join(fakeHome, '.dsh', 'config.yml'), 'model: secret\n')

    const clCfg = inspectLocalHarnessConfig('claude', fakeHome)
    expect(clCfg?.model).toBe('opus[1m] -> sixoner/claude-opus-5-5[1m]')
    expect(clCfg?.baseUrl).toBe('http://127.0.0.1:3425')
    expect(clCfg?.availableModels).toContain('pinhaozhan/deepseek-v4.1-flash[1m]')
    expect(JSON.stringify(clCfg)).not.toContain('sk-super-secret')

    const cxCfg = inspectLocalHarnessConfig('codex', fakeHome)
    expect(cxCfg?.model).toBe('gpt-5.4')
    expect(cxCfg?.effort).toBe('high')
    expect(cxCfg?.baseUrl).toBe('https://relay.example/v1')
    expect(inspectLocalHarnessConfig('dsh', fakeHome)).toBeUndefined()

    const pm = await ProviderManager.create(join(dir, 'state'))
    try {
      pm.upsertProvider({
        id: 'pinhaozhan',
        name: 'Pinhaozhan',
        api: 'anthropic-messages',
        baseUrl: 'https://pinhaozhan.vip/v1',
        apiKey: 'sk-byok-overlay-test',
        models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
      })
      expect(() => pm.resolveExternalCliEnv('pinhaozhan', 'claude')).toThrow(/回环代签网关未启动/)
      await pm.ensureProxyStarted()
      const clEnv = pm.resolveExternalCliEnv('pinhaozhan', 'claude')
      expect(clEnv?.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/m\/pinhaozhan$/)
      expect(clEnv?.ANTHROPIC_AUTH_TOKEN).toMatch(/^gw_/)

      const workDir = join(dir, 'work')
      const tmpDir = join(dir, 'tmp')
      mkdirSync(workDir, { recursive: true })
      let seenSettingsPath = ''
      const mockClOverlay = writeMockCli(dir, 'mock-cl-overlay', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const sIdx = args.indexOf('--settings');
      const mIdx = args.indexOf('--model');
      const eIdx = args.indexOf('--effort');
      const sPath = sIdx >= 0 ? args[sIdx + 1] : '';
      const sData = sPath ? JSON.parse(fs.readFileSync(sPath, 'utf8')) : {};
      console.log(JSON.stringify({ type: 'result', result: JSON.stringify({ model: args[mIdx + 1], effort: args[eIdx + 1], baseUrl: sData.env?.ANTHROPIC_BASE_URL, hasTok: Boolean(sData.env?.ANTHROPIC_AUTH_TOKEN), sPath }) }));
    `)
      const clRun = await runExternalWorker({
        harness: 'claude',
        taskId: 't-overlay-cl',
        mode: 'readonly',
        workDir,
        tempDir: tmpDir,
        prompt: 'hi',
        env: clEnv,
        config: { command: mockClOverlay, model: 'deepseek-v4.1-flash', effort: 'medium' },
      })
      expect(clRun.exitCode).toBe(0)
      const parsedCl = JSON.parse(clRun.summary) as { model: string; effort: string; baseUrl: string; hasTok: boolean; sPath: string }
      seenSettingsPath = parsedCl.sPath
      expect(parsedCl.model).toBe('deepseek-v4.1-flash')
      expect(parsedCl.effort).toBe('medium')
      expect(parsedCl.baseUrl).toBe(clEnv?.ANTHROPIC_BASE_URL)
      expect(parsedCl.hasTok).toBe(true)
      expect(existsSync(seenSettingsPath)).toBe(false)

      const mockCxOverlay = writeMockCli(dir, 'mock-cx-overlay', `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } }));
        else if (msg.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-overlay' } } }));
        else if (msg.method === 'turn/start') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: JSON.stringify({ model: msg.params.model, effort: msg.params.effort }) } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-overlay', turn: { id: 'turn-1', status: 'completed' } } }));
        }
      });
    `)
      const cxRun = await runExternalWorker({
        harness: 'codex',
        taskId: 't-overlay-cx',
        mode: 'readonly',
        workDir,
        prompt: 'hi',
        config: { command: mockCxOverlay, model: 'gpt-6.2-astra', effort: 'high' },
      })
      expect(cxRun.exitCode).toBe(0)
      expect(JSON.parse(cxRun.summary)).toEqual({ model: 'gpt-6.2-astra', effort: 'high' })
    } finally {
      await pm.close()
    }
  })
})
