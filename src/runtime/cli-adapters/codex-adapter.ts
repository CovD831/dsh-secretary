import { billableTokensOf, detectQuotaError, spawnSandboxedCli } from './sandbox-cli.ts'
import type { ExternalQuotaError, ExternalTokenUsage, ExternalWorkerRunInput, ExternalWorkerRunResult } from './types.ts'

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
  const rawInput = asNum(raw.input_tokens)
  const output = asNum(raw.output_tokens)
  const cached = asNum(raw.cached_input_tokens)
  if (rawInput === undefined && output === undefined && cached === undefined) return undefined
  const cachedVal = cached ?? 0
  const input = rawInput !== undefined ? Math.max(0, rawInput - cachedVal) : undefined
  return {
    input,
    output,
    ...(cached !== undefined ? { cachedInput: cached } : {}),
    total: (input ?? 0) + (output ?? 0) + cachedVal,
  }
}

function accumulateCodexUsage(
  prev: ExternalTokenUsage | undefined,
  next: ExternalTokenUsage | undefined,
): ExternalTokenUsage | undefined {
  if (!next) return prev
  if (!prev) return next
  const input = (prev.input ?? 0) + (next.input ?? 0)
  const output = (prev.output ?? 0) + (next.output ?? 0)
  const hasCached = prev.cachedInput !== undefined || next.cachedInput !== undefined
  const cachedInput = hasCached ? (prev.cachedInput ?? 0) + (next.cachedInput ?? 0) : undefined
  return {
    input,
    output,
    ...(cachedInput !== undefined ? { cachedInput } : {}),
    total: input + output + (cachedInput ?? 0),
  }
}

export function buildCodexByokArgs(env?: Record<string, string | undefined>, extraArgs?: readonly string[]): string[] {
  const baseUrl = env?.OPENAI_BASE_URL?.trim()
  if (!baseUrl || extraArgs?.some(a => /model_provider\s*=/.test(a))) return []
  const escaped = baseUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const auth = env?.OPENAI_API_KEY?.trim() ? 'env_key="OPENAI_API_KEY",' : 'requires_openai_auth=false,'
  return ['-c', 'model_provider=dsh_byok', '-c', `model_providers.dsh_byok={name="dsh_byok",base_url="${escaped}",${auth}wire_api="responses"}`]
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
  args.push(...buildCodexByokArgs(input.env, input.config?.extraArgs))
  if (input.config?.extraArgs?.length) args.push(...input.config.extraArgs)
  args.push('--', input.prompt)

  let externalSessionId: string | undefined
  const seenThreadIds = new Set<string>()
  let streamedText = ''
  let tokens: ExternalTokenUsage | undefined
  let errorMsg: string | undefined
  let quotaLimited: ExternalQuotaError | undefined
  let turns = 0
  let turnsExceeded = false
  let budgetExceeded = false
  let terminateProc: () => void = () => {}

  const handleLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let ev: unknown
    try { ev = JSON.parse(trimmed) } catch { return }
    if (!isRec(ev)) return

    const tid = asStr(ev.thread_id)
    if (tid) {
      externalSessionId = tid
      if (!seenThreadIds.has(tid)) {
        seenThreadIds.add(tid)
        input.onSessionId?.(tid)
      }
    }
    if (ev.type === 'thread.started') return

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
      turns += 1
      tokens = accumulateCodexUsage(tokens, parseCodexUsage(ev.usage))
      if (tokens) input.onUsage?.(tokens)
      if (input.maxTurns && turns > input.maxTurns && !turnsExceeded) {
        turnsExceeded = true
        errorMsg = errorMsg ?? `codex max turns exceeded (${turns} > ${input.maxTurns})`
        terminateProc()
      } else if (input.maxTokens && tokens && billableTokensOf(tokens) > input.maxTokens && !budgetExceeded) {
        budgetExceeded = true
        errorMsg = errorMsg ?? `codex token budget exceeded (${billableTokensOf(tokens)} > ${input.maxTokens})`
        terminateProc()
      }
      return
    }

    if (ev.type === 'error' || ev.type === 'turn.failed') {
      const errObj = isRec(ev.error) ? asStr(ev.error.message) : undefined
      errorMsg = asStr(ev.message) ?? errObj ?? 'codex turn failed'
      quotaLimited = quotaLimited ?? detectQuotaError(errorMsg)
    }
  }

  const proc = spawnSandboxedCli({
    harness: 'codex',
    command,
    args,
    workDir: input.workDir,
    readonly: input.mode === 'readonly',
    tempDir: input.tempDir,
    extraWriteDirs: input.extraWriteDirs,
    ...(input.extraDenyReadDirs?.length ? { extraDenyReadDirs: input.extraDenyReadDirs } : {}),
    preserveXdgConfig: input.preserveXdgConfig,
    env: input.env,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    idleTimeoutMs: input.idleTimeoutMs,
    onStdoutLine: handleLine,
    onPgid: input.onPgid,
  })
  terminateProc = () => proc.terminate()

  const waitRes = await proc.wait()
  if (waitRes.timedOut && !errorMsg) errorMsg = `codex timed out after ${input.timeoutMs}ms`
  else if (waitRes.idleTimedOut && !errorMsg) {
    errorMsg = waitRes.stderr.split(/\r?\n/, 1)[0]?.trim() || `codex inactivity timeout${input.idleTimeoutMs ? ` after ${input.idleTimeoutMs}ms` : ''}`
  } else if (waitRes.aborted && !errorMsg) errorMsg = 'codex aborted'
  else if (waitRes.exitCode !== 0 && !errorMsg) {
    errorMsg = waitRes.stderr.trim() || `codex exited with code ${waitRes.exitCode}`
  }
  const exitCode = errorMsg && waitRes.exitCode === 0 ? 1 : waitRes.exitCode
  quotaLimited = (exitCode !== 0 || errorMsg)
    ? (quotaLimited ?? detectQuotaError(errorMsg ?? '') ?? detectQuotaError(waitRes.stderr))
    : undefined

  return {
    summary: streamedText.trim(),
    exitCode,
    externalSessionId,
    sandboxMode: proc.sandboxMode,
    tokens,
    error: errorMsg,
    ...(quotaLimited ? { quotaLimited } : {}),
    ...(budgetExceeded ? { budgetExceeded } : {}),
    ...(turnsExceeded ? { turnsExceeded } : {}),
    preToolGuardStatus: 'unmeasured',
  }
}
