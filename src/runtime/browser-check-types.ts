/** 宿主侧只读 localhost 浏览器验收预言机共享契约与严格回环 URL 校验。 */

export type BrowserCheckAssertion =
  | { readonly kind: 'selector_exists'; readonly selector: string }
  | { readonly kind: 'text_contains'; readonly text: string; readonly selector?: string }
  | { readonly kind: 'no_horizontal_overflow' }
  | { readonly kind: 'title_contains'; readonly text: string }

export interface BrowserCheckHighlightSpec {
  readonly selector: string
  readonly label?: string
}

export interface BrowserCheckAnnotationSpec {
  readonly enabled?: boolean
  readonly title?: string
  readonly env?: string
  readonly sha?: string
  readonly highlights?: readonly BrowserCheckHighlightSpec[]
}

export interface BrowserCheckAnnotatedBox {
  readonly index: number
  readonly selector: string
  readonly label: string
  readonly passed: boolean
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
}

export interface BrowserCheckEvidenceMeta {
  readonly env: string
  readonly sha?: string
  readonly viewport: string
  readonly capturedAt: string
}

export interface BrowserCheckSpec {
  readonly url: string
  readonly viewport?: { readonly width: number; readonly height: number }
  readonly waitMs?: number
  readonly timeoutMs?: number
  readonly keepAnimations?: boolean
  readonly settleTimeoutMs?: number
  readonly assertions?: readonly BrowserCheckAssertion[]
  readonly captureScreenshot?: boolean
  readonly annotate?: boolean | BrowserCheckAnnotationSpec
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
  readonly annotated?: boolean
  readonly annotatedBoxes?: readonly BrowserCheckAnnotatedBox[]
  readonly evidenceMeta?: BrowserCheckEvidenceMeta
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

const SAFE_SHA_RE = /^[a-zA-Z0-9._-]{4,40}$/

function normalizeAnnotate(raw: unknown): boolean | BrowserCheckAnnotationSpec | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === 'boolean') return raw
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpErr(400, 'annotate 必须为布尔值或配置对象')
  const a = raw as Record<string, unknown>
  if (a['enabled'] !== undefined && typeof a['enabled'] !== 'boolean') throw httpErr(400, 'annotate.enabled 必须为布尔值')
  let env = 'local'
  if (a['env'] !== undefined) {
    if (typeof a['env'] !== 'string') throw httpErr(400, 'annotate.env 必须为字符串')
    const trimmed = a['env'].trim()
    if (trimmed.length > 24) throw httpErr(400, 'annotate.env 长度不得超过 24 字符')
    if (trimmed) env = trimmed
  }
  let title: string | undefined
  if (a['title'] !== undefined) {
    if (typeof a['title'] !== 'string') throw httpErr(400, 'annotate.title 必须为字符串')
    const trimmed = a['title'].trim()
    if (trimmed) title = trimmed.slice(0, 80)
  }
  let sha: string | undefined
  if (a['sha'] !== undefined && a['sha'] !== '') {
    if (typeof a['sha'] !== 'string' || !SAFE_SHA_RE.test(a['sha'].trim())) {
      throw httpErr(400, 'annotate.sha 仅允许 4–40 位字母、数字、点、下划线或连字符')
    }
    sha = a['sha'].trim()
  }
  let highlights: BrowserCheckHighlightSpec[] | undefined
  if (a['highlights'] !== undefined) {
    if (!Array.isArray(a['highlights']) || a['highlights'].length > 8) {
      throw httpErr(400, 'annotate.highlights 必须为最多 8 条的数组')
    }
    highlights = a['highlights'].map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw httpErr(400, `第 ${idx + 1} 条 highlight 必须为对象`)
      const h = item as Record<string, unknown>
      const selector = typeof h['selector'] === 'string' ? h['selector'].trim() : ''
      if (!selector) throw httpErr(400, `第 ${idx + 1} 条 highlight 缺少 selector`)
      const label = typeof h['label'] === 'string' && h['label'].trim() ? h['label'].trim().slice(0, 48) : undefined
      return { selector, ...(label ? { label } : {}) }
    })
  }
  return {
    enabled: a['enabled'] === undefined ? true : Boolean(a['enabled']),
    env,
    ...(title ? { title } : {}),
    ...(sha ? { sha } : {}),
    ...(highlights ? { highlights } : {}),
  }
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
  if (o['keepAnimations'] !== undefined && typeof o['keepAnimations'] !== 'boolean') throw httpErr(400, 'keepAnimations 必须为布尔值')
  const keepAnimations = o['keepAnimations'] as boolean | undefined
  const settleTimeoutMs = o['settleTimeoutMs'] === undefined ? undefined : Number(o['settleTimeoutMs'])
  if (settleTimeoutMs !== undefined && (!Number.isFinite(settleTimeoutMs) || settleTimeoutMs < 0 || settleTimeoutMs > 10_000)) {
    throw httpErr(400, 'settleTimeoutMs 须在 0–10000 之间')
  }
  let assertions: BrowserCheckAssertion[] | undefined
  if (o['assertions'] !== undefined) {
    if (!Array.isArray(o['assertions']) || o['assertions'].length > 20) throw httpErr(400, 'assertions 必须为最多 20 条的数组')
    assertions = o['assertions'].map(normalizeAssertion)
  }
  const captureScreenshot = typeof o['captureScreenshot'] === 'boolean' ? o['captureScreenshot'] : undefined
  const annotate = normalizeAnnotate(o['annotate'])
  return {
    url: parsed.href,
    ...(viewport ? { viewport } : {}),
    ...(waitMs !== undefined ? { waitMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(keepAnimations !== undefined ? { keepAnimations } : {}),
    ...(settleTimeoutMs !== undefined ? { settleTimeoutMs } : {}),
    ...(assertions ? { assertions } : {}),
    ...(captureScreenshot !== undefined ? { captureScreenshot } : {}),
    ...(annotate !== undefined ? { annotate } : {}),
  }
}
