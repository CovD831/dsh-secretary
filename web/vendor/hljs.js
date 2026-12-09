/** 零构建纯 ESM 语法高亮器：仅输出经严格 HTML 转义的 6 类 .hljs-* CSS class，零内联 style。 */

const EXT_TO_LANG = {
  ts: 'ts', tsx: 'ts', mts: 'ts', cts: 'ts',
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js',
  json: 'json', jsonc: 'json',
  py: 'py', rs: 'rs', go: 'go',
  sh: 'bash', bash: 'bash', zsh: 'bash',
  css: 'css', scss: 'css',
  html: 'html', htm: 'html', xml: 'html', svg: 'html',
  yml: 'yaml', yaml: 'yaml',
  md: 'md', markdown: 'md',
  sql: 'sql',
}

const LANG_ALIASES = {
  typescript: 'ts', tsx: 'ts',
  javascript: 'js', jsx: 'js',
  python: 'py', rust: 'rs', golang: 'go',
  shell: 'bash', sh: 'bash', zsh: 'bash',
  xml: 'html', svg: 'html', yml: 'yaml', markdown: 'md',
}

const KEYWORDS = {
  js: new Set('async await break case catch class const continue debugger default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while with yield'.split(' ')),
  ts: new Set('abstract any as async await boolean break case catch class const continue debugger declare default delete do else enum export extends false finally for from function if implements import in instanceof interface keyof let module namespace never new null number of package private protected public readonly return static string super switch symbol this throw true try type typeof undefined unknown var void while with yield'.split(' ')),
  py: new Set('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'.split(' ')),
  rs: new Set('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while'.split(' ')),
  go: new Set('break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range return select struct switch true type var'.split(' ')),
  bash: new Set('case do done elif else esac fi for function if in select then time until while true false export local readonly return exit'.split(' ')),
  sql: new Set('SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE ALTER DROP INDEX JOIN INNER LEFT RIGHT ON GROUP BY ORDER ASC DESC LIMIT OFFSET HAVING UNION ALL AS DISTINCT AND OR NOT NULL IS IN LIKE BETWEEN EXISTS CASE WHEN THEN ELSE END'.split(' ')),
  json: new Set(['true', 'false', 'null']),
  yaml: new Set(['true', 'false', 'null', 'yes', 'no']),
}

const TITLE_PREFIX_KW = new Set(['function', 'class', 'def', 'fn', 'func', 'struct', 'interface', 'type', 'enum', 'trait'])

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function span(cls, text) {
  return `<span class="hljs-${cls}">${escapeHtml(text)}</span>`
}

export function detectLangFromPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return ''
  const base = filePath.split('/').pop() || ''
  if (base === 'Dockerfile' || base === 'Makefile') return 'bash'
  const dot = base.lastIndexOf('.')
  if (dot < 0) return ''
  const ext = base.slice(dot + 1).toLowerCase()
  return EXT_TO_LANG[ext] || ''
}

function normalizeLang(langOrPath) {
  if (!langOrPath || typeof langOrPath !== 'string') return ''
  const raw = langOrPath.trim()
  if (!raw) return ''
  if (raw.includes('/') || raw.includes('.')) return detectLangFromPath(raw)
  const lower = raw.toLowerCase()
  return LANG_ALIASES[lower] || (KEYWORDS[lower] || lower === 'css' || lower === 'html' || lower === 'md' ? lower : '')
}

function readQuoted(code, i, quote) {
  let j = i + 1
  while (j < code.length) {
    if (code[j] === '\\') { j += 2; continue }
    if (code[j] === quote) return j + 1
    if (code[j] === '\n' && quote !== '`') return j
    j++
  }
  return j
}

function highlightHtml(code) {
  let out = ''
  let i = 0
  while (i < code.length) {
    if (code.startsWith('<!--', i)) {
      const end = code.indexOf('-->', i + 4)
      const to = end < 0 ? code.length : end + 3
      out += span('comment', code.slice(i, to))
      i = to
    } else if (code[i] === '<') {
      const m = /^<\/?([A-Za-z0-9_:-]+)/.exec(code.slice(i))
      if (!m) { out += escapeHtml(code[i++]); continue }
      const prefixLen = code[i + 1] === '/' ? 2 : 1
      out += escapeHtml(code.slice(i, i + prefixLen))
      out += span('title', m[1])
      i += prefixLen + m[1].length
      while (i < code.length && code[i] !== '>') {
        if (code[i] === '"' || code[i] === "'") {
          const to = readQuoted(code, i, code[i])
          out += span('string', code.slice(i, to))
          i = to
        } else if (/[A-Za-z_:-]/.test(code[i])) {
          const am = /^[A-Za-z0-9_:-]+/.exec(code.slice(i))
          out += span('attr', am[0])
          i += am[0].length
        } else {
          out += escapeHtml(code[i++])
        }
      }
      if (i < code.length && code[i] === '>') out += escapeHtml(code[i++])
    } else {
      const next = code.indexOf('<', i)
      const to = next < 0 ? code.length : next
      out += escapeHtml(code.slice(i, to))
      i = to
    }
  }
  return out
}

function highlightLineBased(code, lang) {
  const lines = code.split('\n')
  return lines.map((line) => {
    if (lang === 'md') {
      if (/^\s*#{1,6}\s/.test(line)) return span('title', line)
      if (/^\s*```/.test(line) || /^\s*>/.test(line)) return span('keyword', line)
      return escapeHtml(line).replace(/`([^`]+)`/g, (_, m) => `<span class="hljs-string">\`${m}\`</span>`)
    }
    const commentIdx = line.indexOf('#')
    const head = commentIdx >= 0 ? line.slice(0, commentIdx) : line
    const comment = commentIdx >= 0 ? line.slice(commentIdx) : ''
    const kv = /^([ \t]*(?:-[ \t]*)?)([A-Za-z0-9_.-]+)([ \t]*:)(.*)$/.exec(head)
    let rendered = ''
    if (kv) {
      rendered += escapeHtml(kv[1]) + span('attr', kv[2]) + escapeHtml(kv[3])
      const val = kv[4]
      const trimmed = val.trim()
      if (/^(true|false|null|yes|no)$/i.test(trimmed)) rendered += val.replace(trimmed, span('keyword', trimmed))
      else if (/^-?\d+(\.\d+)?$/.test(trimmed)) rendered += val.replace(trimmed, span('number', trimmed))
      else if (trimmed) rendered += span('string', val)
    } else {
      rendered = escapeHtml(head)
    }
    return rendered + (comment ? span('comment', comment) : '')
  }).join('\n')
}

function highlightCodeTokens(code, lang) {
  const kwSet = KEYWORDS[lang] || (lang === 'css' ? new Set() : KEYWORDS.js)
  const isSql = lang === 'sql'
  const hashComment = lang === 'py' || lang === 'bash'
  const dashComment = lang === 'sql'
  const slashComment = !hashComment && !dashComment && lang !== 'json'
  let out = ''
  let i = 0
  let prevWord = ''

  while (i < code.length) {
    const ch = code[i]
    if ((slashComment && code.startsWith('//', i)) || (hashComment && ch === '#') || (dashComment && code.startsWith('--', i))) {
      const nl = code.indexOf('\n', i)
      const to = nl < 0 ? code.length : nl
      out += span('comment', code.slice(i, to))
      i = to
      continue
    }
    if ((slashComment || lang === 'css' || isSql) && code.startsWith('/*', i)) {
      const end = code.indexOf('*/', i + 2)
      const to = end < 0 ? code.length : end + 2
      out += span('comment', code.slice(i, to))
      i = to
      continue
    }
    if (ch === '"' || ch === "'" || (ch === '`' && (lang === 'js' || lang === 'ts' || lang === 'bash' || isSql))) {
      const to = readQuoted(code, i, ch)
      const text = code.slice(i, to)
      const rest = code.slice(to)
      const isJsonKey = (lang === 'json' || lang === 'js' || lang === 'ts') && /^\s*:/.test(rest)
      out += span(isJsonKey ? 'attr' : 'string', text)
      i = to
      prevWord = ''
      continue
    }
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z_$]/.test(code[i - 1]))) {
      const nm = /^(?:0x[0-9a-fA-F_]+|0b[01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)/.exec(code.slice(i))
      if (nm) {
        out += span('number', nm[0])
        i += nm[0].length
        prevWord = ''
        continue
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const wm = /^[A-Za-z0-9_$]+/.exec(code.slice(i))
      const word = wm[0]
      const nextCh = code[i + word.length]
      const checkWord = isSql ? word.toUpperCase() : word
      if (kwSet.has(checkWord)) out += span('keyword', word)
      else if (TITLE_PREFIX_KW.has(prevWord) || nextCh === '(' || /^[A-Z][A-Za-z0-9_]*$/.test(word)) out += span('title', word)
      else if (lang === 'css' && /^\s*:/.test(code.slice(i + word.length))) out += span('attr', word)
      else if ((lang === 'js' || lang === 'ts') && /^\s*:/.test(code.slice(i + word.length))) out += span('attr', word)
      else out += escapeHtml(word)
      prevWord = word
      i += word.length
      continue
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\n') prevWord = ''
    out += escapeHtml(ch)
    i++
  }
  return out
}

export function highlightCode(code, langOrPath = '') {
  const src = typeof code === 'string' ? code : String(code ?? '')
  if (!src) return ''
  const lang = normalizeLang(langOrPath)
  if (!lang) return escapeHtml(src)
  if (lang === 'html') return highlightHtml(src)
  if (lang === 'yaml' || lang === 'md') return highlightLineBased(src, lang)
  return highlightCodeTokens(src, lang)
}
