/** 跨执行器交接结构化上下文打包：汇总 live Git Diff 摘要、目标、失败工具/假设/验收项与近期对话。 */
import { existsSync } from 'node:fs'
import { redactValue } from '../../spine/redact.ts'
import { collectStructuredTaskDiff, type StructuredTaskDiff } from '../git-delivery-ops.ts'
import type { HandoffPackMeta, StoredTimelineRow, ThreadRecord } from './types.ts'

const MAX_DIFF_DIGEST_CHARS = 2400
const EMPTY_DIFF: StructuredTaskDiff = { forkPoint: null, baseBranch: null, totalAdditions: 0, totalDeletions: 0, files: [] }

function clip(text: string, max: number): string {
  const s = text.trim()
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`
}

function buildDiffDigest(diff: StructuredTaskDiff): string {
  if (!diff.files.length) return ''
  const chunks: string[] = []
  let len = 0
  for (const f of diff.files) {
    const hunkIdx = f.patch.indexOf('@@')
    const body = (hunkIdx >= 0 ? f.patch.slice(hunkIdx) : f.patch).trim()
    const head = `### ${f.status} ${f.path} (+${f.additions}/-${f.deletions})`
    const sec = body ? `${head}\n${clip(body, 600)}` : head
    if (len + sec.length + 2 > MAX_DIFF_DIGEST_CHARS) {
      const rem = MAX_DIFF_DIGEST_CHARS - len - 12
      if (rem > 40) chunks.push(`${sec.slice(0, rem)}\n…(已截断)`)
      else chunks.push('…(其余改动已截断)')
      break
    }
    chunks.push(sec)
    len += sec.length + 2
  }
  const redacted = redactValue(chunks.join('\n\n')).value
  return redacted.length <= MAX_DIFF_DIGEST_CHARS
    ? redacted
    : `${redacted.slice(0, MAX_DIFF_DIGEST_CHARS - 6)}\n…(已截断)`
}

function extractGoals(thread: ThreadRecord, rows: readonly StoredTimelineRow[]): string[] {
  const userTurns = rows
    .filter(r => r.item.kind === 'user_message' && r.item.origin !== 'handoff' && r.item.origin !== 'persistent')
    .map(r => (r.item.kind === 'user_message' ? r.item.text.trim() : ''))
    .filter(Boolean)
  const fallbackTurns = userTurns.length > 0 ? userTurns : rows
    .filter(r => r.item.kind === 'user_message')
    .map(r => (r.item.kind === 'user_message' ? r.item.text.trim() : ''))
    .filter(Boolean)
  const goals: string[] = []
  if (thread.persistent?.goal?.trim()) goals.push(`持续目标：${clip(thread.persistent.goal, 240)}`)
  if (fallbackTurns[0]) goals.push(`原始诉求：${clip(fallbackTurns[0], 240)}`)
  if (fallbackTurns.length > 1) goals.push(`最新用户指令：${clip(fallbackTurns[fallbackTurns.length - 1]!, 240)}`)
  return goals
}

function extractFailures(thread: ThreadRecord, rows: readonly StoredTimelineRow[]): string[] {
  const out: string[] = []
  if (thread.lastError?.trim()) out.push(`线程末次错误：${clip(thread.lastError, 200)}`)
  const failedTools = rows
    .filter(r => r.item.kind === 'tool_call' && r.item.status === 'failed')
    .slice(-4)
  for (const r of failedTools) {
    if (r.item.kind !== 'tool_call') continue
    const detail = r.item.outputPreview?.trim() || r.item.summary?.trim() || 'failed'
    out.push(`工具失败 ${r.item.name}: ${clip(detail, 160)}`)
  }
  const errItems = rows.filter(r => r.item.kind === 'error').slice(-2)
  for (const r of errItems) {
    if (r.item.kind === 'error' && r.item.message.trim()) out.push(`运行异常：${clip(r.item.message, 160)}`)
  }
  return out
}

function extractFailedAcceptance(thread: ThreadRecord): string[] {
  const rep = thread.persistent?.latestAcceptanceReport
  if (!rep) return []
  const items = rep.items
    .filter(it => it.status === 'fail' || it.status === 'unmeasured' || it.status === 'non_discriminative')
    .map(it => `[${it.status}] ${it.id}: ${clip(it.criterion, 100)}${it.fixInstruction ? ` -> ${clip(it.fixInstruction, 100)}` : it.evidence ? ` (${clip(it.evidence, 80)})` : ''}`)
  for (const tb of rep.tamperBlockers ?? []) items.push(`[tampered] ${clip(tb, 140)}`)
  return items
}

export async function buildStructuredHandoffPack(opts: {
  readonly thread: ThreadRecord
  readonly rows: readonly StoredTimelineRow[]
  readonly note?: string
}): Promise<{ readonly summary: string; readonly prompt: string; readonly pack: HandoffPackMeta }> {
  const { thread, rows } = opts
  const note = opts.note?.trim() ?? ''
  const diff = thread.workDir && existsSync(thread.workDir)
    ? await collectStructuredTaskDiff(thread.workDir, thread.baseBranch).catch(() => EMPTY_DIFF)
    : EMPTY_DIFF
  const changedFiles = diff.files.map(f => f.path)
  const digest = buildDiffDigest(diff)
  const failedItems = extractFailedAcceptance(thread).map(s => redactValue(s).value)
  const pack: HandoffPackMeta = {
    changedFiles,
    additions: diff.totalAdditions,
    deletions: diff.totalDeletions,
    ...(failedItems.length ? { failedItems } : {}),
  }

  const goals = extractGoals(thread, rows)
  const failures = extractFailures(thread, rows)
  const hypotheses = (thread.persistent?.failedHypotheses ?? []).filter(Boolean)
  const dialogue = rows
    .flatMap(r => (r.item.kind === 'user_message' ? [`用户: ${clip(r.item.text, 220)}`] : r.item.kind === 'assistant_message' ? [`助手: ${clip(r.item.text, 260)}`] : []))
    .slice(-6)

  const sections: string[] = []
  if (goals.length) sections.push(`## 任务目标\n${goals.map(g => `- ${g}`).join('\n')}`)
  if (changedFiles.length) {
    sections.push(`## 当前工作区改动 (${changedFiles.length} 文件, +${diff.totalAdditions}/-${diff.totalDeletions})\n文件列表：${changedFiles.join(', ')}${digest ? `\n\n${digest}` : ''}`)
  }
  if (failures.length) sections.push(`## 近期失败与报错\n${failures.map(f => `- ${f}`).join('\n')}`)
  if (hypotheses.length) sections.push(`## 已验证失败的尝试\n${hypotheses.map(h => `- ${h}`).join('\n')}`)
  if (failedItems.length) sections.push(`## 未通过/未测验收项\n${failedItems.map(i => `- ${i}`).join('\n')}`)
  if (dialogue.length) sections.push(`## 近期对话摘要\n${dialogue.join('\n')}`)
  if (note) sections.push(`## 老板交接指示\n${note}`)

  const hasContext = sections.length > 0
  const prompt = hasContext
    ? redactValue(`[跨执行器交接上下文：原执行器 ${thread.harness}，工作目录 ${thread.workDir}]\n\n${sections.join('\n\n')}${note ? '' : '\n\n请基于以上上下文与工作区改动继续推进交付。'}`).value
    : ''
  const statDesc = changedFiles.length ? `改动 ${changedFiles.length} 文件 +${diff.totalAdditions}/-${diff.totalDeletions}` : thread.workDir
  const summary = redactValue(note || `从 ${thread.harness} 交接（${statDesc}）`).value
  return { summary, prompt, pack }
}
