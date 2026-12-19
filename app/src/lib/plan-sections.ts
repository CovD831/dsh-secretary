/** 方案与长回复逐段切分、可批注判定及结构化反馈格式化。 */

export interface PlanSection {
  readonly id: string
  readonly index: number
  readonly label: string
  readonly markdown: string
}

export interface PlanSectionNote {
  readonly key: string
  readonly sectionIndex: number
  readonly sectionLabel: string
  readonly comment: string
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/
const HEADING_RE = /^\s{0,3}#{1,6}\s+\S/
const TOP_LIST_RE = /^(?:[-*+]|\d+\.)\s+/

function buildSectionLabel(block: string, index: number): string {
  const firstLine = block
    .split('\n')
    .map(l => l.trim())
    .find(l => l.length > 0 && !FENCE_OPEN_RE.test(l)) ?? ''
  const cleaned = firstLine
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:[-*+]|\d+\.)\s+/, '')
    .replace(/[`*~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return `第 ${index} 段`
  return cleaned.length > 42 ? `${cleaned.slice(0, 41)}…` : cleaned
}

/** 按空行、Markdown 标题与顶层列表切分段落，完整保留围栏代码块内部空行。 */
export function splitMarkdownSections(text: string): readonly PlanSection[] {
  const normalized = text.replace(/\r\n?/g, '\n')
  if (!normalized.trim()) return []

  const blocks: string[] = []
  let current: string[] = []
  let fenceChar: string | null = null
  let fenceLen = 0

  const flush = () => {
    const joined = current.join('\n').trim()
    if (joined) blocks.push(joined)
    current = []
  }

  for (const line of normalized.split('\n')) {
    if (fenceChar) {
      current.push(line)
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/)
      const closeFence = closeMatch?.[1]
      if (closeFence && closeFence[0] === fenceChar && closeFence.length >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }

    const openMatch = line.match(FENCE_OPEN_RE)
    const openFence = openMatch?.[1]
    if (openFence) {
      fenceChar = openFence[0] ?? null
      fenceLen = openFence.length
      current.push(line)
      continue
    }

    if (!line.trim()) {
      flush()
      continue
    }

    if (HEADING_RE.test(line) || TOP_LIST_RE.test(line)) {
      flush()
      current.push(line)
      continue
    }

    current.push(line)
  }
  flush()

  return blocks.map((markdown, idx) => {
    const index = idx + 1
    return {
      id: `sec-${index}`,
      index,
      label: buildSectionLabel(markdown, index),
      markdown,
    }
  })
}

/** 非空且满足「长度 ≥ 160 字」或「包含至少 2 个独立分段/列表/标题块」时允许逐段批注。 */
export function isAnnotatablePlan(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (trimmed.length >= 160) return true
  return splitMarkdownSections(trimmed).length >= 2
}

/** 总秘消息仅在非主动简报且具备长文本或清晰多段方案结构时展示「逐段批注」。 */
export function isSecretaryPlanMessage(text: string, meta?: Record<string, unknown>): boolean {
  if (meta?.briefing === true) return false
  const trimmed = text.trim()
  if (!trimmed) return false
  if (trimmed.length >= 220) return true
  return trimmed.length >= 120
    && /^(?:\s{0,3}#{1,6}\s+\S|(?:[-*+]|\d+\.)\s+)/m.test(trimmed)
    && splitMarkdownSections(trimmed).length >= 3
}

/** 将收集的逐段批注格式化为可直接投喂给执行器/Gate 的结构化修订意见。 */
export function formatPlanFeedback(notes: readonly PlanSectionNote[]): string {
  const valid = notes
    .filter(n => n.comment.trim().length > 0)
    .slice()
    .sort((a, b) => a.sectionIndex - b.sectionIndex)
  if (valid.length === 0) return ''
  const lines = valid.map((n, i) => `${i + 1}. [第 ${n.sectionIndex} 段 · 「${n.sectionLabel}」]：${n.comment.trim()}`)
  return `请按以下逐段批注修订方案：\n${lines.join('\n')}`
}
