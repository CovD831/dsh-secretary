/** L1 只读远程屏幕与浏览器快照 HTTP 路由单测与 MobileAuth 门禁验证。 */
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBackendApp } from '../src/server/app.ts'
import { writeJson } from '../src/server/http-helpers.ts'
import { createScreenRoutes, type ScreenRoutesDeps } from '../src/server/screen-routes.ts'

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
  readonly body: Buffer
  readonly json: () => Record<string, unknown>
}

function rawReq(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<RawResp> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const reqHeaders = { ...headers, ...(payload ? { 'content-type': 'application/json' } : {}) }
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: reqHeaders }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolveReq({
          status: res.statusCode ?? 0,
          headers: res.headers as Record<string, string | string[] | undefined>,
          body: buf,
          json: () => JSON.parse(buf.toString('utf8')) as Record<string, unknown>,
        })
      })
    })
    req.on('error', rejectReq)
    if (payload) req.write(payload)
    req.end()
  })
}

async function startRouteServer(stateDir: string, deps: ScreenRoutesDeps = {}): Promise<{ port: number; close: () => Promise<void> }> {
  const handler = createScreenRoutes({ stateDir }, deps)
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    void handler(req, res, url, async () => ({} as never), (status, body) => writeJson(res, status, body)).then(handled => {
      if (!handled && !res.headersSent) writeJson(res, 404, { error: 'not found' })
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { port, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

describe('L1 只读远程屏幕与浏览器快照路由', () => {
  it('GET /api/screen/status 返回按 mtime 降序的最多 8 条 bc-*.png、过滤非法文件名且绝不触发抓拍', async () => {
    const stateDir = mkTmp('v6-scr-status-')
    const checksDir = join(stateDir, 'browser-checks')
    mkdirSync(checksDir, { recursive: true })
    mkdirSync(join(checksDir, 'bc-dir.png'))
    writeFileSync(join(checksDir, 'evil.png'), 'x')
    writeFileSync(join(checksDir, 'bc-bad.jpg'), 'x')

    const baseMs = 1_700_000_000_000
    for (let i = 1; i <= 10; i++) {
      const f = join(checksDir, `bc-shot_${i}.png`)
      writeFileSync(f, `png-${i}`)
      const t = new Date(baseMs + i * 1000)
      utimesSync(f, t, t)
    }

    const captureScreen = vi.fn()
    const srv = await startRouteServer(stateDir, { platform: 'darwin', captureScreen })
    try {
      const res = await rawReq(srv.port, 'GET', '/api/screen/status')
      expect(res.status).toBe(200)
      const data = res.json()
      expect(data).toMatchObject({ ok: true, platform: 'darwin', supported: true, captureTool: 'screencapture', maxFps: 2 })
      const checks = data['browserChecks'] as Array<{ file: string; url: string; updatedAt: string }>
      expect(checks).toHaveLength(8)
      expect(checks[0]?.file).toBe('bc-shot_10.png')
      expect(checks[0]?.url).toBe('/api/browser-checks/bc-shot_10.png')
      expect(checks[7]?.file).toBe('bc-shot_3.png')
      expect(captureScreen).not.toHaveBeenCalled()
    } finally {
      await srv.close()
    }
  })

  it('GET /api/screen/frame 合并并发与 450ms 内高频请求、限制 maxWidth 范围并返回 JPEG 头', async () => {
    const stateDir = mkTmp('v6-scr-frame-')
    let clock = 10_000
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const captureScreen = vi.fn(async (maxWidth: number) => {
      await new Promise(r => setTimeout(r, 25))
      return { ok: true as const, buffer: Buffer.concat([jpeg, Buffer.from(String(maxWidth))]), capturedAt: new Date(clock).toISOString() }
    })

    const srv = await startRouteServer(stateDir, { platform: 'darwin', now: () => clock, captureScreen })
    try {
      const [r1, r2, r3] = await Promise.all([
        rawReq(srv.port, 'GET', '/api/screen/frame?maxWidth=9999'),
        rawReq(srv.port, 'GET', '/api/screen/frame?maxWidth=1920'),
        rawReq(srv.port, 'GET', '/api/screen/frame?maxWidth=100'),
      ])
      expect(r1.status).toBe(200)
      expect(r1.headers['content-type']).toBe('image/jpeg')
      expect(r1.headers['cache-control']).toBe('no-store')
      expect(r1.headers['x-content-type-options']).toBe('nosniff')
      expect(r1.headers['x-screen-captured-at']).toBeTruthy()
      expect(r1.body.equals(r2.body)).toBe(true)
      expect(r3.body.toString('utf8')).toContain('320')
      expect(captureScreen).toHaveBeenCalledTimes(2)
      expect(captureScreen).toHaveBeenNthCalledWith(1, 1920)
      expect(captureScreen).toHaveBeenNthCalledWith(2, 320)

      clock += 200
      const cached = await rawReq(srv.port, 'GET', '/api/screen/frame?maxWidth=1920')
      expect(cached.status).toBe(200)
      expect(captureScreen).toHaveBeenCalledTimes(2)

      clock += 300
      const refreshed = await rawReq(srv.port, 'GET', '/api/screen/frame?maxWidth=1920')
      expect(refreshed.status).toBe(200)
      expect(captureScreen).toHaveBeenCalledTimes(3)
    } finally {
      await srv.close()
    }
  })

  it('无屏幕录制权限返回 403 permission_required，非 darwin 平台返回 501 unsupported', async () => {
    const stateDir = mkTmp('v6-scr-honesty-')
    const deniedSrv = await startRouteServer(stateDir, {
      platform: 'darwin',
      captureScreen: async () => ({
        ok: false, status: 403, code: 'permission_required',
        message: '需要 macOS「屏幕录制」权限：请在 系统设置 → 隐私与安全性 → 屏幕录制 中勾选运行本服务的终端/Node 应用后重试。',
      }),
    })
    const linuxSrv = await startRouteServer(stateDir, { platform: 'linux' })
    try {
      const denied = await rawReq(deniedSrv.port, 'GET', '/api/screen/frame')
      expect(denied.status).toBe(403)
      expect(denied.json()).toMatchObject({ ok: false, code: 'permission_required' })

      const st = await rawReq(linuxSrv.port, 'GET', '/api/screen/status')
      expect(st.status).toBe(200)
      expect(st.json()).toMatchObject({ ok: true, platform: 'linux', supported: false, captureTool: 'none' })

      const frame = await rawReq(linuxSrv.port, 'GET', '/api/screen/frame')
      expect(frame.status).toBe(501)
      expect(frame.json()).toMatchObject({ ok: false, code: 'unsupported' })
    } finally {
      await deniedSrv.close()
      await linuxSrv.close()
    }
  })

  it('启用 mobileAuth 后未配对远端请求 /api/screen/status 与 /api/screen/frame 继承 401 门禁', async () => {
    const stateDir = mkTmp('v6-scr-auth-')
    const app = await createBackendApp({ stateDir })
    const port = await app.start(0)
    const remoteHost = `192.168.1.50:${port}`
    try {
      const loopStatus = await rawReq(port, 'GET', '/api/screen/status')
      expect(loopStatus.status).toBe(200)

      const pairStart = await rawReq(port, 'POST', '/api/mobile/pair/start', {}, {})
      expect(pairStart.status).toBe(200)

      const unauthStatus = await rawReq(port, 'GET', '/api/screen/status', { host: remoteHost })
      expect(unauthStatus.status).toBe(401)
      expect(unauthStatus.json()['mobileLocked']).toBe(true)

      const unauthFrame = await rawReq(port, 'GET', '/api/screen/frame', { host: remoteHost })
      expect(unauthFrame.status).toBe(401)
      expect(unauthFrame.json()['mobileLocked']).toBe(true)
    } finally {
      await app.close()
    }
  })
})
