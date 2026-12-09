/** 零依赖安全 Markdown 与 Unified Diff 渲染器（纯 DOM API，严禁未转义 HTML 与危险协议链接）。 */
import { el } from './api.js'

const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g

function appendInline(parent, text) {
  let cursor = 0
  for (const m of text.matchAll(INLINE_RE)) {
    const idx = m.index ?? 0
    if (idx > cursor) parent.append(document.createTextNode(text.slice(cursor, idx)))
    const tok = m[0]
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parent.append(el('code', null, tok.slice(1, -1)))
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parent.append(el('strong', null, tok.slice(2, -2)))
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      parent.append(el('em', null, tok.slice(1, -1)))
    } else if (m[2] && m[3]) {
      parent.append(el('a', { href: m[3], target: '_blank', rel: 'noopener noreferrer' }, m[2]))
    } else {
      parent.append(document.createTextNode(tok))
    }
    cursor = idx + tok.length
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)))
}

const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/

function parseTableRow(line) {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  return s.split('|').map(c => c.trim())
}

function makeParagraph(lines) {
  const p = el('p')
  lines.forEach((line, i) => {
    if (i > 0) p.append(document.createElement('br'))
    appendInline(p, line)
  })
  return p
}

function decodeEntities(str) {
  return str.replace(/&(?:lt|gt|amp|quot|#39|#x27);/g, m => (
    m === '&lt;' ? '<' : m === '&gt;' ? '>' : m === '&amp;' ? '&' : m === '&quot;' ? '"' : '\''
  ))
}

function appendSafeHighlighted(root, html) {
  const stack = [root]
  const TAG_RE = /(<span\b[^>]*>|<\/span>|<[^>]+>)/gi
  let cursor = 0
  for (const m of html.matchAll(TAG_RE)) {
    const idx = m.index ?? 0
    if (idx > cursor) stack[stack.length - 1].append(document.createTextNode(decodeEntities(html.slice(cursor, idx))))
    const tok = m[0]
    if (/^<\/span>$/i.test(tok)) {
      if (stack.length > 1) stack.pop()
    } else if (/^<span\b/i.test(tok)) {
      const clsMatch = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tok)
      const safeCls = (clsMatch?.[1] ?? clsMatch?.[2] ?? '')
        .split(/\s+/).filter(c => /^[a-zA-Z0-9_-]+$/.test(c)).join(' ')
      const span = el('span', safeCls ? { className: safeCls } : null)
      stack[stack.length - 1].append(span)
      stack.push(span)
    } else {
      stack[stack.length - 1].append(document.createTextNode(tok))
    }
    cursor = idx + tok.length
  }
  if (cursor < html.length) stack[stack.length - 1].append(document.createTextNode(decodeEntities(html.slice(cursor))))
}

function buildCodeBlock(codeText, rawLang, opts) {
  const safeLang = rawLang.replace(/[^a-zA-Z0-9_+-]/g, '')
  const codeEl = el('code', safeLang ? { className: `language-${safeLang}` } : null)
  const highlighter = typeof opts?.highlighter === 'function' ? opts.highlighter : null
  if (highlighter) {
    try {
      const html = highlighter(codeText, safeLang)
      if (typeof html === 'string') appendSafeHighlighted(codeEl, html)
      else codeEl.textContent = codeText
    } catch {
      codeEl.textContent = codeText
    }
  } else {
    codeEl.textContent = codeText
  }

  let resetTimer = null
  const copyText = typeof opts?.copyText === 'function'
    ? opts.copyText
    : (txt) => globalThis.navigator?.clipboard?.writeText?.(txt)
  const copyBtn = el('button', {
    className: 'btn btn-ghost btn-xs md-code-copy',
    type: 'button',
    dataset: { action: 'copy-code' },
    onClick: async () => {
      try { await copyText(codeText) } catch { /* ignore */ }
      copyBtn.textContent = '已复制'
      copyBtn.dataset.copied = '1'
      if (resetTimer) clearTimeout(resetTimer)
      resetTimer = setTimeout(() => {
        copyBtn.textContent = '复制'
        delete copyBtn.dataset.copied
        resetTimer = null
      }, 1500)
    },
  }, '复制')

  return el('div', { className: 'md-code-block' },
    el('div', { className: 'md-code-head' },
      el('span', { className: 'md-code-lang mono' }, safeLang || 'text'),
      copyBtn,
    ),
    el('pre', null, codeEl),
  )
}

export function renderMarkdown(source, opts = {}) {
  const wrap = el('div', { className: 'md-body' })
  const lines = String(source ?? '').replace(/\r\n/g, '\n').split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i += 1; continue }

    if (line.trimStart().startsWith('```')) {
      const rawLang = line.trimStart().slice(3).trim().split(/\s+/)[0] || ''
      const codeLines = []
      i += 1
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      wrap.append(buildCodeBlock(codeLines.join('\n'), rawLang, opts))
      continue
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line)
    if (heading) {
      const h = el(heading[1].length <= 2 ? 'h3' : 'h4')
      appendInline(h, heading[2])
      wrap.append(h)
      i += 1
      continue
    }

    if (line.startsWith('> ')) {
      const qLines = []
      while (i < lines.length && lines[i].startsWith('> ')) {
        qLines.push(lines[i].slice(2))
        i += 1
      }
      wrap.append(el('blockquote', null, makeParagraph(qLines)))
      continue
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const ul = el('ul')
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const li = el('li')
        appendInline(li, lines[i].replace(/^\s*[-*]\s+/, ''))
        ul.append(li)
        i += 1
      }
      wrap.append(ul)
      continue
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = el('ol')
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = el('li')
        appendInline(li, lines[i].replace(/^\s*\d+\.\s+/, ''))
        ol.append(li)
        i += 1
      }
      wrap.append(ol)
      continue
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1])) {
      const headers = parseTableRow(line)
      const thead = el('thead', null, el('tr', null, ...headers.map(h => {
        const th = el('th')
        appendInline(th, h)
        return th
      })))
      const tbody = el('tbody')
      i += 2
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const cells = parseTableRow(lines[i])
        tbody.append(el('tr', null, ...headers.map((_, idx) => {
          const td = el('td')
          appendInline(td, cells[idx] ?? '')
          return td
        })))
        i += 1
      }
      wrap.append(el('div', { className: 'md-table-wrap' }, el('table', { className: 'md-table' }, thead, tbody)))
      continue
    }

    const para = []
    while (
      i < lines.length && lines[i].trim()
      && !lines[i].trimStart().startsWith('```')
      && !/^(#{1,4})\s+/.test(lines[i])
      && !lines[i].startsWith('> ')
      && !/^\s*[-*]\s+/.test(lines[i])
      && !/^\s*\d+\.\s+/.test(lines[i])
      && !(lines[i].includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]))
    ) {
      para.push(lines[i])
      i += 1
    }
    wrap.append(makeParagraph(para))
  }
  return wrap
}

export function renderUnifiedDiff(patchText) {
  const pre = el('pre', { className: 'diff-block' })
  const lines = String(patchText ?? '').replace(/\r\n/g, '\n').split('\n')
  for (const line of lines) {
    let cls = 'diff-line'
    if (line.startsWith('@@')) cls += ' diff-hunk'
    else if (line.startsWith('+') && !line.startsWith('+++')) cls += ' diff-add'
    else if (line.startsWith('-') && !line.startsWith('---')) cls += ' diff-del'
    pre.append(el('div', { className: cls }, line || ' '))
  }
  return pre
}
