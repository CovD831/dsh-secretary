/** 宿主侧只读 localhost 空白 Profile 无头 Chrome CDP 验收预言机（零新增依赖，严格三态诚实）。 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureEvidenceScreenshot } from './browser-check-annotate.ts'
import {
  normalizeBrowserCheckSpec, validateLocalhostBrowserUrl,
  type BrowserCheckAnnotatedBox, type BrowserCheckAnnotationSpec, type BrowserCheckAssertion,
  type BrowserCheckAssertionResult, type BrowserCheckEvidenceMeta, type BrowserCheckHighlightSpec,
  type BrowserCheckResult, type BrowserCheckRunner, type BrowserCheckSpec,
} from './browser-check-types.ts'
import { IS_POSIX, killProcessGroup } from './process-control.ts'

export type {
  BrowserCheckAnnotatedBox, BrowserCheckAnnotationSpec, BrowserCheckAssertion,
  BrowserCheckAssertionResult, BrowserCheckEvidenceMeta, BrowserCheckHighlightSpec,
  BrowserCheckResult, BrowserCheckRunner, BrowserCheckSpec,
}
export { normalizeBrowserCheckSpec, validateLocalhostBrowserUrl }

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
] as const
const MAX_ITEMS = 20

export function isBenignFavicon404(reqUrl: string | undefined, status: number, resourceType: string | undefined, pageUrl: string): boolean {
  if (resourceType === 'Document' || status !== 404 || !reqUrl) return false
  try {
    const reqPath = new URL(reqUrl, pageUrl).pathname
    const pagePath = new URL(pageUrl).pathname
    return reqPath === '/favicon.ico' && pagePath !== '/favicon.ico'
  } catch {
    return /\/favicon\.ico(?:$|[?#])/i.test(reqUrl)
  }
}

export function findChromiumBinary(overridePath?: string): string | undefined {
  if (overridePath !== undefined) return overridePath && existsSync(overridePath) ? overridePath : undefined
  const envPath = process.env['DSH_CHROME_PATH']?.trim()
  if (envPath && existsSync(envPath)) return envPath
  return CHROME_CANDIDATES.find((p) => existsSync(p))
}

interface CdpClient {
  send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  waitForEvent: (method: string) => Promise<Record<string, unknown>>
  onEvent: (handler: (method: string, params: Record<string, unknown>) => void) => void
  close: () => void
}

function connectCdp(wsUrl: string, signal: AbortSignal): Promise<CdpClient> {
  return new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(wsUrl)
    let nextId = 1, settled = false
    const pending = new Map<number, { res: (v: Record<string, unknown>) => void; rej: (e: Error) => void }>()
    const waiters = new Map<string, Array<{ res: (v: Record<string, unknown>) => void; rej: (e: Error) => void }>>()
    const handlers: Array<(method: string, params: Record<string, unknown>) => void> = []
    const failAll = (err: Error) => {
      for (const p of pending.values()) p.rej(err)
      pending.clear()
      for (const list of waiters.values()) for (const w of list) w.rej(err)
      waiters.clear()
    }
    const abortWith = (msg: string) => {
      const err = new Error(msg)
      if (!settled) { settled = true; reject(err) }
      failAll(err)
      try { ws.close() } catch { /* ignore */ }
    }
    const onAbort = () => abortWith('CDP 连接已中止或超时')
    signal.addEventListener('abort', onAbort, { once: true })
    ws.addEventListener('open', () => {
      if (settled) return
      settled = true
      resolve({
        send: (method, params) => new Promise((res, rej) => {
          if (signal.aborted || ws.readyState !== 1) { rej(new Error('CDP WebSocket 未连接')); return }
          const id = nextId++; pending.set(id, { res, rej })
          ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }))
        }),
        waitForEvent: (method) => new Promise((res, rej) => {
          if (signal.aborted || ws.readyState !== 1) { rej(new Error('CDP WebSocket 未连接')); return }
          const list = waiters.get(method) ?? []; list.push({ res, rej }); waiters.set(method, list)
        }),
        onEvent: (h) => { handlers.push(h) },
        close: () => { signal.removeEventListener('abort', onAbort); failAll(new Error('CDP 连接已关闭')); try { ws.close() } catch { /* ignore */ } },
      })
    })
    ws.addEventListener('message', (ev) => {
      let msg: Record<string, unknown>
      try { msg = JSON.parse(String(ev.data)) as Record<string, unknown> } catch { return }
      if (typeof msg['id'] === 'number') {
        const p = pending.get(msg['id'])
        if (!p) return
        pending.delete(msg['id'])
        const errObj = msg['error'] as { message?: string } | undefined
        if (errObj) p.rej(new Error(errObj.message ?? 'CDP 调用失败'))
        else p.res((msg['result'] as Record<string, unknown>) ?? {})
        return
      }
      const method = typeof msg['method'] === 'string' ? msg['method'] : ''
      if (!method) return
      const params = (msg['params'] as Record<string, unknown>) ?? {}
      for (const h of handlers) h(method, params)
      const list = waiters.get(method)
      if (list?.length) { waiters.delete(method); for (const w of list) w.res(params) }
    })
    ws.addEventListener('error', () => abortWith('CDP WebSocket 通信异常'))
    ws.addEventListener('close', () => { signal.removeEventListener('abort', onAbort); abortWith('CDP WebSocket 已断开') })
  })
}

async function resolvePageWsUrl(child: ChildProcess, signal: AbortSignal): Promise<string> {
  const port = await new Promise<string>((resolve, reject) => {
    let buf = '', done = false
    const finish = (err?: Error, p?: string) => {
      if (done) return; done = true
      signal.removeEventListener('abort', onAbort); child.stderr?.off('data', onData)
      child.off('exit', onExit); child.off('error', onErr)
      if (err) reject(err); else resolve(p!)
    }
    const onAbort = () => finish(new Error('等待 Chrome DevTools 端口超时或取消'))
    const onErr = (e: Error) => finish(new Error(`启动 Chrome 失败：${e.message}`))
    const onExit = (code: number | null) => finish(new Error(`Chrome 提前退出（code=${String(code)}）`))
    const onData = (chunk: Buffer | string) => {
      buf += String(chunk)
      const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/\S+/.exec(buf)
      if (m?.[1]) finish(undefined, m[1])
    }
    if (signal.aborted) { onAbort(); return }
    signal.addEventListener('abort', onAbort, { once: true })
    child.stderr?.on('data', onData); child.once('exit', onExit); child.once('error', onErr)
  })
  const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal })
  if (listRes.ok) {
    const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets.find((t) => t.webSocketDebuggerUrl)
    if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
  }
  const newRes = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT', signal })
  if (newRes.ok) {
    const created = (await newRes.json()) as { webSocketDebuggerUrl?: string }
    if (created.webSocketDebuggerUrl) return created.webSocketDebuggerUrl
  }
  throw new Error('未能获取 Chrome Page DevTools WebSocket 地址')
}

function buildAssertionsExpression(assertions: readonly BrowserCheckAssertion[]): string {
  return `((list) => list.map((a) => { try {
    if (a.kind === 'no_horizontal_overflow') { const sw = document.documentElement ? document.documentElement.scrollWidth : 0, iw = window.innerWidth || 0; return { assertion: a, passed: sw <= iw + 1, detail: 'scrollWidth=' + sw + ', innerWidth=' + iw }; }
    if (a.kind === 'selector_exists') { const ok = document.querySelector(a.selector) !== null; return { assertion: a, passed: ok, detail: ok ? '找到 ' + a.selector : '未找到 ' + a.selector }; }
    if (a.kind === 'title_contains') { const t = document.title || '', ok = t.includes(a.text); return { assertion: a, passed: ok, detail: ok ? '标题匹配' : '标题 "' + t + '" 不包含 "' + a.text + '"' }; }
    if (a.kind === 'text_contains') {
      const root = a.selector ? document.querySelector(a.selector) : document.body;
      if (!root) return { assertion: a, passed: false, detail: '未找到容器 ' + (a.selector || 'body') };
      const ok = (root.innerText || root.textContent || '').includes(a.text);
      return { assertion: a, passed: ok, detail: ok ? '文本匹配' : '未包含文本 "' + a.text + '"' };
    }
    return { assertion: a, passed: false, detail: '未知断言类型' };
  } catch (e) { return { assertion: a, passed: false, detail: String(e && e.message ? e.message : e) }; } }))(${JSON.stringify(assertions)})`
}

function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('等待已中止')); return }
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(t); reject(new Error('等待已中止或超时')) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function runBrowserCheck(
  rawSpec: BrowserCheckSpec,
  opts?: { readonly stateDir?: string; readonly chromePath?: string; readonly signal?: AbortSignal; readonly now?: () => Date },
): Promise<BrowserCheckResult> {
  const spec = normalizeBrowserCheckSpec(rawSpec)
  const getNow = () => (opts?.now ? opts.now().getTime() : Date.now())
  const startMs = getNow()
  const elapsed = () => Math.max(0, getNow() - startMs)
  const unmeasured = (reason: string, extra?: Partial<BrowserCheckResult>): BrowserCheckResult => ({
    status: 'unmeasured', url: spec.url, consoleErrors: [], pageErrors: [], failedRequests: [],
    assertionResults: [], durationMs: elapsed(), reason, ...extra,
  })
  const chromeBin = findChromiumBinary(opts?.chromePath)
  if (!chromeBin) return unmeasured('未检出本机 Chrome/Chromium 无头浏览器（可设置 DSH_CHROME_PATH）')
  if (opts?.signal?.aborted) return unmeasured('browser_check 已被中止')

  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-browser-check-'))
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('browser_check 超时')), spec.timeoutMs ?? 15_000)
  timer.unref?.()
  const onExtAbort = () => ac.abort(opts?.signal?.reason)
  opts?.signal?.addEventListener('abort', onExtAbort, { once: true })

  let child: ChildProcess | undefined
  let cdp: CdpClient | undefined
  const consoleErrors: string[] = [], pageErrors: string[] = []
  const failedRequests: Array<{ readonly url: string; readonly status: number }> = []
  let httpStatus: number | undefined, collecting = true

  try {
    child = spawn(chromeBin, [
      '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-extensions',
      '--disable-sync', '--disable-background-networking', '--disable-default-apps', '--mute-audio',
      '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], detached: IS_POSIX })
    cdp = await connectCdp(await resolvePageWsUrl(child, ac.signal), ac.signal)
    cdp.onEvent((method, params) => {
      if (!collecting) return
      if (method === 'Runtime.consoleAPICalled' && params['type'] === 'error' && consoleErrors.length < MAX_ITEMS) {
        const args = Array.isArray(params['args']) ? params['args'] as Array<{ value?: unknown; description?: string; type?: string }> : []
        consoleErrors.push(args.map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? a.type ?? ''))).join(' ').trim() || 'console.error')
      } else if (method === 'Log.entryAdded') {
        const entry = params['entry'] as { level?: string; text?: string; source?: string; url?: string } | undefined
        if (entry?.level === 'error' && entry.text) {
          const favicon404 = entry.source === 'network' && /\b404\b/.test(entry.text) && isBenignFavicon404(entry.url, 404, undefined, spec.url)
          if (!favicon404 && !consoleErrors.includes(entry.text) && consoleErrors.length < MAX_ITEMS) consoleErrors.push(entry.text)
        }
      } else if (method === 'Runtime.exceptionThrown' && pageErrors.length < MAX_ITEMS) {
        const det = params['exceptionDetails'] as { text?: string; exception?: { description?: string } } | undefined
        pageErrors.push(det?.exception?.description ?? det?.text ?? 'Uncaught exception')
      } else if (method === 'Network.responseReceived') {
        const resp = params['response'] as { url?: string; status?: number } | undefined
        const status = typeof resp?.status === 'number' ? resp.status : 0
        const rtype = typeof params['type'] === 'string' ? params['type'] : undefined
        if (rtype === 'Document' && httpStatus === undefined && status > 0) httpStatus = status
        if (status >= 400 && !isBenignFavicon404(resp?.url, status, rtype, spec.url) && failedRequests.length < MAX_ITEMS) {
          failedRequests.push({ url: resp?.url ?? '', status })
        }
      }
    })
    const vpWidth = spec.viewport?.width ?? 1280, vpHeight = spec.viewport?.height ?? 800
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: vpWidth, height: vpHeight, deviceScaleFactor: 1, mobile: false })
    for (const m of ['Runtime.enable', 'Log.enable', 'Network.enable', 'Page.enable']) await cdp.send(m)

    const loadPromise = cdp.waitForEvent('Page.loadEventFired')
    loadPromise.catch(() => { /* handled on early nav error */ })
    const nav = await cdp.send('Page.navigate', { url: spec.url })
    if (typeof nav['errorText'] === 'string' && nav['errorText']) {
      return unmeasured(`页面导航失败：${nav['errorText']}`, { consoleErrors, pageErrors, failedRequests })
    }
    await loadPromise
    await delayWithSignal(spec.waitMs ?? 400, ac.signal)
    const hrefRes = await cdp.send('Runtime.evaluate', { expression: 'window.location.href', returnByValue: true })
    const finalHref = typeof (hrefRes['result'] as { value?: unknown } | undefined)?.value === 'string'
      ? String((hrefRes['result'] as { value?: unknown }).value) : spec.url
    try { validateLocalhostBrowserUrl(finalHref) } catch {
      return unmeasured(`页面跳转至非回环地址，已中止检查：${finalHref}`, { ...(httpStatus !== undefined ? { httpStatus } : {}), consoleErrors, pageErrors, failedRequests })
    }

    let assertionResults: BrowserCheckAssertionResult[] = []
    if (spec.assertions?.length) {
      const evalRes = await cdp.send('Runtime.evaluate', { expression: buildAssertionsExpression(spec.assertions), returnByValue: true })
      const val = (evalRes['result'] as { value?: unknown } | undefined)?.value
      if (!Array.isArray(val)) throw new Error('断言求值返回非数组结果')
      assertionResults = val as BrowserCheckAssertionResult[]
    }

    const failed = (httpStatus !== undefined && httpStatus >= 400) || consoleErrors.length > 0 ||
      pageErrors.length > 0 || failedRequests.length > 0 || assertionResults.some((r) => !r.passed)
    const shotInfo = spec.captureScreenshot && opts?.stateDir
      ? await captureEvidenceScreenshot({
          cdp, stateDir: opts.stateDir, annotate: spec.annotate, assertions: assertionResults,
          vpWidth, vpHeight, failed, ...(httpStatus !== undefined ? { httpStatus } : {}),
          consoleCount: consoleErrors.length, pageCount: pageErrors.length, netCount: failedRequests.length,
          stopCollecting: () => { collecting = false }, signal: ac.signal, nowIso: new Date(getNow()).toISOString(),
        })
      : {}

    return {
      status: failed ? 'fail' : 'pass', url: spec.url, ...(httpStatus !== undefined ? { httpStatus } : {}),
      consoleErrors, pageErrors, failedRequests, assertionResults, ...shotInfo, durationMs: elapsed(),
    }
  } catch (err) {
    return unmeasured(err instanceof Error ? err.message : String(err), {
      ...(httpStatus !== undefined ? { httpStatus } : {}), consoleErrors, pageErrors, failedRequests,
    })
  } finally {
    clearTimeout(timer)
    opts?.signal?.removeEventListener('abort', onExtAbort)
    try { cdp?.close() } catch { /* ignore */ }
    killProcessGroup(child?.pid, 500)
    const proc = child
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, 800)
        proc.once('exit', () => { clearTimeout(t); resolve() })
      })
    }
    try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}
