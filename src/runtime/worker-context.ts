/** 编码 Worker 沉睡上下文胶囊、双水位观测遮罩与只读/编码技能路径过滤。 */
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { assembleCapsule } from '../context/capsule.ts'
import { sliceWorkspaceContext } from '../context/slicer.ts'
import type { PitfallNote } from '../context/types.ts'
import { loadWorkspacePitfallNotes } from '../memory/lifecycle.ts'

export const DEFAULT_CAPSULE_MAX_BYTES = 4 * 1024
export const DEFAULT_MASK_SOFT_CHARS = 180_000
export const DEFAULT_MASK_HARD_CHARS = 260_000
export const CAPSULE_ADVISORY_HEADER = '[Auxiliary Coding Context — advisory only, verify against live files]'

const PATH_TOKEN_RE = /(?:^|[\s`"'(])([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]{1,8})/g
const CODING_SKILL_RE = /(?:^|[\/_-])(?:coding|code-edit|implement|refactor|git-commit|write-code|patch|tdd-fix)(?:[\/_.-]|$)/i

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
  try {
    return await loadWorkspacePitfallNotes(memoryDir, safeKey)
  } catch {
    return []
  }
}

/** 组装 12KB 辅助编码上下文胶囊（1-Hop 切片 + M3 踩坑笔记），优雅降级且绝不作硬通门。 */
export async function buildCodingContextCapsule(input: CodingContextCapsuleInput): Promise<CodingContextCapsuleResult> {
  const maxBytes = Math.max(512, input.maxBytes ?? DEFAULT_CAPSULE_MAX_BYTES)
  const headerBytes = Buffer.byteLength(`${CAPSULE_ADVISORY_HEADER}\n`, 'utf8')
  const entryFiles = [...new Set([...(input.declaredPaths ?? []), ...extractPromptPaths(input.prompt)])].slice(0, 12)
  const wsKey = input.workspaceKey ?? basename(input.workDir)
  const pitfallNotes = await safeLoadPitfalls(input.memoryDir, wsKey)

  try {
    const slice = await sliceWorkspaceContext({
      workspaceRoot: input.workDir,
      entryFiles,
      queryText: input.prompt,
      pitfallNotes,
    })
    const capsule = assembleCapsule(slice, Math.max(256, maxBytes - headerBytes), { omitTargetContents: true })
    const body = capsule.text.trim()
    const text = body ? `${CAPSULE_ADVISORY_HEADER}\n${body}` : ''
    return {
      text,
      usedBytes: text ? Buffer.byteLength(text, 'utf8') : 0,
      budgetBytes: maxBytes,
      overflow: capsule.overflow,
      pitfallCount: capsule.matchedPitfalls.length,
    }
  } catch (err) {
    return {
      text: '',
      usedBytes: 0,
      budgetBytes: maxBytes,
      overflow: false,
      pitfallCount: 0,
      warning: err instanceof Error ? err.message : String(err),
    }
  }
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

/** 双水位线（35K/70K）批量遮罩较早工具输出，保留最近若干轮与前缀缓存稳定性。 */
export function maskOldToolOutputs<T extends { readonly role: string; readonly content: unknown; readonly toolName?: string }>(
  messages: readonly T[],
  opts: MaskToolOutputsOptions = {},
): T[] {
  const softLimit = opts.softLimitChars ?? DEFAULT_MASK_SOFT_CHARS
  const hardLimit = opts.hardLimitChars ?? DEFAULT_MASK_HARD_CHARS
  const keepRecent = Math.max(1, opts.keepRecentTurns ?? 4)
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

/** 按任务模式过滤技能路径，防止编码专属技能泄漏进 readonly Worker。 */
export function filterSkillPathsForMode(skillPaths: readonly string[], mode: 'readonly' | 'coding'): string[] {
  if (mode === 'coding') return [...skillPaths]
  return skillPaths.filter(p => !CODING_SKILL_RE.test(p.replace(/\\/g, '/')))
}
