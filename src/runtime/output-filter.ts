/** RTK 风格入模前终端输出裁剪器：纯函数压缩测试/类型检查/Git/长日志噪声，零篡改历史。 */

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g
const TEST_CMD_RE = /\b(?:vitest|jest|pnpm\s+(?:-\w+\s+)*test|npm\s+test|node\s+--test)\b/i
const TSC_CMD_RE = /\b(?:tsc|typecheck)\b/i
const GIT_CMD_RE = /\bgit\s+(status|diff|log)\b/i
const PASS_LINE_RE = /^\s*(?:✓|✔|PASS\b|ok\s+\d+)/
const TEST_KEEP_RE = /(?:FAIL\b|ERR(?:OR)?\b|Error:|AssertionError|Expected|Received|^\s*at\s+|^\s*[❯×✕]|Test Files|Tests\s+\d|Duration\b|Snapshots\b|Summary\b)/i
const DIAG_HEAD_RE = /^(.+?\(\d+,\d+\)|.+?:\d+:\d+)\s*[-:]\s*error\s+TS\d+:/

export function isFilterableCommand(command: string): boolean {
  return TEST_CMD_RE.test(command) || TSC_CMD_RE.test(command) || GIT_CMD_RE.test(command)
}

function clipHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const limit = Math.max(120, maxChars)
  const head = Math.floor(limit * 0.4)
  const marker = `\n... [omitted ${text.length - limit} chars] ...\n`
  const tail = Math.max(40, limit - head - marker.length)
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`
}

function collapseRepeats(lines: readonly string[]): string[] {
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const cur = lines[i]!
    let run = 1
    while (i + run < lines.length && lines[i + run] === cur) run += 1
    out.push(cur)
    if (run > 3) out.push(`... [repeated ${run - 1} more times]`)
    else for (let k = 1; k < run; k += 1) out.push(cur)
    i += run
  }
  return out
}

function filterTestOutput(text: string): string {
  const lines = text.split(/\r?\n/)
  const passLines = lines.filter(l => PASS_LINE_RE.test(l) && !TEST_KEEP_RE.test(l))
  if (passLines.length <= 4) return collapseRepeats(lines).join('\n')
  const out: string[] = []
  let collapsed = 0
  let insertedSummary = false
  for (const line of lines) {
    if (PASS_LINE_RE.test(line) && !TEST_KEEP_RE.test(line)) {
      collapsed += 1
      continue
    }
    if (collapsed > 0 && !insertedSummary && (TEST_KEEP_RE.test(line) || line.trim() === '')) {
      out.push(`[collapsed ${collapsed} passing test lines]`)
      collapsed = 0
      insertedSummary = true
    }
    out.push(line)
  }
  if (collapsed > 0) out.push(`[collapsed ${collapsed} passing test lines]`)
  return collapseRepeats(out).join('\n')
}

function filterTscOutput(text: string): string {
  const lines = text.split(/\r?\n/)
  const seenDiag = new Set<string>()
  const out: string[] = []
  let dupes = 0
  let skippingBlock = false
  for (const line of lines) {
    const m = DIAG_HEAD_RE.exec(line)
    if (m) {
      const sig = line.replace(m[1]!, '<loc>').trim()
      if (seenDiag.has(sig)) {
        dupes += 1
        skippingBlock = true
        continue
      }
      seenDiag.add(sig)
      skippingBlock = false
      out.push(line)
      continue
    }
    if (skippingBlock) {
      if (line.trim() === '' || /^Found\s+\d+\s+error/i.test(line.trim())) skippingBlock = false
      else continue
    }
    out.push(line)
  }
  if (dupes > 0) out.push(`[deduplicated ${dupes} repeated TS diagnostics]`)
  return collapseRepeats(out).join('\n')
}

function filterGitOutput(subcmd: string, text: string, maxChars: number): string {
  const lines = text.split(/\r?\n/)
  if (subcmd === 'status' && lines.length > 50) {
    return [...lines.slice(0, 42), `... [${lines.length - 42} more status lines omitted]`].join('\n')
  }
  if (subcmd === 'log' && lines.length > 60) {
    return [...lines.slice(0, 50), `... [${lines.length - 50} more log lines omitted]`].join('\n')
  }
  if (subcmd === 'diff' && text.length > maxChars) {
    const headers = lines.filter(l => /^(?:diff --git|---|\+\+\+|@@)/.test(l))
    const headerBlock = headers.slice(0, 40).join('\n')
    const budget = Math.max(200, maxChars - headerBlock.length - 80)
    return `${headerBlock}\n... [diff truncated, ${text.length} total chars] ...\n${clipHeadTail(text, budget)}`
  }
  return text
}

/** 入模前裁剪命令输出（只压缩测试绿灯/重复诊断/超长 Git 与日志，保留失败栈与关键计数）。 */
export function filterCommandOutput(command: string, output: string, maxChars = 12_000): string {
  if (!output) return output
  const clean = output.replace(ANSI_RE, '')
  let filtered = clean
  if (TEST_CMD_RE.test(command)) filtered = filterTestOutput(clean)
  else if (TSC_CMD_RE.test(command)) filtered = filterTscOutput(clean)
  else {
    const gitMatch = GIT_CMD_RE.exec(command)
    if (gitMatch) filtered = filterGitOutput(gitMatch[1]!.toLowerCase(), clean, maxChars)
    else filtered = collapseRepeats(clean.split(/\r?\n/)).join('\n')
  }
  return clipHeadTail(filtered, maxChars)
}
