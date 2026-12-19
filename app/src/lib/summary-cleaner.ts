/** 无损三层信息清洗器（L1 一句扫描 → L2 结构化简报 → L3 原始底稿），绝不丢弃任何真源数据。 */
import type { TaskRecord } from '../types.ts'
export { buildTraceSteps, formatDuration, formatRelativeTime, formatTaskStatus, type TraceStepView } from './task-trace.ts'

const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/
const FILLER_PREFIX_RE = /^(?:(?:好的|明白|收到|当然)[，,\s]*)?(?:I['’]?ll\s+[^.!?\n]{2,110}[.!?]|Let\s+me\s+[^.!?\n]{2,110}[.!?]|Now\s+\w+ing\s+[^.!?\n]{2,110}[.!?]|First[,\s]+I['’]?ll\s+[^.!?\n]{2,100}[.!?]|No\s+shell\s+tool\s+is\s+available[^.\n]{0,140}[.!?]|我(?:会|先|来|将)[^。！？\n]{2,70}[。！]|先并行[^。！？\n]{2,60}[。！]|接下来[^。！？\n]{2,60}[。！])\s*/i
const CONCLUSION_HEAD_RE = /^#{1,4}\s*(?:[一二三四五\d]+[、.\s]*)?(?:结论|总结|核心结论|摘要|概览|TL;DR)\b/i
const BOILERPLATE_LEAD_RE = /^(?:已完成(?:只读)?(?:检查|排查|核查|扫描|分析)[^。\n]{0,36}[。！]?|未做任何修改[。！]?|只读检查完成[^。\n]{0,30}[。！]?|验证命令[：:]\s*\d+\/\d+\s*通过)(?:\s*(?:未做任何修改[。！]?|回报如下[：:]?|结果如下[：:]?|摘要如下[：:]?|如下[：:]?))*$/i
const INLINE_CONCLUSION_RE = /^(?:核心)?结论[：:]\s*(.+)$/
const PHASE_LABELS: Record<string, string> = {
  running: '运行中',
  provisioning: '准备工作区',
  preparing: '初始化环境',
  diff_review: '复核变更',
  distilling: '提炼简报',
  waiting_quota: '等待配额',
  verifying: '验证中',
  settling: '收尾中',
  reworking: '返工修改',
  queued: '排队中',
  paused: '已暂停',
}

export interface StructuredTaskBrief {
  readonly source: 'distilled' | 'structured' | 'error' | 'empty'
  readonly headline: string
  readonly bullets: readonly string[]
  readonly caveat?: string
  readonly cleanMarkdown: string
  readonly rawMarkdown: string
  readonly hasFullReport: boolean
}

export interface TaskGroups {
  readonly attention: readonly TaskRecord[]
  readonly running: readonly TaskRecord[]
  readonly review: readonly TaskRecord[]
  readonly completed: readonly TaskRecord[]
}

const NARRATION_PARA_RE = /(?:^|\s)(?:I['’]?ll\b|Let me\b|Now \w+ing\b|No shell tool is available|我(?:会|先|来|将)(?:进行|并行|按你的要求|梳理|确认|探索|查看|读取|扫描|检查|分析|定位|深挖|开始)|先并行)/i

export function stripFillerPreamble(raw: string): string {
  let out = raw
    .replace(/\r\n/g, '\n')
    .replace(/\s*\bSTEER_ACK\b\s*$/g, '')
    .replace(/([。！？.!?])\s*(#{1,4}\s)/g, '$1\n\n$2')
    .trim()
  const headingIdx = out.search(/(?:^|\n)#{1,3}\s+/)
  if (headingIdx > 0 && headingIdx < 750) {
    const pre = out.slice(0, headingIdx).trim()
    if (NARRATION_PARA_RE.test(pre)) out = out.slice(headingIdx).trim()
  }
  const paras = out.split(/\n{2,}/)
  while (paras.length > 1) {
    const head = paras[0]!.trim()
    if (head.length <= 260 && !/^(?:#{1,4}\s|[-*+]\s|\d+[.)]\s|\|)/.test(head) && NARRATION_PARA_RE.test(head)) {
      paras.shift()
    } else break
  }
  out = paras.join('\n\n').trim()
  for (let i = 0; i < 6; i += 1) {
    const next = out.replace(FILLER_PREFIX_RE, '').trim()
    if (!next || next === out) break
    out = next
  }
  return out
}

export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s*/gm, '')
    .replace(/^(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[\s(（])__([^_\n]+)__(?=$|[\s.,;:!?。，；：！？)）])/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function clipSentence(text: string, maxLen = 108): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`
}

export function formatTaskError(raw: string): string {
  const text = raw.trim()
  if (!text) return '任务执行失败'
  const codeMatch = /\((\d{3})\)/.exec(text)
  const jsonStart = text.indexOf('{')
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart)) as { message?: string; error?: { message?: string } | string }
      const msg = typeof parsed.message === 'string'
        ? parsed.message
        : typeof parsed.error === 'string'
          ? parsed.error
          : typeof parsed.error?.message === 'string' ? parsed.error.message : ''
      if (msg) return clipSentence(`上游接口异常${codeMatch ? ` (${codeMatch[1]})` : ''}：${msg}`, 110)
    } catch { /* fall back to clean first line */ }
  }
  return clipSentence(stripInlineMarkdown(text.split(/\r?\n/)[0] ?? text), 110)
}

function parseTableRows(lines: readonly string[], keepCode = false): string[][] {
  const rows: string[][] = []
  const cleanCell = (raw: string) => keepCode
    ? raw.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\s+/g, ' ').trim()
    : stripInlineMarkdown(raw)
  for (let i = 0; i < lines.length; i += 1) {
    const cur = lines[i]!.trim()
    if (!cur.includes('|')) continue
    if (TABLE_SEP_RE.test(cur)) continue
    if (i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!.trim())) { i += 1; continue }
    const cells = cur.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cleanCell).filter(Boolean)
    if (cells.length >= 2) rows.push(cells)
  }
  return rows
}

function formatTableRowSummary(cells: readonly string[]): string {
  const start = /^\d+$/.test(cells[0] ?? '') && cells.length >= 3 ? 1 : 0
  const main = cells[start] ?? ''
  const detail = cells[start + 1]
  return detail ? `${main}（${clipSentence(detail, 48)}）` : main
}

export function extractL1Conclusion(task: TaskRecord): string {
  if (task.status === 'failed' || task.status === 'error') {
    return formatTaskError(task.error || task.delivery?.summary || '任务执行失败')
  }
  if (task.status === 'cancelled' || task.status === 'aborted') {
    return formatTaskError(task.error || '任务已中断或取消')
  }
  if (task.status === 'running') {
    if (!task.phase || task.phase === 'running') return '后台子代理执行中…'
    const label = PHASE_LABELS[task.phase]
    return label ? `执行中 · ${label}` : '执行中'
  }
  if (task.status === 'queued' || task.status === 'pending') return '排队等待执行中…'
  if (task.status === 'waiting_approval') return '等待你的审批裁决后继续推进'
  if (task.status === 'waiting_quota') return '等待模型配额恢复后继续'

  const brief = task.delivery?.brief?.trim() ?? ''
  if (brief && task.delivery?.briefStatus === 'ready') {
    const cleanBrief = stripFillerPreamble(brief)
    const briefLines = cleanBrief.split(/\r?\n/).map(l => stripInlineMarkdown(l)).filter(l => Boolean(l) && !BOILERPLATE_LEAD_RE.test(l))
    const concLine = briefLines.find(l => INLINE_CONCLUSION_RE.test(l))
    if (concLine) return clipSentence(concLine, 108)
    const first = briefLines[0] ?? '', second = briefLines[1] ?? ''
    if (first && first.length <= 16 && /[:：]$/.test(first) && second) return clipSentence(`${first}${second}`, 108)
    if (first) return clipSentence(first, 108)
  }

  const cleaned = stripFillerPreamble(task.delivery?.summary ?? brief)
  if (!cleaned) {
    const fc = task.delivery?.changedFiles?.length ?? 0
    return fc > 0 ? `已修改 ${fc} 个文件，点击查看变更详情` : '任务已完成，点击查看执行轨迹'
  }

  const lines = cleaned.split('\n').map(l => l.trim())
  const inlineConc = lines.slice(0, 6).map(stripInlineMarkdown).find(l => INLINE_CONCLUSION_RE.test(l))
  if (inlineConc) return clipSentence(inlineConc, 108)
  const concIdx = lines.findIndex(l => CONCLUSION_HEAD_RE.test(l))
  if (concIdx >= 0) {
    for (let i = concIdx + 1; i < lines.length; i += 1) {
      const ln = lines[i]!
      if (!ln || TABLE_SEP_RE.test(ln) || ln.startsWith('```')) continue
      if (ln.startsWith('#')) break
      return clipSentence(stripInlineMarkdown(ln), 108)
    }
  }

  const tableRows = parseTableRows(lines.slice(0, 24))
  if (tableRows.length > 0 && lines.slice(0, 5).some(l => l.includes('|'))) {
    const lead = formatTableRowSummary(tableRows[0]!)
    return clipSentence(`发现 ${tableRows.length} 项要点，首项：${lead}`, 108)
  }

  let inFence = false
  let fallbackHeading = ''
  for (const ln of lines) {
    if (ln.startsWith('```')) { inFence = !inFence; continue }
    if (inFence || !ln || TABLE_SEP_RE.test(ln)) continue
    if (/^#{1,4}\s+/.test(ln) || /^\*\*\d+[.、]\s*[^*]+\*\*$/.test(ln)) {
      if (!fallbackHeading) fallbackHeading = stripInlineMarkdown(ln)
      continue
    }
    if (ln.startsWith('>') || ln.startsWith('⚠️') || /^(?:说明|前置说明|注意)[：:]/.test(ln)) continue
    const plain = stripInlineMarkdown(ln)
    if (BOILERPLATE_LEAD_RE.test(plain)) continue
    if (plain.length >= 8) return clipSentence(plain, 108)
  }
  return clipSentence(fallbackHeading || stripInlineMarkdown(lines[0] ?? ''), 108)
}

export function extractL2Brief(task: TaskRecord): StructuredTaskBrief {
  const rawMarkdown = (task.delivery?.summary ?? '').trim()
  const cleanMarkdown = stripFillerPreamble(rawMarkdown)

  if (task.status === 'failed' || task.status === 'error') {
    const rawErr = (task.error || rawMarkdown || '任务执行失败').trim()
    return {
      source: 'error',
      headline: formatTaskError(rawErr),
      bullets: rawErr !== formatTaskError(rawErr) ? [`原始错误已完整保留，可切换「完整报告 / 无损轨迹」排查`] : [],
      cleanMarkdown: rawErr,
      rawMarkdown: rawErr,
      hasFullReport: rawErr.length > 100,
    }
  }

  const readyBrief = task.delivery?.briefStatus === 'ready' ? stripFillerPreamble(task.delivery?.brief ?? '') : ''
  if (readyBrief) {
    const lines = readyBrief.split('\n').map(l => l.trim()).filter(Boolean)
    const headline = stripInlineMarkdown(lines[0] ?? '')
    const bullets: string[] = []
    let caveat: string | undefined
    for (const ln of lines.slice(1)) {
      const body = ln.replace(/^(?:[-*+]|\d+[.)])\s+/, '').trim()
      if (!body) continue
      if (/^(?:风险|偏差项|注意|⚠️)/.test(body) && !caveat) { caveat = body; continue }
      bullets.push(body)
    }
    return {
      source: 'distilled',
      headline: headline || extractL1Conclusion(task),
      bullets: bullets.slice(0, 6),
      ...(caveat ? { caveat } : {}),
      cleanMarkdown: cleanMarkdown || readyBrief,
      rawMarkdown: rawMarkdown || readyBrief,
      hasFullReport: rawMarkdown.length > readyBrief.length + 80,
    }
  }

  if (!cleanMarkdown) {
    return { source: 'empty', headline: extractL1Conclusion(task), bullets: [], cleanMarkdown: '', rawMarkdown, hasFullReport: false }
  }

  const headline = extractL1Conclusion(task)
  const lines = cleanMarkdown.split('\n').map(l => l.trim())
  const bullets: string[] = []
  let caveat: string | undefined
  let inFence = false

  for (const row of parseTableRows(lines, true).slice(0, 5)) {
    bullets.push(clipSentence(formatTableRowSummary(row), 140))
  }

  for (const ln of lines) {
    if (ln.startsWith('```')) { inFence = !inFence; continue }
    if (inFence || !ln || ln.includes('|') || TABLE_SEP_RE.test(ln)) continue
    if ((ln.startsWith('⚠️') || /^>?\s*(?:风险|前置说明|注意|说明)[：:]/.test(ln)) && !caveat) {
      caveat = clipSentence(stripInlineMarkdown(ln), 150)
      continue
    }
    if (/^(?:[-*+]|\d+[.)])\s+/.test(ln) && bullets.length < 5) {
      const body = ln.replace(/^(?:[-*+]|\d+[.)])\s+/, '').trim()
      const plain = stripInlineMarkdown(body)
      if (plain.length >= 6 && !headline.includes(plain.slice(0, 24))) bullets.push(clipSentence(body, 140))
    }
  }

  if (bullets.length === 0) {
    for (const ln of lines) {
      if (ln.startsWith('```') || TABLE_SEP_RE.test(ln) || ln.includes('|') || !ln) continue
      if (/^#{2,4}\s+/.test(ln) && bullets.length < 5) {
        const heading = stripInlineMarkdown(ln)
        if (heading && !headline.includes(heading)) bullets.push(heading)
      }
    }
  }

  return {
    source: 'structured',
    headline,
    bullets: bullets.slice(0, 5),
    ...(caveat ? { caveat } : {}),
    cleanMarkdown,
    rawMarkdown,
    hasFullReport: rawMarkdown.length > 260,
  }
}

export function isTaskUnmergedWorktree(t: TaskRecord): boolean {
  return t.status === 'completed' && t.editMode === 'worktree' && Boolean(t.branch) && !t.worktreeMergedAt && !t.worktreeCleanedAt
}

export function canMergeTaskWorktree(t: TaskRecord): boolean {
  if (isTaskUnmergedWorktree(t)) return true
  const rep = t.delivery?.acceptanceReport
  return t.status === 'failed' && t.editMode === 'worktree' && Boolean(t.branch) && !t.worktreeMergedAt && !t.worktreeCleanedAt
    && (t.delivery?.changedFiles?.length ?? 0) > 0 && rep?.haltedReason === 'unmeasured'
    && !(rep.tamperBlockers?.length) && t.delivery?.diffReview?.kind !== 'deny'
}

export function classifyTaskGroups(tasks: readonly TaskRecord[]): TaskGroups {
  const sorted = [...tasks].sort((a, b) => (b.endedAt ?? b.createdAt).localeCompare(a.endedAt ?? a.createdAt))
  const attention: TaskRecord[] = []
  const running: TaskRecord[] = []
  const review: TaskRecord[] = []
  const completed: TaskRecord[] = []
  for (const t of sorted) {
    if (t.status === 'failed' || t.status === 'error' || t.status === 'waiting_approval' || t.status === 'waiting_quota') attention.push(t)
    else if (t.status === 'running' || t.status === 'queued' || t.status === 'pending') running.push(t)
    else if (isTaskUnmergedWorktree(t)) review.push(t)
    else completed.push(t)
  }
  return { attention, running, review, completed }
}
