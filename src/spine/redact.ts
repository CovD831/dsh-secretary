/** 纯函数前置脱敏器，阻止密钥与凭据写入 SQLite 或 Git 分片。 */
import type { SpineDraft } from './types.ts'

export const REDACTED = '[REDACTED]'

export interface RedactResult<T> { value: T; redacted: string[] }

const SENSITIVE_WORDS = new Set(['secret', 'secrets', 'password', 'passwd', 'authorization', 'apikey', 'credential', 'credentials', 'cookie'])
const FORCE_SUBTREE_WORDS = new Set(['secret', 'secrets', 'password', 'passwd', 'authorization', 'apikey', 'credential', 'credentials', 'cookie'])
const ASSIGN_KEY = String.raw`(?:[a-z0-9_-]*(?:secret(?:_?(?:key|value))?|token(?:_?value)?|password|passwd|cookie|authorization|api[-_]?key))\b`

const VALUE_RULES: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED],
  [/\bsk-(?:proj-|ant-api\d*-|live_|test_)?[A-Za-z0-9_-]{16,}\b/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, REDACTED],
  [/\bwhsec_[A-Za-z0-9+/=_-]{16,}\b/g, REDACTED],
  [/\bt-g[0-9A-Za-z._-]{20,}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED],
  [/(https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/)(?!\[REDACTED\])[^\s"'`<>]+/gi, `$1${REDACTED}`],
  [/\b(https?:\/\/)(?!\[REDACTED\])([^\s/:@]+):([^\s/@]+)@/gi, `$1${REDACTED}@`],
  [/\b(Bearer\s+)(?!\[REDACTED\])([A-Za-z0-9._~+/=-]{8,})/gi, `$1${REDACTED}`],
  [new RegExp(`(["']?)\\b(${ASSIGN_KEY})\\1(\\s*=\\s*)(?!["']?\\[REDACTED\\])(?:"[^"\\n]+"|'[^'\\n]+'|[^\\s,;'"\`&}\\]]+)`, 'gi'), `$1$2$1$3${REDACTED}`],
]

const COLON_SECRET_RE = new RegExp(
  `(["']?)\\b(${ASSIGN_KEY})\\1(\\s*:\\s*)(?!["']?\\[REDACTED\\])("[^"\\n]+"|'[^'\\n]+'|Basic\\s+[A-Za-z0-9+/=]{4,}|[^\\s,;'"\`}\\]]{3,})`,
  'gi',
)

const CN_SAFE_KEY_RE = /(?:计数|统计|用量|预算|长度|强度|错误次数|重试次数|过期时间|状态|提示|策略|规则|开关|模式|类型|版本)$/
const CN_SENSITIVE_KEY_RE = /(?:密码|密碼|口令|私钥|私鑰|密钥|密鑰|授权码|助记词|助記詞|访问令牌|刷新令牌|验证码|驗證碼|动态码|校验码|安全码)/
const CN_MNEMONIC_RE = /((?:钱包|恢复|备份)?(?:助记词|助記詞))(\s*(?:[:：=]\s*|(?:是|为)\s*))(?!\[REDACTED\])([a-z]{3,12}(?:[ \t]+[a-z]{3,12}){3,23}|[^\s,，。；;！!？?'"`})\]（(]{6,})/gi
const CN_CREDENTIAL_RE = /((?:登录|登陆|账户|账号|管理|管理员|初始|默认|新|原|旧|支付|交易|访问|接口|应用|服务|私有|数据库|服务器)?(?:密码|密碼|口令|动态口令|密钥|密鑰|私钥|私鑰|授权码|访问令牌|刷新令牌))(\s*(?:[:：=]\s*|(?:是|为)\s*))(?!(?:\[REDACTED\]|错误|不正确|无效|已过期|过期|不能为空|为空|正确|通过|一致|不一致|重置|修改|管理工具?|管理器|安全|设置|登录|强度))("[^"\n]+"|'[^'\n]+'|[^\s,，。；;！!？?'"`})\]（(]{3,})/g
const CN_OTP_FWD_RE = /((?:短信|动态|安全|登录|身份|一次性|邮箱|手机|图形|语音)?(?:验证码|驗證碼|校验码|动态码|安全码|确认码)(?:[ \t]*[:：=][ \t]*|[ \t]+|[^\d\n:：=，,。；;]{0,6}?(?:[:：=]|是|为)[ \t]*))(?!\[REDACTED\])(\d{4,8})(?![\d.\-/]|\s*(?:年|月|日|号|万元|元|美元|人民币|小时|分钟|秒|毫秒|px|[xX×]))/g
const CN_OTP_REV_RE = /(?<![\d.\-/:#A-Za-z])(\d{4,8})(?![\d.\-/])([ \t]*(?:是|为|[（(][ \t]*)?(?:(?:您的|本次)[ \t]*)?(?:短信|动态|安全|登录|一次性)?(?:验证码|驗證碼|校验码|动态码|安全码))/g

function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function isSensitiveKey(key: string): { sensitive: boolean; forceSubtree: boolean } {
  const trimmed = key.trim()
  if (/[\u4e00-\u9fff]/.test(trimmed)) {
    if (CN_SAFE_KEY_RE.test(trimmed)) return { sensitive: false, forceSubtree: false }
    if (CN_SENSITIVE_KEY_RE.test(trimmed) || trimmed === '令牌') {
      return { sensitive: true, forceSubtree: !/(?:验证码|驗證碼|动态码|校验码|安全码)/.test(trimmed) }
    }
  }
  const words = splitKeyWords(key)
  if (!words.length) return { sensitive: false, forceSubtree: false }
  const last = words[words.length - 1]!
  const adjacent = (a: string, b: string) => words.some((w, i) => w === a && words[i + 1] === b)
  const keyPair = adjacent('api', 'key') || adjacent('private', 'key') || adjacent('access', 'key')
    || adjacent('encrypt', 'key') || adjacent('signing', 'key')
  const sensitive = words.some(w => SENSITIVE_WORDS.has(w)) || last === 'token' || adjacent('token', 'value') || keyPair
  const forceSubtree = words.some(w => FORCE_SUBTREE_WORDS.has(w)) || last === 'token' || keyPair
  return { sensitive, forceSubtree }
}

function scrubString(text: string): string {
  let out = text
  for (const [pattern, replacement] of VALUE_RULES) out = out.replace(pattern, replacement)
  out = out.replace(COLON_SECRET_RE, (_m, q: string, key: string, sep: string, val: string) =>
    `${q}${key}${q}${sep}${val.startsWith('"') ? `"${REDACTED}"` : val.startsWith("'") ? `'${REDACTED}'` : REDACTED}`)
  out = out.replace(CN_MNEMONIC_RE, `$1$2${REDACTED}`)
  out = out.replace(CN_CREDENTIAL_RE, (_m, label: string, sep: string, val: string) =>
    `${label}${sep}${val.startsWith('"') ? `"${REDACTED}"` : val.startsWith("'") ? `'${REDACTED}'` : REDACTED}`)
  out = out.replace(CN_OTP_FWD_RE, `$1${REDACTED}`)
  return out.replace(CN_OTP_REV_RE, `${REDACTED}$2`)
}

function walk(val: unknown, path: string, force: boolean, redacted: string[], seen: WeakSet<object>): unknown {
  if (val === null || val === undefined || typeof val === 'boolean') return val
  if (typeof val === 'number' || typeof val === 'bigint') {
    if (!force) return val
    redacted.push(path || '(root)')
    return REDACTED
  }
  if (typeof val === 'string') {
    if (val === REDACTED) return val
    if (force && val.length > 0) {
      redacted.push(path || '(root)')
      return REDACTED
    }
    const cleaned = scrubString(val)
    if (cleaned !== val) redacted.push(path || '(root)')
    return cleaned
  }
  if (val instanceof Date || typeof val !== 'object') return val
  if (seen.has(val)) return '[Circular]'
  seen.add(val)
  try {
    if (Array.isArray(val)) return val.map((item, i) => walk(item, `${path}[${i}]`, force, redacted, seen))
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val)) {
      const nextPath = path ? `${path}.${k}` : k
      const { sensitive, forceSubtree } = isSensitiveKey(k)
      const isLeaf = v === null || v === undefined || typeof v !== 'object'
      out[k] = walk(v, nextPath, force || (isLeaf ? sensitive : forceSubtree), redacted, seen)
    }
    return out
  } finally {
    seen.delete(val)
  }
}

export function redactValue<T>(value: T, path = ''): RedactResult<T> {
  const redacted: string[] = []
  const cleaned = walk(value, path, false, redacted, new WeakSet()) as T
  return { value: cleaned, redacted }
}

export function redactDraft<P>(draft: SpineDraft<P>): { draft: SpineDraft<P>; redacted: string[] } {
  const redacted: string[] = []
  const seen = new WeakSet<object>()
  const source = walk(draft.source, 'source', false, redacted, seen) as SpineDraft<P>['source']
  const evidence = walk(draft.evidence, 'evidence', false, redacted, seen) as SpineDraft<P>['evidence']
  const payload = walk(draft.payload, 'payload', false, redacted, seen) as P
  const merged = draft.redacted?.length ? [...new Set([...draft.redacted, ...redacted])] : redacted
  return {
    draft: { ...draft, source, evidence, payload, ...(merged.length ? { redacted: merged } : {}) },
    redacted: merged,
  }
}
