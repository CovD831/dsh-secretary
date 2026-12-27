/** Pi 直连驱动的参数摘要、输出预览与附件上下文格式纯函数（拆分自 pi-driver.ts）。 */
import { readFileSync } from 'node:fs'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import { computeBillableTaskTokens, type TaskTokenUsage } from '../worker-guard.ts'
import { formatTextAttachmentsExcerpt } from '../workspace-files.ts'
import { classifyToolCategory, type DirectTurnCallbacks, type DirectTurnInput } from './types.ts'

export const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))

export function summarizeToolArgs(args: unknown): string | undefined {
  if (!isRec(args)) return undefined
  for (const k of ['command', 'cmd', 'path', 'file_path', 'pattern', 'query', 'url']) {
    if (typeof args[k] === 'string' && args[k].trim()) return args[k].trim().slice(0, 140)
  }
  return undefined
}

export function previewText(val: unknown, max = 600): string | undefined {
  if (typeof val === 'string') return val.trim().slice(0, max) || undefined
  if (!isRec(val)) return undefined
  if (Array.isArray(val.content)) {
    const joined = val.content.map(c => (isRec(c) && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n').trim()
    if (joined) return joined.slice(0, max)
  }
  try { return JSON.stringify(val).slice(0, max) } catch { return undefined }
}

export function formatPromptWithFiles(input: DirectTurnInput): string {
  const head = input.files?.length ? `相关文件上下文：\n${input.files.map(f => `- ${f}`).join('\n')}\n\n` : ''
  const excerpt = formatTextAttachmentsExcerpt(input.attachments ?? [])
  return `${head}${excerpt ? `${excerpt}\n\n` : ''}${input.prompt}`
}

export function loadPromptImages(attachments: DirectTurnInput['attachments']) {
  return (attachments ?? []).filter(att => att.mimeType.startsWith('image/')).flatMap(att => {
    try { return [{ type: 'image' as const, data: readFileSync(att.path).toString('base64'), mimeType: att.mimeType }] } catch { return [] }
  })
}

export function attachPiTurnSubscription(session: AgentSession, callbacks: DirectTurnCallbacks): {
  readonly unsub: () => void; readonly getText: () => string
  readonly getError: () => string | undefined; readonly isAborted: () => boolean
} {
  let assistantText = '', committedLen = 0, needMessageGap = false, lastError: string | undefined, stopAborted = false
  const toolStartedAt = new Map<string, number>()
  const unsub = session.subscribe(ev => {
    if (ev.type === 'message_update') {
      const ae = ev.assistantMessageEvent
      if (ae.type === 'text_delta' && ae.delta) {
        if (needMessageGap) { if (assistantText.trim().length > 0) assistantText += '\n\n'; needMessageGap = false }
        assistantText += ae.delta; callbacks.onAssistantDelta(ae.delta)
      } else if (ae.type === 'thinking_delta' && ae.delta) callbacks.onReasoningDelta(ae.delta)
    } else if (ev.type === 'message_end' && (ev as { message?: { role?: unknown } }).message?.role === 'assistant') {
      const msg = (ev as { message?: { stopReason?: unknown; errorMessage?: unknown } }).message
      if (msg?.stopReason === 'error') {
        lastError = typeof msg.errorMessage === 'string' && msg.errorMessage.trim() ? msg.errorMessage.trim() : '模型请求异常中断'
        stopAborted = false
      } else if (msg?.stopReason === 'aborted') {
        stopAborted = true; lastError = undefined
        committedLen = assistantText.length; callbacks.onAssistantMessageEnd?.(); needMessageGap = true
      } else {
        lastError = undefined; stopAborted = false
        committedLen = assistantText.length; callbacks.onAssistantMessageEnd?.(); needMessageGap = true
      }
    } else if (ev.type === 'auto_retry_start') {
      assistantText = assistantText.slice(0, committedLen)
      needMessageGap = committedLen > 0
      callbacks.onAssistantRetryReset?.()
    } else if (ev.type === 'auto_retry_end') {
      const re = ev as { success?: unknown; finalError?: unknown }
      if (!re.success && typeof re.finalError === 'string' && re.finalError.trim()) lastError = re.finalError.trim()
    } else if (ev.type === 'tool_execution_start') {
      committedLen = assistantText.length
      const cid = ev.toolCallId || `tc-${Date.now()}`; toolStartedAt.set(cid, Date.now())
      callbacks.onToolStart({ callId: cid, name: ev.toolName, category: classifyToolCategory(ev.toolName), summary: summarizeToolArgs(ev.args), inputPreview: previewText(ev.args, 500) })
    } else if (ev.type === 'tool_execution_end') {
      const cid = ev.toolCallId || '', started = toolStartedAt.get(cid)
      const diffPreview = isRec(ev.result) && isRec(ev.result.details) && typeof ev.result.details.patch === 'string' ? ev.result.details.patch.slice(0, 2000) : undefined
      callbacks.onToolEnd({ callId: cid, name: ev.toolName, status: ev.isError ? 'failed' : 'completed', outputPreview: previewText(ev.result, 800), ...(diffPreview ? { diffPreview } : {}), ...(started ? { durationMs: Date.now() - started } : {}) })
    }
  })
  return { unsub, getText: () => assistantText, getError: () => lastError, isAborted: () => stopAborted }
}

type StatsSnap = ReturnType<AgentSession['getSessionStats']>
export function computePiTurnUsage(baseStats: StatsSnap, endStats: StatsSnap): { readonly tokens: TaskTokenUsage; readonly costDelta: number } {
  const input = Math.max(0, endStats.tokens.input - baseStats.tokens.input)
  const output = Math.max(0, endStats.tokens.output - baseStats.tokens.output)
  const cacheRead = Math.max(0, endStats.tokens.cacheRead - baseStats.tokens.cacheRead)
  const cacheWrite = Math.max(0, endStats.tokens.cacheWrite - baseStats.tokens.cacheWrite)
  const total = Math.max(0, endStats.tokens.total - baseStats.tokens.total)
  const tokens: TaskTokenUsage = { input, output, cacheRead, cacheWrite, total, billable: computeBillableTaskTokens({ input, output, cacheWrite, total }) }
  return { tokens, costDelta: Math.max(0, endStats.cost - baseStats.cost) }
}
