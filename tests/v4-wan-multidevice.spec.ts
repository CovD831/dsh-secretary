/** v4 公网穿透（Cloudflared Tunnel）、多设备中继（Relay Hub/Client）、RFC6455 WebSocket 与双轨门禁红绿验收。 */
import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createServer as createNetServer } from 'node:net'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { parseCliFlags } from '../src/cli.ts'
import { parseStandaloneRelayArgs } from '../src/relay-standalone.ts'
import { createBackendApp } from '../src/server/app.ts'
import { extractClientIp, isPhysicalLoopback } from '../src/server/mobile-net.ts'
import { createRelayHubServer } from '../src/server/relay-hub.ts'
import { connectWebSocketClient } from '../src/server/ws-codec.ts'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

async function rawReq(opts: {
  port: number
  method: string
  path: string
  headers?: Record<string, string>
  body?: unknown
}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string; json: () => Record<string, unknown> }>((resP, rejP) => {
    const payload = opts.body === undefined ? undefined : (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (payload !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json'
    }
    const req = httpRequest({ host: '127.0.0.1', port: opts.port, method: opts.method, path: opts.path, headers }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resP({ status: res.statusCode ?? 0, headers: res.headers, text, json: () => (text ? JSON.parse(text) : {}) as Record<string, unknown> })
      })
    })
    req.on('error', rejP)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function createMockSpawn(mode: 'quick' | 'named') {
  const calls: Array<{ bin: string; args: string[] }> = []
  const procs: EventEmitter[] = []
  const spawnImpl = ((bin: string, args: string[]) => {
    calls.push({ bin, args })
    const proc = new EventEmitter() as EventEmitter & {
      stdout: PassThrough; stderr: PassThrough; exitCode: number | null; killed: boolean; kill: (sig?: string) => boolean
    }
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.exitCode = null
    proc.killed = false
    proc.kill = () => {
      if (proc.exitCode !== null) return true
      proc.killed = true; proc.exitCode = 0
      queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM'))
      return true
    }
    procs.push(proc)
    setTimeout(() => {
      if (proc.exitCode !== null) return
      if (mode === 'quick') {
        proc.stderr.write('2026-12-16 INF |  https://test-quick-99.trycloudflare.com  |\n')
        setTimeout(() => {
          if (proc.exitCode === null) proc.stderr.write('2026-12-16 INF Registered tunnel connection connIndex=0\n')
        }, 15)
      } else proc.stderr.write('2026-12-16 INF Registered tunnel connection connIndex=0\n')
    }, 20)
    return proc as never
  }) as never
  return { spawnImpl, calls, procs }
}

function waitForWsMessages(ws: Awaited<ReturnType<typeof connectWebSocketClient>>, predicate: (msgs: string[]) => boolean, timeoutMs = 3000): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const msgs: string[] = []
    const timer = setTimeout(() => reject(new Error(`WS timeout; got ${msgs.length} msgs: ${msgs.join(' | ')}`)), timeoutMs)
    const onMsg = (m: string) => {
      msgs.push(m)
      if (predicate(msgs)) { clearTimeout(timer); ws.off('message', onMsg); resolve(msgs) }
    }
    ws.on('message', onMsg)
  })
}

describe('v4 WAN Tunnel、多设备中继、RFC6455 WebSocket 与双轨门禁', () => {
  it('Test 1: 代理头防伪造回环校验 + 审计 IP 提取 + Secure Cookie + LOOPBACK_ONLY_EXACT 阻断', async () => {
    const fakeReq = (headers: Record<string, string>, remoteAddress = '127.0.0.1') => ({
      headers: { host: '127.0.0.1:4330', ...headers },
      socket: { remoteAddress },
    }) as unknown as IncomingMessage

    expect(isPhysicalLoopback(fakeReq({}))).toBe(true)
    for (const h of ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'x-dsh-relay-hop', 'forwarded', 'via']) {
      expect(isPhysicalLoopback(fakeReq({ [h]: '1.2.3.4' })), h).toBe(false)
    }
    expect(extractClientIp(fakeReq({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.1' }))).toBe('203.0.113.9')
    expect(extractClientIp(fakeReq({ 'x-forwarded-for': '198.51.100.2, 10.0.0.1' }))).toBe('198.51.100.2')

    const dir = mkTmp('wan-spoof-')
    const app = await createBackendApp({ stateDir: join(dir, 'state') })
    const port = await app.start(0)
    try {
      app.mobileAuth.setEnabled(true)
      const loopbackHost = `127.0.0.1:${port}`

      // 即使 Host 是 127.0.0.1:<port>，携带代理头仍视作非物理回环 -> 未授权返 401
      const unauth = await rawReq({
        port, method: 'GET', path: '/api/threads',
        headers: { host: loopbackHost, 'cf-connecting-ip': '203.0.113.5', 'cf-ray': 'abc-SJC' },
      })
      expect(unauth.status).toBe(401)
      expect(unauth.json()['mobileLocked']).toBe(true)

      const pair = app.mobileAuth.startPairing(port)
      const claim = await rawReq({
        port, method: 'POST', path: '/api/mobile/pair/claim',
        headers: { host: loopbackHost, 'cf-ray': 'abc-SJC', 'x-forwarded-proto': 'https', 'cf-connecting-ip': '203.0.113.88' },
        body: { pin: pair.pin, deviceName: 'CF Phone' },
      })
      expect(claim.status).toBe(200)
      expect(String(claim.headers['set-cookie'])).toContain('; Secure')
      const sessionToken = String(claim.json()['sessionToken'])
      expect(sessionToken).toMatch(/^mob_[a-f0-9]+\..+$/)

      // 即使持有有效 Bearer Token，走代理头访问 LOOPBACK_ONLY 敏感控制面仍全部返 403
      for (const [m, p] of [
        ['GET', '/api/mobile/status'],
        ['POST', '/api/mobile/tunnel'],
        ['POST', '/api/mobile/relay'],
        ['PATCH', '/api/mobile/node'],
        ['POST', '/api/workspaces/pick'],
        ['POST', '/api/open-external'],
      ] as const) {
        const res = await rawReq({
          port, method: m, path: p,
          headers: { host: loopbackHost, 'x-dsh-relay-hop': '1', authorization: `Bearer ${sessionToken}` },
          ...(m !== 'GET' ? { body: {} } : {}),
        })
        expect(res.status, `${m} ${p}`).toBe(403)
      }
    } finally {
      await app.close()
    }
  })

  it('Test 2: RFC6455 /api/events/ws 断线重放、实时推送、401 拒绝、吊销 4401 踢断与 4MB 超限关闭(1009)', async () => {
    const dir = mkTmp('wan-ws-')
    const app = await createBackendApp({ stateDir: join(dir, 'state') })
    const port = await app.start(0)
    try {
      app.mobileAuth.setEnabled(true)
      const remoteHost = `192.168.1.99:${port}`

      // 未授权 WS 握手必须以 401 拒绝
      await expect(
        connectWebSocketClient(`ws://127.0.0.1:${port}/api/events/ws?sinceSeq=0`, { headers: { host: remoteHost } }),
      ).rejects.toMatchObject({ statusCode: 401 })

      // 验证客户端发向服务端帧遵循 RFC 6455 §5.3 掩码要求
      const rawTcpPort = await new Promise<number>(resolvePort => {
        const rawSrv = createNetServer(sock => {
          sock.once('data', buf => {
            const text = buf.toString('utf8')
            const m = /sec-websocket-key:\s*([^\r\n]+)/i.exec(text)
            const key = m?.[1]?.trim() ?? ''
            import('node:crypto').then(({ createHash }) => {
              const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
              sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
              sock.once('data', frame => {
                // Byte 1 bit 7 (0x80) 必须为 1（客户端帧强制掩码）
                expect((frame[1]! & 0x80) !== 0).toBe(true)
                rawSrv.close()
                sock.destroy()
              })
            })
          })
        })
        rawSrv.listen(0, '127.0.0.1', () => resolvePort((rawSrv.address() as { port: number }).port))
      })
      const maskProbe = await connectWebSocketClient(`ws://127.0.0.1:${rawTcpPort}/`)
      maskProbe.sendText('mask-check')
      await new Promise(r => setTimeout(r, 40))

      // 配对拿到 sessionToken，先发一条历史事件，再用 sinceSeq=0 连 WS 验证重放 + 实时事件 + 4401 吊销
      const pair = app.mobileAuth.startPairing(port)
      const claimed = app.mobileAuth.claimPairing({ pin: pair.pin, clientIp: '203.0.113.1', userAgent: 'WS-Test' })
      expect(claimed.ok).toBe(true)
      if (!claimed.ok) return

      app.host.bus.emit('thread.created', { marker: 'hist-1' })
      const ws = await connectWebSocketClient(
        `ws://127.0.0.1:${port}/api/events/ws?sinceSeq=0&mob_token=${encodeURIComponent(claimed.sessionToken)}`,
        { headers: { host: remoteHost } },
      )
      const initialMsgs = await waitForWsMessages(ws, ms => ms.some(m => m.includes('hist-1')))
      expect(JSON.parse(initialMsgs[0]!)['kind']).toBe('connected')

      const livePromise = waitForWsMessages(ws, ms => ms.some(m => m.includes('live-2')))
      app.host.bus.emit('thread.updated', { marker: 'live-2' })
      expect((await livePromise).some(m => m.includes('live-2'))).toBe(true)

      const pongP = new Promise<void>(res => ws.once('pong', () => res()))
      ws.ping()
      await pongP

      const closedP = new Promise<number>(res => ws.once('close', code => res(code)))
      const rev = await rawReq({ port, method: 'DELETE', path: `/api/mobile/devices/${claimed.device.id}` })
      expect(rev.status).toBe(200)
      expect(await closedP).toBe(4401)

      // 验证超过 4MB 帧载荷自动触发 1009 关闭
      const pair2 = app.mobileAuth.startPairing(port)
      const claimed2 = app.mobileAuth.claimPairing({ pin: pair2.pin, clientIp: '203.0.113.2', userAgent: 'WS-1009' })
      expect(claimed2.ok).toBe(true)
      if (!claimed2.ok) return
      const ws2 = await connectWebSocketClient(`ws://127.0.0.1:${port}/api/events/ws?sinceSeq=0`, {
        headers: { host: remoteHost, authorization: `Bearer ${claimed2.sessionToken}` },
      })
      const overflowClosed = new Promise<number>(res => ws2.once('close', code => res(code)))
      // 绕过 sendText 护栏直接发 4MB+1 原始帧以验证服务端 1009 拒绝
      const rawSock = (ws2 as unknown as { socket: { write: (b: Buffer) => void } }).socket
      const overLen = 4 * 1024 * 1024 + 1
      const hdr = Buffer.alloc(14)
      hdr[0] = 0x81; hdr[1] = 0xff; hdr.writeBigUInt64BE(BigInt(overLen), 2)
      rawSock.write(hdr)
      expect(await overflowClosed).toBe(1009)
    } finally {
      await app.close()
    }
  })

  it('Test 3: 跨域 Bearer + OPTIONS 预检放行，跨域 Cookie POST 仍被 403 阻断', async () => {
    const dir = mkTmp('wan-cors-')
    const app = await createBackendApp({ stateDir: join(dir, 'state') })
    const port = await app.start(0)
    try {
      app.mobileAuth.setEnabled(true)
      const remoteHost = `192.168.1.50:${port}`
      const foreignOrigin = 'https://other-node.trycloudflare.com'

      const preflight = await rawReq({
        port, method: 'OPTIONS', path: '/api/chat/reset',
        headers: { host: remoteHost, origin: foreignOrigin, 'access-control-request-method': 'POST' },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers['access-control-allow-origin']).toBe(foreignOrigin)
      expect(preflight.headers['access-control-allow-credentials']).toBeUndefined()

      const pair = app.mobileAuth.startPairing(port)
      const claim = await rawReq({
        port, method: 'POST', path: '/api/mobile/pair/claim',
        headers: { host: remoteHost, origin: foreignOrigin },
        body: { pin: pair.pin, deviceName: 'Cross Origin PWA' },
      })
      expect(claim.status).toBe(200)
      expect(claim.headers['access-control-allow-origin']).toBe(foreignOrigin)
      expect(claim.headers['access-control-allow-credentials']).toBeUndefined()
      const token = String(claim.json()['sessionToken'])
      const cookie = String(claim.headers['set-cookie'] ?? '').split(';')[0]!

      // 仅带 Cookie 跨域 POST -> 403；跨域 Cookie logout 也不得吊销设备
      const cookiePost = await rawReq({
        port, method: 'POST', path: '/api/chat/reset',
        headers: { host: remoteHost, origin: foreignOrigin, cookie },
        body: {},
      })
      expect(cookiePost.status).toBe(403)
      await rawReq({
        port, method: 'POST', path: '/api/mobile/logout',
        headers: { host: remoteHost, origin: foreignOrigin, cookie },
        body: {},
      })
      expect(app.mobileAuth.listDevices()).toHaveLength(1)

      // 携带 Authorization: Bearer 跨域 POST -> 200
      const bearerPost = await rawReq({
        port, method: 'POST', path: '/api/chat/reset',
        headers: { host: remoteHost, origin: foreignOrigin, authorization: `Bearer ${token}` },
        body: {},
      })
      expect(bearerPost.status).toBe(200)
      expect(bearerPost.headers['access-control-allow-origin']).toBe(foreignOrigin)
      expect(bearerPost.headers['access-control-allow-credentials']).toBeUndefined()
    } finally {
      await app.close()
    }
  })

  it('Test 4: CloudflaredTunnelManager Quick Tunnel 自动配对 #pair= 与 Named Tunnel Vault 加密零明文落盘', async () => {
    const dir = mkTmp('wan-tunnel-')
    const mock = createMockSpawn('quick')
    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      tunnelOptions: { binaryPath: '/mock/cloudflared', spawnImpl: mock.spawnImpl, namedWarmupMs: 50 },
    })
    const port = await app.start(0)
    try {
      const qRes = await rawReq({
        port, method: 'POST', path: '/api/mobile/tunnel',
        body: { mode: 'quick', autoPair: true },
      })
      expect(qRes.status).toBe(200)
      const qStatus = qRes.json()
      expect(qStatus['enabled']).toBe(true)
      expect(qStatus['bindHost']).toBe('127.0.0.1')
      expect(qStatus['tunnel']).toMatchObject({ mode: 'quick', state: 'running', publicOrigin: 'https://test-quick-99.trycloudflare.com' })
      const pairing = qStatus['activePairing'] as { pairUrl: string }
      expect(pairing.pairUrl).toMatch(/^https:\/\/test-quick-99\.trycloudflare\.com\/#pair=/)
      expect(mock.calls[0]!.args).toEqual(['tunnel', '--protocol', 'http2', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`])

      const namedSecret = 'eyJhIjoiU0VDUkVUX0NGX1RVTk5FTF9UT0tFTiJ9'
      const nRes = await rawReq({
        port, method: 'POST', path: '/api/mobile/tunnel',
        body: { mode: 'named', token: namedSecret, publicOrigin: 'https://dsh.example.com' },
      })
      expect(nRes.status).toBe(200)
      expect(nRes.json()['tunnel']).toMatchObject({
        mode: 'named', state: 'running', publicOrigin: 'https://dsh.example.com', namedPublicOrigin: 'https://dsh.example.com', hasNamedToken: true,
      })

      // 校验 SQLite kv 与 M0 event_spine 绝无 Named Tunnel 明文密钥
      const kvRows = app.host.store.db.prepare('SELECT value FROM kv').all() as Array<{ value: string }>
      expect(kvRows.some(r => r.value.includes(namedSecret))).toBe(false)
      const spineRows = app.host.store.db.prepare('SELECT value FROM event_spine').all() as Array<{ value: string }>
      expect(spineRows.some(r => r.value.includes(namedSecret))).toBe(false)
      expect(spineRows.some(r => JSON.parse(r.value).type === 'mobile.tunnel_configured')).toBe(true)

      const offRes = await rawReq({ port, method: 'POST', path: '/api/mobile/tunnel', body: { mode: 'off' } })
      expect(offRes.status).toBe(200)
      expect(offRes.json()['tunnel']).toMatchObject({ mode: 'off', state: 'stopped' })
    } finally {
      await app.close()
    }
  })

  it('Test 4b: Quick Tunnel 遇瞬时 429 自动退避重试并在第 2 次恢复，连续失败透出脱敏诊断', async () => {
    const dir = mkTmp('wan-tunnel-retry-')
    let attempt = 0
    const spawnRetry = (() => {
      attempt += 1
      const cur = attempt
      const proc = new EventEmitter() as EventEmitter & {
        stdout: PassThrough; stderr: PassThrough; exitCode: number | null; killed: boolean; kill: () => boolean
      }
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.exitCode = null; proc.killed = false
      proc.kill = () => { proc.killed = true; proc.exitCode = 0; queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM')); return true }
      setTimeout(() => {
        if (cur === 1) {
          proc.stderr.write('2026-12-16T07:00:00Z quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed\n')
          proc.exitCode = 1; proc.emit('exit', 1, null)
        } else {
          proc.stderr.write('2026-12-16 INF | https://retry-ok-42.trycloudflare.com |\n')
          setTimeout(() => {
            if (proc.exitCode === null) proc.stderr.write('2026-12-16 INF Registered tunnel connection connIndex=1\n')
          }, 15)
        }
      }, 15)
      return proc as never
    }) as never
    const app = await createBackendApp({
      stateDir: join(dir, 'state-ok'),
      tunnelOptions: { binaryPath: '/mock/cloudflared', spawnImpl: spawnRetry, quickRetryDelayMs: 20 },
    })
    const port = await app.start(0)
    try {
      const res = await rawReq({ port, method: 'POST', path: '/api/mobile/tunnel', body: { mode: 'quick', autoPair: true } })
      expect(res.status).toBe(200)
      expect(attempt).toBe(2)
      expect(res.json()['tunnel']).toMatchObject({ mode: 'quick', state: 'running', publicOrigin: 'https://retry-ok-42.trycloudflare.com' })
    } finally {
      await app.close()
    }

    let failAttempt = 0
    const spawnFail = (() => {
      failAttempt += 1
      const proc = new EventEmitter() as EventEmitter & {
        stdout: PassThrough; stderr: PassThrough; exitCode: number | null; killed: boolean; kill: () => boolean
      }
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.exitCode = null; proc.killed = false
      proc.kill = () => true
      setTimeout(() => {
        proc.stderr.write('2026-12-16T07:00:00Z ERR quick tunnel provisioning failed with status 429 --token secret123\n')
        proc.exitCode = 1; proc.emit('exit', 1, null)
      }, 10)
      return proc as never
    }) as never
    const appFail = await createBackendApp({
      stateDir: join(dir, 'state-fail'),
      tunnelOptions: { binaryPath: '/mock/cloudflared', spawnImpl: spawnFail, quickRetryDelayMs: 15 },
    })
    const portFail = await appFail.start(0)
    try {
      const resFail = await rawReq({ port: portFail, method: 'POST', path: '/api/mobile/tunnel', body: { mode: 'quick' } })
      expect(resFail.status).toBe(200)
      expect(failAttempt).toBe(3)
      const errMsg = String((resFail.json()['tunnel'] as { error?: string }).error ?? '')
      expect(errMsg).toContain('429')
      expect(errMsg).not.toContain('secret123')
    } finally {
      await appFail.close()
    }
  })

  it('Test 4c: Quick Tunnel 仅打印 trycloudflare URL 但未 Registered tunnel connection 时严禁进入 running', async () => {
    const dir = mkTmp('wan-tunnel-nxdomain-')
    const spawnDeadExit = (() => {
      const proc = new EventEmitter() as EventEmitter & {
        stdout: PassThrough; stderr: PassThrough; exitCode: number | null; killed: boolean; kill: () => boolean
      }
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.exitCode = null; proc.killed = false
      proc.kill = () => { proc.killed = true; proc.exitCode = 0; queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM')); return true }
      setTimeout(() => {
        proc.stderr.write('2026-12-16 INF | https://dead.trycloudflare.com |\n')
        setTimeout(() => {
          proc.stderr.write('2026-12-16 ERR failed to dial edge on port 7844\n')
          proc.exitCode = 1; proc.emit('exit', 1, null)
        }, 15)
      }, 10)
      return proc as never
    }) as never

    const appExit = await createBackendApp({
      stateDir: join(dir, 'state-dead-exit'),
      tunnelOptions: { binaryPath: '/mock/cloudflared', spawnImpl: spawnDeadExit, quickRetryDelayMs: 10 },
    })
    const portExit = await appExit.start(0)
    try {
      const res = await rawReq({ port: portExit, method: 'POST', path: '/api/mobile/tunnel', body: { mode: 'quick' } })
      expect(res.status).toBe(200)
      const tunnel = res.json()['tunnel'] as { state: string; publicOrigin?: string; error?: string }
      expect(tunnel.state).toBe('error')
      expect(tunnel.publicOrigin).toBeUndefined()
      expect(tunnel.error).toContain('7844')
    } finally {
      await appExit.close()
    }

    // 超时场景：仅输出 URL 但一直卡在 7844 无法完成边缘注册
    const spawnHang = (() => {
      const proc = new EventEmitter() as EventEmitter & {
        stdout: PassThrough; stderr: PassThrough; exitCode: number | null; killed: boolean; kill: () => boolean
      }
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.exitCode = null; proc.killed = false
      proc.kill = () => { proc.killed = true; proc.exitCode = 0; queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM')); return true }
      setTimeout(() => {
        if (proc.exitCode === null) proc.stderr.write('2026-12-16 INF | https://dead-timeout.trycloudflare.com |\n')
      }, 10)
      return proc as never
    }) as never

    const appTimeout = await createBackendApp({
      stateDir: join(dir, 'state-dead-timeout'),
      tunnelOptions: { binaryPath: '/mock/cloudflared', spawnImpl: spawnHang, quickRetryDelayMs: 10, quickTimeoutMs: 60 },
    })
    const portTimeout = await appTimeout.start(0)
    try {
      const res = await rawReq({ port: portTimeout, method: 'POST', path: '/api/mobile/tunnel', body: { mode: 'quick' } })
      expect(res.status).toBe(200)
      const tunnel = res.json()['tunnel'] as { state: string; publicOrigin?: string; error?: string }
      expect(tunnel.state).toBe('error')
      expect(tunnel.publicOrigin).toBeUndefined()
      expect(tunnel.error).toContain('7844')
    } finally {
      await appTimeout.close()
    }

    // 乱序到达：Registered tunnel connection 先于 trycloudflare URL 到达也应正常进入 running
    const spawnReverse = (() => {
      const proc = new EventEmitter() as EventEmitter & {
        stdout: PassThrough; stderr: PassThrough; exitCode: number | null; killed: boolean; kill: () => boolean
      }
      proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.exitCode = null; proc.killed = false
      proc.kill = () => { proc.killed = true; proc.exitCode = 0; queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM')); return true }
      setTimeout(() => {
        proc.stderr.write('2026-12-16 INF Registered tunnel connection connIndex=0\n')
        setTimeout(() => {
          if (proc.exitCode === null) proc.stderr.write('2026-12-16 INF | https://ordered-ok.trycloudflare.com |\n')
        }, 15)
      }, 10)
      return proc as never
    }) as never
    const appReverse = await createBackendApp({
      stateDir: join(dir, 'state-reverse'),
      tunnelOptions: { binaryPath: '/mock/cloudflared', spawnImpl: spawnReverse, quickRetryDelayMs: 10 },
    })
    const portReverse = await appReverse.start(0)
    try {
      const res = await rawReq({ port: portReverse, method: 'POST', path: '/api/mobile/tunnel', body: { mode: 'quick' } })
      expect(res.status).toBe(200)
      expect(res.json()['tunnel']).toMatchObject({ mode: 'quick', state: 'running', publicOrigin: 'https://ordered-ok.trycloudflare.com' })
    } finally {
      await appReverse.close()
    }
  })

  it('Test 5: Multi-Device RelayHubServer + 2 台真实 BackendApp 出站接入、独立配对、WS 隔离与掉线 502', async () => {
    expect(parseCliFlags(['serve', '--relay=https://hub.example.com', '--relay-key=k1', '--node-name=Mac', '--tunnel=quick'])).toMatchObject({
      relay: 'https://hub.example.com', relayKey: 'k1', nodeName: 'Mac', tunnel: 'quick',
    })

    const dir = mkTmp('wan-relay-')
    const enrollKey = 'relay-secret-2026'
    const hub = createRelayHubServer({ enrollKey })
    const hubPort = await hub.start(0, '127.0.0.1')
    const hubOrigin = `http://127.0.0.1:${hubPort}`

    const appA = await createBackendApp({ stateDir: join(dir, 'node-a') })
    const appB = await createBackendApp({ stateDir: join(dir, 'node-b') })
    const portA = await appA.start(0)
    const portB = await appB.start(0)

    try {
      const resA = await rawReq({
        port: portA, method: 'POST', path: '/api/mobile/relay',
        body: { enabled: true, relayUrl: hubOrigin, relayKey: enrollKey, nodeName: '家里 Mac', autoPair: true },
      })
      const resB = await rawReq({
        port: portB, method: 'POST', path: '/api/mobile/relay',
        body: { enabled: true, relayUrl: hubOrigin, relayKey: enrollKey, nodeName: 'AutoDL 算力机', autoPair: true },
      })
      expect(resA.status).toBe(200)
      expect(resB.status).toBe(200)

      const nodeA = resA.json()['node'] as { nodeId: string; nodeName: string }
      const nodeB = resB.json()['node'] as { nodeId: string; nodeName: string }
      expect(nodeA.nodeName).toBe('家里 Mac')
      expect(nodeB.nodeName).toBe('AutoDL 算力机')
      expect((resA.json()['activePairing'] as { pairUrl: string }).pairUrl).toContain(`/#node=${nodeA.nodeId}&pair=`)

      const info = await rawReq({ port: hubPort, method: 'GET', path: '/api/relay/info' })
      expect(info.json()).toMatchObject({ ok: true, isRelayHub: true, nodesOnline: 2, totalNodes: 2 })
      const nodesRes = await rawReq({ port: hubPort, method: 'GET', path: '/api/relay/nodes' })
      const listed = nodesRes.json()['nodes'] as Array<{ nodeId: string; nodeName: string; online: boolean }>
      expect(listed).toHaveLength(2)
      expect(listed.every(n => n.online)).toBe(true)

      // 分别通过 Relay Hub /d/<nodeId>/api/mobile/pair/claim 配对 A 与 B
      const tokA = new URLSearchParams((resA.json()['activePairing'] as { pairUrl: string }).pairUrl.split('#')[1]!).get('pair')!
      const tokB = new URLSearchParams((resB.json()['activePairing'] as { pairUrl: string }).pairUrl.split('#')[1]!).get('pair')!
      const claimA = await rawReq({
        port: hubPort, method: 'POST', path: `/d/${nodeA.nodeId}/api/mobile/pair/claim`,
        headers: { origin: hubOrigin }, body: { token: tokA, deviceName: 'Mobile' },
      })
      const claimB = await rawReq({
        port: hubPort, method: 'POST', path: `/d/${nodeB.nodeId}/api/mobile/pair/claim`,
        headers: { origin: hubOrigin }, body: { token: tokB, deviceName: 'Mobile' },
      })
      expect(claimA.status).toBe(200)
      expect(claimB.status).toBe(200)
      expect(claimA.headers['access-control-allow-credentials']).toBeUndefined()
      expect(String(claimA.headers['set-cookie'])).toContain(`Path=/d/${nodeA.nodeId}/`)

      // 非法 nodeId 拒绝，防 Set-Cookie Path 注入
      await expect(
        connectWebSocketClient(`ws://127.0.0.1:${hubPort}/relay/connect`, {
          headers: { 'x-dsh-relay-key': enrollKey, 'x-dsh-node-id': 'bad;Path=/' },
        }),
      ).rejects.toMatchObject({ statusCode: 400 })
      expect((await rawReq({ port: hubPort, method: 'GET', path: '/d/bad%3BPath%3D/api/threads' })).status).toBe(400)
      const bearerA = String(claimA.json()['sessionToken'])
      const bearerB = String(claimB.json()['sessionToken'])

      // 通过 Hub 分别访问两台设备的 auth-check
      const checkA = await rawReq({ port: hubPort, method: 'GET', path: `/d/${nodeA.nodeId}/api/mobile/auth-check`, headers: { authorization: `Bearer ${bearerA}` } })
      const checkB = await rawReq({ port: hubPort, method: 'GET', path: `/d/${nodeB.nodeId}/api/mobile/auth-check`, headers: { authorization: `Bearer ${bearerB}` } })
      expect((checkA.json()['node'] as { nodeId: string }).nodeId).toBe(nodeA.nodeId)
      expect((checkB.json()['node'] as { nodeId: string }).nodeId).toBe(nodeB.nodeId)

      // 同时经 Hub 打开两台机器的复用 WebSocket，验证实时事件严格隔离
      const wsA = await connectWebSocketClient(`ws://127.0.0.1:${hubPort}/d/${nodeA.nodeId}/api/events/ws?sinceSeq=0&mob_token=${encodeURIComponent(bearerA)}`)
      const wsB = await connectWebSocketClient(`ws://127.0.0.1:${hubPort}/d/${nodeB.nodeId}/api/events/ws?sinceSeq=0&mob_token=${encodeURIComponent(bearerB)}`)
      const seenA: string[] = []
      const seenB: string[] = []
      wsA.on('message', m => seenA.push(m))
      wsB.on('message', m => seenB.push(m))

      await new Promise(r => setTimeout(r, 80))
      appA.host.bus.emit('thread.updated', { onlyOn: 'node-a-evt' })
      appB.host.bus.emit('thread.updated', { onlyOn: 'node-b-evt' })
      await new Promise(r => setTimeout(r, 150))

      expect(seenA.some(m => m.includes('node-a-evt'))).toBe(true)
      expect(seenA.some(m => m.includes('node-b-evt'))).toBe(false)
      expect(seenB.some(m => m.includes('node-b-evt'))).toBe(true)
      expect(seenB.some(m => m.includes('node-a-evt'))).toBe(false)

      // Relay Hub 客户端 WS 发送 >1MB 帧应优雅以 1009 关闭且不崩溃 Hub
      const hubOverClosed = new Promise<number>(res => wsA.once('close', code => res(code)))
      wsA.sendText('x'.repeat(1024 * 1024 + 32))
      expect(await hubOverClosed).toBe(1009)
      wsB.close()

      // 关闭 Node B 后，Hub 访问 B 返 502 nodeOffline，而 A 仍在线
      await appB.close()
      await new Promise(r => setTimeout(r, 60))
      const offlineRes = await rawReq({ port: hubPort, method: 'GET', path: `/d/${nodeB.nodeId}/api/threads`, headers: { authorization: `Bearer ${bearerB}` } })
      expect(offlineRes.status).toBe(502)
      expect(offlineRes.json()['nodeOffline']).toBe(true)
      expect((await rawReq({ port: hubPort, method: 'GET', path: `/d/${nodeA.nodeId}/api/threads`, headers: { authorization: `Bearer ${bearerA}` } })).status).toBe(200)
    } finally {
      await appA.close()
      await appB.close().catch(() => undefined)
      await hub.close()
    }
  })

  it('Test 6: 零依赖单文件 lib/relay.js 隔离 /tmp 独立运行 + Native TLS + RelayNodeClient 接入', async () => {
    expect(parseCliFlags(['relay', '--port=9000', '--host=127.0.0.1', '--relay-key=k1', '--web-dir=/tmp/w', '--tls-cert=/tmp/c.pem', '--tls-key=/tmp/k.pem'])).toMatchObject({
      port: 9000, host: '127.0.0.1', relayKey: 'k1', webDir: '/tmp/w', tlsCert: '/tmp/c.pem', tlsKey: '/tmp/k.pem',
    })
    expect(parseStandaloneRelayArgs(['--port', '8799', '--host=127.0.0.1', '--relay-key=rk'], {})).toMatchObject({
      port: 8799, host: '127.0.0.1', relayKey: 'rk', help: false,
    })

    const builtRelay = resolve('lib/relay.js')
    if (!existsSync(builtRelay)) execFileSync('pnpm', ['build'], { cwd: process.cwd(), stdio: 'pipe' })
    expect(existsSync(builtRelay)).toBe(true)

    const bundleCode = readFileSync(builtRelay, 'utf8')
    const importSpecs = [...bundleCode.matchAll(/^\s*(?:import|export)\s+[^'"]*from\s+['"]([^'"]+)['"]/gm)].map(m => m[1]!)
    expect(importSpecs.length).toBeGreaterThan(0)
    expect(importSpecs.every(s => s.startsWith('node:'))).toBe(true)

    const isoDir = mkTmp('relay-isolated-')
    const webDir = join(isoDir, 'web')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>HK-Relay-Isolated</title><h1>OK</h1>', 'utf8')
    const isoRelayJs = join(isoDir, 'relay.js')
    copyFileSync(builtRelay, isoRelayJs)

    const child = spawn(process.execPath, [isoRelayJs, '--port=0', '--host=127.0.0.1', '--relay-key=iso-secret'], {
      cwd: isoDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const appDir = mkTmp('relay-iso-node-')
    const app = await createBackendApp({ stateDir: join(appDir, 'state') })
    try {
      const startupLine = await new Promise<string>((resP, rejP) => {
        let buf = ''
        const timer = setTimeout(() => rejP(new Error(`Standalone relay boot timeout: ${buf}`)), 5000)
        child.stdout?.on('data', c => {
          buf += String(c)
          const idx = buf.indexOf('\n')
          if (idx >= 0) { clearTimeout(timer); resP(buf.slice(0, idx).trim()) }
        })
        child.once('exit', (code, sig) => { clearTimeout(timer); rejP(new Error(`Standalone relay exited (${code ?? sig}): ${buf}`)) })
      })
      const meta = JSON.parse(startupLine) as { ok: boolean; isRelayHub: boolean; port: number }
      expect(meta.ok).toBe(true)
      expect(meta.isRelayHub).toBe(true)
      expect(meta.port).toBeGreaterThan(0)

      const htmlRes = await rawReq({ port: meta.port, method: 'GET', path: '/' })
      expect(htmlRes.status).toBe(200)
      expect(htmlRes.text).toContain('HK-Relay-Isolated')

      const infoRes = await rawReq({ port: meta.port, method: 'GET', path: '/api/relay/info' })
      expect(infoRes.status).toBe(200)
      expect(infoRes.json()).toMatchObject({ ok: true, isRelayHub: true, nodesOnline: 0 })

      const appPort = await app.start(0)
      const connRes = await rawReq({
        port: appPort, method: 'POST', path: '/api/mobile/relay',
        body: { enabled: true, relayUrl: `http://127.0.0.1:${meta.port}`, relayKey: 'iso-secret', nodeName: 'Mac-Iso', autoPair: true },
      })
      expect(connRes.status).toBe(200)
      expect((connRes.json()['relay'] as { state: string }).state).toBe('connected')

      const infoAfter = await rawReq({ port: meta.port, method: 'GET', path: '/api/relay/info' })
      expect(infoAfter.json()).toMatchObject({ ok: true, isRelayHub: true, nodesOnline: 1, totalNodes: 1 })
    } finally {
      await app.close()
      if (child.exitCode === null) {
        child.kill('SIGTERM')
        await new Promise<void>(r => {
          const t = setTimeout(() => { child.kill('SIGKILL'); r() }, 1500)
          child.once('exit', () => { clearTimeout(t); r() })
        })
      }
    }

    // Native TLS (https://) 支持 + 缺失单边 cert/key 报错校验
    const badHub = createRelayHubServer({ tlsCertPath: '/tmp/only-cert.pem' })
    await expect(badHub.start(0, '127.0.0.1')).rejects.toThrow(/tlsCertPath.*tlsKeyPath/)

    const tlsDir = mkTmp('relay-tls-')
    const certPath = join(tlsDir, 'cert.pem')
    const keyPath = join(tlsDir, 'key.pem')
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
    ], { stdio: 'pipe' })
    const tlsHub = createRelayHubServer({ tlsCertPath: certPath, tlsKeyPath: keyPath, webDir })
    const tlsPort = await tlsHub.start(0, '127.0.0.1')
    try {
      const ca = readFileSync(certPath)
      const tlsJson = await new Promise<Record<string, unknown>>((resP, rejP) => {
        const req = httpsRequest({ host: '127.0.0.1', port: tlsPort, path: '/api/relay/info', method: 'GET', ca }, res => {
          const chunks: Buffer[] = []
          res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
          res.on('end', () => resP(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>))
        })
        req.on('error', rejP)
        req.end()
      })
      expect(tlsJson).toMatchObject({ ok: true, isRelayHub: true })
    } finally {
      await tlsHub.close()
    }
  }, 20_000)
})
