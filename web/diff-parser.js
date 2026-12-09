/** 统一 Diff 解析器：对齐双行号（含 ctx 行）、Split 并排视图行对与词级 LCS 行内 Diff。 */

const HUNK_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/
const DIFF_GIT_RE = /^diff --git a\/(.+?)\s+b\/(.+)$/
const TOKEN_RE = /\s+|[A-Za-z0-9_$]+|./g

function stripPrefixPath(raw) {
  const trimmed = raw.trim()
  if (trimmed === '/dev/null') return ''
  return trimmed.replace(/^[ab]\//, '')
}

/**
 * 解析统一 Diff 文本为结构化 Hunk 列表，精确计算每行（含 ctx）的对齐双行号。
 * @param {string} patchText
 * @param {string} [fallbackPath]
 */
export function parseUnifiedDiff(patchText, fallbackPath = '') {
  if (!patchText || typeof patchText !== 'string') return []
  const rawLines = patchText.replace(/\r\n/g, '\n').split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()

  const hunks = []
  let filePath = fallbackPath
  let oldPath = fallbackPath
  let newPath = fallbackPath
  let currentHunk = null
  let oldCur = 0
  let newCur = 0
  let oldRemaining = 0
  let newRemaining = 0

  for (const raw of rawLines) {
    const inHunkBody = Boolean(currentHunk && (oldRemaining > 0 || newRemaining > 0))
    const gitMatch = !inHunkBody ? DIFF_GIT_RE.exec(raw) : null
    if (gitMatch) {
      currentHunk = null
      oldPath = gitMatch[1]
      newPath = gitMatch[2]
      filePath = newPath || oldPath || fallbackPath
      continue
    }

    if (!inHunkBody && raw.startsWith('--- ')) {
      currentHunk = null
      const p = stripPrefixPath(raw.slice(4))
      if (p) oldPath = p
      continue
    }

    if (!inHunkBody && raw.startsWith('+++ ')) {
      currentHunk = null
      const p = stripPrefixPath(raw.slice(4))
      if (p) {
        newPath = p
        filePath = p
      } else if (oldPath) {
        filePath = oldPath
      }
      continue
    }

    const hunkMatch = HUNK_RE.exec(raw)
    if (hunkMatch) {
      const oldStart = Number(hunkMatch[1])
      const oldCount = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2])
      const newStart = Number(hunkMatch[3])
      const newCount = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4])
      oldCur = oldStart
      newCur = newStart
      oldRemaining = oldCount
      newRemaining = newCount
      currentHunk = {
        filePath,
        oldPath,
        newPath,
        header: raw,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      }
      hunks.push(currentHunk)
      continue
    }

    if (!currentHunk) continue

    if (raw.startsWith('\\ No newline at end of file')) continue

    const marker = raw[0]
    if (marker === '+') {
      newRemaining = Math.max(0, newRemaining - 1)
      currentHunk.lines.push({
        type: 'add',
        text: raw.slice(1),
        oldLine: null,
        newLine: newCur++,
      })
    } else if (marker === '-') {
      oldRemaining = Math.max(0, oldRemaining - 1)
      currentHunk.lines.push({
        type: 'del',
        text: raw.slice(1),
        oldLine: oldCur++,
        newLine: null,
      })
    } else {
      oldRemaining = Math.max(0, oldRemaining - 1)
      newRemaining = Math.max(0, newRemaining - 1)
      const text = marker === ' ' ? raw.slice(1) : raw
      currentHunk.lines.push({
        type: 'ctx',
        text,
        oldLine: oldCur++,
        newLine: newCur++,
      })
    }
  }

  return hunks
}

/**
 * 将 Hunk 列表转换为并排 Split 视图行对，准确配对连续 del/add 块并补齐空槽。
 * @param {ReturnType<typeof parseUnifiedDiff>} hunks
 */
export function buildSplitRows(hunks) {
  if (!Array.isArray(hunks)) return []
  const rows = []

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex++) {
    const lines = hunks[hunkIndex]?.lines || []
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (line.type === 'ctx') {
        rows.push({ left: line, right: line, hunkIndex })
        i++
        continue
      }

      const dels = []
      while (i < lines.length && lines[i].type === 'del') {
        dels.push(lines[i])
        i++
      }
      const adds = []
      while (i < lines.length && lines[i].type === 'add') {
        adds.push(lines[i])
        i++
      }

      const pairCount = Math.max(dels.length, adds.length)
      for (let k = 0; k < pairCount; k++) {
        rows.push({
          left: k < dels.length ? dels[k] : null,
          right: k < adds.length ? adds[k] : null,
          hunkIndex,
        })
      }
    }
  }

  return rows
}

function mergeParts(parts) {
  const merged = []
  for (const part of parts) {
    if (!part.text) continue
    const last = merged[merged.length - 1]
    if (last && last.changed === part.changed) last.text += part.text
    else merged.push({ text: part.text, changed: part.changed })
  }
  return merged
}

/**
 * 基于词元切分的轻量 LCS 行内词级 Diff（带超长行保护阈值）。
 * @param {string} oldLine
 * @param {string} newLine
 * @param {{ maxLength?: number; maxTokens?: number }} [options]
 */
export function diffWords(oldLine, newLine, options = {}) {
  const maxLength = options.maxLength ?? 512
  const maxTokens = options.maxTokens ?? 200
  const aStr = typeof oldLine === 'string' ? oldLine : ''
  const bStr = typeof newLine === 'string' ? newLine : ''

  if (aStr === bStr) {
    return {
      oldParts: aStr ? [{ text: aStr, changed: false }] : [],
      newParts: bStr ? [{ text: bStr, changed: false }] : [],
    }
  }

  if (aStr.length > maxLength || bStr.length > maxLength) {
    return {
      oldParts: aStr ? [{ text: aStr, changed: true }] : [],
      newParts: bStr ? [{ text: bStr, changed: true }] : [],
    }
  }

  const a = aStr.match(TOKEN_RE) || []
  const b = bStr.match(TOKEN_RE) || []
  if (a.length > maxTokens || b.length > maxTokens) {
    return {
      oldParts: aStr ? [{ text: aStr, changed: true }] : [],
      newParts: bStr ? [{ text: bStr, changed: true }] : [],
    }
  }

  const m = a.length
  const n = b.length
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1))

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]
    }
  }

  const oldRaw = []
  const newRaw = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      oldRaw.push({ text: a[i], changed: false })
      newRaw.push({ text: b[j], changed: false })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      oldRaw.push({ text: a[i], changed: true })
      i++
    } else {
      newRaw.push({ text: b[j], changed: true })
      j++
    }
  }
  while (i < m) oldRaw.push({ text: a[i++], changed: true })
  while (j < n) newRaw.push({ text: b[j++], changed: true })

  return {
    oldParts: mergeParts(oldRaw),
    newParts: mergeParts(newRaw),
  }
}
