import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type RequestOptions } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectorGateway } from '../src/runtime/connectors/gateway.ts'
import { mtlsHttpsFetch } from '../src/runtime/connectors/mtls-fetch.ts'
import { ConnectorVault } from '../src/runtime/connectors/vault.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { assertSafePeerUrl, peerCall, peerDiscover } from '../src/runtime/interconnect/a2a-client.ts'
import { NotificationDispatcher } from '../src/runtime/notifications.ts'
import { attachSocketIpGuard, outboundHttpRequest } from '../src/runtime/outbound-http.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { isBlockedIp, pinnedFetch, safePublicFetch, type LookupEntry, type LookupFn } from '../src/runtime/web-ssrf.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const dirs: string[] = []
const servers: Array<{ close: (cb?: () => void) => void; closeAllConnections?: () => void }> = []
const stores: StateStore[] = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (stores.length) stores.pop()!.close()
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function startHttpTrap() {
  let hits = 0
  const srv = createHttpServer((_req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"trap":"hit"}')
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
  servers.push(srv)
  return { port: (srv.address() as AddressInfo).port, getHits: () => hits, resetHits: () => { hits = 0 } }
}

function makeReboundNodeLookup(ip: string): NonNullable<RequestOptions['lookup']> {
  const fam = ip.includes(':') ? 6 : 4
  return ((_host: string, opts: { all?: boolean }, cb: (err: NodeJS.ErrnoException | null, addr: never, family?: number) => void) => {
    setTimeout(() => {
      if (opts?.all) cb(null, [{ address: ip, family: fam }] as never)
      else cb(null, ip as never, fam)
    }, 5)
  }) as unknown as NonNullable<RequestOptions['lookup']>
}

function makeMtlsPki(dir: string) {
  const caKey = join(dir, 'ca.key'), caCert = join(dir, 'ca.crt')
  const srvKey = join(dir, 'srv.key'), srvCsr = join(dir, 'srv.csr'), srvCert = join(dir, 'srv.crt'), srvExt = join(dir, 'srv.ext')
  const cliKey = join(dir, 'cli.key'), cliCsr = join(dir, 'cli.csr'), cliCert = join(dir, 'cli.crt')
  writeFileSync(srvExt, 'subjectAltName=IP:127.0.0.1,DNS:public.example\n')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '7', '-subj', '/CN=v810-ca'], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', srvKey, '-out', srvCsr, '-subj', '/CN=public.example'], { stdio: 'ignore' })
  execFileSync('openssl', ['x509', '-req', '-in', srvCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', srvCert, '-days', '7', '-extfile', srvExt], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', cliKey, '-out', cliCsr, '-subj', '/CN=v810-cli'], { stdio: 'ignore' })
  execFileSync('openssl', ['x509', '-req', '-in', cliCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', cliCert, '-days', '7'], { stdio: 'ignore' })
  return {
    ca: readFileSync(caCert, 'utf8'),
    srvKey: readFileSync(srvKey, 'utf8'),
    srvCert: readFileSync(srvCert, 'utf8'),
    cliKey: readFileSync(cliKey, 'utf8'),
    cliCert: readFileSync(cliCert, 'utf8'),
  }
}

function makeGatewayEnv(lookupFn?: LookupFn) {
  const dir = mkTmp('v810-gw-')
  const store = new StateStore(join(dir, 'state.sqlite'))
  stores.push(store)
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const appender = createSpineAppender(store, { kick: () => {} })
  const rulings = new RulingManager(store, appender, bus)
  const gw = new ConnectorGateway({ stateDir: dir, store, appender, bus, rulings, ...(lookupFn ? { lookupFn } : {}) })
  const vault = gw.vault
  return { dir, store, vault, gw }
}

describe('v8.10 [MECH-030] Outbound pinned-DNS & connected-socket anti-DNS-rebinding guard', () => {
  it('blocks DNS rebinding & ::ffff:127.0.0.1 across pinnedFetch, safePublicFetch, and socket lookup/connect events with 0 trap hits', async () => {
    const trap = await startHttpTrap()
    const pubAddrs: readonly LookupEntry[] = [{ address: '93.184.216.34', family: 4 }]

    await expect(pinnedFetch(new URL(`http://rebind.example:${trap.port}/secret`), [{ address: '127.0.0.1', family: 4 }], {}, new AbortController().signal))
      .rejects.toThrow(/Blocked/)
    await expect(pinnedFetch(new URL(`http://rebind.example:${trap.port}/secret`), [{ address: '::ffff:127.0.0.1', family: 6 }], {}, new AbortController().signal))
      .rejects.toThrow(/Blocked/)
    await expect(pinnedFetch(new URL(`http://rebind.example:${trap.port}/secret`), pubAddrs, {}, new AbortController().signal, {
      lookup: makeReboundNodeLookup('127.0.0.1'),
    })).rejects.toThrow(/Blocked/)
    await expect(pinnedFetch(new URL(`http://rebind.example:${trap.port}/secret`), pubAddrs, {}, new AbortController().signal, {
      lookup: makeReboundNodeLookup('::ffff:127.0.0.1'),
    })).rejects.toThrow(/Blocked/)

    await expect(safePublicFetch(`http://rebind.example:${trap.port}/`, {
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    })).rejects.toThrow(/Blocked/)
    await expect(safePublicFetch(`http://rebind.example:${trap.port}/`, {
      lookupFn: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
    })).rejects.toThrow(/Blocked/)
    expect(trap.getHits()).toBe(0)

    // Verify outboundHttpRequest socket connect guard blocks even if literal IP reaches connect stage
    await expect(outboundHttpRequest(new URL(`http://127.0.0.1:${trap.port}/`), {
      validateIp: ip => !isBlockedIp(ip),
    })).rejects.toThrow(/Blocked IP/)
    expect(trap.getHits()).toBe(0)

    // Direct attachSocketIpGuard verification across immediate remoteAddress, lookup event, and connect event
    const fakeErrors: Error[] = []
    const reusedSock = Object.assign(new EventEmitter(), { remoteAddress: '::ffff:127.0.0.1' }) as unknown as Socket
    attachSocketIpGuard(reusedSock, ip => { if (isBlockedIp(ip)) throw new Error(`blocked:${ip}`) }, e => fakeErrors.push(e))
    expect(fakeErrors.map(e => e.message)).toEqual(['blocked:::ffff:127.0.0.1'])

    const lateConnectErrors: Error[] = []
    const sock2 = new EventEmitter() as EventEmitter & { remoteAddress?: string }
    attachSocketIpGuard(sock2 as unknown as Socket, ip => { if (isBlockedIp(ip)) throw new Error(`blocked:${ip}`) }, e => lateConnectErrors.push(e))
    sock2.remoteAddress = '127.0.0.1'
    sock2.emit('connect')
    sock2.emit('lookup', null, '::ffff:127.0.0.1', 6, 'evil.example')
    expect(lateConnectErrors.map(e => e.message)).toEqual(['blocked:127.0.0.1', 'blocked:::ffff:127.0.0.1'])

    // AbortSignal during slow lookup rejects promptly without touching trap
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('abort-during-lookup')), 15)
    await expect(outboundHttpRequest(new URL(`http://slow.example:${trap.port}/`), {
      signal: ac.signal,
      lookup: ((_h: string, opts: { all?: boolean }, cb: (e: null, a: never, f?: number) => void) => {
        setTimeout(() => opts?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }] as never) : cb(null, '127.0.0.1' as never, 4), 200)
      }) as NonNullable<RequestOptions['lookup']>,
    })).rejects.toThrow(/abort-during-lookup/)
    expect(trap.getHits()).toBe(0)
  })

  it('blocks mtlsHttpsFetch pre-TLS-handshake on rebound lookup (0 TLS bytes leaked) while allowing explicit allowPrivateHost', async () => {
    const dir = mkTmp('v810-mtls-')
    const pki = makeMtlsPki(dir)

    let tcpBytes = 0
    const rawTcpTrap = createNetServer(sock => {
      sock.on('data', d => { tcpBytes += d.byteLength; sock.destroy() })
    })
    await new Promise<void>(r => rawTcpTrap.listen(0, '127.0.0.1', () => r()))
    servers.push(rawTcpTrap)
    const trapPort = (rawTcpTrap.address() as AddressInfo).port

    await expect(mtlsHttpsFetch(`https://rebind.example:${trapPort}/secret`, {
      method: 'GET',
      headers: {},
      mtls: { cert: pki.cliCert, key: pki.cliKey, ca: pki.ca },
      lookup: makeReboundNodeLookup('127.0.0.1'),
    })).rejects.toThrow(/私网 IP|Blocked/)
    await expect(mtlsHttpsFetch(`https://rebind.example:${trapPort}/secret`, {
      method: 'GET',
      headers: {},
      mtls: { cert: pki.cliCert, key: pki.cliKey, ca: pki.ca },
      lookup: makeReboundNodeLookup('::ffff:127.0.0.1'),
    })).rejects.toThrow(/私网 IP|Blocked/)
    expect(tcpBytes).toBe(0)

    const mtlsSrv = createHttpsServer({
      key: pki.srvKey, cert: pki.srvCert, ca: pki.ca, requestCert: true, rejectUnauthorized: true,
    }, (_req, res) => res.writeHead(200).end('mtls-ok'))
    await new Promise<void>(r => mtlsSrv.listen(0, '127.0.0.1', () => r()))
    servers.push(mtlsSrv)
    const mtlsPort = (mtlsSrv.address() as AddressInfo).port

    const okRes = await mtlsHttpsFetch(`https://public.example:${mtlsPort}/ok`, {
      method: 'GET',
      headers: {},
      mtls: { cert: pki.cliCert, key: pki.cliKey, ca: pki.ca },
      allowPrivateHost: true,
      lookup: makeReboundNodeLookup('127.0.0.1'),
    })
    expect(okRes.status).toBe(200)
    expect(await okRes.text()).toBe('mtls-ok')
  })

  it('blocks ConnectorGateway default transport (no fetchImpl) on rebound/private IP and mTLS TLS-ref with 0 hits/bytes', async () => {
    const trap = await startHttpTrap()

    for (const ip of ['127.0.0.1', '::ffff:127.0.0.1']) {
      const env = makeGatewayEnv(async () => [{ address: ip, family: ip.includes(':') ? 6 : 4 }])
      env.gw.upsert({ id: 'pub-api', name: 'Pub', baseUrl: `http://rebind.example:${trap.port}`, authKind: 'none', allowPrivateHost: false })
      await expect(env.gw.call({ connectorId: 'pub-api', method: 'GET', path: '/v1/data' })).rejects.toThrow(/受限私网 IP/)
    }
    expect(trap.getHits()).toBe(0)

    // ConnectorGateway with tlsRefId + allowPrivateHost=false rejects rebound DNS with 0 TLS bytes
    const pki = makeMtlsPki(mkTmp('v810-gw-mtls-'))
    let gwTlsBytes = 0
    const rawTls = createNetServer(s => { s.on('data', d => { gwTlsBytes += d.byteLength; s.destroy() }) })
    await new Promise<void>(r => rawTls.listen(0, '127.0.0.1', () => r()))
    servers.push(rawTls)
    const rawTlsPort = (rawTls.address() as AddressInfo).port
    const mtlsEnv = makeGatewayEnv(async () => [{ address: '127.0.0.1', family: 4 }])
    mtlsEnv.gw.upsert({ id: 'tls-card', kind: 'tls', secret: pki.cliKey, secondarySecret: pki.cliCert, caSecret: pki.ca })
    mtlsEnv.gw.upsert({ id: 'mtls-pub', kind: 'http', baseUrl: `https://rebind.example:${rawTlsPort}`, authKind: 'none', tlsRefId: 'tls-card', allowPrivateHost: false })
    await expect(mtlsEnv.gw.call({ connectorId: 'mtls-pub', method: 'GET', path: '/v1' })).rejects.toThrow(/受限私网 IP/)
    expect(gwTlsBytes).toBe(0)

    const privEnv = makeGatewayEnv()
    privEnv.gw.upsert({ id: 'priv-api', name: 'Priv', baseUrl: `http://127.0.0.1:${trap.port}`, authKind: 'none', allowPrivateHost: true })
    const origFetch = globalThis.fetch
    let globalFetchCalled = false
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => { globalFetchCalled = true; return origFetch(...args) }) as typeof fetch
    try {
      const okGet = await privEnv.gw.call({ connectorId: 'priv-api', method: 'GET', path: '/ok' })
      const okHead = await privEnv.gw.call({ connectorId: 'priv-api', method: 'HEAD', path: '/ok' })
      expect(okGet.ok).toBe(true)
      expect(okHead.ok).toBe(true)
      expect(globalFetchCalled).toBe(false)
    } finally {
      globalThis.fetch = origFetch
    }
    expect(trap.getHits()).toBe(2)
  })

  it('blocks NotificationDispatcher default transport (no fetchImpl) on rebound/private IP with 0 trap hits', async () => {
    const trap = await startHttpTrap()

    for (const ip of ['127.0.0.1', '::ffff:127.0.0.1']) {
      const dir = mkTmp('v810-notif-')
      const store = new StateStore(join(dir, 'state.sqlite'))
      stores.push(store)
      const vault = new ConnectorVault(dir)
      const dispatcher = new NotificationDispatcher({
        store,
        vault,
        lookupFn: async () => [{ address: ip, family: ip.includes(':') ? 6 : 4 }],
      })
      dispatcher.upsert('hook', {
        kind: 'generic', allowPrivateHost: false, events: ['ruling_queued'],
        webhookUrl: `http://rebind.example:${trap.port}/hook`,
      })
      const res = await dispatcher.testChannel('hook')
      expect(res.ok).toBe(false)
      expect(res.error).toMatch(/受限私网 IP/)
    }
    const litDir = mkTmp('v810-notif-lit-')
    const litStore = new StateStore(join(litDir, 'state.sqlite'))
    stores.push(litStore)
    const litDispatcher = new NotificationDispatcher({ store: litStore, vault: new ConnectorVault(litDir) })
    litDispatcher.upsert('lit', {
      kind: 'generic', allowPrivateHost: false, events: ['ruling_queued'],
      webhookUrl: `http://[::ffff:127.0.0.1]:${trap.port}/hook`,
    })
    const litRes = await litDispatcher.testChannel('lit')
    expect(litRes.ok).toBe(false)
    expect(litRes.error).toMatch(/私网 IP/)
    expect(trap.getHits()).toBe(0)

    litDispatcher.upsert('priv', {
      kind: 'generic', allowPrivateHost: true, events: ['ruling_queued'],
      webhookUrl: `http://127.0.0.1:${trap.port}/hook`,
    })
    const origFetch = globalThis.fetch
    let globalFetchCalled = false
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => { globalFetchCalled = true; return origFetch(...args) }) as typeof fetch
    try {
      const okRes = await litDispatcher.testChannel('priv')
      expect(okRes.ok).toBe(true)
      expect(globalFetchCalled).toBe(false)
      expect(trap.getHits()).toBe(1)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('blocks a2a-client rebound DNS and allowPrivateHost + selfPort hostname loopback bypass with 0 trap hits', async () => {
    const trap = await startHttpTrap()
    const dir = mkTmp('v810-a2a-')
    const vault = new ConnectorVault(dir)
    vault.set('peer_tok', 'secret_peer_tok_12345')

    for (const ip of ['127.0.0.1', '::ffff:127.0.0.1']) {
      const lookupFn: LookupFn = async () => [{ address: ip, family: ip.includes(':') ? 6 : 4 }]
      await expect(peerDiscover(`http://rebind.example:${trap.port}/.well-known/agent-card.json`, {
        allowPrivateHost: false, lookupFn, vault,
      })).rejects.toThrow(/Blocked|SSRF/)

      const callRes = await peerCall({
        peer: {
          id: 'p1', name: 'Peer1',
          cardUrl: `http://rebind.example:${trap.port}/.well-known/agent-card.json`,
          envoyUrl: `http://rebind.example:${trap.port}/a2a`,
          secretRefId: 'peer_tok', allowPrivateHost: false,
        },
        method: 'message/send', text: 'hi', selfNodeId: 'self-node', lookupFn, vault,
      })
      expect(callRes.ok).toBe(false)
    }
    expect(trap.getHits()).toBe(0)

    // Critical fix: allowPrivateHost=true + selfPort must STILL resolve non-literal hostnames and block loopback/unspecified IPs on selfPort!
    for (const loopbackIp of ['127.0.0.1', '::ffff:127.0.0.1', '::1', '0.0.0.0', '::']) {
      const lookupFn: LookupFn = async () => [{ address: loopbackIp, family: loopbackIp.includes(':') ? 6 : 4 }]
      await expect(assertSafePeerUrl(`http://self-alias.internal:${trap.port}/api/health`, {
        allowPrivateHost: true, selfPort: trap.port, lookupFn,
      })).rejects.toThrow(/禁止访问本机自身监听端口/)

      await expect(peerDiscover(`http://self-alias.internal:${trap.port}/.well-known/agent-card.json`, {
        allowPrivateHost: true, selfPort: trap.port, lookupFn, vault,
      })).rejects.toThrow(/禁止访问本机自身监听端口/)

      const selfCall = await peerCall({
        peer: {
          id: 'self-bypass', name: 'SelfBypass',
          cardUrl: `http://self-alias.internal:${trap.port}/.well-known/agent-card.json`,
          envoyUrl: `http://self-alias.internal:${trap.port}/a2a`,
          secretRefId: 'peer_tok', allowPrivateHost: true,
        },
        method: 'message/send', text: 'steal', selfNodeId: 'self-node', selfPort: trap.port, lookupFn, vault,
      })
      expect(selfCall.ok).toBe(false)
      expect(selfCall.error).toContain(String(trap.port))
    }
    expect(trap.getHits()).toBe(0)

    // Different port with allowPrivateHost=true remains permitted
    const otherRes = await peerCall({
      peer: {
        id: 'peer-ok', name: 'PeerOk',
        cardUrl: `http://private-peer.internal:${trap.port}/.well-known/agent-card.json`,
        envoyUrl: `http://private-peer.internal:${trap.port}/a2a`,
        secretRefId: 'peer_tok', allowPrivateHost: true,
      },
      method: 'message/send', text: 'ping', selfNodeId: 'self-node', selfPort: trap.port + 1,
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }], vault,
    })
    expect(otherRes.status).toBe(200)
    expect(trap.getHits()).toBe(1)
  })
})
