/** Unified / Split 与词级 Diff 解析器（纯函数，服务右侧按需 Diff Dock 与工具卡迷你 Diff）。 */

export interface DiffLine {
  readonly type: 'context' | 'add' | 'del' | 'hunk'
  readonly oldLine: number | null
  readonly newLine: number | null
  readonly text: string
}

export interface SplitDiffRow {
  readonly type: 'hunk' | 'context' | 'change'
  readonly hunkHeader?: string
  readonly left?: DiffLine
  readonly right?: DiffLine
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

export function parseUnifiedPatch(patch: string): DiffLine[] {
  if (!patch) return []
  const out: DiffLine[] = []
  let oldLn = 0, newLn = 0, inHunk = false

  for (const line of patch.split(/\r?\n/)) {
    const hm = HUNK_RE.exec(line)
    if (hm) {
      oldLn = Number(hm[1])
      newLn = Number(hm[2])
      inHunk = true
      out.push({ type: 'hunk', oldLine: null, newLine: null, text: line })
      continue
    }
    if (!inHunk) continue
    if (line.startsWith('+')) {
      out.push({ type: 'add', oldLine: null, newLine: newLn++, text: line.slice(1) })
    } else if (line.startsWith('-')) {
      out.push({ type: 'del', oldLine: oldLn++, newLine: null, text: line.slice(1) })
    } else if (line.startsWith(' ')) {
      out.push({ type: 'context', oldLine: oldLn++, newLine: newLn++, text: line.slice(1) })
    }
  }
  return out
}

export function buildSplitRows(lines: readonly DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = []
  let i = 0
  while (i < lines.length) {
    const cur = lines[i]!
    if (cur.type === 'hunk') {
      rows.push({ type: 'hunk', hunkHeader: cur.text })
      i += 1
      continue
    }
    if (cur.type === 'context') {
      rows.push({ type: 'context', left: cur, right: cur })
      i += 1
      continue
    }
    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i]!.type === 'del') dels.push(lines[i++]!)
    while (i < lines.length && lines[i]!.type === 'add') adds.push(lines[i++]!)
    const max = Math.max(dels.length, adds.length)
    for (let k = 0; k < max; k++) {
      rows.push({ type: 'change', left: dels[k], right: adds[k] })
    }
  }
  return rows
}
