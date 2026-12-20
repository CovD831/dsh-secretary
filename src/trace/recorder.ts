/** Pi 1.8.0 内置无损轨迹补全扩展：采集发包摘要（含系统提示词长度）、HTTP 响应、工具拦截原因与耗时并脱敏写入 JSONL 与可选 M0 脊。 */
import { createHash } from 'node:crypto'
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import { redactValue } from '../spine/redact.ts'
import type { SpineAppender, StreamId } from '../spine/types.ts'
import type { RecordedTraceEvent } from './types.ts'

export interface TraceRecorderOptions {
  readonly appender?: SpineAppender
  readonly streamId?: StreamId
  readonly onEvent?: (event: RecordedTraceEvent) => void
  readonly now?: () => Date
}

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const shortHash = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 8)

function contentText(v: unknown): string {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.map(item => (isRec(item) && typeof item['text'] === 'string' ? item['text'] : JSON.stringify(item ?? ''))).join('')
  if (isRec(v) && Array.isArray(v['parts'])) return contentText(v['parts'])
  return ''
}

function summarizeProviderPayload(payload: unknown): Record<string, unknown> {
  if (!isRec(payload)) return {}
  const tools = Array.isArray(payload['tools'])
    ? payload['tools'].map(t => {
        if (!isRec(t)) return ''
        if (typeof t['name'] === 'string') return t['name']
        if (isRec(t['function']) && typeof t['function']['name'] === 'string') return t['function']['name']
        return ''
      }).filter(Boolean)
    : []
  const msgs = Array.isArray(payload['messages'])
    ? payload['messages']
    : Array.isArray(payload['input'])
      ? payload['input']
      : Array.isArray(payload['contents'])
        ? payload['contents']
        : undefined
  let systemText = [payload['system'], payload['instructions'], payload['systemInstruction']].map(contentText).filter(Boolean).join('\n')
  if (!systemText && msgs) {
    systemText = msgs.filter(m => isRec(m) && (m['role'] === 'system' || m['role'] === 'developer')).map(m => contentText((m as Record<string, unknown>)['content'])).filter(Boolean).join('\n')
  }
  const systemPromptChars = systemText.length
  return {
    ...(typeof payload['model'] === 'string' ? { model: payload['model'] } : {}),
    ...(msgs !== undefined ? { messageCount: msgs.length } : {}),
    ...(systemPromptChars > 0 ? { systemPromptChars, systemHash: shortHash(systemText) } : {}),
    toolNames: tools,
    toolCount: tools.length,
    ...(Array.isArray(payload['tools']) ? { toolsHash: shortHash(JSON.stringify(payload['tools'])) } : {}),
  }
}

function extractResultText(result: unknown): string | undefined {
  if (typeof result === 'string' && result.trim()) return result.trim().slice(0, 240)
  if (!isRec(result)) return undefined
  if (typeof result['error'] === 'string' && result['error'].trim()) return result['error'].trim().slice(0, 240)
  if (Array.isArray(result['content'])) {
    const joined = result['content']
      .map(b => (isRec(b) && typeof b['text'] === 'string' ? b['text'] : ''))
      .filter(Boolean)
      .join(' ')
      .trim()
    if (joined) return joined.slice(0, 240)
  }
  return undefined
}

/** 创建挂载到 Pi 会话的无损轨迹采集扩展（补齐发包头、系统提示词长度、拦截原因与耗时记录）。 */
export function createTraceRecorderExtension(options: TraceRecorderOptions = {}): InlineExtension {
  const now = options.now ?? (() => new Date())
  let seq = 0

  return {
    name: 'v3-trace-recorder',
    hidden: true,
    factory(pi) {
      const pendingCalls = new Map<string, { toolName: string; input: unknown; startedAt: number }>()

      const emit = (kind: RecordedTraceEvent['kind'], sessionId: string | undefined, payload: Record<string, unknown>) => {
        const safePayload = redactValue(payload).value as Record<string, unknown>
        const at = now().toISOString()
        options.onEvent?.({ kind, at, ...(sessionId ? { sessionId } : {}), payload: safePayload })
        if (options.appender && options.streamId && (kind === 'tool_blocked' || kind === 'tool_end')) {
          try {
            options.appender.append({
              id: `trace:${kind}:${sessionId ?? 'anon'}:${++seq}`,
              at,
              stream: options.streamId,
              type: kind === 'tool_blocked' ? 'worker.tool_blocked' : 'worker.tool_finished',
              source: { kind: 'system', ref: 'trace-recorder' },
              evidence: sessionId ? [{ kind: 'event', ref: `session:${sessionId}` }] : [],
              taint: 'trusted',
              payload: safePayload,
            })
          } catch { /* ignore late trace write after host close */ }
        }
      }

      pi.on('before_provider_request', (ev, ctx) => {
        const safe = redactValue(summarizeProviderPayload(ev.payload)).value as Record<string, unknown>
        pi.appendEntry('trace_provider_req', safe)
        emit('provider_req', ctx.sessionManager.getSessionId(), safe)
      })

      pi.on('after_provider_response', (ev, ctx) => {
        const data = { status: ev.status }
        pi.appendEntry('trace_provider_res', data)
        emit('provider_res', ctx.sessionManager.getSessionId(), data)
      })

      pi.on('tool_call', (ev, ctx) => {
        const safeInput = redactValue(ev.input).value
        pendingCalls.set(ev.toolCallId, { toolName: ev.toolName, input: safeInput, startedAt: Date.now() })
        emit('tool_call', ctx.sessionManager.getSessionId(), { callId: ev.toolCallId, toolName: ev.toolName, input: safeInput })
      })

      pi.on('tool_execution_end', (ev, ctx) => {
        const pending = pendingCalls.get(ev.toolCallId)
        pendingCalls.delete(ev.toolCallId)
        const blockedOrSkipped = ev.isError && ev.durationMs === undefined
        const reason = ev.isError ? extractResultText((ev as { result?: unknown }).result) : undefined
        const data = {
          callId: ev.toolCallId,
          toolName: ev.toolName,
          isError: ev.isError,
          ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
          ...(blockedOrSkipped ? { blocked: true } : {}),
          ...(reason ? { reason } : {}),
          ...(pending ? { input: pending.input } : {}),
        }
        pi.appendEntry(blockedOrSkipped ? 'trace_tool_blocked' : 'trace_tool_end', redactValue(data).value)
        emit(blockedOrSkipped ? 'tool_blocked' : 'tool_end', ctx.sessionManager.getSessionId(), data)
      })
    },
  }
}
