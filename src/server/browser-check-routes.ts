/** 宿主侧只读 localhost 浏览器验收预言机 HTTP 路由与截图静态服务。 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeBrowserCheckSpec, runBrowserCheck, type BrowserCheckRunner } from '../runtime/browser-check.ts'
import type { ExtraRouteHandler } from './http-server.ts'

const SAFE_SCREENSHOT_RE = /^(?:bc|ops)-[a-z0-9_-]+\.png$/i
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

function sendCaught(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof SyntaxError) {
    sendJson(400, { error: `JSON 请求体格式非法：${err.message}` })
    return
  }
  const rec = err && typeof err === 'object' ? (err as { statusCode?: unknown }) : undefined
  const status = typeof rec?.statusCode === 'number' && rec.statusCode >= 400 && rec.statusCode < 600 ? rec.statusCode : 500
  sendJson(status, { error: err instanceof Error ? err.message : String(err) })
}

export function createBrowserCheckRoutes(
  host: { readonly stateDir: string },
  runner: BrowserCheckRunner = runBrowserCheck,
): ExtraRouteHandler {
  return async (req, res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    try {
      if (method === 'POST' && path === '/api/browser-check') {
        const body = await readJson<unknown>()
        const spec = normalizeBrowserCheckSpec(body)
        const result = await runner(spec, { stateDir: host.stateDir })
        sendJson(200, {
          result,
          ...(result.screenshotFile ? { screenshotUrl: `/api/browser-checks/${result.screenshotFile}` } : {}),
        })
        return true
      }

      const shotMatch = /^\/api\/browser-checks\/(.+)$/.exec(path)
      if (method === 'GET' && shotMatch) {
        let file: string
        try { file = decodeURIComponent(shotMatch[1]!) } catch { throw httpErr(400, '截图文件名编码非法') }
        if (!SAFE_SCREENSHOT_RE.test(file)) throw httpErr(400, '非法的截图文件名')
        let buf: Buffer
        try {
          buf = await readFile(join(host.stateDir, 'browser-checks', file))
        } catch {
          throw httpErr(404, `截图不存在：${file}`)
        }
        res.writeHead(200, {
          'content-type': 'image/png',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(buf)
        return true
      }
    } catch (err) {
      sendCaught(sendJson, err)
      return true
    }

    return false
  }
}
