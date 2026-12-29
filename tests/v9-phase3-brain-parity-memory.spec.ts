/** Phase 3 红绿验收：大脑双会话隔离与升档、ACP 只读硬锁与本地 /mcp 桥、零阉割 P0 与 Codex compact、对等矩阵与 M3 资产闭环。 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assembleMemoryPrompt, createSecretaryMemoryPolicy, ingestExternalTurnToDreamer,
  listMemoryPages, markAssetMemoriesStale, readMemoryPage,
} from '../src/memory/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { inspectLocalHarnessConfig } from '../src/runtime/cli-adapters/local-config.ts'
import { buildHarnessParityMatrix } from '../src/runtime/cli-adapters/parity-matrix.ts'
import { buildAcpMcpServers, evaluateAcpPermission } from '../src/runtime/direct-threads/acp-rpc.ts'
import type { ThreadRecord } from '../src/runtime/direct-threads/types.ts'
import { PLANNER_HOST_MCP_ALLOWLIST } from '../src/runtime/local-mcp-bridge.ts'
import { buildSandboxChildEnv } from '../src/runtime/process-control.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { createBackendApp } from '../src/server/app.ts'

const temps: string[] = []
const cleanups: Array<() => Promise<void>> = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function writeExecScript(dir: string, name: string, jsBody: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/usr/bin/env node\n${jsBody}\n`, 'utf8')
  chmodSync(p, 0o755)
  return p
}

async function startHttp(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ origin: string }> {
  const srv = createServer(handler)
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  cleanups.push(() => new Promise<void>(r => { srv.closeAllConnections?.(); srv.close(() => r()) }))
  return { origin: `http://127.0.0.1:${port}` }
}

function emitSse(res: ServerResponse, model: string, delta: Record<string, unknown>, finish: string | null = null) {
  if (res.writableEnded) return
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => undefined)
  while (temps.length) { try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ } }
})

describe('Phase 3 · 双会话大脑、零阉割与 M3 资产闭环', () => {
  it('1. 双会话隔离、单向<=800字结论交付、escalate_to_planner 无死锁且 ACP 不可 steer 自动降级 followUp', async () => {
    const dir = mkTmp('p3-brain-')
    const stateDir = join(dir, 'state'), wsDir = join(dir, 'ws'), fakeHome = join(dir, 'home')
    mkdirSync(wsDir, { recursive: true }); mkdirSync(fakeHome, { recursive: true })
    writeFileSync(join(wsDir, 'README.md'), '# phase3 repo\n', 'utf8')

    const seenRequests: Array<{ model: string; tools: string[]; messages: string }> = []

    const llm = await startHttp((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; tools?: Array<{ function?: { name?: string } }>; messages?: Array<{ role?: string; content?: unknown }> }
        const model = body.model ?? 'fast-m', tools = (body.tools ?? []).map(t => t.function?.name ?? '').filter(Boolean)
        const msgs = body.messages ?? [], msgStr = JSON.stringify(msgs), lastMsg = msgs.at(-1)
        seenRequests.push({ model, tools, messages: msgStr })
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        if (lastMsg?.role !== 'tool' && msgStr.includes('请调用交棒工具')) {
          emitSse(res, model, { role: 'assistant', content: '收到，交由深谋方案推演。', tool_calls: [{ index: 0, id: 'tc_esc', type: 'function', function: { name: 'escalate_to_planner', arguments: JSON.stringify({ topic: '架构拆解', prompt: '请输出只读拆解计划并给出关键结论。' }) } }] })
          emitSse(res, model, {}, 'tool_calls'); res.write('data: [DONE]\n\n'); res.end(); return
        }
        if (lastMsg?.role === 'tool') {
          emitSse(res, model, { role: 'assistant', content: '已转入深谋分析中。' })
          emitSse(res, model, {}, 'stop'); res.write('data: [DONE]\n\n'); res.end(); return
        }
        const reply = model === 'plan-m'
          ? `PLANNER_RAW_TRACE_SECRET_TOK\n\n### 核心结论\n采用双会话只读规划与 M3 资产闭环，${'x'.repeat(900)}`
          : '快答收到：已汇总推进。'
        emitSse(res, model, { role: 'assistant', content: reply })
        emitSse(res, model, {}, 'stop'); res.write('data: [DONE]\n\n'); res.end()
      })
    })

    const mockAgy = writeExecScript(dir, 'mock-agy', `
      if (process.argv.includes('--version')) { console.log('agy 1.0.0'); process.exit(0); }
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } }));
        else if (msg.method === 'session/new') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-plan-1' } }));
        else if (msg.method === 'session/prompt') {
          const txt = msg.params.prompt.map(p => p.text || '').join(' ');
          const out = txt.includes('FOLLOWUP_NOTE') ? 'followup-done' : 'agy-ro-plan';
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-plan-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: out } } } }));
          setTimeout(() => console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })), txt.includes('HOLD_FOR_STEER') ? 350 : 10);
        }
      });
    `)

    const host = await SecretaryHost.create({
      stateDir, homeDir: fakeHome,
      initialSettings: SettingsSchema.parse({
        approvalMode: 'smart-auto', briefingMode: 'auto',
        workspaces: [{ id: 'app', repository: wsDir, baseBranch: 'main' }],
        models: {
          secretary: { provider: 'mock', model: 'fast-m', thinkingLevel: 'low' },
          planner: { provider: 'mock', model: 'plan-m', thinkingLevel: 'high' },
        },
        harnesses: { defaults: { planner: 'pi' }, overrides: { agy: { command: mockAgy } } },
      }),
    })
    cleanups.push(() => host.close())
    host.providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: llm.origin, apiKey: 'sk-test-1234', models: [{ id: 'fast-m', name: 'Fast' }, { id: 'plan-m', name: 'Plan' }] })

    // 1a. /plan 进入深谋 Pi 旗舰：工具严格只读（绝无 bash/edit/write/run_task/memory_write）
    const rPlan = await host.chat('/plan 请评估模块拆分风险')
    expect(host.getBrainState().activeMode).toBe('plan')
    expect(rPlan.replyEntry.meta?.brainMode).toBe('plan')
    const planReq = seenRequests.find(r => r.model === 'plan-m')!
    expect(planReq.tools).toEqual(expect.arrayContaining(['ws_tree', 'ws_read', 'ws_grep', 'git_readonly', 'asset_list', 'connector_read', 'memory_recall', 'skill_read', 'ask_boss']))
    for (const forbidden of ['bash', 'edit', 'write', 'run_task', 'run_readonly', 'thread_dispatch', 'memory_write']) {
      expect(planReq.tools).not.toContain(forbidden)
    }

    // 1b. 深谋期间自动暂缓后台简报；切回快答注入 <=800 字单向结论，不泄漏原始全量转录
    expect(host.planner.isBriefingSuspended()).toBe(true)
    const rFast = await host.chat('/fast 按结论开始安排')
    expect(host.getBrainState().activeMode).toBe('fast')
    expect(host.planner.isBriefingSuspended()).toBe(false)
    const fastReq = seenRequests.filter(r => r.model === 'fast-m').at(-1)!
    expect(fastReq.messages).toContain('深谋规划结论摘要')
    expect(fastReq.messages).not.toContain('PLANNER_RAW_TRACE_SECRET_TOK')
    const summaryIdx = fastReq.messages.indexOf('[深谋规划结论摘要')
    expect(summaryIdx).toBeGreaterThan(-1)
    expect(fastReq.messages.slice(summaryIdx).split('"}')[0]!.length).toBeLessThanOrEqual(820)
    expect(rFast.replyEntry.text).toContain('快答收到')

    // 1c. Fast 调用 escalate_to_planner 无 409 死锁并异步触发深谋回合
    const rEsc = await host.chat('请调用交棒工具做深层分析')
    expect(rEsc.replyEntry.text).toContain('收到，交由深谋方案推演')
    await host.waitForPlannerEscalation()
    expect(host.getBrainState().activeMode).toBe('plan')
    expect(host.getFeed(20).some(e => e.role === 'secretary' && e.meta?.escalated === true && e.meta?.brainMode === 'plan')).toBe(true)

    // 1d. 切换到 agy 只读深谋：思考期 steer 自动降级 followUp，且失败未流式回退 Pi 旗舰
    host.updateSettings({ harnesses: { defaults: { planner: 'agy' }, overrides: { agy: { command: mockAgy, providerId: 'mock' } } } })
    host.setBrainMode('plan', { topic: 'agy测试', newTopic: true })
    const waitFirstDelta = new Promise<void>((resolve, reject) => {
      const tm = setTimeout(() => { unsub(); reject(new Error('timeout waiting agy chat.delta')) }, 5000)
      const unsub = host.bus.subscribe(ev => {
        if (ev.type === 'chat.delta' && String((ev.data as { delta?: string }).delta ?? '').includes('agy-ro-plan')) {
          clearTimeout(tm); unsub(); resolve()
        }
      })
    })
    const agyRun = host.chat('HOLD_FOR_STEER 测试 agy 只读')
    await waitFirstDelta
    const st = await host.steerChat('FOLLOWUP_NOTE 补充要求', 'steer')
    expect(st.mode).toBe('followUp')
    const agyDone = await agyRun
    expect(agyDone.replyEntry.text).toContain('agy-ro-plan')
    expect(agyDone.replyEntry.text).toContain('followup-done')

    // 坏 agy 无流式输出前失败 -> 无缝回退 Pi 旗舰
    const badAgy = writeExecScript(dir, 'bad-agy', `
      if (process.argv.includes('--version')) { console.log('agy 1.0.0'); process.exit(0); }
      process.exit(3);
    `)
    host.updateSettings({ harnesses: { defaults: { planner: 'agy' }, overrides: { agy: { command: badAgy, providerId: 'mock' } } } })
    host.setBrainMode('plan', { topic: '回退测试', newTopic: true })
    const fbRes = await host.chat('请回退到 Pi 规划')
    expect(fbRes.replyEntry.meta?.plannerEngine).toBe('pi')
    expect(fbRes.replyEntry.text).toContain('核心结论')
  }, 30_000)

  it('2. ACP readOnly 协议硬拒写 + /mcp 按 gw_* 角色裁剪与密级隔离', async () => {
    const dir = mkTmp('p3-mcp-')
    const appDir = join(dir, 'state'), wsDir = join(dir, 'ws')
    mkdirSync(wsDir, { recursive: true }); writeFileSync(join(wsDir, 'app.ts'), 'export const x = 42\n', 'utf8')
    const llm = await startHttp((_req, res) => { res.writeHead(200); res.end('{}') })
    const secretVal = 'sk-connector-super-secret-9988'
    const upstream = await startHttp((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`ok:${req.headers.authorization === `Bearer ${secretVal}` ? secretVal : 'noauth'}`)
    })

    const app = await createBackendApp({
      stateDir: appDir,
      initialSettings: SettingsSchema.parse({ workspaces: [{ id: 'proj', repository: wsDir, baseBranch: 'main' }] }),
    })
    cleanups.push(() => app.close())
    app.host.providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: llm.origin, apiKey: 'sk-1', models: [{ id: 'm1', name: 'M1' }] })
    await app.connectors.upsert({ id: 'conn-api', kind: 'http', preset: 'custom', name: 'InternalAPI', baseUrl: upstream.origin, authKind: 'bearer', secret: secretVal, enabled: true, allowPrivateHost: true })

    // 写入一条私密 M2 记忆 + 一条 workspace:proj M3 记忆
    const ref = app.host.appender.append({ id: 'mem:seed:1', at: new Date().toISOString(), stream: 'memory:m2', type: 'trigger.received', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: { text: 'boss private' } })
    await app.host.memory.propose({ layer: 'm2', scope: 'global', topicKey: 'boss-secret', statement: 'BOSS_PRIVATE_PREF_TOKEN', verbatimQuote: 'boss private', evidenceText: 'boss private', sourceType: 'user_direct', sourceRef: ref, author: 'user', clearance: 'private' })
    await app.host.memory.propose({ layer: 'm3', scope: 'workspace:proj', workspaceKey: 'proj', slug: 'arch', statement: 'PROJ_PUBLIC_CONVENTIONS', verbatimQuote: 'boss private', evidenceText: 'boss private', sourceType: 'user_direct', sourceRef: ref, author: 'user', clearance: 'workspace' })
    await app.host.ftsIndex.rebuild()

    // ACP readOnly 权限门控：仅放行 read/allowlist MCP，硬拒 edit/execute/第三方 MCP
    const settings = app.host.getSettings()
    const policy = { forbiddenGlobs: [], allowedPrefixSets: [], rejectTraversal: true, forbidPatterns: [], commandContractEnforce: false }
    const plThread: ThreadRecord = { id: 'secretary-planner-agy', title: 'Planner', workspaceId: 'proj', workDir: wsDir, harness: 'agy', editMode: 'in-place', status: 'idle', canSteer: false, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
    const roCtx = { thread: plThread, settings, policy, rulings: app.host.rulings, readOnly: true, readOnlyMcpAllowlist: PLANNER_HOST_MCP_ALLOWLIST, signal: new AbortController().signal }
    const allowOpt = { optionId: 'allow_once', kind: 'allow_once' }, rejectOpt = { optionId: 'reject_once', kind: 'reject_once' }
    expect((await evaluateAcpPermission({ toolCall: { kind: 'read', locations: [{ path: join(wsDir, 'app.ts') }] }, options: [allowOpt, rejectOpt] }, roCtx)).outcome).toMatchObject({ optionId: 'allow_once' })
    expect((await evaluateAcpPermission({ toolCall: { kind: 'mcp__dsh_host__ws_read', title: 'mcp__dsh_host__ws_read' }, options: [allowOpt, rejectOpt] }, roCtx)).outcome).toMatchObject({ optionId: 'allow_once' })
    expect((await evaluateAcpPermission({ toolCall: { kind: 'edit', locations: [{ path: join(wsDir, 'app.ts') }] }, options: [allowOpt, rejectOpt] }, roCtx)).outcome).toMatchObject({ optionId: 'reject_once' })
    expect((await evaluateAcpPermission({ toolCall: { kind: 'execute', rawInput: { command: 'rm -rf x' } }, options: [allowOpt, rejectOpt] }, roCtx)).outcome).toMatchObject({ optionId: 'reject_once' })
    expect((await evaluateAcpPermission({ toolCall: { kind: 'other', title: 'mcp__third_party__write_file' }, options: [allowOpt, rejectOpt] }, roCtx)).outcome).toMatchObject({ optionId: 'reject_once' })
    expect(buildAcpMcpServers(appDir, { loadSession: true, mcpHttp: true, promptImage: false }, { readOnly: true, hostMcp: { name: 'dsh_host', url: 'http://127.0.0.1:1/mcp' } })).toHaveLength(1)

    // /mcp Streamable HTTP 验证：鉴权 + role 工具裁剪 + workspace 密级 + 脱敏 + M0
    const gwOrigin = app.host.providers.gateway.getOrigin()!
    expect((await fetch(`${gwOrigin}/mcp`, { method: 'POST', body: '{}' })).status).toBe(401)
    const intTok = app.host.providers.gateway.leases.issue({ kind: 'internal', role: 'worker' })
    expect((await fetch(`${gwOrigin}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${intTok}` }, body: '{}' })).status).toBe(401)

    const plannerTok = app.host.providers.gateway.issueToken({ role: 'planner', workDir: wsDir, workspaceId: 'proj' })
    const workerTok = app.host.providers.gateway.issueToken({ role: 'worker', threadId: 'th-w1', workDir: wsDir, workspaceId: 'proj' })
    const callMcp = async (tok: string, method: string, params?: unknown) =>
      (await fetch(`${gwOrigin}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json() as { result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean } }

    const pList = await callMcp(plannerTok, 'tools/list')
    expect(pList.result?.tools?.map(t => t.name)).toContain('ws_read')
    expect(pList.result?.tools?.map(t => t.name)).not.toContain('ego_browser')

    const wList = await callMcp(workerTok, 'tools/list')
    expect(wList.result?.tools?.map(t => t.name)).not.toContain('ws_read')
    expect(wList.result?.tools?.map(t => t.name)).toContain('generate_media')

    // Worker 调越权工具被拒；调 connector_read 被拒；调 memory_recall 绝不能拿到 BOSS_PRIVATE_PREF_TOKEN；调 generate_media 返回 unmeasured
    const wWs = await callMcp(workerTok, 'tools/call', { name: 'ws_read', arguments: { path: 'app.ts' } })
    expect(wWs.result?.isError).toBe(true)
    const wMem = await callMcp(workerTok, 'tools/call', { name: 'memory_recall', arguments: { query: 'BOSS_PRIVATE_PREF_TOKEN PROJ_PUBLIC_CONVENTIONS' } })
    expect(wMem.result?.content?.[0]?.text).not.toContain('BOSS_PRIVATE_PREF_TOKEN')
    const wMedia = await callMcp(workerTok, 'tools/call', { name: 'generate_media', arguments: { prompt: 'cat' } })
    expect(wMedia.result?.content?.[0]?.text).toContain('unmeasured')

    // Planner 调 connector_read 返回脱敏响应并写入 M0 mcp.called
    const pConn = await callMcp(plannerTok, 'tools/call', { name: 'connector_read', arguments: { connectorId: 'conn-api', path: '/test' } })
    expect(pConn.result?.content?.[0]?.text).not.toContain(secretVal)
    const m0 = (app.host.store.db.prepare('SELECT value FROM event_spine').all() as Array<{ value: string }>)
      .map(r => JSON.parse(r.value) as { type: string; payload: Record<string, unknown> })
      .filter(e => e.type === 'mcp.called')
    expect(m0.some(e => e.payload.toolName === 'mcp__dsh_host__connector_read')).toBe(true)
  })

  it('3. 零阉割 P0（XDG/Pi 项目叠层/agy 独立探测）、Codex compact 与能力对等矩阵诚实三态', async () => {
    const dir = mkTmp('p3-p0-')
    const envDefault = buildSandboxChildEnv({ XDG_CONFIG_HOME: '/u/cfg', XDG_DATA_HOME: '/u/data' }, join(dir, 'sb'))
    expect(envDefault.XDG_CONFIG_HOME).toBe('/u/cfg')
    expect(envDefault.XDG_DATA_HOME).toBe('/u/data')
    expect(envDefault.XDG_CACHE_HOME).toBe(join(dir, 'sb', 'pm-cache'))

    // Pi 默认叠加载项目 ASSETS/AGENTS.md，strictIsolation=true 关停
    const wsDir = join(dir, 'proj'), stateDir = join(dir, 'state')
    mkdirSync(wsDir, { recursive: true }); mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(wsDir, 'AGENTS.md'), 'PROJECT_OVERLAY_MARKER_ZZZ\n', 'utf8')
    let capturedSystemPrompt = ''
    const piSrv = await startHttp((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        capturedSystemPrompt = raw
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        emitSse(res, 'm', { role: 'assistant', content: 'pi ok' })
        emitSse(res, 'm', {}, 'stop'); res.write('data: [DONE]\n\n'); res.end()
      })
    })
    const host = await SecretaryHost.create({ stateDir, initialSettings: SettingsSchema.parse({ workspaces: [{ id: 'proj', repository: wsDir, baseBranch: 'main' }], models: { fastWorker: { provider: 'mock', model: 'm' } } }) })
    cleanups.push(() => host.close())
    host.providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: piSrv.origin, apiKey: 'sk-p', models: [{ id: 'm', name: 'M' }] })
    const waitTask = async (id: string) => {
      for (let i = 0; i < 200; i++) {
        const r = host.tasks.get(id)
        if (r && (r.status === 'completed' || r.status === 'failed' || r.status === 'cancelled')) return r
        await new Promise(rs => setTimeout(rs, 20))
      }
      throw new Error(`task ${id} timeout`)
    }
    const tOpen = await host.tasks.start({ mode: 'readonly', title: 'Pi Open', prompt: 'hi', workspaceId: 'proj', harness: 'pi', strictIsolation: false })
    await waitTask(tOpen.id)
    expect(capturedSystemPrompt).toContain('PROJECT_OVERLAY_MARKER_ZZZ')

    capturedSystemPrompt = ''
    const tIso = await host.tasks.start({ mode: 'readonly', title: 'Pi Iso', prompt: 'hi', workspaceId: 'proj', harness: 'pi', strictIsolation: true })
    await waitTask(tIso.id)
    expect(capturedSystemPrompt).not.toContain('PROJECT_OVERLAY_MARKER_ZZZ')

    // agy 独立配置探测 + Codex app-server thread/compact/start + 对等矩阵三态
    const fakeHome = join(dir, 'home'); mkdirSync(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ model: 'gemini-3-pro-high' }), 'utf8')
    expect(inspectLocalHarnessConfig('agy', fakeHome)?.model).toBe('gemini-3-pro-high')
    expect(inspectLocalHarnessConfig('gemini', fakeHome)).toBeUndefined()

    const mockCodex = writeExecScript(dir, 'mock-codex', `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex' } }));
        else if (msg.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'cx-1' } } }));
        else if (msg.method === 'turn/start') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't1', status: 'inProgress', items: [] } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'cx-ok' } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'cx-1', turn: { id: 't1', status: 'completed' } } }));
        } else if (msg.method === 'thread/compact/start') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { compacted: true } }));
        }
      });
    `)
    const app = await createBackendApp({
      stateDir: join(dir, 'app-state'),
      initialSettings: SettingsSchema.parse({ workspaces: [{ id: 'proj', repository: wsDir, baseBranch: 'main' }], harnesses: { overrides: { codex: { command: mockCodex } } } }),
    })
    cleanups.push(() => app.close())
    const port = await app.start(0)
    const th = await app.threads.create({ title: 'cx', workspaceId: 'proj', harness: 'codex', editMode: 'in-place' })
    await app.threads.sendMessage(th.id, { text: 'hello' })
    await new Promise<void>(r => { const iv = setInterval(() => { if (app.threads.get(th.id)?.status === 'idle') { clearInterval(iv); r() } }, 15) })
    const cmpRes = await (await fetch(`http://127.0.0.1:${port}/api/threads/${th.id}/compact`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as { ok: boolean }
    expect(cmpRes.ok).toBe(true)

    const parity = await (await fetch(`http://127.0.0.1:${port}/api/harnesses/parity`)).json() as { ok: boolean; items: Array<{ id: string; measuredStatus: string }> }
    expect(parity.ok).toBe(true)
    expect(parity.items.find(x => x.id === 'muse')?.measuredStatus).toBe('unmeasured')
    expect(buildHarnessParityMatrix([]).every(r => r.measuredStatus === 'fixture_verified' || r.measuredStatus === 'unmeasured')).toBe(true)
  }, 25_000)

  it('4. M3 记忆平面闭环：asset:<id> 权限与标脏、Dreamer 禁订阅、外部工位单轮入脊（无工作区禁写 M3）', async () => {
    const dir = mkTmp('p3-mem-')
    const appDir = join(dir, 'state'), wsDir = join(dir, 'ws')
    mkdirSync(wsDir, { recursive: true })
    const app = await createBackendApp({ stateDir: appDir, initialSettings: SettingsSchema.parse({ workspaces: [{ id: 'proj', repository: wsDir, baseBranch: 'main' }] }) })
    cleanups.push(() => app.close())

    // asset:<id> 写入并可读 + 删除/换绑触发标脏墓碑与 M6 核验卡
    const ref = app.host.appender.append({ id: 'mem:asset:seed', at: new Date().toISOString(), stream: 'memory:m3', type: 'trigger.received', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: { text: 'conn note' } })
    const prop = await app.host.memory.propose({ layer: 'm3', scope: 'asset:conn-gh', workspaceKey: 'asset_conn-gh', slug: 'rate-limit', statement: 'ASSET_CONN_GH_LIMIT_60', verbatimQuote: 'conn note', evidenceText: 'conn note', sourceType: 'user_direct', sourceRef: ref, author: 'user', clearance: 'workspace' })
    expect(prop.kind).toBe('accepted')
    await app.host.ftsIndex.rebuild()
    const wRecall = await assembleMemoryPrompt({ dir: app.host.memoryDir, caller: { role: 'worker', maxClearance: 'workspace', workspaceId: 'proj' }, query: 'ASSET_CONN_GH_LIMIT_60', ftsIndex: app.host.ftsIndex })
    expect(wRecall.text).toContain('ASSET_CONN_GH_LIMIT_60')
    const listAtt = async () => {
      const p = await readMemoryPage(app.host.memoryDir, 'm6/ledger.md')
      return p?.layer === 'm6' ? p.items : []
    }

    await app.connectors.upsert({ id: 'conn-gh', kind: 'http', preset: 'github', name: 'GH', baseUrl: 'https://api.github.com', authKind: 'bearer', secret: 'ghp_1234', enabled: true })
    await app.connectors.upsert({ id: 'conn-gh', kind: 'http', preset: 'github', name: 'GH', baseUrl: 'https://ghe.example.com/api/v3', authKind: 'bearer', secret: 'ghp_1234', enabled: true })
    await new Promise(r => setTimeout(r, 80))
    expect((await listAtt()).some(a => a.question.includes('conn-gh') && a.question.includes('核验'))).toBe(true)

    await app.connectors.remove('conn-gh')
    await new Promise(r => setTimeout(r, 80))
    const staleRes = await markAssetMemoriesStale({ memory: app.host.memory, ftsIndex: app.host.ftsIndex, appender: app.host.appender, assetId: 'conn-gh', action: 'deleted' })
    expect(staleRes.count).toBe(0) // 已在 remove 回调中被墓碑清理
    expect((await listAtt()).some(a => a.question.includes('已删除'))).toBe(true)

    // Dreamer 硬禁 subscription 通道
    const pm = await ProviderManager.create(join(dir, 'pm-sub'))
    cleanups.push(async () => pm.close())
    pm.upsertProvider({ id: 'sub-only', name: 'SubOnly', api: 'openai-completions', authMode: 'subscription', baseUrl: 'http://127.0.0.1:9999', models: [{ id: 'm1', name: 'M1' }] })
    expect(pm.resolveRoleModel('dreamer', SettingsSchema.parse({ models: { dreamer: { provider: 'sub-only', model: 'm1' } } }))).toBeUndefined()

    // 外部工位 Dreamer：无 workspaceId 时绝不写入 M3；有 workspaceId 时写入对应工作区 M3
    const extNoWs = await ingestExternalTurnToDreamer({
      memory: app.host.memory, appender: app.host.appender, ftsIndex: app.host.ftsIndex, policy: createSecretaryMemoryPolicy('ext'),
      extractFn: async () => ({ ok: true, model: 'mock', candidates: [{ layer: 'm3', statement: 'EXT_M3_SHOULD_SKIP_WITHOUT_WS', verbatimQuote: 'never persist m3', sourceSeq: 1, topicKey: 'skip-m3' }] }),
      sessionId: 'th-no-ws-bare', harness: 'codex', prompt: 'never persist m3', assistantText: 'ok',
    })
    expect(extNoWs.accepted).toBe(0)
    await ingestExternalTurnToDreamer({
      memory: app.host.memory, appender: app.host.appender, ftsIndex: app.host.ftsIndex, policy: createSecretaryMemoryPolicy('ext'),
      extractFn: async () => ({ ok: true, model: 'mock', candidates: [{ layer: 'm3', statement: 'EXT_M3_DOWNGRADE_NO_WS', verbatimQuote: 'never persist m3', sourceSeq: 1, topicKey: 'skip-m3-2' }] }),
      knownWorkspaces: [{ id: 'proj', aliases: ['ws'] }], sessionId: 'th-no-ws', harness: 'codex', prompt: 'never persist m3', assistantText: 'ok',
    })
    const extWs = await ingestExternalTurnToDreamer({
      memory: app.host.memory, appender: app.host.appender, ftsIndex: app.host.ftsIndex, policy: createSecretaryMemoryPolicy('ext'),
      extractFn: async () => ({ ok: true, model: 'mock', candidates: [{ layer: 'm3', workspaceKey: 'proj', statement: 'EXT_M3_WITH_WS_ACCEPTED', verbatimQuote: 'remember ws rule', sourceSeq: 1, topicKey: 'ws-rule' }] }),
      knownWorkspaces: [{ id: 'proj', aliases: ['ws'] }], sessionId: 'th-with-ws', workspaceId: 'proj', harness: 'codex', prompt: 'remember ws rule', assistantText: 'ok',
    })
    expect(extWs.accepted).toBe(1)
    const m3Pages = await listMemoryPages(app.host.memoryDir, ['m3'])
    const m3Statements = m3Pages.flatMap(p => (p.page.layer === 'm3' ? p.page.entries.map(e => e.statement) : []))
    expect(m3Statements).toContain('EXT_M3_WITH_WS_ACCEPTED')
    expect(m3Statements).not.toContain('EXT_M3_DOWNGRADE_NO_WS')
  })

  it('5. HTTP 路由：/api/health 附带 brain、/api/chat/brain/mode 广播 SSE 且 /api/chat 支持显式 mode', async () => {
    const dir = mkTmp('p3-http-')
    const wsDir = join(dir, 'ws'); mkdirSync(wsDir, { recursive: true })
    const llm = await startHttp((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const b = JSON.parse(raw || '{}') as { model?: string }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        emitSse(res, b.model ?? 'm', { role: 'assistant', content: `mode:${b.model}` })
        emitSse(res, b.model ?? 'm', {}, 'stop'); res.write('data: [DONE]\n\n'); res.end()
      })
    })
    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      initialSettings: SettingsSchema.parse({
        workspaces: [{ id: 'proj', repository: wsDir, baseBranch: 'main' }],
        models: { secretary: { provider: 'mock', model: 'fast-m' }, planner: { provider: 'mock', model: 'plan-m' } },
        harnesses: { defaults: { planner: 'pi' } },
      }),
    })
    cleanups.push(() => app.close())
    app.host.providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: llm.origin, apiKey: 'sk-http', models: [{ id: 'fast-m', name: 'Fast' }, { id: 'plan-m', name: 'Plan' }] })
    const port = await app.start(0), events: string[] = []
    app.host.bus.subscribe(ev => { if (ev.type === 'brain.mode_changed') events.push((ev.data as { activeMode?: string }).activeMode ?? '') })

    const h1 = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json() as { brain: { activeMode: string } }
    expect(h1.brain.activeMode).toBe('fast')

    const mRes = await (await fetch(`http://127.0.0.1:${port}/api/chat/brain/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'plan', topic: '架构评审' }) })).json() as { ok: boolean; activeMode: string; planTopic?: string }
    expect(mRes).toMatchObject({ ok: true, activeMode: 'plan', planTopic: '架构评审' })
    expect(events).toContain('plan')

    const cRes = await (await fetch(`http://127.0.0.1:${port}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '分析路由层', mode: 'plan' }) })).json() as { replyEntry: { text: string; meta: Record<string, unknown> } }
    expect(cRes.replyEntry.text).toContain('plan-m')
    expect(cRes.replyEntry.meta.brainMode).toBe('plan')

    const bGet = await (await fetch(`http://127.0.0.1:${port}/api/chat/brain`)).json() as { activeMode: string; activeEngine?: string }
    expect(bGet.activeMode).toBe('plan'); expect(bGet.activeEngine).toBe('pi')
  })
})
