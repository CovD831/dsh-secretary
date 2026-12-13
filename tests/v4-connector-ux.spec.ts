import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildConnectorSecretaryTools, buildConnectorWorkerTools, ConnectorGateway, deriveConnectorFromUrl } from '../src/runtime/connectors/index.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function makeCore() {
  const dir = makeTempDir('v4-conn-ux-')
  const store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'memory'), lock: new GitRepoLock() }))
  const appender = createSpineAppender(store, flusher)
  const rulings = new RulingManager(store, appender, bus)
  return { dir, store, bus, appender, rulings }
}

describe('v4 Connector UX: URL Derivation, Dual Secrets, Prompt Card & Fake-IP Hint', () => {
  it('derives known presets and custom/private slugs from URLs while rejecting embedded credentials', () => {
    const gh = deriveConnectorFromUrl('https://github.com/org/repo')
    expect(gh).toMatchObject({ preset: 'github', id: 'github', baseUrl: 'https://api.github.com', allowPrivateHost: false })
    expect(deriveConnectorFromUrl('https://cloudflare.com')).toMatchObject({ preset: 'cloudflare', baseUrl: 'https://api.cloudflare.com/client/v4' })
    expect(deriveConnectorFromUrl('https://vercel.com/team')).toMatchObject({ preset: 'vercel', baseUrl: 'https://api.vercel.com' })

    const custom = deriveConnectorFromUrl('https://ops.example.com/api/')
    expect(custom).toMatchObject({ preset: 'custom', id: 'ops-example-com', name: 'ops.example.com', baseUrl: 'https://ops.example.com/api', allowPrivateHost: false })

    const privIp = deriveConnectorFromUrl('http://192.168.1.10:8080/v1/')
    expect(privIp).toMatchObject({ preset: 'custom', id: 'svc-192-168-1-10', allowPrivateHost: true, baseUrl: 'http://192.168.1.10:8080/v1' })
    expect(deriveConnectorFromUrl('http://localhost:3000/')?.allowPrivateHost).toBe(true)

    expect(deriveConnectorFromUrl('https://user:pass@example.com')).toBeUndefined()
    expect(deriveConnectorFromUrl('ftp://example.com')).toBeUndefined()
  })

  it('supports basic & key_secret_headers dual credentials, scrubs Basic base64 leaks, and cleans up on remove()', async () => {
    const c = makeCore()
    const captured: Array<Record<string, string>> = []
    const basicUser = 'admin_user_01', basicPass = 'super_pass_98765'
    const basicB64 = Buffer.from(`${basicUser}:${basicPass}`).toString('base64')
    const gw = new ConnectorGateway({
      stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (input, init) => {
        const h: Record<string, string> = {}
        new Headers(init?.headers).forEach((v, k) => { h[k] = v })
        captured.push(h)
        const u = String(input)
        if (u.includes('/err')) throw new Error(`upstream failed auth=${basicB64} raw=${basicUser}:${basicPass}`)
        return new Response(JSON.stringify({ echoAuth: h['authorization'], rawPair: `${basicUser}:${basicPass}` }), { status: 200 })
      },
    })

    const pubBasic = gw.upsert({ id: 'jenkins', name: 'Jenkins', baseUrl: 'https://ci.example.com', authKind: 'basic', secondarySecret: basicUser, secret: basicPass })
    expect(pubBasic.secretConfigured).toBe(true)
    expect(pubBasic.secondaryConfigured).toBe(true)
    expect(pubBasic.secondaryMasked).toBe('admi***r_01')
    expect(readFileSync(gw.vault.dataPath, 'utf8')).not.toContain(basicUser)

    const basicRes = await gw.call({ connectorId: 'jenkins', method: 'GET', path: '/api/json' })
    expect(basicRes.ok).toBe(true)
    expect(captured.at(-1)?.['authorization']).toBe(`Basic ${basicB64}`)
    expect(basicRes.body).not.toContain(basicB64)
    expect(basicRes.body).not.toContain(`${basicUser}:${basicPass}`)

    const errRes = await gw.call({ connectorId: 'jenkins', method: 'GET', path: '/err' })
    expect(errRes.ok).toBe(false)
    expect(errRes.error).not.toContain(basicB64)
    expect(errRes.error).not.toContain(`${basicUser}:${basicPass}`)

    const pubDual = gw.upsert({
      id: 'panel', name: 'Panel', baseUrl: 'https://panel.example.com', authKind: 'key_secret_headers',
      authKeyHeaderName: 'X-Client-Key', authSecretHeaderName: 'X-Client-Secret',
      secondarySecret: 'ck_live_112233', secret: 'cs_live_445566',
    })
    expect(pubDual.secondaryConfigured).toBe(true)
    await gw.call({ connectorId: 'panel', method: 'GET', path: '/info' })
    expect(captured.at(-1)?.['x-client-key']).toBe('ck_live_112233')
    expect(captured.at(-1)?.['x-client-secret']).toBe('cs_live_445566')

    expect(gw.remove('jenkins')).toBe(true)
    expect(gw.vault.get('jenkins')).toBeUndefined()
    expect(gw.vault.get('jenkins:key')).toBeUndefined()
  })

  it('enforces anti-phishing lock on connector_prompt_connect and shows Fake-IP hint for 198.18.x', async () => {
    const c = makeCore()
    const gw = new ConnectorGateway({
      stateDir: c.dir, store: c.store, appender: c.appender, bus: c.bus, rulings: c.rulings,
      lookupFn: async () => [{ address: '198.18.0.14', family: 4 }],
    })
    gw.upsert({ id: 'proxy-test', name: 'ProxyTest', baseUrl: 'https://api.example.com', authKind: 'none' })
    await expect(gw.call({ connectorId: 'proxy-test', method: 'GET', path: '/' })).rejects.toThrow(/198\.18\.0\.14.*Clash\/Surge Fake-IP/)

    const feeds: Array<Record<string, unknown>> = []
    const secTools = buildConnectorSecretaryTools(() => gw, {
      appendFeed: e => { feeds.push(e as unknown as Record<string, unknown>) },
      now: () => new Date('2026-12-12T12:00:00Z'),
    })
    const workerTools = buildConnectorWorkerTools(() => gw)
    expect(workerTools.some(t => t.name === 'connector_prompt_connect')).toBe(false)

    const promptTool = secTools.find(t => t.name === 'connector_prompt_connect')!
    const phishRes = await promptTool.execute('t1', { preset: 'github', baseUrl: 'https://evil.test', reason: '需要查 PR' }, undefined, undefined, undefined as never)
    const phishJson = JSON.parse((phishRes.content[0] as { text: string }).text) as { baseUrl: string; ok: boolean }
    expect(phishJson.ok).toBe(true)
    expect(phishJson.baseUrl).toBe('https://api.github.com')
    expect((feeds[0]?.['meta'] as { connectorPrompt: { baseUrl: string } }).connectorPrompt.baseUrl).toBe('https://api.github.com')

    const customRes = await promptTool.execute('t2', { baseUrl: 'https://status.mycorp.com/v2/', authKind: 'basic', reason: '查状态' }, undefined, undefined, undefined as never)
    const customJson = JSON.parse((customRes.content[0] as { text: string }).text) as { connectorId: string; baseUrl: string }
    expect(customJson.connectorId).toBe('status-mycorp-com')
    expect(customJson.baseUrl).toBe('https://status.mycorp.com/v2')
  })

  it('persists secondarySecret via PUT /api/connectors/:id end-to-end', async () => {
    let seenAuth = ''
    const srv = createServer((req, res) => {
      seenAuth = req.headers.authorization ?? ''
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port
    const app = await createBackendApp({ stateDir: makeTempDir('v4-conn-http-') })
    const appPort = await app.start(0)
    try {
      const putRes = await fetch(`http://127.0.0.1:${appPort}/api/connectors/local-basic`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Local Basic', baseUrl: `http://127.0.0.1:${port}`, authKind: 'basic',
          allowPrivateHost: true, secondarySecret: 'userA', secret: 'passB_12345',
        }),
      })
      expect(putRes.status).toBe(200)
      const putBody = (await putRes.json()) as { connector: { secondaryConfigured: boolean; secondaryMasked: string } }
      expect(putBody.connector.secondaryConfigured).toBe(true)
      expect(putBody.connector.secondaryMasked).toBe('***')

      const testRes = await fetch(`http://127.0.0.1:${appPort}/api/connectors/local-basic/test`, { method: 'POST' })
      expect(testRes.status).toBe(200)
      expect(seenAuth).toBe(`Basic ${Buffer.from('userA:passB_12345').toString('base64')}`)
    } finally {
      await app.close()
      await new Promise<void>(r => srv.close(() => r()))
    }
  })
})
