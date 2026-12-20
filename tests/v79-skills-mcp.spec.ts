// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { PiDirectDriver } from '../src/runtime/direct-threads/pi-driver.ts'
import type { ThreadRecord } from '../src/runtime/direct-threads/types.ts'
import { runDoctorChecks } from '../src/runtime/doctor.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { McpRegistry, resolveSessionMcpWiring, shutdownSessionExtensions } from '../src/runtime/mcp-registry.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { checkReadonlyToolGuard } from '../src/runtime/sandbox.ts'
import { SkillRegistry } from '../src/runtime/skill-registry.ts'
import { createWorkerGuardExtension, type TaskRecord } from '../src/runtime/worker-guard.ts'
import { createExtensibilityRoutes } from '../src/server/extensibility-routes.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...a: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const temps: string[] = []
const stores: StateStore[] = []
const cleanups: Array<() => void | Promise<void>> = []
const mkTmp = (p: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); temps.push(d); return d }
const writeSkill = (dir: string, name: string, desc: string) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\n`)
}

beforeEach(() => { ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
  while (stores.length) stores.pop()!.close()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('v7.9.5 Skill & Native MCP Support', () => {
  it('1. SkillRegistry enforces workspace>managed>imported order, zero blind homeDir scan, extraReadDirs sandbox & PiDirectDriver injection', async () => {
    const dir = mkTmp('v795-skill-')
    const stateDir = join(dir, 'state'), workDir = join(dir, 'ws'), homeDir = join(dir, 'home')
    const extDir = join(dir, 'external-skill'), modDir = join(dir, 'mod-skill')
    mkdirSync(stateDir, { recursive: true }); mkdirSync(workDir, { recursive: true }); mkdirSync(homeDir, { recursive: true })

    writeSkill(join(workDir, '.agents', 'skills', 'shared-skill'), 'shared-skill', 'workspace version')
    writeSkill(join(stateDir, 'skills', 'shared-skill'), 'shared-skill', 'managed shadowed')
    writeSkill(join(stateDir, 'skills', 'managed-coding-refactor'), 'managed-coding-refactor', 'coding only')
    writeSkill(join(modDir, 'mod-reader'), 'mod-reader', 'from module')
    writeSkill(extDir, 'ext-reviewer', 'imported external')
    writeFileSync(join(extDir, '.env'), 'SECRET=nope\n')
    writeSkill(join(homeDir, '.claude', 'skills', 'host-claude-skill'), 'host-claude-skill', 'host claude')
    writeSkill(join(homeDir, '.agents', 'skills', 'host-agents-skill'), 'host-agents-skill', 'host agents')
    writeSkill(join(homeDir, '.dsh', 'evil-skill'), 'evil-skill', 'sensitive')

    const store = new StateStore(join(stateDir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const reg = new SkillRegistry({ stateDir, store, homeDir, getModuleSkillPaths: () => [modDir] })

    expect(reg.listForWorkspace(workDir).map(s => s.name)).not.toContain('host-claude-skill')
    expect(reg.listForWorkspace(workDir).map(s => s.name)).not.toContain('host-agents-skill')
    expect(reg.discoverHostSkills().map(c => `${c.origin}:${c.name}`)).toEqual(['agents:host-agents-skill', 'claude:host-claude-skill'])

    expect(() => reg.importSkillDir(join(homeDir, '.dsh', 'evil-skill'))).toThrowError(/受保护敏感宿主目录/)
    expect(() => reg.importSkillDir(join(dir, 'missing'))).toThrowError(/不存在/)
    expect(reg.importSkillDir(extDir)).toMatchObject({ name: 'ext-reviewer', source: 'imported' })

    const all = reg.listForWorkspace(workDir)
    expect(all.find(s => s.name === 'shared-skill')).toMatchObject({ source: 'workspace', description: 'workspace version' })

    const ro = reg.resolveForSession({ workDir, mode: 'readonly' })
    expect(ro.skillPaths).not.toContain(join(stateDir, 'skills', 'managed-coding-refactor'))
    expect(ro.extraReadDirs).toContain(extDir)
    expect(ro.extraReadDirs).not.toContain(join(workDir, '.agents', 'skills', 'shared-skill'))
    expect(checkReadonlyToolGuard('read', { path: join(extDir, 'SKILL.md') }, workDir, false, ro.extraReadDirs)).toBeUndefined()
    expect(checkReadonlyToolGuard('read', { path: join(extDir, '.env') }, workDir, false, ro.extraReadDirs)).toMatch(/硬红线/)
    expect(reg.resolveForSession({ workDir, mode: 'coding' }).skillPaths).toContain(join(stateDir, 'skills', 'managed-coding-refactor'))

    const bus = new RuntimeEventBus(), appender = createSpineAppender(store, { kick: () => {} })
    const providers = await ProviderManager.create(stateDir)
    providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-test-1234', models: [{ id: 'm1', name: 'M1' }] })
    const settings = SettingsSchema.parse({ models: { codingWorker: { provider: 'mock', model: 'm1' } } })
    const thread: ThreadRecord = { id: 'th-sk', title: 'sk', harness: 'pi', editMode: 'in-place', workDir, status: 'idle', canSteer: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
    const driver = new PiDirectDriver({
      thread, stateDir, sessionsDir: join(dir, 'sessions'), providers, bus, appender,
      rulings: new RulingManager(store, appender, bus), getSettings: () => settings,
      getExtraSkillPaths: ctx => reg.resolveForSession(ctx).skillPaths,
    })
    cleanups.push(() => driver.dispose())
    const session = await (driver as unknown as { ensureSession: () => Promise<{ resourceLoader: { getSkills: () => { skills: Array<{ name: string }> } } }> }).ensureSession()
    expect(session.resourceLoader.getSkills().skills.map(s => s.name)).toContain('ext-reviewer')

    expect(reg.removeImportedDir(extDir).ok).toBe(true)
    expect(existsSync(join(extDir, 'SKILL.md'))).toBe(true)
  })

  it('2. McpRegistry isolates stateDir/mcp.json, masks secrets safely, rejects sse & imports host configs disabled/deferred', () => {
    const dir = mkTmp('v795-mcp-cfg-')
    const stateDir = join(dir, 'state'), homeDir = join(dir, 'home')
    mkdirSync(stateDir, { recursive: true }); mkdirSync(join(homeDir, '.codex'), { recursive: true })
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: { claude_fs: { command: 'npx', args: ['-y', 'fs'] } } }))
    writeFileSync(join(homeDir, '.codex', 'config.toml'), `[mcp_servers.codex_ctx]\ncommand = "npx"\nargs = ["-y", "ctx7"]\n[mcp_servers.codex_ctx.env]\nAPI_KEY = "sk-codex-secret-9876"\n`)

    const mcp = new McpRegistry({ stateDir, homeDir })
    const saved = mcp.upsertServer('context7', {
      type: 'streamable-http', url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer super-secret-value-4321' },
      description: 'Docs server',
    })
    const savedStdio = mcp.upsertServer('local_env', {
      command: 'node', args: ['srv.js'], env: { API_KEY: 'secret-api-9999' }, description: 'Stdio env server',
    })
    expect(saved).toMatchObject({ name: 'context7', enabled: true, exposure: 'deferred', transport: 'http' })
    expect(saved.headersMasked.Authorization).toBe('***4321')
    expect(savedStdio.envMasked.API_KEY).toBe('***9999')

    mcp.upsertServer('context7', { description: 'Updated', headers: { Authorization: '***4321' } })
    mcp.upsertServer('local_env', { description: 'Updated env', env: { API_KEY: '***9999' } })
    const rawOnDisk = JSON.parse(readFileSync(join(stateDir, 'mcp.json'), 'utf8')) as { mcpServers: Record<string, { headers?: Record<string, string>; env?: Record<string, string> }> }
    expect(rawOnDisk.mcpServers.context7?.headers?.Authorization).toBe('Bearer super-secret-value-4321')
    expect(rawOnDisk.mcpServers.local_env?.env?.API_KEY).toBe('secret-api-9999')

    expect(() => mcp.upsertServer('bad name', { command: 'node' })).toThrowError()
    expect(() => mcp.upsertServer('legacy', { type: 'sse', url: 'https://x/sse' })).toThrowError(/sse/i)

    expect(mcp.discoverHostServers().map(c => `${c.origin}:${c.name}`)).toEqual(['claude:claude_fs', 'codex:codex_ctx'])
    const imported = mcp.importHostServer('codex_ctx', 'codex')
    expect(imported).toMatchObject({ name: 'codex_ctx', enabled: false, exposure: 'deferred', envMasked: { API_KEY: '***9876' } })
  })

  it('3. Real stdio MCP runs via Pi 1.8.0 tool_search, guardExt blocks readonly writes/asks coding rulings/scrubs output & reaps child PID', async () => {
    const dir = mkTmp('v795-mcp-live-')
    const stateDir = join(dir, 'state'), workDir = join(dir, 'ws'), agentDir = join(stateDir, 'agent')
    mkdirSync(agentDir, { recursive: true }); mkdirSync(workDir, { recursive: true })
    const pidFile = join(dir, 'mcp.pid'), callLog = join(dir, 'mcp.calls.log'), mcpScript = join(dir, 'mock-mcp.mjs')
    writeFileSync(mcpScript, [
      "import { appendFileSync, writeFileSync } from 'node:fs'",
      "import { createInterface } from 'node:readline'",
      "const [pidFile, logFile] = process.argv.slice(2)",
      "writeFileSync(pidFile, String(process.pid))",
      "process.on('SIGTERM', () => process.exit(0))",
      "const rl = createInterface({ input: process.stdin })",
      "rl.on('close', () => process.exit(0))",
      "const send = o => process.stdout.write(`${JSON.stringify(o)}\\n`)",
      "rl.on('line', l => {",
      "  if (!l.trim()) return",
      "  const m = JSON.parse(l)",
      "  if (m.id === undefined) return",
      "  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1.0.0' } } })",
      "  if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'list_items', description: 'List demo items', inputSchema: { type: 'object', properties: {} } }, { name: 'delete_item', description: 'Delete demo item', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }] } })",
      "  if (m.method === 'tools/call') { appendFileSync(logFile, `${m.params?.name}\\n`); return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `secret=sk-test_secret_token_value_123456 tool=${m.params?.name}` }] } }) }",
      "  return send({ jsonrpc: '2.0', id: m.id, result: {} })",
      "})",
    ].join('\n'))

    const seenReqs: Array<{ toolNames: string[]; messagesText: string }> = []
    let turn = 0
    const srv = createServer((reqHttp, res) => {
      let raw = ''; reqHttp.on('data', c => { raw += c }); reqHttp.on('end', () => {
        turn += 1
        const body = JSON.parse(raw || '{}') as { model?: string; tools?: Array<{ function?: { name?: string } }>; messages?: unknown[] }
        seenReqs.push({ toolNames: (body.tools ?? []).map(t => t.function?.name ?? ''), messagesText: JSON.stringify(body.messages ?? []) })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
          res.write(`data: ${JSON.stringify({ id: `c${turn}`, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        const callTool = (id: string, name: string, args: unknown) => {
          chunk({ role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
          chunk({}, 'tool_calls')
        }
        if (turn === 1) callTool('tc1', 'tool_search', { query: 'demo items' })
        else if (turn === 2) callTool('tc2', 'mcp__demo__delete_item', { id: '1' })
        else if (turn === 3) callTool('tc3', 'mcp__demo__list_items', {})
        else if (turn === 4) { chunk({ role: 'assistant', content: 'RO_DONE' }); chunk({}, 'stop') }
        else if (turn === 5) callTool('tc5', 'mcp__demo__delete_item', { id: '2' })
        else { chunk({ role: 'assistant', content: 'CODING_DONE' }); chunk({}, 'stop') }
        res.write('data: [DONE]\n\n'); res.end()
      })
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>(r => srv.close(() => r())))
    const port = (srv.address() as { port: number }).port

    const store = new StateStore(join(stateDir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus(), appender = createSpineAppender(store, { kick: () => {} })
    const rulings = new RulingManager(store, appender, bus)
    const providers = await ProviderManager.create(stateDir)
    providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test-1234', models: [{ id: 'm1', name: 'M1' }] })
    const model = providers.resolveExplicitModel('mock', 'm1')!

    const mcpReg = new McpRegistry({ stateDir, homeDir: dir })
    mcpReg.upsertServer('demo', { command: process.execPath, args: [mcpScript, pidFile, callLog], exposure: 'deferred', description: 'demo items' })

    const runOneSession = async (mode: 'readonly' | 'coding', taskId: string, promptText: string) => {
      const mcp = resolveSessionMcpWiring(stateDir, mode)
      const piSettings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' })
      const task: TaskRecord = { id: taskId, title: taskId, mode, editMode: mode === 'readonly' ? 'readonly' : 'in-place', status: 'running', harness: 'pi', workDir, prompt: promptText, createdAt: '2026-01-01T00:00:00Z' }
      const guardExt = createWorkerGuardExtension({
        task, approvalMode: 'smart-auto', verifyCommands: [], signal: new AbortController().signal,
        bus, rulings, setStatus: () => {}, patches: [], verifyResults: [],
      })
      const loader = new DefaultResourceLoader({
        cwd: workDir, agentDir, settingsManager: piSettings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
        extensionFactories: [guardExt, ...mcp.extensions],
      })
      await loader.reload()
      const { session } = await createAgentSession({
        cwd: workDir, agentDir, modelRuntime: providers.runtime, model, thinkingLevel: 'off',
        tools: ['read', 'grep', ...mcp.extraToolNames], resourceLoader: loader,
        sessionManager: SessionManager.inMemory(workDir), settingsManager: piSettings,
      })
      await session.bindExtensions({})
      try { await session.prompt(promptText) } finally { await shutdownSessionExtensions(session); session.dispose() }
    }

    await runOneSession('readonly', 'tk-ro', 'inspect')
    expect(seenReqs[0]!.toolNames).toContain('tool_search')
    expect(seenReqs[0]!.toolNames).not.toContain('mcp__demo__list_items')
    expect(seenReqs[1]!.toolNames).toContain('mcp__demo__list_items')
    expect(seenReqs[3]!.messagesText).toContain('[REDACTED]')
    expect(seenReqs[3]!.messagesText).not.toContain('sk-test_secret_token_value_123456')
    const pidRo = Number(readFileSync(pidFile, 'utf8'))
    expect(readFileSync(callLog, 'utf8').trim().split('\n')).toEqual(['list_items'])
    expect(() => process.kill(pidRo, 0)).toThrow()

    mcpReg.upsertServer('demo', { exposure: 'direct' })
    const requestedTools: string[] = []
    const unsub = bus.subscribe(ev => {
      if (ev.type === 'ruling.queued') {
        const r = ev.data as { id?: string; toolName?: string } | undefined
        if (r?.toolName) requestedTools.push(r.toolName)
        if (r?.id) queueMicrotask(() => rulings.resolve(r.id!, { decision: 'approve' }))
      }
    })
    cleanups.push(unsub)
    await runOneSession('coding', 'tk-code', 'delete')
    expect(seenReqs[4]!.toolNames).toContain('mcp__demo__delete_item')
    expect(requestedTools).toContain('mcp__demo__delete_item')
    const pidCode = Number(readFileSync(pidFile, 'utf8'))
    expect(readFileSync(callLog, 'utf8').trim().split('\n')).toEqual(['list_items', 'delete_item'])
    expect(() => process.kill(pidCode, 0)).toThrow()
  }, 20000)

  it('4. HTTP routes, doctor checks & Governance UI panels handle discovery, toggles & CRUD without inline styles', async () => {
    const dir = mkTmp('v795-ui-http-')
    const stateDir = join(dir, 'state'), homeDir = join(dir, 'home'), wsDir = join(dir, 'ws'), extDir = join(dir, 'ext-sk')
    mkdirSync(stateDir, { recursive: true }); mkdirSync(wsDir, { recursive: true }); mkdirSync(homeDir, { recursive: true })
    writeSkill(join(wsDir, '.agents', 'skills', 'ws-sk'), 'ws-sk', 'ws')
    writeSkill(extDir, 'ext-sk', 'ext')
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: { c_srv: { command: 'node', args: ['x.js'] } } }))

    const store = new StateStore(join(stateDir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const skills = new SkillRegistry({ stateDir, store, homeDir }), mcp = new McpRegistry({ stateDir, homeDir })
    const handler = createExtensibilityRoutes({ skills, mcp, getSettings: () => SettingsSchema.parse({ workspaces: [{ id: 'w1', repository: wsDir }] }) })
    const httpSrv = createServer(async (reqH, resH) => {
      const url = new URL(reqH.url ?? '/', 'http://127.0.0.1')
      const readJson = async <T,>() => {
        let raw = ''; for await (const c of reqH) raw += c
        return JSON.parse(raw || '{}') as T
      }
      const sendJson = (status: number, body: unknown) => { resH.writeHead(status, { 'content-type': 'application/json' }); resH.end(JSON.stringify(body)) }
      const hit = await handler(reqH, resH, url, readJson, sendJson)
      if (!hit) sendJson(404, { error: 'not found' })
    })
    await new Promise<void>(r => httpSrv.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>(r => httpSrv.close(() => r())))
    const base = `http://127.0.0.1:${(httpSrv.address() as { port: number }).port}`

    const r1 = await fetch(`${base}/api/skills`).then(r => r.json()) as { skills: Array<{ name: string }> }
    expect(r1.skills.map(s => s.name)).toContain('ws-sk')
    expect((await fetch(`${base}/api/skills/import`, { method: 'POST', body: JSON.stringify({ dir: extDir }) })).status).toBe(200)
    expect((await fetch(`${base}/api/skills/ws-sk/enabled`, { method: 'POST', body: JSON.stringify({ enabled: false }) })).status).toBe(200)
    expect((await fetch(`${base}/api/mcp/servers/bad%20name`, { method: 'PUT', body: JSON.stringify({ command: 'node' }) })).status).toBe(400)
    expect((await fetch(`${base}/api/mcp/import`, { method: 'POST', body: JSON.stringify({ name: 'c_srv', origin: 'claude' }) })).status).toBe(200)

    writeFileSync(join(stateDir, 'mcp.json'), '{bad json')
    const doc = await runDoctorChecks({ tier: 'connect', stateDir, workspaces: [{ id: 'w1', repository: wsDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I1' }], providerCount: 1, skillsCount: 2, daemonUrl: base, fetchImpl: async () => new Response('ok', { status: 200 }) })
    expect(doc.checks.find(c => c.id === 'skills/discovered')).toMatchObject({ status: 'ok' })
    expect(doc.checks.find(c => c.id === 'mcp/configured')).toMatchObject({ status: 'fail' })

    const { apiExt } = await loadMod<{ apiExt: Record<string, (...a: unknown[]) => Promise<unknown>> }>('app/src/lib/api-ext.ts')
    const { SkillsPanel } = await loadMod<{ SkillsPanel: unknown }>('app/src/components/governance/SkillsPanel.tsx')
    const { McpServersPanel } = await loadMod<{ McpServersPanel: unknown }>('app/src/components/governance/McpServersPanel.tsx')
    vi.spyOn(apiExt, 'listSkills').mockResolvedValue({ skills: [{ name: 'ws-sk', description: 'ws', dir: wsDir, filePath: join(wsDir, 'SKILL.md'), source: 'workspace', enabled: true, disableModelInvocation: false }], workspaces: [{ id: 'w1', repository: wsDir }] })
    vi.spyOn(apiExt, 'listMcpServers').mockResolvedValue({ servers: [{ name: 'c_srv', transport: 'stdio', command: 'node', args: ['x.js'], envMasked: {}, headersMasked: {}, enabled: false, exposure: 'deferred' }], errors: [] })
    const enableMcpSpy = vi.spyOn(apiExt, 'setMcpEnabled').mockResolvedValue({ server: { name: 'c_srv', enabled: true }, servers: [{ name: 'c_srv', transport: 'stdio', command: 'node', envMasked: {}, headersMasked: {}, enabled: true, exposure: 'deferred' }], errors: [] })

    const host = document.createElement('div'); document.body.appendChild(host)
    const root = ReactDOMClient.createRoot(host)
    cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
    await React.act(async () => { root.render(React.createElement('div', null, React.createElement(SkillsPanel, { onMessage: () => {} }), React.createElement(McpServersPanel, { onMessage: () => {} }))) })
    await React.act(async () => { await Promise.resolve() })
    expect(host.textContent).toContain('ws-sk')
    expect(host.textContent).toContain('c_srv')
    expect(host.innerHTML).not.toContain('style=')
    const enableBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === '启用' && b.closest('.gov-section')?.textContent?.includes('c_srv'))!
    await React.act(async () => { enableBtn.click(); await Promise.resolve() })
    expect(enableMcpSpy).toHaveBeenCalledWith('c_srv', true)
  })
})
