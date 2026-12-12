/** Claude 双向 stream-json NDJSON 事件解析器：抽取 session_id、thinking/text 增量、tool_use/tool_result 与用量。 */
import { computeBillableTaskTokens, type TaskTokenUsage } from '../worker-guard.ts'
import { classifyToolCategory, type DirectTurnCallbacks, type DirectTurnResult } from './types.ts'

export interface ClaudePendingTurn {
  readonly callbacks: DirectTurnCallbacks
  readonly resolve: (res: DirectTurnResult) => void
  assistantText: string
  tokens?: TaskTokenUsage
  costTotal?: number
  aborted: boolean
  readonly startedTools: Map<string, { name: string; startedAt: number }>
  readonly blockIndexToTool: Map<number, { callId: string; name: string; jsonBuf: string }>
}

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
const asNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function summarizeToolInput(inp: unknown): string | undefined {
  if (!isRec(inp)) return undefined
  for (const k of ['command', 'file_path', 'path', 'pattern', 'query', 'url']) {
    const s = asStr(inp[k])
    if (s) return s.slice(0, 140)
  }
  return undefined
}

function parseUsage(raw: unknown): TaskTokenUsage | undefined {
  if (!isRec(raw)) return undefined
  const input = asNum(raw.input_tokens) ?? 0
  const output = asNum(raw.output_tokens) ?? 0
  const cacheRead = asNum(raw.cache_read_input_tokens) ?? 0
  const cacheWrite = asNum(raw.cache_creation_input_tokens) ?? 0
  const total = input + output + cacheRead + cacheWrite
  if (total === 0) return undefined
  return { input, output, cacheRead, cacheWrite, total, billable: computeBillableTaskTokens({ input, output, cacheWrite, total }) }
}

export interface ClaudeLineOutcome {
  readonly sessionId?: string
  readonly finished?: DirectTurnResult
}

export function applyClaudeStreamLine(rawLine: string, turn: ClaudePendingTurn | undefined, currentSessionId?: string): ClaudeLineOutcome {
  const trimmed = rawLine.trim()
  if (!trimmed.startsWith('{')) return {}
  let ev: unknown
  try { ev = JSON.parse(trimmed) } catch { return {} }
  if (!isRec(ev)) return {}

  const sid = asStr(ev.session_id)
  const sessionId = sid && sid !== currentSessionId ? sid : undefined
  if (sessionId) turn?.callbacks.onSessionMeta({ externalSessionId: sessionId })
  if (!turn) return { ...(sessionId ? { sessionId } : {}) }

  if (ev.type === 'system' && ev.subtype === 'init') {
    const m = asStr(ev.model)
    if (m) turn.callbacks.onSessionMeta({ model: m, ...(sid ? { externalSessionId: sid } : {}) })
    return { ...(sessionId ? { sessionId } : {}) }
  }

  if (ev.type === 'system' && ev.subtype === 'api_retry') {
    const attempt = asNum(ev.attempt), max = asNum(ev.max_retries), delayMs = asNum(ev.retry_delay_ms)
    const errLabel = asStr(ev.error) ?? asStr(ev.error_status) ?? 'network'
    turn.callbacks.onReasoningDelta(`\n[上游连接重试 ${attempt ?? '?'}/${max ?? '?'} · ${errLabel}${delayMs ? ` · 等待 ${(delayMs / 1000).toFixed(1)}s` : ''}]`)
    return { ...(sessionId ? { sessionId } : {}) }
  }

  if (ev.type === 'stream_event' && isRec(ev.event)) {
    const inner = ev.event
    if (inner.type === 'content_block_start' && isRec(inner.content_block) && inner.content_block.type === 'tool_use') {
      const blk = inner.content_block
      const callId = asStr(blk.id) ?? `tc-${Date.now()}`
      const name = asStr(blk.name) ?? 'tool'
      turn.blockIndexToTool.set(asNum(inner.index) ?? -1, { callId, name, jsonBuf: '' })
      turn.startedTools.set(callId, { name, startedAt: Date.now() })
      turn.callbacks.onToolStart({ callId, name, category: classifyToolCategory(name) })
    } else if (inner.type === 'content_block_delta' && isRec(inner.delta)) {
      const d = inner.delta
      if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
        turn.assistantText += d.text
        turn.callbacks.onAssistantDelta(d.text)
      } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
        turn.callbacks.onReasoningDelta(d.thinking)
      } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
        const entry = turn.blockIndexToTool.get(asNum(inner.index) ?? -1)
        if (entry) entry.jsonBuf += d.partial_json
      }
    } else if (inner.type === 'content_block_stop') {
      const idx = asNum(inner.index) ?? -1
      const entry = turn.blockIndexToTool.get(idx)
      if (entry) {
        turn.blockIndexToTool.delete(idx)
        if (entry.jsonBuf) {
          try {
            const parsed = JSON.parse(entry.jsonBuf)
            turn.callbacks.onToolStart({
              callId: entry.callId, name: entry.name, category: classifyToolCategory(entry.name),
              summary: summarizeToolInput(parsed), inputPreview: JSON.stringify(parsed).slice(0, 500),
            })
          } catch { /* ignore incomplete json */ }
        }
      }
    }
    return { ...(sessionId ? { sessionId } : {}) }
  }

  if (ev.type === 'assistant' && isRec(ev.message) && Array.isArray(ev.message.content)) {
    for (const blk of ev.message.content) {
      if (!isRec(blk)) continue
      if (blk.type === 'tool_use') {
        const callId = asStr(blk.id) ?? `tc-${Date.now()}`
        const name = asStr(blk.name) ?? 'tool'
        if (!turn.startedTools.has(callId)) turn.startedTools.set(callId, { name, startedAt: Date.now() })
        turn.callbacks.onToolStart({
          callId, name, category: classifyToolCategory(name),
          summary: summarizeToolInput(blk.input),
          inputPreview: isRec(blk.input) ? JSON.stringify(blk.input).slice(0, 500) : undefined,
        })
      } else if (blk.type === 'text' && typeof blk.text === 'string' && !turn.assistantText && blk.text) {
        turn.assistantText = blk.text
        turn.callbacks.onAssistantDelta(blk.text)
      }
    }
    return { ...(sessionId ? { sessionId } : {}) }
  }

  if (ev.type === 'user' && isRec(ev.message) && Array.isArray(ev.message.content)) {
    for (const blk of ev.message.content) {
      if (!isRec(blk) || blk.type !== 'tool_result') continue
      const callId = asStr(blk.tool_use_id) ?? ''
      const meta = turn.startedTools.get(callId)
      const text = typeof blk.content === 'string'
        ? blk.content
        : Array.isArray(blk.content)
          ? blk.content.map(c => (isRec(c) && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n')
          : ''
      turn.callbacks.onToolEnd({
        callId, name: meta?.name ?? 'tool',
        status: blk.is_error === true ? 'failed' : 'completed',
        outputPreview: text.trim().slice(0, 800) || undefined,
        ...(meta ? { durationMs: Date.now() - meta.startedAt } : {}),
      })
    }
    return { ...(sessionId ? { sessionId } : {}) }
  }

  if (ev.type === 'result') {
    const usage = parseUsage(ev.usage)
    const cost = asNum(ev.total_cost_usd)
    if (usage) { turn.tokens = usage; turn.costTotal = cost; turn.callbacks.onUsage(usage, cost) }
    const isErr = ev.is_error === true
    const errMsg = isErr ? (asStr(ev.result) ?? 'Claude 回合执行失败') : undefined
    if (!turn.assistantText && !isErr && typeof ev.result === 'string' && ev.result) {
      turn.assistantText = ev.result
      turn.callbacks.onAssistantDelta(ev.result)
    }
    return {
      ...(sessionId ? { sessionId } : {}),
      finished: {
        assistantText: turn.assistantText, aborted: turn.aborted,
        ...(errMsg ? { error: errMsg } : {}), tokens: turn.tokens, costTotal: turn.costTotal,
      },
    }
  }

  return { ...(sessionId ? { sessionId } : {}) }
}
