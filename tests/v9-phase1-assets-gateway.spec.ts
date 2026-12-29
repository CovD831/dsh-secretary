import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import {
  ConnectorGateway, ConnectorProxyServer, ConnectorVault, createMacKeychainKeyProvider,
  VaultLockedError, type KeychainExecFn,
} from '../src/runtime/connectors/index.ts'
import { PrivateVaultStore } from '../src/runtime/connectors/vault-items.ts'
import { buildAssetsSummary } from '../src/runtime/assets-summary.ts'
import { buildEgoBrowserWorkerTools, type EgoBrowserRunner } from '../src/runtime/ego-browser/index.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { GatewayLeaseStore } from '../src/runtime/loopback-gateway.ts'
import { createMcpAuditExtension } from '../src/runtime/mcp-secrets.ts'
import { ModelProxyServer } from '../src/runtime/model-proxy.ts'
import { ModelRouter } from '../src/runtime/model-router.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { WebSearchConfigStore } from '../src/runtime/web-search-store.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
const cleanups: Array<() => Promise<void>> = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

async function startHttpServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ origin: string }> {
  const srv = createServer(handler)
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  cleanups.push(() => new Promise<void>(resolve => srv.close(() => resolve())))
  return { origin: `http://127.0.0.1:${port}` }
}

function makeSpineCore() {
  const dir = mkTmp('v9-p1-core-')
  const store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
  const appender = createSpineAppender(store, flusher)
  const rulings = new RulingManager(store, appender, bus)
  cleanups.push(async () => { store.close() })
  return { dir, store, bus, appender, rulings }
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!().catch(() => undefined)
  while (temps.length) { try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ } }
})

describe('Phase 1 · 资产止血、单端口统一网关、滑动租约与 M0 审计闭环', () => {
  it('1. web-search.json 明文 apiKey 原子迁入 Vault（含写失败保留保护与磁盘零明文扫描）', async () => {
    const dir = mkTmp('v9-websearch-')
    mkdirSync(join(dir, 'models'), { recursive: true })
    const legacyKey = 'tvly-legacy-plain-99887766'
    const wsPath = join(dir, 'models', 'web-search.json')
    writeFileSync(wsPath, JSON.stringify({ enabled: true, provider: 'tavily', baseUrl: 'https://api.tavily.com', apiKey: legacyKey }, null, 2), 'utf8')

    // 若 Vault 校验失败，严禁剥离磁盘旧明文
    const failVault = new ConnectorVault(dir)
    const origGet = failVault.get.bind(failVault)
    failVault.get = id => (id === 'websearch:apiKey' ? 'mismatch' : origGet(id))
    new WebSearchConfigStore(dir, failVault).getConfig()
    expect(readFileSync(wsPath, 'utf8')).toContain(legacyKey)
    failVault.get = origGet

    // 正常迁移并校验磁盘文件权限与零明文
    const realVault = new ConnectorVault(dir)
    const store = new WebSearchConfigStore(dir, realVault)
    const cfg = store.getConfig()
    expect(cfg.apiKey).toBe(legacyKey)
    const diskRaw = readFileSync(wsPath, 'utf8')
    expect(diskRaw).not.toContain(legacyKey)
    expect(diskRaw).not.toContain('"apiKey"')
    expect(statSync(wsPath).mode & 0o777).toBe(0o600)
    expect(realVault.get('websearch:apiKey')).toBe(legacyKey)

    // BackendApp 全量落盘文件零明文扫描
    const appDir = mkTmp('v9-no-plain-')
    const app = await createBackendApp({ stateDir: appDir, includeBuiltinDeposits: false })
    cleanups.push(() => app.close())
    app.host.webSearch.update({ provider: 'brave', apiKey: 'BSA_app_search_secret_123' })
    app.host.providers.upsertProvider({ id: 'p-clean', name: 'Clean', api: 'openai-completions', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-provider-clean-456', models: [{ id: 'gpt-5', name: 'GPT-5' }] })
    app.mcp.upsertServer('mcp-clean', { command: 'npx', args: ['-y', 'demo'], env: { DEMO_TOKEN: 'mcp_secret_789012' } })
    for (const rel of ['models/web-search.json', 'models/byok-providers.json', 'mcp.json']) {
      const text = readFileSync(join(appDir, rel), 'utf8')
      expect(text).not.toContain('BSA_app_search_secret_123')
      expect(text).not.toContain('sk-provider-clean-456')
      expect(text).not.toContain('mcp_secret_789012')
    }
  })

  it('2. 统一单端口复用 /m /r /c /c-prompt，默认>=300s超时，内部令牌隔离且/c仅扫当前连接器密钥', async () => {
    const c = makeSpineCore()
    const connSecret = 'sk-conn-a-only-11223344'
    const otherSecret = 'sk-other-vault-55667788'
    const modelUp = await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, url: req.url, auth: req.headers.authorization }))
    })
    const connUp = await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (req.url?.includes('/none')) {
        res.write('data: {"leak":"sk-genericPatternSecret1234567890"}\n\n')
      } else {
        res.write(`data: {"own":"${connSecret}","other":"${otherSecret}"}\n\n`)
      }
      res.end()
    })

    const pm = await ProviderManager.create(c.dir, { vault: new ConnectorVault(c.dir), startProxy: true, appender: c.appender })
    cleanups.push(() => pm.close())
    pm.upsertProvider({ id: 'oai-test', name: 'OAI', api: 'openai-completions', baseUrl: `${modelUp.origin}/v1`, apiKey: 'sk-model-up-9999', models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }] })
    expect((pm.proxy as unknown as { requestTimeoutMs: number }).requestTimeoutMs).toBeGreaterThanOrEqual(300_000)

    const gw = new ConnectorGateway({
      stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings, vault: pm.vault,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    gw.upsert({ id: 'conn-a', name: 'ConnA', preset: 'custom', baseUrl: connUp.origin, authKind: 'bearer', allowPrivateHost: true, secret: connSecret })
    gw.upsert({ id: 'conn-b', name: 'ConnB', preset: 'custom', baseUrl: connUp.origin, authKind: 'bearer', allowPrivateHost: true, secret: otherSecret })
    gw.upsert({ id: 'conn-none', name: 'ConnNone', preset: 'custom', baseUrl: connUp.origin, authKind: 'none', allowPrivateHost: true })

    const connProxy = new ConnectorProxyServer({ gateway: gw, server: pm.gateway })
    const origin = await connProxy.start()
    expect(origin).toBe(pm.proxy.getOrigin())

    // 内部 Pi 令牌可访问 /m 与兼容 /r（保留 query），但严禁访问 /c 与 /c-prompt
    const mRes = await fetch(`${origin}/m/oai-test/v1/chat/completions?beta=true`, {
      method: 'POST', headers: { authorization: `Bearer ${pm.proxy.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4', messages: [] }),
    })
    expect(mRes.status).toBe(200)
    expect((await mRes.json() as { url: string }).url).toBe('/v1/chat/completions?beta=true')

    const rRes = await fetch(`${origin}/r/oai-test/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${pm.proxy.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4', messages: [] }),
    })
    expect(rRes.status).toBe(200)
    expect((await fetch(`${origin}/c`, { headers: { authorization: `Bearer ${pm.proxy.token}` } })).status).toBe(401)
    expect((await fetch(`${origin}/c-prompt`, { method: 'POST', headers: { authorization: `Bearer ${pm.proxy.token}` }, body: '{}' })).status).toBe(401)

    // /c 流式脱敏绝不调 vault.allValues() 全库扫描，且对 authKind=none 仍擦除通用正则密钥
    const allSpy = vi.spyOn(gw.vault, 'allValues')
    const thTok = connProxy.issueToken({ threadId: 'th-scoped', workspaceId: 'ws-1' })
    const cRes = await fetch(`${origin}/c/conn-a/stream`, { headers: { authorization: `Bearer ${thTok}` } })
    const cText = await cRes.text()
    expect(cRes.status).toBe(200)
    expect(cText).not.toContain(connSecret)
    expect(cText).toContain('[REDACTED_SECRET]')
    expect(allSpy).not.toHaveBeenCalled()

    const noneRes = await fetch(`${origin}/c/conn-none/none`, { headers: { authorization: `Bearer ${thTok}` } })
    const noneText = await noneRes.text()
    expect(noneText).not.toContain('sk-genericPatternSecret1234567890')
  })

  it('3. 65 分钟滑动租约 gw_*（活跃顺延/61m空闲失效/24h硬上限/内存零明文/归档与删除即吊销）', async () => {
    let nowMs = 1_000_000
    const leaseStore = new GatewayLeaseStore({ now: () => nowMs })
    const tok = leaseStore.issue({ threadId: 'th-long', workspaceId: 'ws-1' })
    expect(tok).toMatch(/^gw_/)
    const rawDump = JSON.stringify([...(leaseStore as unknown as { leases: Map<string, unknown> }).leases.entries()])
    expect(rawDump).not.toContain(tok)

    nowMs += 35 * 60_000
    expect(leaseStore.authenticate(tok)?.scope.threadId).toBe('th-long')
    nowMs += 30 * 60_000 // t = 65m
    expect(leaseStore.authenticate(tok)?.scope.threadId).toBe('th-long')
    nowMs += 61 * 60_000 // idle 61m > 1h
    expect(leaseStore.authenticate(tok)).toBeUndefined()

    const tokHard = leaseStore.issue({ threadId: 'th-hard' })
    for (let step = 0; step < 48; step++) {
      nowMs += 30 * 60_000
      if (step < 47) expect(leaseStore.authenticate(tokHard)).toBeDefined()
    }
    expect(leaseStore.authenticate(tokHard)).toBeUndefined() // >= 24h hard cap

    // HTTP 65m 滑动续租 + 归档/删除即时吊销
    let httpClock = 5_000_000
    const proxy = new ModelProxyServer({
      router: new ModelRouter(() => httpClock),
      now: () => httpClock,
      resolveTarget: () => undefined,
    })
    const origin = await proxy.start()
    cleanups.push(() => proxy.close())
    const httpTok = proxy.issueToken({ threadId: 'th-http' })
    httpClock += 35 * 60_000
    expect((await fetch(`${origin}/m/missing`, { headers: { authorization: `Bearer ${httpTok}` } })).status).toBe(404)
    httpClock += 30 * 60_000 // t = 65m
    expect((await fetch(`${origin}/m/missing`, { headers: { authorization: `Bearer ${httpTok}` } })).status).toBe(404)
    httpClock += 61 * 60_000
    expect((await fetch(`${origin}/m/missing`, { headers: { authorization: `Bearer ${httpTok}` } })).status).toBe(401)

    const appDir = mkTmp('v9-revoke-')
    const wsDir = mkTmp('v9-revoke-ws-')
    const app = await createBackendApp({
      stateDir: appDir, includeBuiltinDeposits: false,
      initialSettings: SettingsSchema.parse({ workspaces: [{ id: 'ws-main', name: 'Main', repository: wsDir, defaultBranch: 'main' }] }),
    })
    cleanups.push(() => app.close())
    const gwOrigin = app.connectorProxy.getOrigin()!
    const th1 = await app.threads.create({ title: 'archive-test', harness: 'pi', workspaceId: 'ws-main', editMode: 'in-place' })
    const t1 = app.connectorProxy.issueToken({ threadId: th1.id, workspaceId: 'ws-main' })
    expect((await fetch(`${gwOrigin}/c`, { headers: { authorization: `Bearer ${t1}` } })).status).toBe(200)
    app.threads.update(th1.id, { archived: true })
    expect((await fetch(`${gwOrigin}/c`, { headers: { authorization: `Bearer ${t1}` } })).status).toBe(401)
  })

  it('4. providers.ts 禁止含密接口明文环境变量回退（无网关报 GATEWAY_UNAVAILABLE，mcode 禁注明文，无密本地网关放行）', async () => {
    const dir = mkTmp('v9-no-plain-env-')
    const pm = await ProviderManager.create(dir)
    cleanups.push(() => pm.close())
    pm.upsertProvider({ id: 'keyed', name: 'Keyed', api: 'openai-completions', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-keyed-secret-1234', models: [{ id: 'gpt-5', name: 'GPT-5' }] })
    pm.upsertProvider({ id: 'magpie', name: 'Magpie', api: 'openai-completions', baseUrl: 'http://127.0.0.1:43425/v1', models: [{ id: 'local-m', name: 'Local' }] })

    expect(() => pm.resolveExternalCliEnv('keyed', 'codex')).toThrow(/回环代签网关未启动/)
    expect(pm.resolveExternalCliEnv('magpie', 'codex')).toEqual({ OPENAI_BASE_URL: 'http://127.0.0.1:43425/v1' })

    await pm.ensureProxyStarted()
    expect(() => pm.resolveExternalCliEnv('keyed', 'mcode')).toThrow(/mcode 暂不支持回环代签网关/)
    expect(pm.resolveExternalCliEnv('magpie', 'mcode')).toBeUndefined()
    const okEnv = pm.resolveExternalCliEnv('keyed', 'codex')!
    expect(okEnv.OPENAI_API_KEY).toMatch(/^gw_/)
    expect(okEnv.OPENAI_BASE_URL).toContain('/m/keyed/v1')
  })

  it('5. VaultKeyProvider（2s超时夹具、默认保留旧盘备份、指纹防降级 vault_locked 不毁库）', () => {
    const dir = mkTmp('v9-vault-kc-')
    const kcStore = new Map<string, string>()
    let kcMode: 'ok' | 'timeout' | 'locked' | 'wrong-key' = 'ok'
    let seenTimeout = 0
    const mockExec: KeychainExecFn = (args, opts) => {
      seenTimeout = opts.timeoutMs
      if (kcMode === 'timeout') return { status: null, stdout: '', stderr: '', errorCode: 'ETIMEDOUT' }
      if (kcMode === 'locked') return { status: 36, stdout: '', stderr: 'User interaction is not allowed.' }
      const cmd = args[0]
      const s = args[args.indexOf('-s') + 1]!, a = args[args.indexOf('-a') + 1]!
      const slot = `${s}:${a}`
      if (cmd === 'add-generic-password') {
        kcStore.set(slot, args[args.indexOf('-w') + 1]!)
        return { status: 0, stdout: '', stderr: '' }
      }
      if (kcMode === 'wrong-key') return { status: 0, stdout: randomBytes(32).toString('base64'), stderr: '' }
      const v = kcStore.get(slot)
      return v ? { status: 0, stdout: `${v}\n`, stderr: '' } : { status: 44, stdout: '', stderr: 'not found' }
    }

    const pTimeout = createMacKeychainKeyProvider({ stateDir: dir, timeoutMs: 9999, exec: mockExec })
    pTimeout.loadKey()
    expect(seenTimeout).toBe(2000)

    const v1 = new ConnectorVault(dir, { keychainExec: mockExec })
    v1.set('api-1', 'secret-alpha-123456')
    const mig = v1.migrateToKeychain()
    expect(mig.migrated).toBe(true)
    expect(mig.backupKept).toBe(true)
    expect(existsSync(v1.keyPath)).toBe(true)
    const encBefore = readFileSync(v1.dataPath)
    const encMeta = JSON.parse(encBefore.toString('utf8')) as { keySource: string; keyFingerprint: string }
    expect(encMeta.keySource).toBe('keychain')
    expect(encMeta.keyFingerprint).toBe(mig.keyFingerprint)

    // Keychain 2s 超时或交互锁定 -> vault_locked，严禁降级读 vault.key，vault.enc 字节零破坏
    kcMode = 'timeout'
    const vLocked1 = new ConnectorVault(dir, { keychainExec: mockExec })
    expect(vLocked1.getLockState().locked).toBe(true)
    expect(() => vLocked1.get('api-1')).toThrow(VaultLockedError)
    expect(() => vLocked1.set('api-2', 'nope')).toThrow(VaultLockedError)
    expect(() => vLocked1.delete('api-1')).toThrow(VaultLockedError)
    expect(readFileSync(v1.dataPath).equals(encBefore)).toBe(true)

    kcMode = 'locked'
    const vLocked2 = new ConnectorVault(dir, { keychainExec: mockExec })
    expect(() => vLocked2.get('api-1')).toThrow(VaultLockedError)

    kcMode = 'wrong-key'
    const vLocked3 = new ConnectorVault(dir, { keychainExec: mockExec })
    expect(vLocked3.getLockState().locked).toBe(true)
    expect(vLocked3.getLockState().reason).toContain('指纹不匹配')

    // 显式关闭旧盘备份后恢复正常解锁
    kcMode = 'ok'
    const vOk = new ConnectorVault(dir, { keychainExec: mockExec })
    expect(vOk.get('api-1')).toBe('secret-alpha-123456')
    const migClean = vOk.migrateToKeychain({ keepDiskBackup: false })
    expect(migClean.backupKept).toBe(false)
    expect(existsSync(vOk.keyPath)).toBe(false)
    expect(new ConnectorVault(dir, { keychainExec: mockExec }).get('api-1')).toBe('secret-alpha-123456')
  })

  it('6. 补齐剩余 3 处 M0 审计：model.proxied、ego.high_risk_action、mcp.called', async () => {
    const c = makeSpineCore()
    const modelUp = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: '1', usage: { prompt_tokens: 12, completion_tokens: 8 } }))
    })
    const pm = await ProviderManager.create(c.dir, { vault: new ConnectorVault(c.dir), startProxy: true, appender: c.appender })
    cleanups.push(() => pm.close())
    pm.upsertProvider({ id: 'm-audit', name: 'MAudit', api: 'openai-completions', baseUrl: `${modelUp.origin}/v1`, apiKey: 'sk-audit-1234', models: [{ id: 'custom-unpriced-audit', name: 'Custom Audit' }] })
    const thTok = pm.proxy.issueToken({ threadId: 'th-audit-1', workspaceId: 'ws-1' })
    const mResp = await fetch(`${pm.proxy.getOrigin()}/m/m-audit/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${thTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'custom-unpriced-audit', messages: [] }),
    })
    expect(mResp.status).toBe(200)

    // ego-browser 高危动作 M0 审计（放行与拒绝均入脊）
    const workDir = mkTmp('v9-ego-work-')
    writeFileSync(join(workDir, 'demo.png'), 'png', 'utf8')
    const mockRunner = {
      execute: vi.fn(async (cmd: string) => ({
        ok: true, url: 'https://example.com/form', title: 'Form',
        data: cmd === 'inspect' ? { meta: { known: true, tagName: 'button', type: 'submit', innerText: '发布' } } : { snapshot: 'snap' },
      })),
      enforceUrlSafety: vi.fn(async (_s: string, u?: string) => new URL(u ?? 'https://example.com/form')),
      formatSnapshot: (s: string) => s,
    } as unknown as EgoBrowserRunner
    const egoTools = buildEgoBrowserWorkerTools({
      taskId: 'tk-ego-audit', taskTitle: 'Ego Audit', workDir, mode: 'coding',
      runner: mockRunner, rulings: c.rulings, bus: c.bus, appender: c.appender,
    })
    const actTool = egoTools.find(t => t.name === 'ego_act')!
    const uploadTool = egoTools.find(t => t.name === 'ego_upload')!
    const tAct = setInterval(() => {
      const p = c.rulings.list({ status: 'pending' })
      if (p.length) { clearInterval(tAct); c.rulings.resolve(p[0]!.id, { decision: 'approve' }) }
    }, 10)
    await actTool.execute('call-act', { action: 'click', target: '@b1' }, undefined, undefined, undefined as never)
    clearInterval(tAct)
    const tUp = setInterval(() => {
      const p = c.rulings.list({ status: 'pending' })
      if (p.length) { clearInterval(tUp); c.rulings.resolve(p[0]!.id, { decision: 'reject', note: 'deny upload' }) }
    }, 10)
    await uploadTool.execute('call-up', { target: 'input[type=file]', files: ['demo.png'] }, undefined, undefined, undefined as never)
    clearInterval(tUp)

    // mcp.called M0 审计（含错误输出秘密擦除）
    pm.vault.set('mcp:demo:env:TOK', 'mcp_super_secret_9988')
    const mcpExt = createMcpAuditExtension(pm.vault, { appender: c.appender, threadId: 'th-audit-1' })
    const hooks = new Map<string, (ev: unknown) => unknown>()
    const fac = typeof mcpExt === 'function' ? mcpExt : mcpExt.factory
    fac({ on: (name: string, fn: (ev: unknown) => unknown) => { hooks.set(name, fn) } } as never)
    hooks.get('tool_call')?.({ toolCallId: 'mc1', toolName: 'mcp__github__list_issues' })
    hooks.get('tool_result')?.({ toolCallId: 'mc1', toolName: 'mcp__github__list_issues', isError: false, content: [] })
    hooks.get('tool_call')?.({ toolCallId: 'mc2', toolName: 'mcp__demo__run' })
    hooks.get('tool_result')?.({ toolCallId: 'mc2', toolName: 'mcp__demo__run', isError: true, content: [{ type: 'text', text: 'boom mcp_super_secret_9988' }] })

    const events = (c.store.db.prepare('SELECT value FROM event_spine').all() as Array<{ value: string }>).map(r => JSON.parse(r.value) as { type: string; payload: Record<string, unknown> })
    const modelEv = events.find(e => e.type === 'model.proxied')
    expect(modelEv?.payload).toMatchObject({ targetId: 'm-audit', threadId: 'th-audit-1', costStatus: 'unmeasured', ok: true })
    const egoEvs = events.filter(e => e.type === 'ego.high_risk_action')
    expect(egoEvs.some(e => e.payload.toolName === 'ego_act' && e.payload.approved === true)).toBe(true)
    expect(egoEvs.some(e => e.payload.toolName === 'ego_upload' && e.payload.approved === false)).toBe(true)
    const mcpEvs = events.filter(e => e.type === 'mcp.called')
    expect(mcpEvs.some(e => e.payload.server === 'github' && e.payload.ok === true)).toBe(true)
    const mcpErrEv = mcpEvs.find(e => e.payload.server === 'demo' && e.payload.ok === false)
    expect(String(mcpErrEv?.payload.error)).not.toContain('mcp_super_secret_9988')
    expect(String(mcpErrEv?.payload.error)).toContain('[REDACTED_SECRET]')
  })

  it('7. GET /api/assets/summary（<=120行）聚合8类资产、无 ownerScope/明文且反映 vault_locked 降级', async () => {
    const srcLines = readFileSync(join(process.cwd(), 'src/runtime/assets-summary.ts'), 'utf8').split(/\r?\n/).filter(l => l.trim().length > 0)
    expect(srcLines.length).toBeLessThanOrEqual(120)

    const stateDir = mkTmp('v9-assets-app-')
    const wsDir = mkTmp('v9-assets-ws-')
    mkdirSync(join(stateDir, 'media-blobs'), { recursive: true })
    const app = await createBackendApp({
      stateDir, includeBuiltinDeposits: false,
      initialSettings: SettingsSchema.parse({ workspaces: [{ id: 'ws-1', name: 'Main', repository: wsDir, defaultBranch: 'main' }] }),
    })
    cleanups.push(() => app.close())
    app.host.providers.upsertProvider({ id: 'img-api', name: 'ImgAPI', api: 'openai-completions', baseUrl: 'https://img.example.com/v1', apiKey: 'sk-img-9988', modalities: ['image'], authMode: 'api_key', models: [{ id: 'flux-1', name: 'Flux' }] })
    app.connectors.upsert({ id: 'muse-relay', name: 'Muse Export', preset: 'custom', baseUrl: 'https://muse.example.com', serviceHint: 'muse', secret: 'muse_tok_1234' })
    app.connectors.upsert({ id: 'gh-api', name: 'GitHub', preset: 'github', secret: 'ghp_123456789' })
    app.egoAccounts.upsert('xhs-main', { name: '小红书', platform: 'xiaohongshu', homeUrl: 'https://creator.xiaohongshu.com/' })
    app.mcp.upsertServer('fs-mcp', { command: 'npx', args: ['-y', 'fs'] })
    const vaultItems = new PrivateVaultStore(app.host.store, app.connectors.vault)
    vaultItems.upsert({ id: 'bank-note', kind: 'note', name: '私密备忘', secret: 'top_private_1234' })

    const port = await app.start(0)
    const vaultStatusRes = await fetch(`http://127.0.0.1:${port}/api/vault/status`)
    expect(vaultStatusRes.status).toBe(200)
    expect((await vaultStatusRes.json() as { vault: { locked: boolean } }).vault.locked).toBe(false)
    const res = await fetch(`http://127.0.0.1:${port}/api/assets/summary`)
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean; vault: { locked: boolean }; items: Array<Record<string, unknown>> }
    expect(body.ok).toBe(true)
    expect(body.vault.locked).toBe(false)
    const raw = JSON.stringify(body)
    expect(raw).not.toContain('ownerScope')
    expect(raw).not.toContain('sk-img-9988')
    expect(raw).not.toContain('top_private_1234')
    expect(body.items.find(i => i.id === 'model:img-api')).toMatchObject({ kind: 'model', authMode: 'api_key', modalities: ['image'], policyScope: 'model' })
    expect(body.items.find(i => i.id === 'conn:gh-api')?.policyScope).toBe('connector')
    expect(body.items.find(i => i.id === 'mcp:fs-mcp')?.policyScope).toBe('mcp')
    expect(body.items.find(i => i.id === 'vault:bank-note')?.policyScope).toBeUndefined()
    expect(body.items.find(i => i.id === 'media:blobs')).toMatchObject({ kind: 'media', status: 'ready' })

    // vault_locked 降级态投影
    const kcDir = mkTmp('v9-assets-locked-')
    const execFail: KeychainExecFn = args => (args[0] === 'add-generic-password' ? { status: 0, stdout: '', stderr: '' } : { status: 36, stdout: '', stderr: 'locked' })
    const cLocked = makeSpineCore()
    const vInit = new ConnectorVault(kcDir)
    vInit.set('gh-locked', 'ghp_lock_123456')
    const kcOk: KeychainExecFn = args => {
      if (args[0] === 'add-generic-password') return { status: 0, stdout: '', stderr: '' }
      return { status: 0, stdout: readFileSync(vInit.keyPath, 'utf8'), stderr: '' }
    }
    new ConnectorVault(kcDir, { keychainExec: kcOk }).migrateToKeychain({ keepDiskBackup: false })
    const lockedVault = new ConnectorVault(kcDir, { keychainExec: execFail })
    const gwLocked = new ConnectorGateway({ stateDir: kcDir, store: cLocked.store, appender: cLocked.appender, bus: cLocked.bus, rulings: cLocked.rulings, vault: lockedVault })
    gwLocked.upsert({ id: 'gh-locked', name: 'GH Locked', preset: 'github' })
    const summaryLocked = buildAssetsSummary({ stateDir: kcDir, connectors: gwLocked })
    expect(summaryLocked.vault.locked).toBe(true)
    expect(summaryLocked.items.find(i => i.id === 'conn:gh-locked')?.status).toBe('degraded')
  })
})
