/** 极简 Web 前端同端口静态资源路由：仅放行白名单后缀，严格阻断目录与符号链接穿越，强制 CSP。 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ExtraRouteHandler } from './http-server.ts'

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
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

export function resolveDefaultAppDistDir(): string | undefined {
  const selfDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [resolve(selfDir, '../app/dist'), resolve(selfDir, '../../app/dist'), resolve(process.cwd(), 'app/dist')]
  return candidates.find(dir => existsSync(join(dir, 'index.html')))
}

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

function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=')
    if (k === name) return rest.join('=')
  }
  return undefined
}

export function createWebStaticRoute(options?: { readonly webDir?: string; readonly appDistDir?: string }): ExtraRouteHandler {
  const legacyRoot = resolve(options?.webDir ?? resolveDefaultWebDir())
  const explicitWebDir = Boolean(options?.webDir)

  return async (req, res, url, _readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return false
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return false

    const qLegacy = url.searchParams.get('legacy')
    const cookieLegacy = parseCookie(req.headers.cookie, 'dsh_ui') === 'legacy'
    const refLegacy = typeof req.headers.referer === 'string' && /[?&]legacy=1\b/.test(req.headers.referer)
    const wantLegacy = explicitWebDir
      || process.env.DSH_LEGACY_UI === '1'
      || qLegacy === '1'
      || (qLegacy !== '0' && (cookieLegacy || refLegacy))
    const appRoot = wantLegacy ? undefined : (options?.appDistDir ?? resolveDefaultAppDistDir())
    const configuredRoot = appRoot ?? legacyRoot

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

    let effectiveRoot = configuredRoot
    if (appRoot && !existsSync(resolve(appRoot, rel)) && rel.startsWith('assets/') && existsSync(resolve(legacyRoot, rel))) {
      effectiveRoot = legacyRoot
    }
    if (!existsSync(effectiveRoot)) {
      sendJson(404, { error: '未找到前端静态资源目录' })
      return true
    }

    const rootReal = realpathSync(effectiveRoot)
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
    const headers: Record<string, string> = {
      'content-type': mime,
      'content-length': String(data.length),
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': CSP_HEADER,
    }
    if (qLegacy === '1') headers['set-cookie'] = 'dsh_ui=legacy; Path=/; SameSite=Lax'
    else if (qLegacy === '0') headers['set-cookie'] = 'dsh_ui=; Path=/; Max-Age=0; SameSite=Lax'
    res.writeHead(200, headers)
    res.end(method === 'HEAD' ? undefined : data)
    return true
  }
}
