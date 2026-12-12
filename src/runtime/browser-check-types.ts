/** 宿主侧只读 localhost 浏览器验收预言机共享契约与严格回环 URL 校验。 */

export type BrowserCheckAssertion =
  | { readonly kind: 'selector_exists'; readonly selector: string }
  | { readonly kind: 'text_contains'; readonly text: string; readonly selector?: string }
  | { readonly kind: 'no_horizontal_overflow' }
  | { readonly kind: 'title_contains'; readonly text: string }

export interface BrowserCheckSpec {
  readonly url: string
  readonly viewport?: { readonly width: number; readonly height: number }
  readonly waitMs?: number
  readonly timeoutMs?: number
  readonly assertions?: readonly BrowserCheckAssertion[]
  readonly captureScreenshot?: boolean
}

export interface BrowserCheckAssertionResult {
  readonly assertion: BrowserCheckAssertion
  readonly passed: boolean
  readonly detail: string
}

export interface BrowserCheckResult {
  readonly status: 'pass' | 'fail' | 'unmeasured'
  readonly url: string
  readonly httpStatus?: number
  readonly consoleErrors: readonly string[]
  readonly pageErrors: readonly string[]
  readonly failedRequests: readonly { readonly url: string; readonly status: number }[]
  readonly assertionResults: readonly BrowserCheckAssertionResult[]
  readonly screenshotFile?: string
  readonly durationMs: number
  readonly reason?: string
}

export type BrowserCheckRunner = (
  spec: BrowserCheckSpec,
  opts?: { readonly stateDir?: string; readonly signal?: AbortSignal },
) => Promise<BrowserCheckResult>

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/** 严格限制 browser_check 仅允许访问本机回环 HTTP(S) 页面，阻断任意外网、内网元数据与 file/data/javascript 协议。 */
export function validateLocalhostBrowserUrl(rawUrl: string): URL {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed || /[\r\n\0]/.test(trimmed)) throw httpErr(400, 'browserCheck.url 不能为空或包含控制字符')
  let parsed: URL
  try { parsed = new URL(trimmed) } catch { throw httpErr(400, `非法 URL：${trimmed}`) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw httpErr(400, `browser_check 仅允许 http/https 协议，拒绝 ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) throw httpErr(400, 'browser_check 禁止在 URL 中携带凭据')
  const host = parsed.hostname.toLowerCase()
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw httpErr(400, `browser_check 仅允许 localhost / 127.0.0.1 / [::1]，拒绝访问外部或非回环主机：${host}`)
  }
  return parsed
}

function normalizeAssertion(raw: unknown, idx: number): BrowserCheckAssertion {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpErr(400, `第 ${idx + 1} 条 browserCheck 断言必须是对象`)
  const o = raw as Record<string, unknown>
  const kind = o['kind']
  if (kind === 'no_horizontal_overflow') return { kind }
  if (kind === 'selector_exists') {
    const selector = typeof o['selector'] === 'string' ? o['selector'].trim() : ''
    if (!selector) throw httpErr(400, `第 ${idx + 1} 条 selector_exists 断言缺少 selector`)
    return { kind, selector }
  }
  if (kind === 'title_contains') {
    const text = typeof o['text'] === 'string' ? o['text'].trim() : ''
    if (!text) throw httpErr(400, `第 ${idx + 1} 条 title_contains 断言缺少 text`)
    return { kind, text }
  }
  if (kind === 'text_contains') {
    const text = typeof o['text'] === 'string' ? o['text'].trim() : ''
    const selector = typeof o['selector'] === 'string' && o['selector'].trim() ? o['selector'].trim() : undefined
    if (!text) throw httpErr(400, `第 ${idx + 1} 条 text_contains 断言缺少 text`)
    return { kind, text, ...(selector ? { selector } : {}) }
  }
  throw httpErr(400, `不支持的 browserCheck 断言类型：${String(kind)}`)
}

export function normalizeBrowserCheckSpec(raw: unknown): BrowserCheckSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpErr(400, 'browserCheck 必须为对象')
  const o = raw as Record<string, unknown>
  const parsed = validateLocalhostBrowserUrl(typeof o['url'] === 'string' ? o['url'] : '')
  let viewport: { width: number; height: number } | undefined
  if (o['viewport'] !== undefined) {
    if (!o['viewport'] || typeof o['viewport'] !== 'object' || Array.isArray(o['viewport'])) throw httpErr(400, 'viewport 必须为 { width, height }')
    const vp = o['viewport'] as Record<string, unknown>
    const width = Number(vp['width']), height = Number(vp['height'])
    if (!Number.isInteger(width) || width < 320 || width > 3840 || !Number.isInteger(height) || height < 240 || height > 2160) {
      throw httpErr(400, 'viewport 尺寸须在 320x240 至 3840x2160 之间')
    }
    viewport = { width, height }
  }
  const waitMs = o['waitMs'] === undefined ? undefined : Number(o['waitMs'])
  if (waitMs !== undefined && (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 10_000)) throw httpErr(400, 'waitMs 须在 0–10000 之间')
  const timeoutMs = o['timeoutMs'] === undefined ? undefined : Number(o['timeoutMs'])
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 60_000)) throw httpErr(400, 'timeoutMs 须在 1000–60000 之间')
  let assertions: BrowserCheckAssertion[] | undefined
  if (o['assertions'] !== undefined) {
    if (!Array.isArray(o['assertions']) || o['assertions'].length > 20) throw httpErr(400, 'assertions 必须为最多 20 条的数组')
    assertions = o['assertions'].map(normalizeAssertion)
  }
  const captureScreenshot = typeof o['captureScreenshot'] === 'boolean' ? o['captureScreenshot'] : undefined
  return {
    url: parsed.href,
    ...(viewport ? { viewport } : {}),
    ...(waitMs !== undefined ? { waitMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(assertions ? { assertions } : {}),
    ...(captureScreenshot !== undefined ? { captureScreenshot } : {}),
  }
}
