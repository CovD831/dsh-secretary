/** L1 只读远程屏幕抓拍与 Agent 浏览器快照状态 HTTP 路由。 */
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtraRouteHandler } from './http-server.ts'

const SAFE_BROWSER_CHECK_RE = /^bc-[a-z0-9_-]+\.png$/i
const DEFAULT_MAX_WIDTH = 1280
const MIN_MAX_WIDTH = 320
const MAX_MAX_WIDTH = 1920
const FRAME_CACHE_TTL_MS = 450
const MAX_BROWSER_CHECKS = 8
const PERMISSION_MSG = '需要 macOS「屏幕录制」权限：请在 系统设置 → 隐私与安全性 → 屏幕录制 中勾选运行本服务的终端/Node 应用后重试。'
const UNSUPPORTED_MSG = '当前主机平台暂不支持原生桌面只读抓拍，可切换查看 Agent 浏览器快照。'

export interface BrowserCheckEntry {
  readonly file: string
  readonly url: string
  readonly updatedAt: string
}

export type ScreenCaptureResult =
  | { readonly ok: true; readonly buffer: Buffer; readonly capturedAt: string }
  | { readonly ok: false; readonly status: 403 | 501 | 500; readonly code: string; readonly message: string }

export interface ScreenRoutesDeps {
  readonly platform?: NodeJS.Platform
  readonly now?: () => number
  readonly captureScreen?: (maxWidth: number) => Promise<ScreenCaptureResult>
}

function clampMaxWidth(raw: string | null): number {
  if (!raw || raw.trim() === '') return DEFAULT_MAX_WIDTH
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_WIDTH
  return Math.min(MAX_MAX_WIDTH, Math.max(MIN_MAX_WIDTH, Math.round(parsed)))
}

function runExecFile(file: string, args: readonly string[], timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout }, err => {
      if (err) reject(err)
      else resolve()
    })
  })
}

async function defaultCaptureScreen(
  maxWidth: number,
  platform: NodeJS.Platform,
  now: () => number,
): Promise<ScreenCaptureResult> {
  if (platform !== 'darwin') {
    return { ok: false, status: 501, code: 'unsupported', message: UNSUPPORTED_MSG }
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-scr-'))
  const tmpFile = join(tmpDir, 'frame.jpg')
  try {
    try {
      await runExecFile('/usr/sbin/screencapture', ['-x', '-t', 'jpg', '-C', tmpFile], 3000)
    } catch {
      return { ok: false, status: 403, code: 'permission_required', message: PERMISSION_MSG }
    }
    try {
      await runExecFile('/usr/bin/sips', ['-Z', String(maxWidth), tmpFile], 2000)
    } catch {
      // sips 缩放非致命失败时保留原图
    }
    try {
      const buffer = await readFile(tmpFile)
      if (buffer.length === 0) {
        return { ok: false, status: 403, code: 'permission_required', message: PERMISSION_MSG }
      }
      return { ok: true, buffer, capturedAt: new Date(now()).toISOString() }
    } catch {
      return { ok: false, status: 403, code: 'permission_required', message: PERMISSION_MSG }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function listBrowserChecks(stateDir: string): Promise<BrowserCheckEntry[]> {
  const dir = join(stateDir, 'browser-checks')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const candidates = names.filter(name => SAFE_BROWSER_CHECK_RE.test(name))
  const entries = await Promise.all(candidates.map(async file => {
    try {
      const info = await stat(join(dir, file))
      if (!info.isFile()) return null
      return { file, mtimeMs: info.mtimeMs }
    } catch {
      return null
    }
  }))
  return entries
    .filter((entry): entry is { file: string; mtimeMs: number } => entry !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_BROWSER_CHECKS)
    .map(entry => ({
      file: entry.file,
      url: `/api/browser-checks/${entry.file}`,
      updatedAt: new Date(entry.mtimeMs).toISOString(),
    }))
}

export function createScreenRoutes(
  host: { readonly stateDir: string },
  deps: ScreenRoutesDeps = {},
): ExtraRouteHandler {
  const platform = deps.platform ?? process.platform
  const now = deps.now ?? (() => Date.now())
  const captureFn = deps.captureScreen ?? (maxWidth => defaultCaptureScreen(maxWidth, platform, now))
  const inFlight = new Map<number, Promise<ScreenCaptureResult>>()
  const cache = new Map<number, { readonly result: Extract<ScreenCaptureResult, { ok: true }>; readonly atMs: number }>()

  const captureWithCoalesce = async (maxWidth: number): Promise<ScreenCaptureResult> => {
    const cached = cache.get(maxWidth)
    if (cached && now() - cached.atMs < FRAME_CACHE_TTL_MS) {
      return cached.result
    }
    const pending = inFlight.get(maxWidth)
    if (pending) return pending
    const promise = captureFn(maxWidth)
      .then(result => {
        if (result.ok) {
          cache.set(maxWidth, { result, atMs: now() })
        }
        return result
      })
      .finally(() => {
        inFlight.delete(maxWidth)
      })
    inFlight.set(maxWidth, promise)
    return promise
  }

  return async (req, res, url, _readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const path = url.pathname

    if (method === 'GET' && path === '/api/screen/status') {
      const browserChecks = await listBrowserChecks(host.stateDir)
      sendJson(200, {
        ok: true,
        platform,
        supported: platform === 'darwin',
        captureTool: platform === 'darwin' ? 'screencapture' : 'none',
        maxFps: 2,
        browserChecks,
      })
      return true
    }

    if (method === 'GET' && path === '/api/screen/frame') {
      const maxWidth = clampMaxWidth(url.searchParams.get('maxWidth'))
      const result = await captureWithCoalesce(maxWidth)
      if (!result.ok) {
        sendJson(result.status, { ok: false, code: result.code, message: result.message })
        return true
      }
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'content-length': String(result.buffer.length),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-screen-captured-at': result.capturedAt,
      })
      res.end(result.buffer)
      return true
    }

    return false
  }
}
