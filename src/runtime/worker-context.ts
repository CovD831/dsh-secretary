/** Worker/直连上下文预算：1-Hop 胶囊、M3 踩坑注入、双水位遮罩、grep/find 预算与自适应思考档。 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  createFindToolDefinition, createGrepToolDefinition, truncateHead,
  type InlineExtension, type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import { assembleCapsule } from '../context/capsule.ts'
import { sliceWorkspaceContext } from '../context/slicer.ts'
import type { PitfallNote } from '../context/types.ts'
import { loadWorkspacePitfallNotes } from '../memory/lifecycle.ts'

export const DEFAULT_CAPSULE_MAX_BYTES = 4 * 1024
export const DEFAULT_MASK_SOFT_CHARS = 120_000
export const DEFAULT_MASK_HARD_CHARS = 220_000
export const CAPSULE_ADVISORY_HEADER = '[Auxiliary Coding Context — advisory only, verify against live files]'
export const DIRECT_PITFALL_HEADER = '[工作区历史踩坑提醒 — 仅作先验参考，请以实时文件为准]'

export const SEARCH_LIMITS = {
  readonly: { maxLines: 80, maxBytes: 8192 },
  coding: { maxLines: 120, maxBytes: 12288 },
} as const

export type WorkerThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

const PATH_TOKEN_RE = /(?:^|[\s`"'(])([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]{1,8})/g
const CODING_SKILL_RE = /(?:^|[\/_-])(?:coding|code-edit|implement|refactor|git-commit|write-code|patch|tdd-fix)(?:[\/_.-]|$)/i
const HEAVY_TASK_RE = /(?:重构|架构|竞态|死锁|并发|安全|迁移|根因|深挖|跨模块|refactor|architect|race|deadlock|security|migrat)/i
const TRIVIAL_TASK_RE = /(?:typo|文案|错别字|注释|改名|rename|readme|文档)/i
const THINKING_MAP: Record<string, WorkerThinkingLevel> = {
  low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh',
}

export interface CodingContextCapsuleInput {
  readonly workDir: string
  readonly prompt: string
  readonly declaredPaths?: readonly string[]
  readonly memoryDir?: string
  readonly workspaceKey?: string
  readonly maxBytes?: number
}

export interface CodingContextCapsuleResult {
  readonly text: string
  readonly usedBytes: number
  readonly budgetBytes: number
  readonly overflow: boolean
  readonly pitfallCount: number
  readonly warning?: string
}

function extractPromptPaths(prompt: string): string[] {
  const found: string[] = []
  let m: RegExpExecArray | null
  PATH_TOKEN_RE.lastIndex = 0
  while ((m = PATH_TOKEN_RE.exec(prompt)) !== null) {
    if (m[1] && !found.includes(m[1])) found.push(m[1])
  }
  return found
}

async function safeLoadPitfalls(memoryDir: string | undefined, wsKey: string): Promise<PitfallNote[]> {
  if (!memoryDir || !existsSync(memoryDir)) return []
  const safeKey = wsKey.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!safeKey) return []
  try { return await loadWorkspacePitfallNotes(memoryDir, safeKey) } catch { return [] }
}

export async function buildCodingContextCapsule(input: CodingContextCapsuleInput): Promise<CodingContextCapsuleResult> {
  const maxBytes = Math.max(512, input.maxBytes ?? DEFAULT_CAPSULE_MAX_BYTES)
  const headerBytes = Buffer.byteLength(`${CAPSULE_ADVISORY_HEADER}\n`, 'utf8')
  const entryFiles = [...new Set([...(input.declaredPaths ?? []), ...extractPromptPaths(input.prompt)])].slice(0, 12)
  const wsKey = input.workspaceKey ?? basename(input.workDir)
  const pitfallNotes = await safeLoadPitfalls(input.memoryDir, wsKey)

  try {
    const slice = await sliceWorkspaceContext({
      workspaceRoot: input.workDir, entryFiles, queryText: input.prompt, pitfallNotes,
    })
    const capsule = assembleCapsule(slice, Math.max(256, maxBytes - headerBytes), { omitTargetContents: true })
    const body = capsule.text.trim()
    const text = body ? `${CAPSULE_ADVISORY_HEADER}\n${body}` : ''
    return {
      text, usedBytes: text ? Buffer.byteLength(text, 'utf8') : 0,
      budgetBytes: maxBytes, overflow: capsule.overflow, pitfallCount: capsule.matchedPitfalls.length,
    }
  } catch (err) {
    return {
      text: '', usedBytes: 0, budgetBytes: maxBytes, overflow: false, pitfallCount: 0,
      warning: err instanceof Error ? err.message : String(err),
    }
  }
}

/** 为直连会话构造静态 M3 踩坑附加段（仅会话创建时注入一次，不破坏 KV Cache 前缀）。 */
export async function buildWorkspacePitfallAppend(
  memoryDir: string | undefined,
  workspaceKey: string | undefined,
  maxBytes = 1200,
): Promise<string> {
  if (!workspaceKey) return ''
  const notes = await safeLoadPitfalls(memoryDir, workspaceKey)
  if (notes.length === 0) return ''
  const lines: string[] = [DIRECT_PITFALL_HEADER]
  let used = Buffer.byteLength(`${DIRECT_PITFALL_HEADER}\n`, 'utf8')
  for (const n of notes.slice(0, 8)) {
    const item = `- ${n.content.replace(/\s+/g, ' ').trim().slice(0, 180)}`
    const b = Buffer.byteLength(`${item}\n`, 'utf8')
    if (used + b > maxBytes) break
    lines.push(item)
    used += b
  }
  return lines.length > 1 ? lines.join('\n') : ''
}

export interface MaskToolOutputsOptions {
  readonly softLimitChars?: number
  readonly hardLimitChars?: number
  readonly keepRecentTurns?: number
  readonly batchSize?: number
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(b => (b && typeof b === 'object' && 'text' in b && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
    .join('\n')
}

function measureMessagesChars(messages: readonly { content?: unknown }[]): number {
  let total = 0
  for (const m of messages) total += typeof m.content === 'string' ? m.content.length : contentToText(m.content).length
  return total
}

function formatMaskedMarker(toolName: string | undefined, raw: string, hard: boolean): string {
  const firstLine = (raw.split(/\r?\n/).find(l => l.trim()) ?? '').trim().slice(0, hard ? 40 : 80)
  return `[masked tool output: ${toolName ?? 'tool'}, ${raw.length} chars${firstLine ? ` | ${firstLine}` : ''}]`
}

/** 双水位线（120K/220K）批量遮罩较早工具输出：常规短任务零前缀改写保 KV Cache，长会话按批冻结止血。 */
export function maskOldToolOutputs<T extends { readonly role: string; readonly content: unknown; readonly toolName?: string }>(
  messages: readonly T[],
  opts: MaskToolOutputsOptions = {},
): T[] {
  const softLimit = opts.softLimitChars ?? DEFAULT_MASK_SOFT_CHARS
  const hardLimit = opts.hardLimitChars ?? DEFAULT_MASK_HARD_CHARS
  const keepRecent = Math.max(1, opts.keepRecentTurns ?? 6)
  const batchSize = Math.max(1, opts.batchSize ?? 6)

  const totalChars = measureMessagesChars(messages)
  if (totalChars < softLimit) return [...messages]

  const isHard = totalChars >= hardLimit
  const cutoff = Math.max(0, messages.length - keepRecent)
  const candidateIndices: number[] = []
  for (let i = 0; i < cutoff; i += 1) {
    const msg = messages[i]!
    if (msg.role !== 'toolResult' && msg.role !== 'tool') continue
    const raw = contentToText(msg.content)
    if (raw.length > 160 && !raw.startsWith('[masked tool output:')) candidateIndices.push(i)
  }
  if (candidateIndices.length === 0) return [...messages]

  let toMask: Set<number>
  if (isHard) {
    toMask = new Set(candidateIndices)
  } else {
    toMask = new Set<number>()
    let remaining = totalChars
    for (let i = 0; i < candidateIndices.length && remaining >= softLimit; i += batchSize) {
      for (const idx of candidateIndices.slice(i, i + batchSize)) {
        toMask.add(idx)
        const raw = contentToText(messages[idx]!.content)
        remaining -= Math.max(0, raw.length - 80)
      }
    }
  }

  return messages.map((msg, idx) => {
    if (!toMask.has(idx)) return msg
    const raw = contentToText(msg.content)
    const marker = formatMaskedMarker(msg.toolName, raw, isHard)
    const nextContent = typeof msg.content === 'string' ? marker : [{ type: 'text', text: marker }]
    return { ...msg, content: nextContent }
  })
}

/** 供后台 Worker 与直连 PiDriver 共用的上下文裁剪扩展（剥离静态 <docs> + 有状态迟滞冻结旧工具输出遮罩）。 */
export function createContextMaskExtension(opts?: MaskToolOutputsOptions): InlineExtension {
  const softLimit = opts?.softLimitChars ?? DEFAULT_MASK_SOFT_CHARS, hardLimit = opts?.hardLimitChars ?? DEFAULT_MASK_HARD_CHARS
  const defaultKeep = Math.max(1, opts?.keepRecentTurns ?? 6), targetChars = Math.floor(softLimit * 0.55)
  const frozenByKey = new Map<string, string>()
  let prevLen = 0
  return {
    name: 'v3-context-mask',
    hidden: true,
    factory: pi => {
      pi.on('before_agent_start', ev => {
        const s = ev.systemPrompt.replace(/\n*<docs>\n[\s\S]*?<\/docs>\n*/g, '\n\n')
        return s !== ev.systemPrompt ? { systemPrompt: s } : undefined
      })
      pi.on('context', ev => {
        type MaskMsg = { readonly role: string; readonly content: unknown; readonly toolName?: string; readonly toolCallId?: unknown }
        const msgs = ev.messages as unknown as MaskMsg[]
        if (msgs.length < prevLen) {
          const liveCalls = new Set(msgs.flatMap(m => (typeof m.toolCallId === 'string' && m.toolCallId ? [`call:${m.toolCallId}`] : [])))
          for (const k of frozenByKey.keys()) if (k.startsWith('idx:') || !liveCalls.has(k)) frozenByKey.delete(k)
        }
        prevLen = msgs.length
        const keyOf = (m: MaskMsg, i: number) => (typeof m.toolCallId === 'string' && m.toolCallId ? `call:${m.toolCallId}` : `idx:${i}`)
        let changed = false
        const next = msgs.map((msg, idx) => {
          if (msg.role !== 'toolResult' && msg.role !== 'tool') return msg
          const frozen = frozenByKey.get(keyOf(msg, idx))
          if (frozen === undefined || contentToText(msg.content) === frozen) return msg
          changed = true; return { ...msg, content: typeof msg.content === 'string' ? frozen : [{ type: 'text', text: frozen }] }
        })
        const totalChars = measureMessagesChars(next)
        if (totalChars >= softLimit) {
          const isHard = totalChars >= hardLimit, cutoff = Math.max(0, next.length - (isHard ? 2 : defaultKeep))
          for (let i = 0, remaining = totalChars; i < cutoff && (isHard || remaining > targetChars); i += 1) {
            const msg = next[i]!, key = keyOf(msg, i), raw = (msg.role === 'toolResult' || msg.role === 'tool') ? contentToText(msg.content) : ''
            if (!raw || frozenByKey.has(key) || raw.length <= 160 || raw.startsWith('[masked tool output:')) continue
            const marker = formatMaskedMarker(msg.toolName, raw, false)
            frozenByKey.set(key, marker); next[i] = { ...msg, content: typeof msg.content === 'string' ? marker : [{ type: 'text', text: marker }] }
            changed = true; remaining -= Math.max(0, raw.length - marker.length)
          }
        }
        return changed ? { messages: next as unknown as typeof ev.messages } : undefined
      })
    },
  }
}

const FIND_LINECOUNT_SKIP_RE = /(?:^|\/)\.env(?:\.[^/]+|rc)?$|\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|wasm|sqlite|db|docx|xlsx|pptx|ttf|woff2?)$/i

function annotateFindLineCounts(cwd: string, raw: string, searchPath?: unknown): string {
  const baseDir = typeof searchPath === 'string' && searchPath.trim() ? resolve(cwd, searchPath.trim()) : cwd
  return raw.split('\n').map(line => {
    const rel = line.trim()
    if (!rel || rel.startsWith('[') || rel.endsWith('/') || FIND_LINECOUNT_SKIP_RE.test(rel)) return line
    const full = existsSync(join(baseDir, rel)) ? join(baseDir, rel) : existsSync(join(cwd, rel)) ? join(cwd, rel) : ''
    if (!full) return line
    try {
      const st = statSync(full)
      if (!st.isFile() || st.size > 262_144) return line
      const buf = readFileSync(full)
      if (buf.includes(0)) return line
      let nl = 0
      for (let i = 0; i < buf.length; i += 1) if (buf[i] === 10) nl += 1
      const lines = buf.length === 0 ? 0 : (buf[buf.length - 1] === 10 ? nl : nl + 1)
      return `${line} (${lines}L)`
    } catch { return line }
  }).join('\n')
}

function wrapSearchTool<T extends { readonly description: string; execute: (...args: any[]) => Promise<{ readonly content: readonly any[]; readonly details?: unknown }> }>(
  base: T,
  mode: 'readonly' | 'coding',
  annotateCwd?: string,
): T {
  const budget = SEARCH_LIMITS[mode]
  return {
    ...base,
    description: `${base.description} [Budget: max ${budget.maxLines} lines / ${Math.round(budget.maxBytes / 1024)}KB${annotateCwd ? '; includes (NL) line counts' : ''}]`,
    async execute(id: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: unknown) {
      const clampedLimit = typeof params?.limit === 'number' ? Math.min(params.limit, budget.maxLines) : budget.maxLines
      const res = await base.execute(id, { ...params, limit: clampedLimit }, signal, onUpdate, ctx)
      const content = res.content.map(block => {
        if (!block || block.type !== 'text' || typeof block.text !== 'string') return block
        const rawText = annotateCwd ? annotateFindLineCounts(annotateCwd, block.text, params?.path) : block.text
        const overBytes = Buffer.byteLength(rawText, 'utf8') > budget.maxBytes
        const overLines = rawText.split('\n').length > budget.maxLines
        if (!overBytes && !overLines) return rawText === block.text ? block : { ...block, text: rawText }
        const tr = truncateHead(rawText, { maxLines: budget.maxLines, maxBytes: budget.maxBytes })
        return {
          ...block,
          text: `${tr.content}\n\n[Truncated to ${mode} search budget (${budget.maxLines} lines / ${budget.maxBytes}B). Narrow path or pattern to see more.]`,
        }
      })
      return { ...res, content }
    },
  }
}

/** 包装 Pi grep/find 工具定义，限制大仓库宽泛搜索单次吐出字节与行数，防止上下文尖峰。 */
export function createBudgetedSearchToolDefinitions(cwd: string, mode: 'readonly' | 'coding'): ToolDefinition[] {
  return [
    wrapSearchTool(createGrepToolDefinition(cwd), mode) as unknown as ToolDefinition,
    wrapSearchTool(createFindToolDefinition(cwd), mode, mode === 'readonly' ? cwd : undefined) as unknown as ToolDefinition,
  ]
}

/** 按任务模式与复杂度自适应分配思考档位：显式 effort > 角色配置 > 只读 low / 编码默认 medium / 复杂任务 high。 */
export function resolveAdaptiveThinkingLevel(input: {
  readonly mode: 'readonly' | 'coding'
  readonly prompt: string
  readonly effort?: string
  readonly roleThinkingLevel?: WorkerThinkingLevel
  readonly declaredPaths?: readonly string[]
}): WorkerThinkingLevel {
  if (input.effort && THINKING_MAP[input.effort]) return THINKING_MAP[input.effort]!
  if (input.roleThinkingLevel) return input.roleThinkingLevel
  if (input.mode === 'readonly') return 'low'
  const pathCount = input.declaredPaths?.length ?? 0
  if (pathCount >= 4 || HEAVY_TASK_RE.test(input.prompt)) return 'high'
  if (pathCount <= 1 && input.prompt.trim().length < 160 && TRIVIAL_TASK_RE.test(input.prompt)) return 'low'
  return 'medium'
}

export function filterSkillPathsForMode(skillPaths: readonly string[], mode: 'readonly' | 'coding'): string[] {
  if (mode === 'coding') return [...skillPaths]
  return skillPaths.filter(p => !CODING_SKILL_RE.test(p.replace(/\\/g, '/')))
}
