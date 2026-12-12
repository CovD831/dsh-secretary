/** 零依赖单行代码语法高亮扫描器（纯函数，Zero-HTML，供 Unified/Split Diff 共用）。 */

export type HighlightCls = 'hl-kw' | 'hl-str' | 'hl-num' | 'hl-fn' | 'hl-cmt'
export type HighlightToken = { readonly text: string; readonly cls?: HighlightCls }

type Lang = 'clike' | 'css' | 'pysh' | 'json' | 'sql' | 'plain'

const CLIKE_KW = new Set([
  'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for', 'from',
  'func', 'function', 'if', 'impl', 'import', 'in', 'interface', 'let', 'match', 'mut', 'new',
  'null', 'of', 'package', 'private', 'pub', 'public', 'readonly', 'return', 'static', 'struct',
  'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'use',
  'var', 'void', 'while', 'yield',
])
const PYSH_KW = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class', 'continue', 'def', 'del',
  'do', 'done', 'elif', 'else', 'esac', 'except', 'export', 'false', 'False', 'fi', 'finally',
  'for', 'from', 'function', 'if', 'import', 'in', 'is', 'lambda', 'local', 'none', 'None',
  'not', 'or', 'pass', 'raise', 'readonly', 'return', 'then', 'true', 'True', 'try', 'while', 'with', 'yield',
])
const SQL_KW = new Set([
  'add', 'all', 'alter', 'and', 'as', 'asc', 'between', 'by', 'case', 'create', 'delete', 'desc',
  'distinct', 'drop', 'else', 'end', 'exists', 'from', 'group', 'having', 'in', 'index', 'inner',
  'insert', 'into', 'is', 'join', 'left', 'like', 'limit', 'not', 'null', 'on', 'or', 'order',
  'outer', 'primary', 'right', 'select', 'set', 'table', 'then', 'union', 'update', 'values', 'when', 'where',
])

const CSS_KW = new Set(['important', 'from', 'to', 'and', 'not', 'only', 'auto', 'none', 'inherit'])

function detectLang(filePath?: string): Lang {
  const ext = filePath?.split('.').pop()?.toLowerCase() ?? ''
  if (['css', 'scss', 'less'].includes(ext)) return 'css'
  if (['py', 'pyw', 'sh', 'bash', 'zsh', 'fish', 'yml', 'yaml', 'toml', 'rb'].includes(ext)) return 'pysh'
  if (ext === 'json' || ext === 'jsonc') return 'json'
  if (ext === 'sql') return 'sql'
  if (['md', 'mdx', 'txt', 'log', 'csv'].includes(ext)) return 'plain'
  return 'clike'
}

const isIdentStart = (ch: string) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
const isIdentChar = (ch: string) => isIdentStart(ch) || (ch >= '0' && ch <= '9')
const isDigit = (ch: string) => ch >= '0' && ch <= '9'

function pushToken(out: HighlightToken[], text: string, cls?: HighlightCls) {
  if (!text) return
  const prev = out[out.length - 1]
  if (!cls && prev && !prev.cls) out[out.length - 1] = { text: prev.text + text }
  else out.push(cls ? { text, cls } : { text })
}

export function highlightCodeLine(line: string, filePath?: string): readonly HighlightToken[] {
  if (!line) return []
  if (line.length > 600) return [{ text: line }]
  const lang = detectLang(filePath)
  if (lang === 'plain') return [{ text: line }]

  const out: HighlightToken[] = []
  let i = 0
  const n = line.length

  while (i < n) {
    const ch = line[i]!
    const next = line[i + 1]

    if ((lang === 'clike' || lang === 'json') && ch === '/' && next === '/') {
      pushToken(out, line.slice(i), 'hl-cmt')
      break
    }
    if (lang === 'pysh' && ch === '#') {
      pushToken(out, line.slice(i), 'hl-cmt')
      break
    }
    if (lang === 'sql' && ch === '-' && next === '-') {
      pushToken(out, line.slice(i), 'hl-cmt')
      break
    }
    if ((lang === 'clike' || lang === 'css') && ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2)
      const stop = end === -1 ? n : end + 2
      pushToken(out, line.slice(i, stop), 'hl-cmt')
      i = stop
      continue
    }

    if (ch === '"' || ch === "'" || (lang !== 'json' && ch === '`')) {
      let j = i + 1
      while (j < n) {
        if (line[j] === '\\') { j += 2; continue }
        if (line[j] === ch) { j += 1; break }
        j += 1
      }
      let cls: HighlightCls = 'hl-str'
      if (lang === 'json' && ch === '"') {
        let k = j
        while (k < n && (line[k] === ' ' || line[k] === '\t')) k += 1
        if (line[k] === ':') cls = 'hl-fn'
      }
      pushToken(out, line.slice(i, j), cls)
      i = j
      continue
    }

    if (isDigit(ch)) {
      let j = i + 1
      while (j < n && (isDigit(line[j]!) || line[j] === '.' || line[j] === '_' || line[j] === 'x' || line[j] === 'X' || (line[j]! >= 'a' && line[j]! <= 'f') || (line[j]! >= 'A' && line[j]! <= 'F'))) {
        j += 1
      }
      pushToken(out, line.slice(i, j), 'hl-num')
      i = j
      continue
    }

    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < n && isIdentChar(line[j]!)) j += 1
      const word = line.slice(i, j)
      let cls: HighlightCls | undefined
      if (lang === 'json') {
        if (word === 'true' || word === 'false' || word === 'null') cls = 'hl-kw'
      } else {
        const kwSet = lang === 'pysh' ? PYSH_KW : lang === 'sql' ? SQL_KW : lang === 'css' ? CSS_KW : CLIKE_KW
        const check = lang === 'sql' ? word.toLowerCase() : word
        if (kwSet.has(check)) cls = 'hl-kw'
        else {
          let k = j
          while (k < n && line[k] === ' ') k += 1
          if (line[k] === '(') cls = 'hl-fn'
        }
      }
      pushToken(out, word, cls)
      i = j
      continue
    }

    pushToken(out, ch)
    i += 1
  }
  return out
}
