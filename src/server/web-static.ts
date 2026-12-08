/** 极简 Web 前端同端口静态资源路由：仅放行白名单后缀，严格阻断目录与符号链接穿越，强制 CSP。 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ExtraRouteHandler } from './http-server.ts'

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join('; ')

export function resolveDefaultWebDir(): string {
  const selfDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [resolve(selfDir, '../web'), resolve(selfDir, '../../web'), resolve(process.cwd(), 'web')]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir
  }
  return candidates.find(d => existsSync(d)) ?? candidates[0]!
}

function hasUnsafeSegment(rawPath: string): boolean {
  if (rawPath.includes('\0') || rawPath.includes('\\')) return true
  return rawPath.split('/').some(seg => seg === '..' || seg.startsWith('.'))
}

export function createWebStaticRoute(options?: { readonly webDir?: string }): ExtraRouteHandler {
  const configuredRoot = resolve(options?.webDir ?? resolveDefaultWebDir())

  return async (req, res, url, _readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return false
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return false

    const rawPath = (req.url ?? '/').split('?')[0] ?? '/'
    let decoded: string
    try {
      decoded = decodeURIComponent(rawPath)
    } catch {
      sendJson(400, { error: '非法 URL 编码' })
      return true
    }

    if (hasUnsafeSegment(rawPath) || hasUnsafeSegment(decoded)) {
      sendJson(403, { error: '禁止访问越界或隐藏路径' })
      return true
    }

    const rel = (decoded === '/' ? '/index.html' : decoded).replace(/^\/+/, '')
    const ext = extname(rel).toLowerCase()
    const mime = MIME_TYPES[ext]
    if (!mime) {
      sendJson(404, { error: `静态资源不支持该路径: ${decoded}` })
      return true
    }

    if (!existsSync(configuredRoot)) {
      sendJson(404, { error: '未找到前端静态资源目录' })
      return true
    }

    const rootReal = realpathSync(configuredRoot)
    const candidate = resolve(rootReal, rel)
    if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) {
      sendJson(403, { error: '禁止路径穿越' })
      return true
    }

    if (!existsSync(candidate)) {
      sendJson(404, { error: `静态文件不存在: ${decoded}` })
      return true
    }

    let realFile: string
    try {
      realFile = realpathSync(candidate)
    } catch {
      sendJson(404, { error: `静态文件不可读: ${decoded}` })
      return true
    }

    if (!realFile.startsWith(rootReal + sep) || !statSync(realFile).isFile()) {
      sendJson(403, { error: '禁止符号链接越界访问' })
      return true
    }

    const data = readFileSync(realFile)
    res.writeHead(200, {
      'content-type': mime,
      'content-length': String(data.length),
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': CSP_HEADER,
    })
    res.end(method === 'HEAD' ? undefined : data)
    return true
  }
}
