import { execFileSync } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildAnnotationTargets } from '../src/runtime/browser-check-annotate.ts'
import { findChromiumBinary, normalizeBrowserCheckSpec, runBrowserCheck } from '../src/runtime/browser-check.ts'
import { createBrowserCheckRoutes } from '../src/server/browser-check-routes.ts'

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

async function startHttp(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const srv = createServer(handler)
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(r => srv.close(() => r())) }
}

function readPngIhdr(buf: Buffer): { width: number; height: number; bitDepth: number; colorType: number } {
  expect(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true)
  expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR')
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf.readUInt8(24),
    colorType: buf.readUInt8(25),
  }
}

describe('v8.13 [MECH-044] browser-check 可视化红框验收图', () => {
  it('normalizeBrowserCheckSpec 校验 annotate 非法 sha/超限 highlights，buildAnnotationTargets 去重合并', () => {
    expect(() => normalizeBrowserCheckSpec({
      url: 'http://127.0.0.1:5173',
      annotate: { sha: 'bad sha with spaces!' },
    })).toThrow()

    expect(() => normalizeBrowserCheckSpec({
      url: 'http://127.0.0.1:5173',
      annotate: { highlights: Array.from({ length: 9 }, (_, i) => ({ selector: `#n${i}` })) },
    })).toThrow()

    const norm = normalizeBrowserCheckSpec({
      url: 'http://127.0.0.1:5173',
      annotate: { env: 'release', sha: 'a1b2c3d', title: '订单导出验收', highlights: [{ selector: '#app', label: '主容器' }] },
    })
    expect(norm.annotate).toMatchObject({ enabled: true, env: 'release', sha: 'a1b2c3d', title: '订单导出验收' })

    const targets = buildAnnotationTargets(
      [
        { assertion: { kind: 'selector_exists', selector: '#app' }, passed: false, detail: 'missing' },
        { assertion: { kind: 'no_horizontal_overflow' }, passed: true, detail: 'ok' },
      ],
      [{ selector: '#app', label: '主容器' }, { selector: '.btn', label: '提交' }],
    )
    expect(targets).toEqual([
      { selector: '#app', label: '主容器', passed: false },
      { selector: '.btn', label: '提交', passed: true },
    ])
  })

  it('POST /api/browser-check 传 workspaceId 自动提取 Git 短 SHA 并透传 spec', async () => {
    const dir = makeTemp('bc-route-sha-')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' })
    writeFileSync(join(repo, 'README.md'), '# demo\n')
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
    const expectedSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

    let seenSha: string | undefined
    const route = createBrowserCheckRoutes(
      { stateDir: dir, getSettings: () => ({ workspaces: [{ id: 'ws1', repository: repo }] }) },
      async (spec) => {
        seenSha = typeof spec.annotate === 'object' ? spec.annotate.sha : undefined
        return { status: 'pass', url: spec.url, consoleErrors: [], pageErrors: [], failedRequests: [], assertionResults: [], durationMs: 5 }
      },
    )
    const srv = await startHttp((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const readJson = async <T = Record<string, unknown>>() => {
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
        return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as T
      }
      const sendJson = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      void route(req, res, url, readJson, sendJson).then(h => { if (!h) { res.writeHead(404); res.end() } })
    })
    try {
      const res = await fetch(`${srv.url}/api/browser-check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'http://127.0.0.1:4173/', workspaceId: 'ws1', captureScreenshot: true, annotate: true }),
      })
      expect(res.status).toBe(200)
      expect(seenSha).toBe(expectedSha)
    } finally {
      await srv.close()
    }
  })

  it.skipIf(!findChromiumBinary())('真实无头 Chrome CDP 生成真彩 RGB/RGBA 红框拼接验收图且不污染原页指标', async () => {
    const stateDir = makeTemp('bc-annotate-cdp-')
    const srv = await startHttp((req, res) => {
      if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return }
      if (req.url === '/app.css') {
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
        res.end('body{margin:0;padding:24px} main{width:320px;height:120px;background:#eee} button{margin-top:12px}')
        return
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'self'",
      })
      res.end('<!doctype html><html><head><title>App</title><link rel="stylesheet" href="/app.css"></head><body><main id="app">主内容</main><button id="go">提交</button></body></html>')
    })

    try {
      const res = await runBrowserCheck({
        url: srv.url,
        viewport: { width: 800, height: 600 },
        waitMs: 80,
        captureScreenshot: true,
        assertions: [
          { kind: 'selector_exists', selector: '#app' },
          { kind: 'no_horizontal_overflow' },
        ],
        annotate: {
          enabled: true,
          env: 'release',
          sha: 'a1b2c3d',
          title: '登录验真',
          highlights: [
            { selector: '#app', label: '主容器' },
            { selector: '#go', label: '提交按钮' },
          ],
        },
      }, { stateDir })

      expect(res.status).toBe('pass')
      expect(res.httpStatus).toBe(200)
      expect(res.consoleErrors).toEqual([])
      expect(res.pageErrors).toEqual([])
      expect(res.failedRequests).toEqual([])
      expect(res.annotated).toBe(true)
      expect(res.evidenceMeta?.env).toBe('release')
      expect(res.evidenceMeta?.sha).toBe('a1b2c3d')
      expect(res.annotatedBoxes?.map(b => b.selector)).toEqual(['#app', '#go'])
      expect(res.annotatedBoxes?.[0]?.rect.width).toBeGreaterThan(0)
      expect(res.annotatedBoxes?.[0]?.rect.height).toBeGreaterThan(0)

      const pngBuf = readFileSync(join(stateDir, 'browser-checks', res.screenshotFile!))
      const ihdr = readPngIhdr(pngBuf)
      expect(ihdr.width).toBe(800)
      expect(ihdr.height).toBeGreaterThan(600)
      expect([2, 6]).toContain(ihdr.colorType)
    } finally {
      await srv.close()
    }
  }, 30_000)
})
