/** Step 3 手机端 PWA 托管、离线 SVG QR 生成、Fail-Closed 门禁与动态 127.0.0.1 <-> 0.0.0.0 重绑红绿验收。 */
import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseCliFlags } from '../src/cli.ts'
import { createBackendApp } from '../src/server/app.ts'
import { encodeQrMatrix, renderQrSvg, toQrSvgDataUrl } from '../src/server/qr-svg.ts'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

interface RawResp {
  readonly status: number
  readonly headers: Record<string, string | string[] | undefined>
  readonly text: string
  readonly json: () => Record<string, unknown>
}

function rawReq(opts: {
  port: number
  method: string
  path: string
  headers?: Record<string, string>
  body?: unknown
}): Promise<RawResp> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = opts.body === undefined
      ? undefined
      : (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (payload !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json'
    }
    const req = httpRequest({ host: '127.0.0.1', port: opts.port, method: opts.method, path: opts.path, headers }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolveReq({
          status: res.statusCode ?? 0,
          headers: res.headers as Record<string, string | string[] | undefined>,
          text,
          json: () => (text ? JSON.parse(text) : {}) as Record<string, unknown>,
        })
      })
    })
    req.on('error', err => rejectReq(new Error(`${opts.method} ${opts.path}: ${err.message}`)))
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function openSseCheck(port: number, headers: Record<string, string>): Promise<{ status: number; contentType: string; chunk: string }> {
  return new Promise((resolveSse, rejectSse) => {
    const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: '/api/events/stream', headers }, res => {
      const status = res.statusCode ?? 0
      const contentType = String(res.headers['content-type'] ?? '')
      if (status !== 200) {
        let err = ''
        res.on('data', c => { err += String(c) })
        res.on('end', () => resolveSse({ status, contentType, chunk: err }))
        return
      }
      res.once('data', c => {
        req.destroy()
        resolveSse({ status, contentType, chunk: String(c) })
      })
    })
    req.on('error', err => rejectSse(new Error(`SSE: ${err.message}`)))
    req.end()
  })
}

function extractCookie(headers: Record<string, string | string[] | undefined>): string {
  const sc = headers['set-cookie']
  const first = Array.isArray(sc) ? sc[0] ?? '' : String(sc ?? '')
  return first.split(';')[0] ?? ''
}

describe('Step 3 手机端 PWA 托管、离线 QR 与 Fail-Closed 配对门禁', () => {
  it('离线 QR SVG 生成器支持 V1–V8 矩阵结构、确定性输出与零外部网络请求', () => {
    const shortM = encodeQrMatrix('HELLO')
    expect(shortM.length).toBe(21)
    // 校验左上/右上/左下 7x7 Finder 外框与中心 3x3 实心块
    for (const [r0, c0] of [[0, 0], [0, 14], [14, 0]] as const) {
      expect(shortM[r0]![c0]).toBe(true)
      expect(shortM[r0 + 1]![c0 + 1]).toBe(false)
      expect(shortM[r0 + 3]![c0 + 3]).toBe(true)
    }
    // 校验暗模块 (4*v+9, 8) 与 L+Mask0 BCH 格式位 (0x77c4 -> MSB=1 at (8,0))
    expect(shortM[13]![8]).toBe(true)
    expect(shortM[8]![0]).toBe(true)

    const longUrl = 'http://100.100.100.100:4330/?pair=' + 'a'.repeat(120)
    const longM = encodeQrMatrix(longUrl)
    expect(longM.length).toBe(45) // V7 (cap 154 bytes)
    expect(longM[4 * 7 + 9]![8]).toBe(true)

    const svg = renderQrSvg('http://192.168.1.5:4330/?pair=tok_123')
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(svg).toContain('fill="#faf6ee"')
    expect(svg).toContain('fill="#241d18"')
    expect(svg.replace('xmlns="http://www.w3.org/2000/svg"', '')).not.toMatch(/https?:\/\//)

    const dataUrl = toQrSvgDataUrl('http://192.168.1.5:4330/?pair=tok_123')
    expect(dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
    expect(Buffer.from(dataUrl.split(',')[1]!, 'base64').toString('utf8')).toBe(svg)
  })

  it('默认 127.0.0.1 拒绝远端访问，pair/start 重绑 0.0.0.0，5 次输错熔断，配对/SSE/CSRF/吊销全闭环', async () => {
    const dir = mkTmp('v4-mobile-')
    const stateDir = join(dir, 'state')
    const webDir = join(dir, 'web')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>mob</title>', 'utf8')
    writeFileSync(join(webDir, 'manifest.webmanifest'), '{"name":"DSH"}', 'utf8')
    writeFileSync(join(webDir, 'icon.svg'), '<svg/>', 'utf8')
    writeFileSync(join(webDir, 'sw.js'), 'self.addEventListener("fetch",()=>{})', 'utf8')
    writeFileSync(join(webDir, 'leak.json'), '{"secret":1}', 'utf8')

    const app = await createBackendApp({ stateDir, webDir })
    const port = await app.start(0)
    const remoteHost = `192.168.1.50:${port}`
    const remoteOrigin = `http://${remoteHost}`

    try {
      // 1) 默认仅绑定 127.0.0.1，远端 Host/Origin 返回 403
      expect(app.server.bindHost()).toBe('127.0.0.1')
      const initStatus = (await rawReq({ port, method: 'GET', path: '/api/mobile/status' })).json()
      expect(initStatus['enabled']).toBe(false)
      expect(initStatus['bindHost']).toBe('127.0.0.1')
      expect((await rawReq({ port, method: 'GET', path: '/api/mobile/auth-check' })).json()).toMatchObject({
        ok: true, isLoopback: true, mobileEnabled: false, authenticated: true,
      })

      expect((await rawReq({ port, method: 'GET', path: '/api/health', headers: { host: remoteHost } })).status).toBe(403)
      expect((await rawReq({ port, method: 'GET', path: '/api/health', headers: { host: `[::1]evil.com:${port}` } })).status).toBe(403)
      expect((await rawReq({ port, method: 'GET', path: '/api/health', headers: { host: `[::1]:${port}` } })).status).toBe(200)
      expect((await rawReq({ port, method: 'GET', path: '/api/health', headers: { origin: 'http://evil.com' } })).status).toBe(403)

      // 2) 非法 targetOrigin 返回 400 且绝不静默开启 0.0.0.0；正常 pair/start 自动开启并重绑 0.0.0.0
      const badStart = await rawReq({ port, method: 'POST', path: '/api/mobile/pair/start', body: { targetOrigin: 'https://evil.com' } })
      expect(badStart.status).toBe(400)
      expect((await rawReq({ port, method: 'GET', path: '/api/mobile/status' })).json()).toMatchObject({
        enabled: false, bindHost: '127.0.0.1', activePairing: null,
      })

      const startRes = await rawReq({ port, method: 'POST', path: '/api/mobile/pair/start', body: {} })
      expect(startRes.status).toBe(200)
      const started = startRes.json()
      expect(started['enabled']).toBe(true)
      expect(started['bindHost']).toBe('0.0.0.0')
      expect(app.server.bindHost()).toBe('0.0.0.0')
      expect(app.server.port()).toBe(port)
      const active1 = started['activePairing'] as { pin: string; pairUrl: string; qrSvgDataUrl: string; expiresAt: string }
      expect(active1.pin).toMatch(/^\d{6}$/)
      expect(active1.pairUrl).toContain('/?pair=')
      expect(active1.qrSvgDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)

      // 3) 远端未配对前静态资源与 auth-check 放行，API 与 SSE 均返 401 mobileLocked
      const mf = await rawReq({ port, method: 'GET', path: '/manifest.webmanifest', headers: { host: remoteHost } })
      expect(mf.status).toBe(200)
      expect(mf.headers['content-type']).toContain('application/manifest+json')
      expect(String(mf.headers['content-security-policy'])).toContain("manifest-src 'self'")
      expect(String(mf.headers['content-security-policy'])).toContain("worker-src 'self'")
      expect((await rawReq({ port, method: 'GET', path: '/sw.js', headers: { host: remoteHost } })).status).toBe(200)
      expect((await rawReq({ port, method: 'GET', path: '/leak.json', headers: { host: remoteHost } })).status).toBe(404)

      const unauthCheck = (await rawReq({ port, method: 'GET', path: '/api/mobile/auth-check', headers: { host: remoteHost } })).json()
      expect(unauthCheck).toMatchObject({ ok: true, isLoopback: false, mobileEnabled: true, authenticated: false })

      const lockedApi = await rawReq({ port, method: 'GET', path: '/api/threads', headers: { host: remoteHost } })
      expect(lockedApi.status).toBe(401)
      expect(lockedApi.json()['mobileLocked']).toBe(true)

      const lockedSse = await openSseCheck(port, { host: remoteHost })
      expect(lockedSse.status).toBe(401)

      // 4) 连续 5 次输错 PIN 立即销毁当前配对码，正确 PIN 也失效
      for (let i = 0; i < 4; i++) {
        const fail = await rawReq({
          port, method: 'POST', path: '/api/mobile/pair/claim',
          headers: { host: remoteHost, origin: remoteOrigin },
          body: { pin: '000000' },
        })
        expect(fail.status).toBe(401)
      }
      const fifth = await rawReq({
        port, method: 'POST', path: '/api/mobile/pair/claim',
        headers: { host: remoteHost, origin: remoteOrigin },
        body: { pin: '000000' },
      })
      expect(fifth.status).toBe(429)
      const afterLock = await rawReq({
        port, method: 'POST', path: '/api/mobile/pair/claim',
        headers: { host: remoteHost, origin: remoteOrigin },
        body: { pin: active1.pin },
      })
      expect(afterLock.status).toBe(401)

      // 5) 重新生成并通过 PIN 配对成功，写 Cookie；一次性不可重放；SQLite 仅存 SHA-256 哈希
      const s2 = (await rawReq({ port, method: 'POST', path: '/api/mobile/pair/start', body: {} })).json()
      const active2 = s2['activePairing'] as { pin: string; pairUrl: string }
      const claimPin = await rawReq({
        port, method: 'POST', path: '/api/mobile/pair/claim',
        headers: { host: remoteHost, origin: remoteOrigin, 'user-agent': 'iPhone-Test' },
        body: { pin: active2.pin, deviceName: 'Boss iPhone' },
      })
      expect(claimPin.status).toBe(200)
      const cookie = extractCookie(claimPin.headers)
      expect(cookie).toMatch(/^dsh_mob_sid=mob_[a-f0-9]+\..+$/)
      expect(String(claimPin.headers['set-cookie'])).toContain('HttpOnly; SameSite=Lax; Max-Age=2592000')

      const replayPin = await rawReq({
        port, method: 'POST', path: '/api/mobile/pair/claim',
        headers: { host: remoteHost, origin: remoteOrigin },
        body: { pin: active2.pin },
      })
      expect(replayPin.status).toBe(401)

      const secret = cookie.split('.')[1]!
      const storedDevices = app.host.store.getRaw<Array<{ id: string; tokenHash: string }>>('v4-mobile-devices') ?? []
      expect(storedDevices).toHaveLength(1)
      expect(storedDevices[0]!.tokenHash).toBe(createHash('sha256').update(secret, 'utf8').digest('hex'))
      const kvRows = app.host.store.db.prepare('SELECT value FROM kv').all() as Array<{ value: string }>
      expect(kvRows.some(r => r.value.includes(secret))).toBe(false)

      // 6) 已授权远端请求：auth-check、业务 API、SSE、同源 CSRF 阻断、LOOPBACK_ONLY_PATHS 阻断
      const authOk = (await rawReq({ port, method: 'GET', path: '/api/mobile/auth-check', headers: { host: remoteHost, cookie } })).json()
      expect(authOk).toMatchObject({ ok: true, isLoopback: false, mobileEnabled: true, authenticated: true, deviceName: 'Boss iPhone' })

      expect((await rawReq({ port, method: 'GET', path: '/api/threads', headers: { host: remoteHost, cookie } })).status).toBe(200)
      const sseOk = await openSseCheck(port, { host: remoteHost, cookie })
      expect(sseOk.status).toBe(200)
      expect(sseOk.contentType).toContain('text/event-stream')
      expect(sseOk.chunk).toContain(': connected')

      expect((await rawReq({
        port, method: 'POST', path: '/api/chat/reset',
        headers: { host: remoteHost, cookie },
      })).status).toBe(403)
      expect((await rawReq({
        port, method: 'POST', path: '/api/chat/reset',
        headers: { host: remoteHost, origin: 'http://evil.com', cookie },
      })).status).toBe(403)
      expect((await rawReq({
        port, method: 'POST', path: '/api/chat/reset',
        headers: { host: remoteHost, origin: remoteOrigin, cookie, 'content-type': 'text/plain' },
        body: '{}',
      })).status).toBe(415)
      expect((await rawReq({
        port, method: 'POST', path: '/api/chat/reset',
        headers: { host: remoteHost, origin: remoteOrigin, cookie },
        body: {},
      })).status).toBe(200)

      for (const p of ['/api/mobile/status', '/api/mobile/toggle', '/api/mobile/pair/start', '/api/mobile/devices/all', '/api/workspaces/pick', '/api/open-external']) {
        const m = p.includes('devices') ? 'DELETE' : (p.endsWith('status') ? 'GET' : 'POST')
        const blocked = await rawReq({
          port, method: m, path: p,
          headers: { host: remoteHost, origin: remoteOrigin, cookie },
          ...(m !== 'GET' ? { body: {} } : {}),
        })
        expect(blocked.status, `${m} ${p}`).toBe(403)
      }

      // 7) Token 扫码配对与 logout + 吊销 + toggle false 回切 127.0.0.1
      const s3 = (await rawReq({ port, method: 'POST', path: '/api/mobile/pair/start', body: {} })).json()
      const pairToken = new URL((s3['activePairing'] as { pairUrl: string }).pairUrl).searchParams.get('pair')!
      const claimTok = await rawReq({
        port, method: 'POST', path: '/api/mobile/pair/claim',
        headers: { host: remoteHost, origin: remoteOrigin },
        body: { token: pairToken, deviceName: 'Token Phone' },
      })
      expect(claimTok.status).toBe(200)
      const tokCookie = extractCookie(claimTok.headers)

      const logoutRes = await rawReq({
        port, method: 'POST', path: '/api/mobile/logout',
        headers: { host: remoteHost, origin: remoteOrigin, cookie: tokCookie },
        body: {},
      })
      expect(logoutRes.status).toBe(200)
      expect(String(logoutRes.headers['set-cookie'])).toContain('Max-Age=0')
      expect((await rawReq({ port, method: 'GET', path: '/api/threads', headers: { host: remoteHost, cookie: tokCookie } })).status).toBe(401)

      const devId = storedDevices[0]!.id
      // 打开活跃远端 SSE 与本机桌面 SSE：吊销远端设备必须立即踢断远端 SSE，同时保留本机桌面 SSE
      const watchSseClose = (headers: Record<string, string>) => new Promise<{ closePromise: Promise<boolean>; abort: () => void }>((resOpen, rejOpen) => {
        const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: '/api/events/stream', headers }, res => {
          let closed = false
          const closePromise = new Promise<boolean>(r => {
            res.on('close', () => { closed = true; r(true) })
            res.on('end', () => { closed = true; r(true) })
          })
          res.once('data', () => resOpen({ closePromise, abort: () => req.destroy() }))
          setTimeout(() => { if (!closed) res.emit('data', Buffer.from('')) }, 50)
        })
        req.on('error', rejOpen)
        req.end()
      })
      const remoteLiveSse = await watchSseClose({ host: remoteHost, cookie })
      const desktopLiveSse = await watchSseClose({ host: `127.0.0.1:${port}` })
      let desktopClosed = false
      void desktopLiveSse.closePromise.then(() => { desktopClosed = true })

      const revRes = await rawReq({ port, method: 'DELETE', path: `/api/mobile/devices/${devId}` })
      expect(revRes.status).toBe(200)
      expect((revRes.json()['devices'] as unknown[])).toHaveLength(0)
      await expect(Promise.race([
        remoteLiveSse.closePromise,
        new Promise<boolean>(r => setTimeout(() => r(false), 1500)),
      ])).resolves.toBe(true)
      expect(desktopClosed).toBe(false)
      desktopLiveSse.abort()
      expect((await rawReq({ port, method: 'GET', path: '/api/threads', headers: { host: remoteHost, cookie } })).status).toBe(401)

      // rebind 失败原子性：rebind 抛错时绝不把 enabled 写入 SQLite
      const rebindSpy = vi.spyOn(app.server, 'rebind').mockRejectedValueOnce(new Error('mock bind error'))
      const failToggle = await rawReq({ port, method: 'POST', path: '/api/mobile/toggle', body: { enabled: false } })
      expect(failToggle.status).toBe(500)
      expect(app.mobileAuth.isEnabled()).toBe(true)
      rebindSpy.mockRestore()

      const toggleOff = await rawReq({ port, method: 'POST', path: '/api/mobile/toggle', body: { enabled: false } })
      expect(toggleOff.status).toBe(200)
      expect(toggleOff.json()['bindHost']).toBe('127.0.0.1')
      expect(app.server.bindHost()).toBe('127.0.0.1')
      expect((await rawReq({ port, method: 'GET', path: '/api/threads', headers: { host: remoteHost } })).status).toBe(403)

      // 8) M0 事件脊记录 mobile.toggled 与 mobile.device_revoked 且零明文密钥入脊
      const spineRows = app.host.store.db.prepare('SELECT value FROM event_spine').all() as Array<{ value: string }>
      const spineEvents = spineRows.map(r => JSON.parse(r.value) as { type: string })
      expect(spineEvents.some(e => e.type === 'mobile.toggled')).toBe(true)
      expect(spineEvents.some(e => e.type === 'mobile.device_revoked')).toBe(true)
      expect(spineRows.some(r => r.value.includes(secret))).toBe(false)
    } finally {
      await app.close()
    }
  })

  it('5 分钟配对 TTL 过期自动失效，DELETE /api/mobile/devices/all 批量吊销全部设备', async () => {
    const dir = mkTmp('v4-mobile-ttl-')
    let nowMs = Date.parse('2026-12-16T12:00:00.000Z')
    const app = await createBackendApp({ stateDir: join(dir, 'state'), now: () => new Date(nowMs) })
    const port = await app.start(0)
    const remoteHost = `10.0.0.8:${port}`
    const remoteOrigin = `http://${remoteHost}`
    try {
      const s1 = (await rawReq({ port, method: 'POST', path: '/api/mobile/pair/start', body: {} })).json()
      const pin1 = (s1['activePairing'] as { pin: string }).pin
      nowMs += 5 * 60_000 + 1000
      expect((await rawReq({
        port, method: 'POST', path: '/api/mobile/pair/claim',
        headers: { host: remoteHost, origin: remoteOrigin },
        body: { pin: pin1 },
      })).status).toBe(401)
      expect((await rawReq({ port, method: 'GET', path: '/api/mobile/status' })).json()['activePairing']).toBeNull()

      const cookies: string[] = []
      for (const name of ['Phone A', 'Phone B']) {
        const s = (await rawReq({ port, method: 'POST', path: '/api/mobile/pair/start', body: {} })).json()
        const claim = await rawReq({
          port, method: 'POST', path: '/api/mobile/pair/claim',
          headers: { host: remoteHost, origin: remoteOrigin },
          body: { pin: (s['activePairing'] as { pin: string }).pin, deviceName: name },
        })
        expect(claim.status).toBe(200)
        cookies.push(extractCookie(claim.headers))
      }
      expect(((await rawReq({ port, method: 'GET', path: '/api/mobile/status' })).json()['devices'] as unknown[])).toHaveLength(2)

      const revAll = await rawReq({ port, method: 'DELETE', path: '/api/mobile/devices/all' })
      expect(revAll.status).toBe(200)
      expect((revAll.json()['devices'] as unknown[])).toHaveLength(0)
      for (const c of cookies) {
        expect((await rawReq({ port, method: 'GET', path: '/api/threads', headers: { host: remoteHost, cookie: c } })).status).toBe(401)
      }
    } finally {
      await app.close()
    }
  })

  it('CLI --mobile 参数解析与启动即启用 0.0.0.0 监听', async () => {
    expect(parseCliFlags(['serve', '--port=4330']).mobile).toBe(false)
    expect(parseCliFlags(['serve', '--mobile', '--port=4330']).mobile).toBe(true)
    expect(parseCliFlags(['start', '--mobile']).mobile).toBe(true)

    const dir = mkTmp('v4-mobile-cli-')
    const app = await createBackendApp({ stateDir: join(dir, 'state') })
    try {
      app.mobileAuth.setEnabled(true)
      await app.start(0)
      expect(app.server.bindHost()).toBe('0.0.0.0')
      expect(app.mobileAuth.isEnabled()).toBe(true)
    } finally {
      await app.close()
    }
  })
})
