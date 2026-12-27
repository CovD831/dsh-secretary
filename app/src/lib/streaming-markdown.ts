/** Paseo 式 2KB 分块增量 Markdown 切分器与零内联样式安全 HTML 渲染器（防 O(N^2) 长流卡顿与 XSS）。 */
import { Marked } from 'marked'

export const HEAD_SEAL_CHARS = 2000

export interface StreamingMarkdownParts {
  readonly sealedHeads: readonly string[]
  readonly tail: string
}

const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/

/**
 * 增量按块切分 Markdown：仅在“非开放代码围栏的空行”处闭合块，
 * 并将闭合块按 ≤ 2,000 字符封存为不可变 Head 分片，确保流式渲染仅重 parse 尾部。
 */
export function splitStreamingMarkdown(source: string, sealLimit = HEAD_SEAL_CHARS): StreamingMarkdownParts {
  if (!source) return { sealedHeads: [], tail: '' }
  const lines = source.split('\n')
  const blocks: string[] = []
  let cur: string[] = []
  let openFenceChar = ''
  let openFenceLen = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fm = FENCE_RE.exec(line)
    if (fm) {
      const marker = fm[1]!
      if (!openFenceChar) {
        openFenceChar = marker[0]!
        openFenceLen = marker.length
      } else if (marker[0] === openFenceChar && marker.length >= openFenceLen) {
        openFenceChar = ''
        openFenceLen = 0
      }
    }
    cur.push(line)
    const isBlank = line.trim() === ''
    if (isBlank && !openFenceChar && i < lines.length - 1) {
      blocks.push(cur.join('\n'))
      cur = []
    }
  }

  // 最后一个完整块与未完成尾行统一留给 tail，保证列表续接/表格/标题稳定渲染
  const tailParts: string[] = []
  if (cur.length > 0) tailParts.unshift(cur.join('\n'))
  if (blocks.length > 0 && tailParts.join('\n').length < 240) {
    tailParts.unshift(blocks.pop()!)
  }

  const sealedHeads: string[] = []
  let bucket = ''
  for (const blk of blocks) {
    if (bucket && bucket.length + blk.length + 1 > sealLimit) {
      sealedHeads.push(bucket)
      bucket = blk
    } else {
      bucket = bucket ? `${bucket}\n${blk}` : blk
    }
  }
  if (bucket) sealedHeads.push(bucket)

  return { sealedHeads, tail: tailParts.join('\n') }
}

const escapeHtml = (raw: string): string =>
  raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const KW_RE = /\b(import|export|from|const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|interface|type|extends|implements|readonly|public|private|protected|def|class|elif|pass|with|as|in|not|and|or|fn|pub|struct|enum|impl|match|use|mod|go|defer|chan|select|func|package)\b/g
const STR_RE = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g
const NUM_RE = /\b(\d+(?:\.\d+)?)\b/g
const COMMENT_RE = /(\/\/[^\n]*$|#[^\n]*$)/gm

export function highlightCodeHtml(code: string): string {
  const escaped = escapeHtml(code)
  const slots: string[] = []
  const stash = (cls: string, text: string) => {
    const idx = slots.length
    slots.push(`<span class="${cls}">${text}</span>`)
    return `\u0000H${idx}\u0000`
  }
  let s = escaped.replace(STR_RE, m => stash('hl-str', m))
  s = s.replace(COMMENT_RE, m => stash('hl-com', m))
  s = s.replace(KW_RE, m => `<span class="hl-kw">${m}</span>`)
  s = s.replace(NUM_RE, m => `<span class="hl-num">${m}</span>`)
  return s.replace(/\u0000H(\d+)\u0000/g, (_, idx) => slots[Number(idx)] ?? '')
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u
const OPEN_PUNCT_RE = /[\p{Ps}\p{Pi}]/u
const CLOSE_OR_CJK_PUNCT_RE = /[\p{Pe}\p{Pf}\u2000-\u206f\u3000-\u303f\uff00-\uffef]/u

const safeMarked = new Marked({
  gfm: true,
  breaks: true,
  tokenizer: {
    emStrong(src, maskedSrc, prevChar = '') {
      if (src[0] !== '*') return false
      const lMatch = this.rules.inline.emStrongLDelim.exec(src)
      if (!lMatch) return undefined
      const nextChar = lMatch[1] || lMatch[2] || ''
      const lLength = [...lMatch[0]].length - 1
      const allowOpen = !nextChar || !prevChar || Boolean(this.rules.inline.punctuation.exec(prevChar))
        || CJK_CHAR_RE.test(prevChar) || CJK_CHAR_RE.test(nextChar)
        || (lLength >= 2 && (OPEN_PUNCT_RE.test(nextChar) || nextChar === '`'))
      if (!allowOpen) return undefined

      let delimTotal = lLength
      let midDelimTotal = 0
      const endReg = this.rules.inline.emStrongRDelimAst
      endReg.lastIndex = 0
      const tailMasked = maskedSrc.slice(maskedSrc.length - src.length + lLength)
      let match: RegExpExecArray | null
      while ((match = endReg.exec(tailMasked)) !== null) {
        const rDelim = match[1] || match[2] || match[3] || match[4] || match[5] || match[6]
        if (!rDelim) continue
        let rLength = [...rDelim].length
        if (match[3]) {
          const beforeChar = [...match[0]][0] ?? ''
          const afterChar = [...tailMasked.slice(match.index + match[0].length)][0] ?? ''
          const cjkRightFlank = !/\s/.test(beforeChar)
            && !OPEN_PUNCT_RE.test(beforeChar)
            && beforeChar !== '/'
            && beforeChar !== '\\'
            && (CLOSE_OR_CJK_PUNCT_RE.test(beforeChar) || CJK_CHAR_RE.test(afterChar))
          if (!cjkRightFlank) { delimTotal += rLength; continue }
        } else if (match[4]) {
          delimTotal += rLength
          continue
        } else if (match[5] || match[6]) {
          if (lLength % 3 && !((lLength + rLength) % 3)) { midDelimTotal += rLength; continue }
        }
        delimTotal -= rLength
        if (delimTotal > 0) continue
        rLength = Math.min(rLength, rLength + delimTotal + midDelimTotal)
        const lastCharLength = [...match[0]][0]?.length ?? 1
        const raw = src.slice(0, lLength + match.index + lastCharLength + rLength)
        if (Math.min(lLength, rLength) % 2) {
          const inner = raw.slice(1, -1)
          return { type: 'em', raw, text: inner, tokens: this.lexer.inlineTokens(inner) }
        }
        const inner = raw.slice(2, -2)
        return { type: 'strong', raw, text: inner, tokens: this.lexer.inlineTokens(inner) }
      }
      return undefined
    },
  },
  renderer: {
    html(token) {
      return escapeHtml(token.raw ?? token.text ?? '')
    },
    code(token) {
      const lang = (token.lang ?? '').replace(/[^A-Za-z0-9_+-]/g, '').slice(0, 24)
      const badge = lang ? `<span class="code-lang">${escapeHtml(lang)}</span>` : ''
      return `<div class="code-block-wrap">${badge}<pre class="code-pre"><code>${highlightCodeHtml(token.text)}</code></pre></div>`
    },
    link(token) {
      const href = token.href ?? ''
      const safeHref = /^https?:\/\/|^mailto:|^\//i.test(href) ? href : '#'
      return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${this.parser.parseInline(token.tokens)}</a>`
    },
  },
})

function balanceTrailingInlineDelimiters(seg: string): string {
  if (!seg) return seg
  const boldPositions: number[] = []
  let openTick: { idx: number; len: number } | null = null
  for (let i = 0; i < seg.length;) {
    if (seg[i] === '\\' && i + 1 < seg.length) { i += 2; continue }
    const urlM = /^https?:\/\/\S+/.exec(seg.slice(i))
    if (urlM) { i += urlM[0].length; continue }
    if (seg[i] === '`') {
      let k = 1
      while (seg[i + k] === '`') k += 1
      const closeRe = new RegExp('`'.repeat(k))
      const afterIdx = i + k
      const rest = seg.slice(afterIdx)
      const cm = closeRe.exec(rest)
      if (cm && seg.slice(afterIdx, afterIdx + cm.index).includes('\n') === false) {
        i = afterIdx + cm.index + k; continue
      }
      openTick = { idx: i, len: k }; break
    }
    if (seg[i] === '*' && seg[i + 1] === '*' && seg[i + 2] !== '*') {
      const isGlob = seg[i + 2] === '/' && (i === 0 || /[\s/]/.test(seg[i - 1]!))
      if (!isGlob) boldPositions.push(i)
      i += 2; continue
    }
    i += 1
  }
  if (openTick) {
    const after = seg.slice(openTick.idx + openTick.len)
    if (!after.trim()) return seg.slice(0, openTick.idx) + after
    const te = seg.trimEnd()
    return te + '`'.repeat(openTick.len) + seg.slice(te.length)
  }
  if (boldPositions.length % 2 === 1) {
    const openIdx = boldPositions[boldPositions.length - 1]!
    const after = seg.slice(openIdx + 2)
    if (!after.trim()) return seg.slice(0, openIdx) + after
    const te = seg.trimEnd()
    return `${te}**${seg.slice(te.length)}`
  }
  return seg
}

export function repairDanglingMarkdown(md: string): string {
  if (!md) return md
  const lines = md.split('\n')
  let openChar = '', openLen = 0, lastFenceCloseLine = -1
  for (let i = 0; i < lines.length; i += 1) {
    const fm = FENCE_RE.exec(lines[i]!)
    if (!fm) continue
    const marker = fm[1]!
    if (!openChar) { openChar = marker[0]!; openLen = marker.length }
    else if (marker[0] === openChar && marker.length >= openLen) { openChar = ''; openLen = 0; lastFenceCloseLine = i }
  }
  if (openChar) return `${md}\n${openChar.repeat(openLen)}`
  const tailStart = lastFenceCloseLine >= 0 ? lines.slice(0, lastFenceCloseLine + 1).join('\n').length + 1 : 0
  const paraSep = md.lastIndexOf('\n\n')
  const segStart = Math.max(tailStart, paraSep >= 0 ? paraSep + 2 : 0)
  const head = md.slice(0, segStart), tail = md.slice(segStart)
  return `${head}${balanceTrailingInlineDelimiters(tail)}`
}

export function renderSafeMarkdown(md: string): string {
  if (!md) return ''
  return safeMarked.parse(repairDanglingMarkdown(md)) as string
}
