/** 后台任务结果单次无状态提炼器：产出一份同时服务右侧汇报卡与主秘书下轮上下文的精炼简报（保留原始底稿无损）。 */
import type { TextCompletionFn } from '../memory/dreamer-llm.ts'
import type { TaskRecord } from './worker-guard.ts'

const SHORT_BYPASS_CHARS = 220
const SHORT_BYPASS_LINES = 5
const FAST_STRUCTURED_CHARS = 2_500
const MAX_DISTILL_INPUT_CHARS = 6000
const MAX_FALLBACK_CHARS = 360
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/m
const ERROR_LOG_RE = /(?:Error:|Exception:|Traceback\s*\(|^\s+at\s+\S+:\d+)/m

export const DISTILL_SYSTEM_PROMPT = [
  '你是后台任务结果提炼器，为老板和主秘书同时生成一份精炼中文简报（严格 150–260 字）。',
  '硬规则：',
  '1. 结论先行：第一句直接回答「原始任务目标」的核心问题，禁止“好的/以下是/综上所述/本次任务已完成”等客套。',
  '2. 用 3–5 条短要点（`- ` 列表）列出最关键结论、根因或改动，保留精确文件路径/行号与关键数字。',
  '3. 严禁输出 Markdown 表格（`|...|`）和大段代码块（```）；若有风险、失败或待拍板项单列 1 条，无则省略。',
  '4. 仅依据子代理原始输出中的真实事实提炼，严禁编造未出现的文件路径、行号或结论。',
].join('\n')

/** 判断原始输出是否需要走模型提炼（过短且不含表格/代码块时跳过调用以省延迟和成本）。 */
export function needsDistillation(raw: string): boolean {
  const text = raw.trim()
  if (!text) return false
  if (TABLE_SEP_RE.test(text) || text.includes('```')) return true
  if (text.length > SHORT_BYPASS_CHARS) return true
  const nonEmptyLines = text.split(/\r?\n/).filter(l => l.trim().length > 0)
  return nonEmptyLines.length > SHORT_BYPASS_LINES
}

function clipHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.6)
  const tail = maxChars - head - 24
  return `${text.slice(0, head)}\n…（中间已省略）…\n${text.slice(-Math.max(200, tail))}`
}

const FILLER_PREFIX_RE = /^(?:(?:好的|明白|收到|当然)[，,\s]*)?(?:I['’]?ll\s+[^.!?\n]{2,90}[.!?]|Let\s+me\s+[^.!?\n]{2,90}[.!?]|Now\s+\w+ing\s+[^.!?\n]{2,90}[.!?]|我(?:会|先|来|将)[^。！？\n]{2,60}[。！]|先并行[^。！？\n]{2,50}[。！])\s*/i

function stripLeadingNoise(raw: string): string {
  let out = raw.replace(/\r\n/g, '\n').replace(/\s*\bSTEER_ACK\b\s*$/g, '').replace(/([。！？.!?])\s*(#{1,4}\s)/g, '$1\n\n$2').trim()
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(FILLER_PREFIX_RE, '').trim()
    if (next === out || !next) break
    out = next
  }
  return out
}

/** 从原始输出与交付元数据构建无表格、可读的确定性降级简报（用于提炼失败/超时或历史未提炼任务）。 */
export function buildFallbackBrief(task: TaskRecord): string {
  const parts: string[] = []
  if (task.status === 'failed') {
    const err = (task.error || task.delivery?.summary || '任务执行失败').trim()
    return err.length > MAX_FALLBACK_CHARS ? `${err.slice(0, MAX_FALLBACK_CHARS)}…` : err
  }
  const files = task.delivery?.changedFiles ?? []
  if (files.length) parts.push(`改动文件（${files.length}）：${files.slice(0, 6).join(', ')}${files.length > 6 ? ' 等' : ''}`)
  const vr = task.delivery?.verifyResults ?? []
  if (vr.length) {
    const passed = vr.filter(v => v.exitCode === 0).length
    parts.push(`验证命令：${passed}/${vr.length} 通过`)
  }
  const raw = stripLeadingNoise(task.delivery?.summary ?? '')
  if (raw) {
    const rawLines = raw.split(/\r?\n/)
    const cleanLines: string[] = []
    let inFence = false
    for (let i = 0; i < rawLines.length; i += 1) {
      const s = rawLines[i]!.trim()
      if (s.startsWith('```')) { inFence = !inFence; continue }
      if (inFence || !s || TABLE_SEP_RE.test(s)) continue
      if (s.includes('|') && i + 1 < rawLines.length && TABLE_SEP_RE.test(rawLines[i + 1]!)) { i += 1; continue }
      if (s.startsWith('|') && s.endsWith('|')) {
        const cells = s.slice(1, -1).split('|').map(c => c.trim()).filter(Boolean)
        if (cells.length >= 2) cleanLines.push(`- ${cells.slice(0, 2).join('：')}`)
        continue
      }
      cleanLines.push(s.replace(/^#{1,4}\s+/, ''))
    }
    const joined = cleanLines.join('\n').trim() || raw
    parts.push(joined.length > MAX_FALLBACK_CHARS ? `${joined.slice(0, MAX_FALLBACK_CHARS)}…` : joined)
  }
  return parts.join('\n').trim() || '任务已完成（暂无文字摘要）。'
}

export function buildDistillUserPrompt(task: TaskRecord): string {
  const lines: string[] = [
    `任务标题：${task.title}`,
    `模式：${task.mode === 'readonly' ? '只读分析' : '编码修改'} · 状态：${task.status}`,
  ]
  const goal = task.prompt.trim()
  if (goal) lines.push(`原始任务目标（围绕该问题直接作答）：\n${clipHeadTail(goal, 1200)}`)
  if (task.delivery?.changedFiles?.length) {
    lines.push(`改动文件：${task.delivery.changedFiles.join(', ')}`)
  }
  if (task.delivery?.verifyResults?.length) {
    lines.push(`验证结果：${task.delivery.verifyResults.map(v => `${v.command} => exit ${String(v.exitCode)}`).join('；')}`)
  }
  const raw = (task.delivery?.summary ?? '').trim()
  if (raw) lines.push(`子代理原始输出：\n${clipHeadTail(raw, MAX_DISTILL_INPUT_CHARS)}`)
  return lines.join('\n\n')
}

/** 确定性摘要快路径：清晰结构化总结（<=2500字符且无长报错日志/表格/代码块）免调 LLM，直接结构化返回。 */
export function tryDeterministicBrief(task: TaskRecord): string | undefined {
  const raw = (task.delivery?.summary ?? '').trim()
  if (!needsDistillation(raw)) return raw || '任务已完成'
  if (task.status !== 'completed' || raw.length > FAST_STRUCTURED_CHARS) return undefined
  if (TABLE_SEP_RE.test(raw) || raw.includes('```') || ERROR_LOG_RE.test(raw)) return undefined
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  if (lines.length === 0 || lines.length > 24 || lines.some(l => l.length > 240)) return undefined
  const structuredCount = lines.filter(l => /^(?:[-*•]|\d+[.)]|#{1,4}\s)/.test(l)).length
  if (raw.length > 500 && structuredCount < 2) return undefined
  return buildFallbackBrief(task)
}

export interface DistillUsageEvent {
  readonly taskId: string
  readonly model?: string
  readonly bypassed: boolean
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
}

export interface TaskBriefDistillerDeps {
  readonly complete: (input: Parameters<TextCompletionFn>[0]) => Promise<{
    readonly text: string
    readonly model: string
    readonly usage?: { readonly input?: number; readonly output?: number; readonly total?: number }
  } | undefined>
  readonly getTask: (id: string) => TaskRecord | undefined
  readonly patchTask: (id: string, patch: Partial<TaskRecord>) => TaskRecord | undefined
  readonly isClosed?: () => boolean
  readonly timeoutMs?: number
  readonly onUsage?: (event: DistillUsageEvent) => void
}

export class TaskBriefDistiller {
  private readonly inflight = new Map<string, Promise<void>>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly timeoutMs: number

  constructor(private readonly deps: TaskBriefDistillerDeps) {
    this.timeoutMs = deps.timeoutMs ?? 15_000
  }

  distill(task: TaskRecord, opts?: { readonly force?: boolean }): Promise<void> {
    if (this.deps.isClosed?.()) return Promise.resolve()
    if (task.status !== 'completed' || !task.delivery) return Promise.resolve()
    if (!opts?.force && task.delivery.briefStatus === 'ready' && task.delivery.brief?.trim()) return Promise.resolve()
    const existing = this.inflight.get(task.id)
    if (existing) return existing

    if (!opts?.force) {
      const fastBrief = tryDeterministicBrief(task)
      if (fastBrief !== undefined) {
        this.applyDeliveryUpdate(task.id, task.endedAt, { brief: fastBrief, briefStatus: 'ready', briefError: undefined })
        this.deps.onUsage?.({ taskId: task.id, bypassed: true })
        return Promise.resolve()
      }
    }

    this.applyDeliveryUpdate(task.id, task.endedAt, { briefStatus: 'pending', briefError: undefined })
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error('提炼超时')), this.timeoutMs)
    this.controllers.set(task.id, ctrl)

    const run = (async () => {
      try {
        const res = await this.deps.complete({
          system: DISTILL_SYSTEM_PROMPT,
          user: buildDistillUserPrompt(task),
          maxTokens: 520,
          temperature: 0.2,
          signal: ctrl.signal,
        })
        if (this.deps.isClosed?.()) return
        this.deps.onUsage?.({
          taskId: task.id,
          model: res?.model,
          bypassed: false,
          ...(res?.usage ? { inputTokens: res.usage.input, outputTokens: res.usage.output, totalTokens: res.usage.total } : {}),
        })
        const text = res?.text?.trim() ?? ''
        if (text) {
          this.applyDeliveryUpdate(task.id, task.endedAt, { brief: text, briefStatus: 'ready', briefError: undefined })
        } else {
          this.applyDeliveryUpdate(task.id, task.endedAt, {
            brief: buildFallbackBrief(task),
            briefStatus: 'fallback',
            briefError: res ? '提炼模型返回空响应' : '未配置可用提炼模型',
          })
        }
      } catch (err) {
        if (this.deps.isClosed?.()) return
        const reason = err instanceof Error ? err.message : String(err)
        this.applyDeliveryUpdate(task.id, task.endedAt, {
          brief: buildFallbackBrief(task),
          briefStatus: 'fallback',
          briefError: reason.slice(0, 160),
        })
      } finally {
        clearTimeout(timer)
        this.controllers.delete(task.id)
        this.inflight.delete(task.id)
      }
    })()

    this.inflight.set(task.id, run)
    return run
  }

  /** 主对话回合边界最多等待短暂窗口，让刚触发的后台提炼优先落盘，超时则立即放行绝不阻塞主对话。 */
  async waitForPending(taskIds: readonly string[], maxWaitMs = 2500): Promise<void> {
    const active = taskIds.map(id => this.inflight.get(id)).filter((p): p is Promise<void> => Boolean(p))
    if (active.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(active),
      new Promise<void>(r => { timer = setTimeout(r, maxWaitMs) }),
    ])
    if (timer) clearTimeout(timer)
  }

  dispose(): void {
    for (const ctrl of this.controllers.values()) ctrl.abort(new Error('服务关闭'))
    this.controllers.clear()
    this.inflight.clear()
  }

  private applyDeliveryUpdate(
    taskId: string,
    expectedEndedAt: string | undefined,
    patch: { readonly brief?: string; readonly briefStatus: 'pending' | 'ready' | 'fallback'; readonly briefError?: string },
  ): void {
    if (this.deps.isClosed?.()) return
    const cur = this.deps.getTask(taskId)
    if (!cur || cur.status !== 'completed' || !cur.delivery) return
    if (expectedEndedAt && cur.endedAt && cur.endedAt !== expectedEndedAt) return
    const { briefError: _oldErr, ...baseDelivery } = cur.delivery
    this.deps.patchTask(taskId, {
      delivery: {
        ...baseDelivery,
        ...(patch.brief !== undefined ? { brief: patch.brief } : {}),
        briefStatus: patch.briefStatus,
        ...(patch.briefError ? { briefError: patch.briefError } : {}),
      },
    })
  }
}
