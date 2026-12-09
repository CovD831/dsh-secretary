/** 外部异构 CLI 轻量 JSONL 轨迹落盘器：输出与 Pi 1.8.0 / PiSessionTraceStore 完全兼容的脱敏轨迹。 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ExternalTokenUsage, ExternalToolEvent, ExternalWorkerRunResult } from '../runtime/cli-adapters/types.ts'
import { redactValue } from '../spine/redact.ts'

export interface ExternalTraceRecorderOptions {
  readonly sessionId: string
  readonly workDir: string
  readonly harness: string
  readonly filePath: string
  readonly model?: string
  readonly parentSession?: string
  readonly now?: () => Date
}

function toPiUsage(usage?: ExternalTokenUsage, costTotal?: number): Record<string, unknown> | undefined {
  if (!usage && costTotal === undefined) return undefined
  const input = usage?.input ?? 0
  const output = usage?.output ?? 0
  const cacheRead = usage?.cachedInput ?? 0
  const cacheWrite = usage?.cacheWrite ?? 0
  const totalTokens = usage?.total ?? (input + output + cacheRead + cacheWrite)
  return {
    input,
    output,
    totalTokens,
    ...(cacheRead > 0 ? { cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWrite } : {}),
    ...(costTotal !== undefined ? { cost: { total: costTotal } } : {}),
  }
}

export class ExternalTraceRecorder {
  readonly filePath: string
  private readonly opts: ExternalTraceRecorderOptions
  private readonly now: () => Date
  private readonly pendingCalls = new Map<string, string[]>()
  private seq = 0
  private lastEntryId: string | null = null
  private headerWritten = false
  private assistantWritten = false

  constructor(opts: ExternalTraceRecorderOptions) {
    this.opts = opts
    this.filePath = opts.filePath
    this.now = opts.now ?? (() => new Date())
  }

  private writeLine(entry: Record<string, unknown>): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const safe = redactValue(entry).value
    appendFileSync(this.filePath, `${JSON.stringify(safe)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  private nextId(prefix: string): { id: string; parentId: string | null } {
    const id = `${prefix}-${++this.seq}`
    const parentId = this.lastEntryId
    this.lastEntryId = id
    return { id, parentId }
  }

  recordSessionHeader(): void {
    if (this.headerWritten) return
    this.headerWritten = true
    this.writeLine({
      type: 'session',
      version: 3,
      id: this.opts.sessionId,
      timestamp: this.now().toISOString(),
      cwd: this.opts.workDir,
      ...(this.opts.parentSession ? { parentSession: this.opts.parentSession } : {}),
    })
  }

  recordUserPrompt(prompt: string): void {
    this.recordSessionHeader()
    const d = this.now()
    const { id, parentId } = this.nextId('ext')
    this.writeLine({
      type: 'message',
      id,
      parentId,
      timestamp: d.toISOString(),
      message: {
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
        timestamp: d.getTime(),
      },
    })
  }

  recordToolEvent(event: ExternalToolEvent): void {
    this.recordSessionHeader()
    const d = this.now()
    const { id, parentId } = this.nextId('ext')
    if (event.phase === 'start') {
      const callId = `call-${this.seq}`
      const queue = this.pendingCalls.get(event.name) ?? []
      queue.push(callId)
      this.pendingCalls.set(event.name, queue)
      this.writeLine({
        type: 'custom',
        id,
        parentId,
        timestamp: d.toISOString(),
        customType: 'trace_tool_call',
        data: {
          callId,
          toolName: event.name,
          ...(event.summary ? { summary: event.summary } : {}),
        },
      })
      return
    }
    const queue = this.pendingCalls.get(event.name)
    const callId = queue?.shift() ?? `call-${this.seq}`
    this.writeLine({
      type: 'message',
      id,
      parentId,
      timestamp: d.toISOString(),
      message: {
        role: 'toolResult',
        toolCallId: callId,
        toolName: event.name,
        content: event.summary ? [{ type: 'text', text: event.summary }] : [],
        isError: Boolean(event.isError),
        timestamp: d.getTime(),
      },
    })
  }

  recordAssistantText(
    text: string,
    usage?: ExternalTokenUsage,
    costTotal?: number,
    stopReason?: string,
  ): void {
    this.recordSessionHeader()
    this.assistantWritten = true
    const d = this.now()
    const { id, parentId } = this.nextId('ext')
    const piUsage = toPiUsage(usage, costTotal)
    this.writeLine({
      type: 'message',
      id,
      parentId,
      timestamp: d.toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text }],
        provider: this.opts.harness,
        ...(this.opts.model ? { model: this.opts.model } : {}),
        ...(piUsage ? { usage: piUsage } : {}),
        ...(stopReason ? { stopReason } : {}),
        timestamp: d.getTime(),
      },
    })
  }

  recordFinish(
    result: Pick<
      ExternalWorkerRunResult,
      'summary' | 'exitCode' | 'externalSessionId' | 'tokens' | 'costTotal' | 'error' | 'quotaLimited' | 'budgetExceeded' | 'turnsExceeded'
    >,
  ): void {
    this.recordSessionHeader()
    if (!this.assistantWritten && (result.summary || result.tokens)) {
      const stopReason = result.turnsExceeded || result.budgetExceeded
        ? 'aborted'
        : result.exitCode === 0
          ? 'stop'
          : 'error'
      this.recordAssistantText(result.summary, result.tokens, result.costTotal, stopReason)
    }
    const piUsage = toPiUsage(result.tokens, result.costTotal)
    if (piUsage) {
      const d = this.now()
      const { id, parentId } = this.nextId('ext')
      this.writeLine({
        type: 'usage',
        id,
        parentId,
        timestamp: d.toISOString(),
        kind: 'external-cli',
        provider: this.opts.harness,
        ...(this.opts.model ? { model: this.opts.model } : {}),
        usage: piUsage,
      })
    }
    const d = this.now()
    const { id, parentId } = this.nextId('ext')
    this.writeLine({
      type: 'custom',
      id,
      parentId,
      timestamp: d.toISOString(),
      customType: 'trace_external_finish',
      data: {
        harness: this.opts.harness,
        exitCode: result.exitCode,
        ...(result.externalSessionId ? { externalSessionId: result.externalSessionId } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.quotaLimited ? { quotaLimited: result.quotaLimited } : {}),
        ...(result.budgetExceeded ? { budgetExceeded: true } : {}),
        ...(result.turnsExceeded ? { turnsExceeded: true } : {}),
      },
    })
  }
}

export function createExternalTraceRecorder(opts: ExternalTraceRecorderOptions): ExternalTraceRecorder {
  return new ExternalTraceRecorder(opts)
}
