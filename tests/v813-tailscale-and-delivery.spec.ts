import { execFileSync } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createJudgementRegistry, loadDepositPackage, runDepositCases } from '../src/judgement/index.ts'
import { compileDeclarativeEntry } from '../src/judgement/declarative.ts'
import { buildStoredConnector, CONNECTOR_PRESETS, deriveConnectorFromUrl } from '../src/runtime/connectors/presets.ts'
import { WorkflowStore } from '../src/runtime/workflows/index.ts'
import { createBackendApp } from '../src/server/app.ts'
import { MobileAuthService } from '../src/server/mobile-auth.ts'
import { parseTailscaleStatusJson, probeTailscaleStatus } from '../src/server/tailscale-probe.ts'
import { createV4MobileRoutes } from '../src/server/v4-mobile-routes.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { inferConnectorFromUrl } from '../app/src/lib/connector-url.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('v8.13 [MECH-042] Tailscale 只读感知与回环路由门禁', () => {
  it('parseTailscaleStatusJson 正确解析运行态、排序节点、过滤密钥并处理待登录/停止/坏数据', () => {
    const nowIso = '2026-12-27T01:00:00.000Z'
    const sample = JSON.stringify({
      BackendState: 'Running',
      CurrentTailnet: { Name: 'team@example.com' },
      Self: {
        HostName: 'macbook-pro',
        DNSName: 'macbook-pro.tailnet.ts.net.',
        TailscaleIPs: ['fd7a:115c:a1e0::1', '100.67.10.2'],
        OS: 'macOS',
        PublicKey: 'nodekey:SECRET_MUST_NOT_LEAK',
      },
      Peer: {
        'p-off': {
          ID: 'id-off', HostName: 'alpha-off', DNSName: 'alpha-off.tailnet.ts.net.',
          TailscaleIPs: ['100.90.1.3'], OS: 'linux', Online: false, PublicKey: 'SECRET_PEER_KEY',
        },
        'p-on': {
          ID: 'id-on', HostName: 'macmini88', DNSName: 'macmini88.tailnet.ts.net.',
          TailscaleIPs: ['fd7a:115c:a1e0::88', '100.120.2.88'], OS: 'macOS', Online: true,
          ExitNodeOption: true, NodeKey: 'SECRET_NODE_KEY',
        },
      },
    })
    const parsed = parseTailscaleStatusJson(sample, { cliPath: '/opt/homebrew/bin/tailscale', nowIso })
    expect(parsed.cliAvailable).toBe(true)
    expect(parsed.state).toBe('running')
    expect(parsed.tailnetName).toBe('team@example.com')
    expect(parsed.self?.dnsName).toBe('macbook-pro.tailnet.ts.net')
    expect(parsed.self?.ips[0]).toBe('100.67.10.2')
    expect(parsed.peers.map(p => p.hostName)).toEqual(['macmini88', 'alpha-off'])
    expect(parsed.peers[0]?.ips[0]).toBe('100.120.2.88')
    const serialized = JSON.stringify(parsed)
    expect(serialized).not.toContain('SECRET_MUST_NOT_LEAK')
    expect(serialized).not.toContain('SECRET_PEER_KEY')
    expect(serialized).not.toContain('SECRET_NODE_KEY')

    expect(parseTailscaleStatusJson(JSON.stringify({ BackendState: 'NeedsLogin' }), { nowIso }).state).toBe('needs_login')
    expect(parseTailscaleStatusJson(JSON.stringify({ BackendState: 'Stopped' }), { nowIso }).state).toBe('stopped')
    const bad = parseTailscaleStatusJson('{not-json', { nowIso })
    expect(bad.state).toBe('error')
    expect(bad.error).toContain('解析失败')
  })

  it('probeTailscaleStatus 处理未安装与执行超时/失败', async () => {
    const missing = await probeTailscaleStatus({ binaryPath: '/nonexistent/tailscale-cli' })
    expect(missing.cliAvailable).toBe(false)
    expect(missing.state).toBe('not_installed')
    expect(missing.peers).toEqual([])

    const timedOut = await probeTailscaleStatus({
      binaryPath: '/usr/bin/tailscale',
      execFileImpl: async () => { throw Object.assign(new Error('killed'), { killed: true }) },
    })
    expect(timedOut.cliAvailable).toBe(true)
    expect(timedOut.state).toBe('error')
    expect(timedOut.error).toContain('超时')
  })

  it('GET /api/mobile/tailscale 强制物理回环门禁（带转发头拒 403，回环放行 200）', async () => {
    const dir = makeTemp('ts-route-')
    const store = new StateStore(join(dir, 'state.db'))
    ensureSpineSchema(store.db)
    const appender = createSpineAppender(store)
    const mobileAuth = new MobileAuthService({ store })
    const route = createV4MobileRoutes(
      mobileAuth,
      () => ({ bindHost: () => '127.0.0.1', port: () => 4170, rebind: async () => undefined, disconnectDeviceSse: () => undefined } as never),
      appender,
      undefined,
      async () => ({ cliAvailable: true, state: 'running', peers: [], checkedAt: '2026-12-27T01:00:00.000Z' }),
    )
    let port = 4170
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const readJson = async <T = Record<string, unknown>>() => ({}) as T
      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body))
      }
      void route(req, res, url, readJson, sendJson).then(h => { if (!h) { res.writeHead(404); res.end() } })
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
    port = (srv.address() as { port: number }).port
    try {
      const okRes = await fetch(`http://127.0.0.1:${port}/api/mobile/tailscale`)
      expect(okRes.status).toBe(200)
      const okBody = await okRes.json() as { state: string }
      expect(okBody.state).toBe('running')

      const proxyRes = await fetch(`http://127.0.0.1:${port}/api/mobile/tailscale`, {
        headers: { 'x-forwarded-for': '8.8.8.8' },
      })
      expect(proxyRes.status).toBe(403)
    } finally {
      await new Promise<void>(r => srv.close(() => r()))
      store.close()
    }
  })
})

describe('v8.13 [MECH-043] Gitee/禅道预设、ticket-to-pr 配方与 R0 防假绿沉淀包', () => {
  it('CONNECTOR_PRESETS 与 URL 推导正确支持 gitee 与 zentao（含 Token 请求头）', () => {
    expect(CONNECTOR_PRESETS.map(p => p.id)).toEqual(expect.arrayContaining(['github', 'gitee', 'zentao', 'cloudflare', 'vercel', 'custom']))
    const storedZt = buildStoredConnector('zentao', {
      preset: 'zentao', id: 'zentao', baseUrl: 'http://192.168.1.50/api.php/v1', allowPrivateHost: true,
    }, undefined, '2026-12-27T01:00:00.000Z')
    expect(storedZt.authKind).toBe('header')
    expect(storedZt.authHeaderName).toBe('Token')

    const dGitee = deriveConnectorFromUrl('https://gitee.com/org/repo')
    expect(dGitee?.preset).toBe('gitee')
    expect(dGitee?.baseUrl).toBe('https://gitee.com/api/v5')

    const dZt = deriveConnectorFromUrl('http://zentao.corp.local:8080/zentao/api.php/v1')
    expect(dZt?.preset).toBe('zentao')
    expect(dZt?.authKind).toBe('header')
    expect(dZt?.authHeaderName).toBe('Token')
    expect(dZt?.allowPrivateHost).toBe(true)

    const feZt = inferConnectorFromUrl('http://10.0.0.8/api.php/v1')
    expect(feZt?.preset).toBe('zentao')
    expect(feZt?.authHeaderName).toBe('Token')
    expect(feZt?.allowPrivateHost).toBe(true)
  })

  it('WorkflowStore 加载 ticket-to-pr 内置配方并通过 H1/H2 rework 引用校验', () => {
    const dir = makeTemp('wf-ticket-')
    const store = new StateStore(join(dir, 'state.db'))
    try {
      const wfStore = new WorkflowStore(dir, store)
      const recipe = wfStore.getRecipe('ticket-to-pr')
      expect(recipe?.builtin).toBe(true)
      expect(recipe?.steps.map(s => s.id)).toEqual(['intake', 'gate_h1', 'implement', 'adversarial_review', 'gate_h2'])
      const h1 = recipe?.steps[1]
      const h2 = recipe?.steps[4]
      expect(h1?.kind === 'gate' ? h1.reworkToStep : undefined).toBe('intake')
      expect(h2?.kind === 'gate' ? h2.reworkToStep : undefined).toBe('implement')
    } finally {
      store.close()
    }
  })

  it('deposits/verify-r0-anti-false-green 通过准入、规则编译与红绿+变异全检，并可被运行时加载', async () => {
    const depDir = join(REPO_ROOT, 'deposits', 'verify-r0-anti-false-green')
    const { admission, cases } = await loadDepositPackage(depDir)
    expect(admission.admitted).toBe(true)
    if (!admission.admitted) return

    const compiled = compileDeclarativeEntry(admission.manifest)
    expect(cases.length).toBeGreaterThanOrEqual(7)
    const report = await runDepositCases(compiled, cases)
    expect(report.error).toBeUndefined()
    expect(report.mutationPassed).toBe(true)
    expect(report.ok).toBe(true)

    const reg = createJudgementRegistry()
    reg.register(compiled, 'enforce')
    const missing = await reg.evaluate('verify.command-contract', {})
    expect(missing.verdict).toMatchObject({ kind: 'unmeasured', cause: 'missing-input' })

    const appDir = makeTemp('dep-app-')
    mkdirSync(join(appDir, 'repo'), { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: join(appDir, 'repo'), stdio: 'ignore' })
    const app = await createBackendApp({ stateDir: join(appDir, 'state'), includeBuiltinDeposits: true })
    try {
      expect(app.modules.list().some(m => m.id === 'verify.r0-anti-false-green')).toBe(true)
    } finally {
      await app.close()
    }
  })
})
