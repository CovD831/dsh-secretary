/** 只读本机历史会话发现器（对标 Paseo import-sessions & Codeg）：安全扫描 ~/.claude/projects 与 ~/.codex/sessions，严禁写入原目录。 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { redactValue } from '../spine/redact.ts'
import type { WorkspaceDef } from '../workspaces/types.ts'
import { classifyToolCategory, type ThreadTimelineItem } from './direct-threads/types.ts'

export interface ImportableSessionEntry {
  readonly provider: 'claude' | 'codex'
  readonly sessionId: string
  readonly filePath: string
  readonly cwd?: string
  readonly workspaceId?: string
  readonly title: string
  readonly model?: string
  readonly gitBranch?: string
  readonly updatedAt: string
  readonly messageCount: number
}

const MAX_SCAN_FILES = 500
const MAX_LINE_BYTES = 1_500_000
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const blk of content) {
    if (!isRec(blk)) continue
    if ((blk.type === 'text' || blk.type === 'input_text' || blk.type === 'output_text') && typeof blk.text === 'string') {
      parts.push(blk.text)
    }
  }
  return parts.join('\n').trim()
}

function cleanTitle(raw: string): string {
  const scrubbed = String(redactValue(raw).value)
  const line = scrubbed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return line.slice(0, 96) || '未命名历史会话'
}

function collectJsonlFiles(rootDir: string, maxFiles = MAX_SCAN_FILES): Array<{ path: string; mtimeMs: number }> {
  if (!existsSync(rootDir)) return []
  const out: Array<{ path: string; mtimeMs: number }> = []
  const stack: string[] = [rootDir]
  while (stack.length > 0 && out.length < maxFiles * 2) {
    const dir = stack.pop()!
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (ent.name.startsWith('.') && ent.name !== '.') continue
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        if (ent.name !== 'subagents') stack.push(full)
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try { out.push({ path: full, mtimeMs: statSync(full).mtimeMs }) } catch { /* ignore */ }
      }
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out.slice(0, maxFiles)
}

function matchWorkspaceId(cwd: string | undefined, workspaces: readonly WorkspaceDef[]): string | undefined {
  if (!cwd) return undefined
  const norm = resolve(cwd)
  for (const ws of workspaces) {
    const repo = resolve(ws.repository)
    if (norm === repo || norm.startsWith(`${repo}/`)) return ws.id
  }
  return undefined
}

function parseClaudeSummary(filePath: string, mtimeMs: number, workspaces: readonly WorkspaceDef[]): ImportableSessionEntry | undefined {
  let raw: string
  try { raw = readFileSync(filePath, 'utf8') } catch { return undefined }
  const lines = raw.split(/\r?\n/)
  let sessionId = basename(filePath, '.jsonl')
  let cwd: string | undefined
  let gitBranch: string | undefined
  let model: string | undefined
  let firstTitle: string | undefined
  let messageCount = 0

  for (const line of lines) {
    if (!line || line.length > MAX_LINE_BYTES || !line.trim().startsWith('{')) continue
    let j: unknown
    try { j = JSON.parse(line) } catch { continue }
    if (!isRec(j) || j.isSidechain === true) continue
    if (!cwd) cwd = asStr(j.cwd)
    if (!gitBranch) gitBranch = asStr(j.gitBranch)
    const sid = asStr(j.sessionId)
    if (sid) sessionId = sid
    if (j.type === 'user' && isRec(j.message) && j.message.role === 'user') {
      const txt = extractTextContent(j.message.content)
      if (txt) {
        messageCount += 1
        if (!firstTitle) firstTitle = cleanTitle(txt)
      }
    } else if (j.type === 'assistant' && isRec(j.message)) {
      if (!model) model = asStr(j.message.model)
      if (extractTextContent(j.message.content)) messageCount += 1
    }
  }
  if (!firstTitle && messageCount === 0) return undefined
  return {
    provider: 'claude',
    sessionId,
    filePath,
    ...(cwd ? { cwd } : {}),
    workspaceId: matchWorkspaceId(cwd, workspaces),
    title: firstTitle ?? `Claude · ${sessionId.slice(0, 8)}`,
    ...(model ? { model } : {}),
    ...(gitBranch ? { gitBranch } : {}),
    updatedAt: new Date(mtimeMs).toISOString(),
    messageCount,
  }
}

function parseCodexSummary(filePath: string, mtimeMs: number, workspaces: readonly WorkspaceDef[]): ImportableSessionEntry | undefined {
  let raw: string
  try { raw = readFileSync(filePath, 'utf8') } catch { return undefined }
  const lines = raw.split(/\r?\n/)
  let sessionId = basename(filePath, '.jsonl')
  let cwd: string | undefined
  let model: string | undefined
  let firstTitle: string | undefined
  let messageCount = 0

  for (const line of lines) {
    if (!line || line.length > MAX_LINE_BYTES || !line.trim().startsWith('{')) continue
    let j: unknown
    try { j = JSON.parse(line) } catch { continue }
    if (!isRec(j)) continue
    const pay = isRec(j.payload) ? j.payload : undefined
    if (j.type === 'session_meta' && pay) {
      sessionId = asStr(pay.id) ?? sessionId
      cwd = asStr(pay.cwd) ?? cwd
      model = asStr(pay.model) ?? model
    } else if (j.type === 'turn_context' && pay) {
      cwd = asStr(pay.cwd) ?? cwd
      model = asStr(pay.model) ?? model
    } else if (j.type === 'response_item' && pay && (pay.role === 'user' || pay.role === 'assistant')) {
      const txt = extractTextContent(pay.content)
      if (txt) {
        messageCount += 1
        if (pay.role === 'user' && !firstTitle) firstTitle = cleanTitle(txt)
      }
    }
  }
  if (!firstTitle && messageCount === 0) return undefined
  return {
    provider: 'codex',
    sessionId,
    filePath,
    ...(cwd ? { cwd } : {}),
    workspaceId: matchWorkspaceId(cwd, workspaces),
    title: firstTitle ?? `Codex · ${sessionId.slice(0, 8)}`,
    ...(model ? { model } : {}),
    updatedAt: new Date(mtimeMs).toISOString(),
    messageCount,
  }
}

export function listImportableSessions(opts?: {
  readonly homeDir?: string
  readonly workspaces?: readonly WorkspaceDef[]
  readonly workspaceId?: string
  readonly provider?: 'claude' | 'codex'
  readonly query?: string
  readonly limit?: number
}): ImportableSessionEntry[] {
  const home = opts?.homeDir ?? homedir()
  const workspaces = opts?.workspaces ?? []
  const items: ImportableSessionEntry[] = []

  if (!opts?.provider || opts.provider === 'claude') {
    for (const f of collectJsonlFiles(join(home, '.claude', 'projects'), MAX_SCAN_FILES)) {
      const parsed = parseClaudeSummary(f.path, f.mtimeMs, workspaces)
      if (parsed) items.push(parsed)
    }
  }
  if (!opts?.provider || opts.provider === 'codex') {
    for (const f of collectJsonlFiles(join(home, '.codex', 'sessions'), MAX_SCAN_FILES)) {
      const parsed = parseCodexSummary(f.path, f.mtimeMs, workspaces)
      if (parsed) items.push(parsed)
    }
  }

  const q = opts?.query?.trim().toLowerCase()
  const filtered = items.filter(it => {
    if (opts?.workspaceId && it.workspaceId !== opts.workspaceId) return false
    if (q && !`${it.title} ${it.cwd ?? ''} ${it.sessionId} ${it.gitBranch ?? ''}`.toLowerCase().includes(q)) return false
    return true
  })
  filtered.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  return filtered.slice(0, Math.max(1, Math.min(200, opts?.limit ?? 50)))
}

export function readImportableSessionTimeline(entry: ImportableSessionEntry, maxItems = 120): ThreadTimelineItem[] {
  let raw: string
  try { raw = readFileSync(entry.filePath, 'utf8') } catch { return [] }
  const out: ThreadTimelineItem[] = []
  let seq = 0

  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.length > MAX_LINE_BYTES || !line.trim().startsWith('{')) continue
    let j: unknown
    try { j = JSON.parse(line) } catch { continue }
    if (!isRec(j)) continue
    const ts = asStr(j.timestamp) ?? entry.updatedAt

    if (entry.provider === 'claude') {
      if (j.isSidechain === true) continue
      if (j.type === 'user' && isRec(j.message) && j.message.role === 'user') {
        const txt = extractTextContent(j.message.content)
        if (txt) out.push({ id: `imp-${++seq}`, kind: 'user_message', createdAt: ts, text: String(redactValue(txt).value) })
      } else if (j.type === 'assistant' && isRec(j.message) && Array.isArray(j.message.content)) {
        for (const blk of j.message.content) {
          if (!isRec(blk)) continue
          if (blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
            out.push({ id: `imp-${++seq}`, kind: 'assistant_message', createdAt: ts, text: String(redactValue(blk.text).value), harness: 'claude' })
          } else if (blk.type === 'tool_use' && typeof blk.name === 'string') {
            out.push({ id: `imp-${++seq}`, kind: 'tool_call', createdAt: ts, callId: asStr(blk.id), name: blk.name, category: classifyToolCategory(blk.name), status: 'completed', summary: isRec(blk.input) ? String(redactValue(JSON.stringify(blk.input).slice(0, 140)).value) : undefined })
          }
        }
      }
    } else if (entry.provider === 'codex' && j.type === 'response_item' && isRec(j.payload)) {
      const txt = extractTextContent(j.payload.content)
      if (!txt) continue
      if (j.payload.role === 'user') out.push({ id: `imp-${++seq}`, kind: 'user_message', createdAt: ts, text: String(redactValue(txt).value) })
      else if (j.payload.role === 'assistant') out.push({ id: `imp-${++seq}`, kind: 'assistant_message', createdAt: ts, text: String(redactValue(txt).value), harness: 'codex' })
    }
  }
  return out.slice(-maxItems)
}
