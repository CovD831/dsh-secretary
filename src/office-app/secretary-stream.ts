/** 独立像素办公室前端秘书原生 SSE 流式文本状态归约器（纯浏览器安全函数）。 */

export interface SecretaryStreamState {
  readonly attemptId: string
  readonly phase: 'thinking' | 'reasoning' | 'tool' | 'streaming'
  readonly text: string
  readonly toolName?: string
  readonly updatedAt: number
}

const TOOL_LABELS: Readonly<Record<string, string>> = {
  orchestrator_memory_propose: '正在写入备忘手账…',
  orchestrator_memory_recall: '正在检索历史记忆…',
  secretary_dispatch: '正在派发工作区工单…',
  secretary_status: '正在核对工单状态…',
  secretary_ask: '正在整理拍板选项…',
  secretary_handover: '正在整理交接公文…',
  secretary_say: '正在整理回复…',
}

export function toolPhaseLabel(toolName?: string): string {
  return (toolName && TOOL_LABELS[toolName]) || '正在调用内部工具处理…'
}

export interface DialogTextSegment {
  readonly text: string
  readonly bold?: boolean
}

export function formatDialogSegments(raw: string): DialogTextSegment[] {
  const cleaned = raw.replace(/(^|\n)#{1,6}\s+/g, '$1')
  const out: DialogTextSegment[] = []
  const re = /\*{2,3}([^*\n]+?)\*{2,3}/g
  let last = 0
  let match: RegExpExecArray | null
  const pushPlain = (part: string) => {
    const normalized = part.replace(/\*{2,3}/g, '').replace(/`([^`\n]+)`/g, '$1')
    if (normalized) out.push({ text: normalized })
  }
  while ((match = re.exec(cleaned)) !== null) {
    if (match.index > last) pushPlain(cleaned.slice(last, match.index))
    const boldText = match[1]?.replace(/`([^`\n]+)`/g, '$1') ?? ''
    if (boldText) out.push({ text: boldText, bold: true })
    last = re.lastIndex
  }
  if (last < cleaned.length) pushPlain(cleaned.slice(last))
  return out
}

export const stripDialogMarkdown = (raw: string): string => formatDialogSegments(raw).map(s => s.text).join('')

export function reduceSecretaryStreamEvent(
  prev: SecretaryStreamState | null,
  data: Record<string, unknown>,
  now = Date.now(),
): { state: SecretaryStreamState | null; committed: boolean } {
  const kind = typeof data['kind'] === 'string' ? data['kind'] : ''
  const attemptId = typeof data['attemptId'] === 'string' ? data['attemptId'] : 'stream'
  const sameAttempt = prev?.attemptId === attemptId

  if (kind === 'start') {
    return { state: { attemptId, phase: 'thinking', text: '', updatedAt: now }, committed: false }
  }
  if (kind === 'reasoning') {
    if (sameAttempt && prev.phase === 'streaming' && prev.text) return { state: { ...prev, updatedAt: now }, committed: false }
    return { state: { attemptId, phase: 'reasoning', text: '', updatedAt: now }, committed: false }
  }
  if (kind === 'tool') {
    const toolName = typeof data['toolName'] === 'string' ? data['toolName'] : undefined
    return { state: { attemptId, phase: 'tool', text: '', ...(toolName ? { toolName } : {}), updatedAt: now }, committed: false }
  }
  if (kind === 'text') {
    const delta = typeof data['delta'] === 'string' ? data['delta'] : ''
    const baseText = sameAttempt ? prev.text : ''
    return { state: { attemptId, phase: 'streaming', text: baseText + delta, updatedAt: now }, committed: false }
  }
  if (kind === 'end') {
    const outcome = data['outcome']
    if (outcome === 'abandoned') return { state: null, committed: false }
    if (outcome === 'committed') return { state: sameAttempt && prev.text ? { ...prev, updatedAt: now } : null, committed: true }
  }
  return { state: prev, committed: false }
}
