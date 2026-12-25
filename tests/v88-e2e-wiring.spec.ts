import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EGO_RESULT_MARKER, type EgoRunScriptFn } from '../src/runtime/ego-browser/index.ts'
import { buildEgoToolsForTarget, buildWrappedInterconnectSecretaryTools, collectBlockedLocalPorts } from '../src/server/app-routes.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'
import { SENSITIVE_STATE_ENTRIES } from '../src/workspaces/general-space.ts'

const tempDirs: string[] = []
const apps: BackendApp[] = []

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (apps.length) {
    await apps.pop()!.close().catch(() => undefined)
  }
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function sendHttp(opts: {
  readonly port: number
  readonly method: string
  readonly path: string
  readonly headers?: Record<string, string>
  readonly body?: unknown
}): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: opts.port,
      method: opts.method,
      path: opts.path,
      headers: {
        ...(rawBody ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(rawBody).toString() } : {}),
        ...(opts.headers ?? {}),
      },
    }, res => {
      let data = ''
      res.on('data', chunk => { data += chunk.toString('utf8') })
      res.on('end', () => {
        let json: Record<string, unknown> = {}
        try { json = JSON.parse(data) as Record<string, unknown> } catch { json = { raw: data } }
        resolve({ status: res.statusCode ?? 0, json })
      })
    })
    req.on('error', reject)
    if (rawBody) req.write(rawBody)
    req.end()
  })
}

const waitFor = async (fn: () => boolean, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('waitFor timeout')
}

describe('v8.8 Stage 2 end-to-end wiring', () => {
  it('零配置工作区可启动 general 通用任务且跳过 git diff-review，任务结束后自动触发 ego cleanup', async () => {
    const egoOps: Array<{ op: string; payload: Record<string, unknown> }> = []
    const fakeEgoRun: EgoRunScriptFn = async script => {
      const m = /JSON\.parse\(Buffer\.from\("([A-Za-z0-9+/=]+)"/.exec(script)
      const parsed = m ? JSON.parse(Buffer.from(m[1]!, 'base64').toString('utf8')) as { op: string; [k: string]: unknown } : { op: 'unknown' }
      egoOps.push({ op: parsed.op, payload: parsed })
      const out = parsed.op === 'cleanup'
        ? { ok: true, data: { cleaned: [`${String(parsed.prefix ?? '')}default`] } }
        : { ok: true, spaceName: parsed.spaceName, url: parsed.url ?? 'https://example.com', tab: 'agent-1', data: { snapshot: 'ok' } }
      return { stdout: `${EGO_RESULT_MARKER}${JSON.stringify(out)}\n`, stderr: '', exitCode: 0 }
    }

    const app = await createBackendApp({
      stateDir: makeTemp('dsh-v88-wire-gen-'),
      includeBuiltinDeposits: false,
      initialSettings: { workspaces: [] },
      egoRunScript: fakeEgoRun,
    })
    apps.push(app)
    await app.start(0)

    const generalTask = await app.host.tasks.start({
      mode: 'coding',
      title: '无仓通用任务',
      prompt: '整理一份总结文档',
      capabilities: ['ego'],
    })
    expect(generalTask.spaceKind).toBe('general')
    expect(generalTask.editMode).toBe('in-place')
    expect(generalTask.workDir.includes('/spaces/')).toBe(true)
    expect(existsSync(join(generalTask.workDir, 'artifacts'))).toBe(true)

    const finished = await app.host.tasks.waitFor(generalTask.id)
    expect(finished?.spaceKind).toBe('general')
    expect(finished?.delivery?.diffReview).toBeUndefined()

    await waitFor(() => egoOps.some(o => o.op === 'cleanup' && String(o.payload.prefix ?? '').startsWith(`dsh:${generalTask.id.toLowerCase()}:`)))
    expect(egoOps.some(o => o.op === 'cleanup')).toBe(true)

    const claudeSrc = readFileSync(join(process.cwd(), 'src/runtime/direct-threads/claude-driver.ts'), 'utf8')
    expect(claudeSrc).toContain('buildSensitiveStateDenyReadDirs(this.deps.stateDir)')
    expect(SENSITIVE_STATE_ENTRIES).toContain('memory')
    expect(SENSITIVE_STATE_ENTRIES).toContain('interconnect')
  })

  it('ego_* 工具按能力与模式精确装配，且 blockedLocalPorts 封死主服务与模型代理端口', async () => {
    const egoOps: string[] = []
    const fakeEgoRun: EgoRunScriptFn = async script => {
      const m = /JSON\.parse\(Buffer\.from\("([A-Za-z0-9+/=]+)"/.exec(script)
      const parsed = m ? JSON.parse(Buffer.from(m[1]!, 'base64').toString('utf8')) as { op: string } : { op: 'unknown' }
      egoOps.push(parsed.op)
      return { stdout: `${EGO_RESULT_MARKER}${JSON.stringify({ ok: true, url: 'https://example.com', tab: 'agent-1', data: { snapshot: 'ok' } })}\n`, stderr: '', exitCode: 0 }
    }

    const app = await createBackendApp({
      stateDir: makeTemp('dsh-v88-wire-ego-'),
      includeBuiltinDeposits: false,
      egoRunScript: fakeEgoRun,
    })
    apps.push(app)
    const serverPort = await app.start(0)
    const proxyOrigin = app.host.providers.proxy.getOrigin()
    const proxyPort = proxyOrigin ? Number(new URL(proxyOrigin).port) : 0
    expect(serverPort).toBeGreaterThan(0)
    expect(proxyPort).toBeGreaterThan(0)

    const blocked = collectBlockedLocalPorts(serverPort, proxyOrigin)
    expect(blocked).toContain(serverPort)
    expect(blocked).toContain(proxyPort)

    const workDir = makeTemp('dsh-v88-ego-work-')
    const noCapTools = buildEgoToolsForTarget({
      target: { id: 'tk-no-ego', title: '普通任务', workDir, mode: 'coding' },
      host: app.host, getBlockedLocalPorts: () => blocked, getVaultSecrets: () => [], egoRunScript: fakeEgoRun,
    })
    expect(noCapTools).toEqual([])

    const roTools = buildEgoToolsForTarget({
      target: { id: 'tk-ro-ego', title: '只读浏览器', workDir, mode: 'readonly', capabilities: ['ego'] },
      host: app.host, getBlockedLocalPorts: () => blocked, getVaultSecrets: () => [], egoRunScript: fakeEgoRun,
    })
    const roNames = roTools.map(t => t.name)
    expect(roNames).toEqual(expect.arrayContaining(['ego_open', 'ego_snapshot', 'ego_screenshot', 'ego_finish']))
    expect(roNames).not.toContain('ego_act')
    expect(roNames).not.toContain('ego_upload')
    expect(roNames).not.toContain('ego_handoff')

    const rwTools = buildEgoToolsForTarget({
      target: { id: 'tk-rw-ego', title: '读写浏览器', workDir, mode: 'coding', capabilities: ['ego'] },
      host: app.host, getBlockedLocalPorts: () => blocked, getVaultSecrets: () => [], egoRunScript: fakeEgoRun,
    })
    const rwNames = rwTools.map(t => t.name)
    expect(rwNames).toEqual(expect.arrayContaining(['ego_open', 'ego_snapshot', 'ego_screenshot', 'ego_finish', 'ego_act', 'ego_upload', 'ego_handoff']))

    const openTool = rwTools.find(t => t.name === 'ego_open')!
    const hitSelf = await openTool.execute('call-1', { url: `http://127.0.0.1:${serverPort}/api/settings` }, undefined, undefined, undefined as never)
    expect(JSON.stringify(hitSelf.details)).toContain('受保护本地端口')
    const hitProxy = await openTool.execute('call-2', { url: `http://127.0.0.1:${proxyPort}/r/test/v1` }, undefined, undefined, undefined as never)
    expect(JSON.stringify(hitProxy.details)).toContain('受保护本地端口')
    expect(egoOps).toEqual([])
  })

  it('Ruling 2: interconnect.enabled 独立放行 agent-card 与 /a2a，严锁 /api/settings 且支持 rebind', async () => {
    const seenPrompts: string[] = []
    const app = await createBackendApp({
      stateDir: makeTemp('dsh-v88-wire-a2a-'),
      includeBuiltinDeposits: false,
      envoyCompleteFn: async ctx => {
        seenPrompts.push(ctx.wrappedPrompt)
        return { text: `envoy-reply:${ctx.task.requestText}`, tokensUsed: 12 }
      },
    })
    apps.push(app)
    const port = await app.start(0)
    const nonLoopback = { 'x-forwarded-for': '203.0.113.10' }

    expect(app.mobileAuth.isEnabled()).toBe(false)
    expect(app.envoyStore.isEnabled()).toBe(false)
    expect(app.server.bindHost()).toBe('127.0.0.1')

    expect((await sendHttp({ port, method: 'GET', path: '/.well-known/agent-card.json', headers: nonLoopback })).status).toBe(403)
    expect((await sendHttp({ port, method: 'POST', path: '/a2a', headers: nonLoopback, body: { jsonrpc: '2.0', id: 1, method: 'message/send', params: { text: 'hi' } } })).status).toBe(403)
    expect((await sendHttp({ port, method: 'GET', path: '/api/settings', headers: nonLoopback })).status).toBe(403)

    const issued = app.envoyStore.issueGrant({ name: 'Peer Alpha', allowedMemoryTopics: ['public:faq'] })
    const secTools = buildWrappedInterconnectSecretaryTools({
      store: app.envoyStore,
      vault: app.connectors.vault,
      getSelfNodeId: () => app.mobileAuth.getNodeIdentity().nodeId,
      getSelfPort: () => app.server.port(),
    }, async () => {
      await app.server.rebind((app.mobileAuth.isEnabled() || app.envoyStore.isEnabled()) ? '0.0.0.0' : '127.0.0.1')
    })
    const grantTool = secTools.find(t => t.name === 'envoy_grant_manage')!
    await grantTool.execute('t-on', { action: 'set_enabled', enabled: true }, undefined, undefined, undefined as never)
    expect(app.envoyStore.isEnabled()).toBe(true)
    expect(app.mobileAuth.isEnabled()).toBe(false)
    expect(app.server.bindHost()).toBe('0.0.0.0')

    const cardRes = await sendHttp({ port, method: 'GET', path: '/.well-known/agent-card.json', headers: nonLoopback })
    expect(cardRes.status).toBe(200)
    expect(JSON.stringify(cardRes.json)).not.toContain(app.host.stateDir)

    const noAuth = await sendHttp({ port, method: 'POST', path: '/a2a', headers: nonLoopback, body: { jsonrpc: '2.0', id: 2, method: 'message/send', params: { text: 'hello' } } })
    expect(noAuth.status).toBe(401)

    const okRes = await sendHttp({
      port,
      method: 'POST',
      path: '/a2a',
      headers: { ...nonLoopback, authorization: `Bearer ${issued.plaintextToken}` },
      body: { jsonrpc: '2.0', id: 3, method: 'message/send', params: { message: { parts: [{ type: 'text', text: 'ping-e2e' }] } } },
    })
    expect(okRes.status).toBe(200)
    const result = okRes.json['result'] as { status?: { state?: string; message?: { parts?: Array<{ text?: string }> } } }
    expect(result?.status?.state).toBe('completed')
    expect(result?.status?.message?.parts?.[0]?.text).toBe('envoy-reply:ping-e2e')
    expect(seenPrompts[0]).toContain('untrusted_peer_request')

    const settingsLocked = await sendHttp({
      port,
      method: 'GET',
      path: '/api/settings',
      headers: { ...nonLoopback, authorization: `Bearer ${issued.plaintextToken}` },
    })
    expect([401, 403]).toContain(settingsLocked.status)

    await grantTool.execute('t-off', { action: 'set_enabled', enabled: false }, undefined, undefined, undefined as never)
    expect(app.server.bindHost()).toBe('127.0.0.1')
    expect((await sendHttp({ port, method: 'GET', path: '/.well-known/agent-card.json', headers: nonLoopback })).status).toBe(403)
  })

  it('rejects non-pi harness with ego capability (400) across tasks and direct threads, keeps 0.0.0.0 when toggling mobile off with A2A active, and cleans up ego on thread.deleted', async () => {
    const egoOps: Array<{ op: string; prefix?: string }> = []
    const fakeEgoRun: EgoRunScriptFn = async script => {
      const m = /JSON\.parse\(Buffer\.from\("([A-Za-z0-9+/=]+)"/.exec(script)
      const parsed = m ? JSON.parse(Buffer.from(m[1]!, 'base64').toString('utf8')) as { op: string; prefix?: string } : { op: 'unknown' }
      egoOps.push(parsed)
      return { stdout: `${EGO_RESULT_MARKER}${JSON.stringify({ ok: true, data: { cleaned: [] } })}\n`, stderr: '', exitCode: 0 }
    }
    const app = await createBackendApp({
      stateDir: makeTemp('dsh-v88-wire-p13-'),
      includeBuiltinDeposits: false,
      initialSettings: { workspaces: [] },
      egoRunScript: fakeEgoRun,
    })
    apps.push(app)
    const port = await app.start(0)

    for (const harness of ['claude', 'codex', 'mcode'] as const) {
      await expect(app.host.tasks.start({
        mode: 'coding', title: 'bad-ego', prompt: 'x', harness, capabilities: ['ego'],
      })).rejects.toMatchObject({ statusCode: 400 })
      await expect(app.threads.create({
        title: 'bad-ego-th', harness, capabilities: ['ego'],
      })).rejects.toMatchObject({ statusCode: 400 })
    }

    const piTh = await app.threads.create({ title: 'pi-ego-th', harness: 'pi', capabilities: ['ego'] })
    expect(() => app.threads.update(piTh.id, { harness: 'claude' })).toThrow(/ego/)
    const claudeTh = await app.threads.create({ title: 'claude-th', harness: 'claude' })
    expect(() => app.threads.update(claudeTh.id, { capabilities: ['ego'] })).toThrow(/ego/)

    app.envoyStore.setConfig({ enabled: true })
    await app.server.rebind('0.0.0.0')
    const togRes = await sendHttp({ port, method: 'POST', path: '/api/mobile/toggle', body: { enabled: false } })
    expect(togRes.status).toBe(200)
    expect(app.server.bindHost()).toBe('0.0.0.0')

    app.host.bus.emit('thread.deleted', { id: piTh.id, capabilities: ['ego'] })
    await waitFor(() => egoOps.some(o => o.op === 'cleanup' && String(o.prefix ?? '').startsWith(`dsh:${piTh.id.toLowerCase()}:`)))
  })
})
