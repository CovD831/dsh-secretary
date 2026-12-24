import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  findChromiumBinary, runBrowserCheck, validateLocalhostBrowserUrl, type BrowserCheckRunner,
} from '../src/runtime/browser-check.ts'
import { createBrowserCheckRoutes } from '../src/server/browser-check-routes.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

async function startTestHttpServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer(handler)
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const addr = srv.address() as { port: number }
  return { url: `http://127.0.0.1:${addr.port}`, close: () => new Promise<void>((resolve) => srv.close(() => resolve())) }
}

describe('v4 S4 browser_check oracle', () => {
  it('validateLocalhostBrowserUrl 严格拦截非回环与危险 URL，放行本机回环', () => {
    const rejected = [
      'https://example.com', 'file:///etc/passwd', 'javascript:alert(1)',
      'http://169.254.169.254/latest/meta-data/', 'http://localhost.evil.com/path', 'http://user:pass@127.0.0.1:3000/',
    ]
    for (const u of rejected) expect(() => validateLocalhostBrowserUrl(u)).toThrow()
    expect(validateLocalhostBrowserUrl('http://127.0.0.1:3000/app').hostname).toBe('127.0.0.1')
    expect(validateLocalhostBrowserUrl('http://localhost:8080').hostname).toBe('localhost')
    expect(validateLocalhostBrowserUrl('http://[::1]:5173/').hostname).toBe('[::1]')
  })

  it('缺 Chrome 或连不通本机端口时诚实返回 unmeasured', async () => {
    const noChrome = await runBrowserCheck({ url: 'http://127.0.0.1:1/x' }, { chromePath: '/nonexistent/chrome-bin' })
    expect(noChrome.status).toBe('unmeasured')
    expect(noChrome.reason).toContain('Chrome/Chromium')

    if (!findChromiumBinary()) return
    const srv = await startTestHttpServer((_req, res) => { res.end('ok') })
    const closedUrl = srv.url
    await srv.close()
    const connRefused = await runBrowserCheck({ url: closedUrl, timeoutMs: 10_000 })
    expect(connRefused.status).toBe('unmeasured')
    expect(connRefused.reason).toBeTruthy()
  }, 15_000)

  it.skipIf(!findChromiumBinary())('真实无头 Chrome CDP 端到端验收：健康页 pass + 截图落盘，故障页 fail', async () => {
    const stateDir = makeTempDir('dsh-bc-state-')
    const srv = await startTestHttpServer((req, res) => {
      if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return }
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><head><title>Healthy App</title></head><body><main id="app">Hello Oracle</main></body></html>')
        return
      }
      if (req.url === '/bad') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><head><title>Bad</title></head><body><div style="width:4000px">wide</div><img src="/missing.png"><script>console.error("boom")</script></body></html>')
        return
      }
      res.writeHead(404); res.end('not found')
    })

    try {
      const okRes = await runBrowserCheck({
        url: `${srv.url}/ok`, waitMs: 100, captureScreenshot: true,
        assertions: [
          { kind: 'selector_exists', selector: '#app' },
          { kind: 'text_contains', selector: '#app', text: 'Hello Oracle' },
          { kind: 'no_horizontal_overflow' },
          { kind: 'title_contains', text: 'Healthy App' },
        ],
      }, { stateDir })

      expect(okRes.status).toBe('pass')
      expect(okRes.httpStatus).toBe(200)
      expect(okRes.consoleErrors).toEqual([])
      expect(okRes.pageErrors).toEqual([])
      expect(okRes.failedRequests).toEqual([])
      expect(okRes.assertionResults.every((r) => r.passed)).toBe(true)
      expect(okRes.screenshotFile).toMatch(/^bc-[a-z0-9_-]+\.png$/i)
      const png = readFileSync(join(stateDir, 'browser-checks', okRes.screenshotFile!))
      expect(png.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true)

      const badRes = await runBrowserCheck({
        url: `${srv.url}/bad`, waitMs: 150,
        assertions: [{ kind: 'selector_exists', selector: '#nope' }, { kind: 'no_horizontal_overflow' }],
      })
      expect(badRes.status).toBe('fail')
      expect(badRes.consoleErrors.some((e) => e.includes('boom'))).toBe(true)
      expect(badRes.failedRequests.some((r) => r.url.endsWith('/missing.png') && r.status === 404)).toBe(true)
      expect(badRes.assertionResults.every((r) => !r.passed)).toBe(true)
    } finally {
      await srv.close()
    }
  }, 30_000)

  it('createBrowserCheckRoutes 校验 URL、转发 runner 并安全提供 PNG 截图', async () => {
    const stateDir = makeTempDir('dsh-bc-routes-')
    mkdirSync(join(stateDir, 'browser-checks'), { recursive: true })
    writeFileSync(join(stateDir, 'browser-checks', 'bc-abc123.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const mockRunner: BrowserCheckRunner = async (spec) => ({
      status: 'pass', url: spec.url, httpStatus: 200, consoleErrors: [], pageErrors: [],
      failedRequests: [], assertionResults: [], screenshotFile: 'bc-abc123.png', durationMs: 12,
    })
    const route = createBrowserCheckRoutes({ stateDir }, mockRunner)
    const srv = await startTestHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const readJson = async <T = Record<string, unknown>>() => {
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
        return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as T
      }
      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body))
      }
      void route(req, res, url, readJson, sendJson).then((handled) => { if (!handled) { res.writeHead(404); res.end() } })
    })

    try {
      const badPost = await fetch(`${srv.url}/api/browser-check`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com' }),
      })
      expect(badPost.status).toBe(400)

      const okPost = await fetch(`${srv.url}/api/browser-check`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:4173/' }),
      })
      expect(okPost.status).toBe(200)
      const okBody = (await okPost.json()) as { result: { status: string }; screenshotUrl?: string }
      expect(okBody.result.status).toBe('pass')
      expect(okBody.screenshotUrl).toBe('/api/browser-checks/bc-abc123.png')

      const imgRes = await fetch(`${srv.url}/api/browser-checks/bc-abc123.png`)
      expect(imgRes.status).toBe(200)
      expect(imgRes.headers.get('content-type')).toBe('image/png')
      expect(imgRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(Buffer.from(await imgRes.arrayBuffer()).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))

      const travRes = await fetch(`${srv.url}/api/browser-checks/..%2F..%2Fetc%2Fpasswd`)
      expect(travRes.status).toBe(400)
    } finally {
      await srv.close()
    }
  })
})
