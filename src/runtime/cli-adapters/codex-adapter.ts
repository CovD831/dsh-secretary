import { spawnSandboxedCli } from './sandbox-cli.ts'
import type { ExternalTokenUsage, ExternalWorkerRunInput, ExternalWorkerRunResult } from './types.ts'

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
const asNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function extractItemText(item: Record<string, unknown>): string | undefined {
  const direct = asStr(item.text)
  if (direct) return direct
  if (Array.isArray(item.content)) {
    const parts: string[] = []
    for (const c of item.content) {
      if (isRec(c) && typeof c.text === 'string') parts.push(c.text)
    }
    if (parts.length > 0) return parts.join('')
  }
  return undefined
}

function parseCodexUsage(raw: unknown): ExternalTokenUsage | undefined {
  if (!isRec(raw)) return undefined
  const input = asNum(raw.input_tokens)
  const output = asNum(raw.output_tokens)
  const cached = asNum(raw.cached_input_tokens)
  if (input === undefined && output === undefined) return undefined
  return {
    input,
    output,
    cachedInput: cached,
    total: (input ?? 0) + (output ?? 0),
  }
}

/** 运行 Codex CLI (`exec --json` / `exec resume <id> --json`) 并解析 NDJSON 事件。 */
export async function runCodexAdapter(input: ExternalWorkerRunInput): Promise<ExternalWorkerRunResult> {
  const command = input.config?.command ?? 'codex'
  const args: string[] = input.resumeSessionId
    ? ['exec', 'resume', input.resumeSessionId, '--json']
    : ['exec', '--json']
  if (input.mode === 'readonly') args.push('--sandbox', 'read-only')
  if (input.config?.model?.trim()) args.push('-m', input.config.model.trim())
  if (input.config?.effort) args.push('-c', `model_reasoning_effort=${input.config.effort}`)
  if (input.config?.extraArgs?.length) args.push(...input.config.extraArgs)
  args.push('--', input.prompt)

  let externalSessionId: string | undefined
  let streamedText = ''
  let tokens: ExternalTokenUsage | undefined
  let errorMsg: string | undefined

  const handleLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let ev: unknown
    try { ev = JSON.parse(trimmed) } catch { return }
    if (!isRec(ev)) return

    if (ev.type === 'thread.started') {
      const tid = asStr(ev.thread_id)
      if (tid) externalSessionId = tid
      return
    }

    if ((ev.type === 'item.started' || ev.type === 'item.completed') && isRec(ev.item)) {
      const phase = ev.type === 'item.started' ? 'start' : 'end'
      const itemType = asStr(ev.item.type) ?? 'item'
      if (itemType === 'agent_message' || itemType === 'message') {
        if (phase === 'end') {
          const text = extractItemText(ev.item)
          if (text) {
            streamedText += (streamedText ? '\n' : '') + text
            input.onText?.(text)
          }
        }
        return
      }
      const toolName = asStr(ev.item.tool) ?? asStr(ev.item.name) ?? itemType
      const summary = asStr(ev.item.command) ?? asStr(ev.item.path) ?? asStr(ev.item.query)
      input.onTool?.({
        phase,
        name: toolName,
        summary: summary?.slice(0, 120),
        isError: ev.item.status === 'failed',
      })
      return
    }

    if (ev.type === 'turn.completed') {
      tokens = parseCodexUsage(ev.usage) ?? tokens
      return
    }

    if (ev.type === 'error' || ev.type === 'turn.failed') {
      const errObj = isRec(ev.error) ? asStr(ev.error.message) : undefined
      errorMsg = asStr(ev.message) ?? errObj ?? 'codex turn failed'
    }
  }

  const proc = spawnSandboxedCli({
    harness: 'codex',
    command,
    args,
    workDir: input.workDir,
    readonly: input.mode === 'readonly',
    tempDir: input.tempDir,
    env: input.env,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    onStdoutLine: handleLine,
  })

  const waitRes = await proc.wait()
  if (waitRes.timedOut && !errorMsg) errorMsg = `codex timed out after ${input.timeoutMs}ms`
  else if (waitRes.aborted && !errorMsg) errorMsg = 'codex aborted'
  else if (waitRes.exitCode !== 0 && !errorMsg) {
    errorMsg = waitRes.stderr.trim() || `codex exited with code ${waitRes.exitCode}`
  }

  return {
    summary: streamedText.trim(),
    exitCode: errorMsg && waitRes.exitCode === 0 ? 1 : waitRes.exitCode,
    externalSessionId,
    sandboxMode: proc.sandboxMode,
    tokens,
    error: errorMsg,
    preToolGuardStatus: 'unmeasured',
  }
}
