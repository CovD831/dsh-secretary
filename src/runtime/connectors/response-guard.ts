/** 出站连接器 HTTP 响应语义守卫：识破伪装 200 的网关 HTML/XML/纯文本错页与非法 JSON，防止假绿。 */

export interface ConnectorHttpPayloadCheckInput {
  readonly method: string
  readonly status: number
  readonly contentType?: string
  readonly body: string
  readonly truncated: boolean
}

export interface ConnectorHttpPayloadVerdict {
  readonly ok: boolean
  readonly error?: string
}

const JSON_CT_RE = /\b(?:application\/json|[^;\s]+\+json)\b/i
const HTML_CT_RE = /\btext\/html\b/i
const HTML_BODY_RE = /^(?:<!doctype\s+html\b|<html\b)/i
const XML_CT_RE = /\b(?:application|text)\/xml\b/i
const XML_BODY_RE = /^(?:<\?xml\b|<error\b)/i
const XML_ERR_RE = /<(?:error|fault|exception)\b|\b50[0234]\b/i
const GATEWAY_TEXT_ERR_RE = /^(?:50[0234]\s+(?:bad gateway|service\s+(?:temporarily\s+)?unavailable|gateway time-?out|internal server error)|upstream connect error\b|error\s*[:=]\s*50[0234]\b)/i

export function validateConnectorHttpPayload(input: ConnectorHttpPayloadCheckInput): ConnectorHttpPayloadVerdict {
  if (input.status < 200 || input.status >= 300) {
    return { ok: false, error: `HTTP ${input.status}` }
  }
  if (input.method.toUpperCase() === 'HEAD' || input.status === 204) {
    return { ok: true }
  }
  const ct = (input.contentType ?? '').toLowerCase()
  const trimmed = input.body.trim()

  if (JSON_CT_RE.test(ct) && !input.truncated) {
    if (!trimmed) return { ok: false, error: '上游声明 JSON 响应但正文为空' }
    try { JSON.parse(trimmed) } catch { return { ok: false, error: '上游声明 JSON 响应但正文格式非法' } }
  }
  if (HTML_CT_RE.test(ct) || HTML_BODY_RE.test(trimmed)) {
    return { ok: false, error: '上游返回 HTML 网页而非有效接口数据（疑似网关错页或登录拦截）' }
  }
  if ((XML_CT_RE.test(ct) || XML_BODY_RE.test(trimmed)) && XML_ERR_RE.test(trimmed)) {
    return { ok: false, error: '上游返回 XML 错误响应（伪装 HTTP 200）' }
  }
  if (GATEWAY_TEXT_ERR_RE.test(trimmed)) {
    return { ok: false, error: '上游返回网关异常文本（伪装 HTTP 200）' }
  }
  if (!input.truncated && /^[[{]/.test(trimmed) && !ct) {
    try { JSON.parse(trimmed) } catch { return { ok: false, error: '上游返回残缺 JSON 正文' } }
  }
  return { ok: true }
}
