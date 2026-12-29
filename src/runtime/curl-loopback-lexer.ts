/** 严格词法白名单校验：仅放行单 URL 指向本机回环网关 /(c|m|r)/ 或 /c-prompt 的 curl/wget 调用，堵死五类壳层绕过。 */

const UNSAFE_SHELL_FRAGMENT_RE = /[\r\n`]|\$\(|<\(|>\(|\$'/
const DSH_ENV_ASSIGN_RE = /(?:^|[\s"'`])DSH_[A-Z0-9_]*=/i
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_META_CHARS = new Set([';', '&', '|', '<', '>', '(', ')'])
const PROXY_URL_VAR_RE = /^\$(?:DSH_CONNECTOR_PROXY|\{DSH_CONNECTOR_PROXY\})(\/(?:c(?:\/[^?#\s]*|-prompt)|m\/[^?#\s]+|r\/[^?#\s]+))(?:\?[^\s]*)?$/

const CURL_FORBIDDEN_SHORT = new Set(['K', ':', 'x', 'L', 'Z', 'n'])
const CURL_VALUE_SHORT = new Set(['A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'm', 'o', 'Q', 'r', 'T', 't', 'u', 'U', 'w', 'X', 'y', 'Y', 'z'])
const CURL_FORBIDDEN_LONG = new Set([
  '--config', '--next', '--proxy', '--preproxy', '--socks4', '--socks4a', '--socks5', '--socks5-hostname',
  '--unix-socket', '--abstract-unix-socket', '--resolve', '--connect-to', '--parallel', '--location',
  '--location-trusted', '--proto-redir', '--netrc', '--netrc-file', '--netrc-optional', '--noproxy',
])
const CURL_VALUE_LONG = new Set([
  '--request', '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii',
  '--json', '--form', '--form-string', '--upload-file', '--output', '--user-agent', '--referer',
  '--cookie', '--cookie-jar', '--max-time', '--connect-timeout', '--retry', '--retry-delay',
  '--write-out', '--user', '--cacert', '--cert', '--key', '--interface', '--dump-header',
])
const CURL_BOOL_LONG = new Set([
  '--silent', '--show-error', '--fail', '--fail-with-body', '--compressed', '--http1.1', '--http2',
  '--verbose', '--include', '--head', '--get', '--insecure', '--no-buffer', '--remote-name',
  '--globoff', '--ipv4', '--ipv6', '--anyauth', '--basic', '--digest', '--ntlm', '--negotiate', '--raw',
])

const WGET_FORBIDDEN_FLAGS = new Set(['-i', '--input-file', '--config', '-e', '--execute', '-B', '--base', '--proxy', '--bind-address', '--no-proxy'])
const WGET_VALUE_FLAGS = new Set(['-O', '--output-document', '--header', '--method', '--body-data', '--body-file', '--post-data', '--post-file', '-T', '--timeout', '-t', '--tries', '-U', '--user-agent'])
const WGET_BOOL_FLAGS = new Set(['-q', '--quiet', '-S', '--server-response', '-O-', '--no-check-certificate', '-v', '--verbose', '-nv', '--no-verbose'])

function tokenizeShellStrictly(cmd: string): string[] | undefined {
  const tokens: string[] = []
  let cur = ''
  let hasToken = false
  let quote: '\'' | '"' | undefined

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!
    if (quote === '\'') {
      if (ch === '\'') quote = undefined
      else cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') { quote = undefined; continue }
      if (ch === '\\') {
        if (i + 1 >= cmd.length) return undefined
        const next = cmd[i + 1]!
        cur += (next === '"' || next === '\\' || next === '$') ? next : `\\${next}`
        i += 1
        continue
      }
      cur += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) { tokens.push(cur); cur = ''; hasToken = false }
      continue
    }
    if (SHELL_META_CHARS.has(ch)) return undefined
    if (ch === '\'' || ch === '"') { quote = ch; hasToken = true; continue }
    if (ch === '\\') {
      if (i + 1 >= cmd.length) return undefined
      cur += cmd[i + 1]!
      i += 1
      hasToken = true
      continue
    }
    cur += ch
    hasToken = true
  }
  if (quote) return undefined
  if (hasToken) tokens.push(cur)
  return tokens
}

function isStrictGatewayUrl(rawUrl: string): boolean {
  const u = rawUrl.trim()
  if (!u || /[\s[\]@\\]/.test(u)) return false
  const envMatch = PROXY_URL_VAR_RE.exec(u)
  if (envMatch) {
    const rest = u.slice(u.indexOf('/'))
    if (/[$[\]{}@\\\s]/.test(rest)) return false
    return !envMatch[1]!.split('/').includes('..')
  }
  if (/[${}]/.test(u)) return false
  let parsed: URL
  try { parsed = new URL(u) } catch { return false }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.username || parsed.password) return false
  const port = Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  if (parsed.pathname.split('/').includes('..')) return false
  return /^\/(?:c(?:\/|$)|c-prompt$|m\/|r\/)/.test(parsed.pathname)
}

function extractCurlUrls(tokens: readonly string[]): string[] | undefined {
  const urls: string[] = []
  let stopOpts = false
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!
    if (stopOpts || !tok.startsWith('-') || tok === '-') { urls.push(tok); continue }
    if (tok === '--') { stopOpts = true; continue }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      const flag = eq >= 0 ? tok.slice(0, eq) : tok
      if (CURL_FORBIDDEN_LONG.has(flag)) return undefined
      if (flag === '--url') {
        const val = eq >= 0 ? tok.slice(eq + 1) : tokens[++i]
        if (!val) return undefined
        urls.push(val); continue
      }
      if (CURL_VALUE_LONG.has(flag)) {
        if (eq < 0 && ++i >= tokens.length) return undefined
        continue
      }
      if (CURL_BOOL_LONG.has(flag) && eq < 0) continue
      return undefined
    }
    for (let j = 1; j < tok.length; j += 1) {
      const ch = tok[j]!
      if (CURL_FORBIDDEN_SHORT.has(ch)) return undefined
      if (CURL_VALUE_SHORT.has(ch)) {
        if (j + 1 < tok.length) break
        if (++i >= tokens.length) return undefined
        break
      }
    }
  }
  return urls
}

function extractWgetUrls(tokens: readonly string[]): string[] | undefined {
  const urls: string[] = []
  let stopOpts = false
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!
    if (stopOpts || !tok.startsWith('-') || tok === '-') { urls.push(tok); continue }
    if (tok === '--') { stopOpts = true; continue }
    const eq = tok.indexOf('=')
    const flag = eq >= 0 ? tok.slice(0, eq) : tok
    if (WGET_FORBIDDEN_FLAGS.has(flag)) return undefined
    if (WGET_VALUE_FLAGS.has(flag)) {
      if (eq < 0 && ++i >= tokens.length) return undefined
      continue
    }
    if (WGET_BOOL_FLAGS.has(flag) && eq < 0) continue
    return undefined
  }
  return urls
}

/** 对 curl/wget 命令行做严格 Fail-Closed 词法检查，仅放行单 URL 指向本地回环网关 /(c|m|r)/ 或 /c-prompt。 */
export function isSafeLoopbackGatewayCurl(rawCmd: string): boolean {
  const cmd = rawCmd.trim()
  if (!cmd || UNSAFE_SHELL_FRAGMENT_RE.test(cmd) || DSH_ENV_ASSIGN_RE.test(cmd)) return false
  const tokens = tokenizeShellStrictly(cmd)
  if (!tokens || tokens.length < 2) return false
  if (ENV_ASSIGN_RE.test(tokens[0]!)) return false
  const bin = (tokens[0]!.split('/').pop() || tokens[0]!).toLowerCase()
  if (bin !== 'curl' && bin !== 'wget') return false
  const urls = bin === 'curl' ? extractCurlUrls(tokens) : extractWgetUrls(tokens)
  return Boolean(urls && urls.length === 1 && isStrictGatewayUrl(urls[0]!))
}
