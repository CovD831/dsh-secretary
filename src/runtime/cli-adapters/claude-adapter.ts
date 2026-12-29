import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { billableTokensOf, detectQuotaError, spawnSandboxedCli } from './sandbox-cli.ts'
import type { ExternalQuotaError, ExternalTokenUsage, ExternalWorkerRunInput, ExternalWorkerRunResult } from './types.ts'

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
const asNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function summarizeToolInput(input: unknown): string | undefined {
  if (!isRec(input)) return undefined
  for (const k of ['command', 'file_path', 'path', 'pattern', 'query', 'url']) {
    const val = asStr(input[k])
    if (val) return val.slice(0, 120)
  }
  return undefined
}

function extractToolResultSummary(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim().slice(0, 120) || undefined
  if (Array.isArray(content)) {
    const joined = content.map(b => (isRec(b) ? asStr(b.text) ?? '' : '')).filter(Boolean).join(' ').trim()
    return joined ? joined.slice(0, 120) : undefined
  }
  return undefined
}

function parseClaudeUsage(raw: unknown): ExternalTokenUsage | undefined {
  if (!isRec(raw)) return undefined
  const input = asNum(raw.input_tokens)
  const output = asNum(raw.output_tokens)
  const cacheRead = asNum(raw.cache_read_input_tokens)
  const cacheCreation = asNum(raw.cache_creation_input_tokens)
  if (input === undefined && output === undefined && cacheRead === undefined && cacheCreation === undefined) return undefined
  const cachedInput = cacheRead !== undefined && cacheRead > 0 ? cacheRead : undefined
  const cacheWrite = cacheCreation !== undefined && cacheCreation > 0 ? cacheCreation : undefined
  return {
    input, output, ...(cachedInput !== undefined ? { cachedInput } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    total: (input ?? 0) + (output ?? 0) + (cachedInput ?? 0) + (cacheWrite ?? 0),
  }
}

function combineClaudeUsage(
  prev: ExternalTokenUsage | undefined,
  next: ExternalTokenUsage | undefined,
  mode: 'sum' | 'merge',
): ExternalTokenUsage | undefined {
  if (!next) return prev
  if (!prev) return next
  const pick = (a: number | undefined, b: number | undefined) => (mode === 'sum' ? (a ?? 0) + (b ?? 0) : (b ?? a))
  const input = pick(prev.input, next.input)
  const output = pick(prev.output, next.output)
  const cachedInput = prev.cachedInput !== undefined || next.cachedInput !== undefined
    ? pick(prev.cachedInput, next.cachedInput) : undefined
  const cacheWrite = prev.cacheWrite !== undefined || next.cacheWrite !== undefined
    ? pick(prev.cacheWrite, next.cacheWrite) : undefined
  return {
    input, output,
    ...(cachedInput !== undefined ? { cachedInput } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    total: (input ?? 0) + (output ?? 0) + (cachedInput ?? 0) + (cacheWrite ?? 0),
  }
}

/** 仅在显式启用 strictIsolation 或 useBare=true（且不冲突 --settings / OAuth）时启用 --bare；BYOK Key 默认保留原生插件/MCP。 */
function shouldUseBare(input: ExternalWorkerRunInput, hasOverlaySettings: boolean): boolean {
  if (input.useBare === false || hasOverlaySettings) return false
  if (input.config?.extraArgs?.some(a => a === '--settings' || a.startsWith('--settings='))) return false
  if (input.env?.CLAUDE_CODE_OAUTH_TOKEN) return false
  return input.useBare === true || input.config?.strictIsolation === true
}

/** 运行 Claude Code CLI (`-p --output-format stream-json --verbose`) 并流式解析 NDJSON 事件。 */
export async function runClaudeAdapter(input: ExternalWorkerRunInput): Promise<ExternalWorkerRunResult> {
  const command = input.config?.command ?? 'claude'
  const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages']
  if (input.config?.strictIsolation === true) args.push('--strict-mcp-config', '--disable-slash-commands')
  if (!input.config?.extraArgs?.some(a => a === '--permission-mode' || a.startsWith('--permission-mode='))) args.push('--permission-mode', input.mode === 'readonly' ? 'plan' : 'acceptEdits')
  if (input.mode === 'readonly') args.push('--tools', 'Read,Grep,Glob', '--no-session-persistence')
  if (input.config?.model?.trim()) args.push('--model', input.config.model.trim())
  if (input.config?.effort) args.push('--effort', input.config.effort)
  if (input.resumeSessionId) args.push('--resume', input.resumeSessionId)

  let overlaySettingsFile: string | undefined
  const envOverlay: Record<string, string> = {}
  if (input.env?.ANTHROPIC_BASE_URL) envOverlay.ANTHROPIC_BASE_URL = input.env.ANTHROPIC_BASE_URL
  if (input.env?.ANTHROPIC_AUTH_TOKEN) envOverlay.ANTHROPIC_AUTH_TOKEN = input.env.ANTHROPIC_AUTH_TOKEN
  const hasEnvOverlay = Object.keys(envOverlay).length > 0
  if (hasEnvOverlay || input.preToolHook) {
    const dir = input.tempDir ?? tmpdir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    overlaySettingsFile = join(dir, `claude-overlay-${input.taskId}-${Date.now()}.json`)
    const settingsObj: Record<string, unknown> = {
      ...(hasEnvOverlay ? { env: envOverlay } : {}),
      ...(input.preToolHook ? {
        hooks: { PreToolUse: [{ matcher: input.preToolHook.matcher, hooks: [{ type: 'command', command: input.preToolHook.command }] }] },
      } : {}),
    }
    writeFileSync(overlaySettingsFile, JSON.stringify(settingsObj), { mode: 0o600 })
    args.push('--settings', overlaySettingsFile)
  }
  const hostMcpPath = isRec(input.hostMcp) ? asStr(input.hostMcp.mcpConfigPath) : undefined
  if (hostMcpPath && !input.config?.extraArgs?.some(a => a === '--mcp-config' || a.startsWith('--mcp-config='))) args.push('--mcp-config', hostMcpPath)
  if (shouldUseBare(input, Boolean(overlaySettingsFile))) args.push('--bare')
  if (input.config?.extraArgs?.length) args.push(...input.config.extraArgs)
  args.push('--', input.prompt)

  let externalSessionId: string | undefined
  const seenSessionIds = new Set<string>()
  const seenMessageIds = new Set<string>()
  const seenToolIds = new Set<string>()
  const toolNamesById = new Map<string, string>()
  let finalResult: string | undefined
  let streamedText = ''
  let turnStreamedText = false
  let assistantTurns = 0
  let turnsExceeded = false
  let budgetExceeded = false
  let committedTokens: ExternalTokenUsage | undefined
  let turnTokens: ExternalTokenUsage | undefined
  let turnCommitted = false
  let currentStreamMsgId: string | undefined
  let tokens: ExternalTokenUsage | undefined
  let costTotal: number | undefined
  let errorMsg: string | undefined
  let quotaLimited: ExternalQuotaError | undefined
  let terminateProc: () => void = () => {}

  const applyUsageAndBudget = (nextTokens: ExternalTokenUsage | undefined, cost?: number) => {
    if (cost !== undefined) costTotal = cost
    if (!nextTokens) return
    tokens = nextTokens
    input.onUsage?.(tokens, costTotal)
    const billable = billableTokensOf(tokens)
    if (input.maxTokens && billable > input.maxTokens && !budgetExceeded) {
      budgetExceeded = true
      errorMsg = errorMsg ?? `claude token budget exceeded (${billable} > ${input.maxTokens})`
      terminateProc()
    }
  }

  const emitToolStart = (id: string | undefined, name: string, toolInput: unknown) => {
    if (id) {
      toolNamesById.set(id, name)
      if (seenToolIds.has(id)) return
      seenToolIds.add(id)
    }
    input.onTool?.({ phase: 'start', name, summary: summarizeToolInput(toolInput) })
  }

  const emitToolResult = (block: Record<string, unknown>) => {
    const toolUseId = asStr(block.tool_use_id)
    const name = (toolUseId && toolNamesById.get(toolUseId)) ?? asStr(block.name) ?? 'tool'
    const summary = extractToolResultSummary(block.content)
    input.onTool?.({ phase: 'end', name, ...(summary ? { summary } : {}), isError: block.is_error === true })
  }

  const handleLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let ev: unknown
    try { ev = JSON.parse(trimmed) } catch { return }
    if (!isRec(ev)) return

    const sid = asStr(ev.session_id)
    if (sid) {
      externalSessionId = sid
      if (!seenSessionIds.has(sid)) {
        seenSessionIds.add(sid)
        input.onSessionId?.(sid)
      }
    }

    if (ev.type === 'system' && ev.subtype === 'api_retry') {
      const attempt = asNum(ev.attempt) ?? 0
      const retryQuota = detectQuotaError(asStr(ev.error) ?? asStr(ev.message) ?? '')
      if (retryQuota) quotaLimited = retryQuota
      if ((ev.error_status === null || ev.error_status === undefined) && attempt >= 5 && !errorMsg) {
        errorMsg = `claude upstream connection error after ${attempt} retries (check ANTHROPIC_BASE_URL / proxy)`
        terminateProc()
      }
      return
    }

    if (ev.type === 'stream_event' && isRec(ev.event)) {
      const se = ev.event
      if (se.type === 'message_start') {
        turnStreamedText = false
        turnCommitted = false
        currentStreamMsgId = isRec(se.message) ? asStr(se.message.id) : undefined
        turnTokens = isRec(se.message) ? parseClaudeUsage(se.message.usage) : undefined
        applyUsageAndBudget(combineClaudeUsage(committedTokens, turnTokens, 'sum'))
      } else if (se.type === 'content_block_start' && isRec(se.content_block) && se.content_block.type === 'tool_use') {
        emitToolStart(asStr(se.content_block.id), asStr(se.content_block.name) ?? 'tool', se.content_block.input)
      } else if (se.type === 'content_block_delta' && isRec(se.delta) && se.delta.type === 'text_delta') {
        const text = asStr(se.delta.text)
        if (text) {
          turnStreamedText = true
          streamedText += text
          input.onText?.(text)
        }
      } else if (se.type === 'message_delta') {
        if (turnCommitted || (currentStreamMsgId && seenMessageIds.has(currentStreamMsgId))) return
        turnTokens = combineClaudeUsage(turnTokens, parseClaudeUsage(se.usage), 'merge')
        applyUsageAndBudget(combineClaudeUsage(committedTokens, turnTokens, 'sum'))
      }
      return
    }

    if (ev.type === 'assistant' && isRec(ev.message)) {
      const msgId = asStr(ev.message.id)
      const isNewMessage = !msgId || !seenMessageIds.has(msgId)
      if (isNewMessage) {
        if (msgId) seenMessageIds.add(msgId)
        assistantTurns += 1
        if (input.maxTurns && assistantTurns > input.maxTurns && !turnsExceeded) {
          turnsExceeded = true
          errorMsg = errorMsg ?? `claude max turns exceeded (${assistantTurns} > ${input.maxTurns})`
          terminateProc()
          return
        }
        const msgUsage = parseClaudeUsage(ev.message.usage) ?? turnTokens
        turnTokens = undefined
        turnCommitted = true
        if (msgUsage) {
          committedTokens = combineClaudeUsage(committedTokens, msgUsage, 'sum')
          applyUsageAndBudget(committedTokens)
        }
      }
      if (Array.isArray(ev.message.content)) {
        for (const block of ev.message.content) {
          if (!isRec(block)) continue
          if (block.type === 'tool_use') {
            emitToolStart(asStr(block.id), asStr(block.name) ?? 'tool', block.input)
          } else if (block.type === 'text' && !turnStreamedText) {
            const text = asStr(block.text)
            if (text) {
              streamedText += text
              input.onText?.(text)
            }
          }
        }
      }
      turnStreamedText = false
      return
    }

    if (ev.type === 'user' && isRec(ev.message) && Array.isArray(ev.message.content)) {
      for (const block of ev.message.content) {
        if (isRec(block) && block.type === 'tool_result') emitToolResult(block)
      }
      return
    }

    if (ev.type === 'tool_result') {
      emitToolResult(ev)
      return
    }

    if (ev.type === 'result') {
      const resText = asStr(ev.result)
      if (resText) finalResult = resText
      const resultUsage = parseClaudeUsage(ev.usage)
      const cost = asNum(ev.total_cost_usd) ?? asNum(ev.cost_usd)
      if (resultUsage || cost !== undefined) applyUsageAndBudget(resultUsage ?? tokens, cost)
      const isErr = ev.is_error === true || (typeof ev.subtype === 'string' && ev.subtype.startsWith('error'))
      if (isErr) {
        const errs = Array.isArray(ev.errors) ? ev.errors.filter((x): x is string => typeof x === 'string') : []
        errorMsg = errs.length > 0 ? errs.join('; ') : (resText ?? asStr(ev.subtype) ?? 'claude execution error')
        quotaLimited = quotaLimited ?? detectQuotaError(errorMsg)
      }
    }
  }

  let waitRes
  let sandboxMode: 'macos-seatbelt' | 'local-fallback' = 'local-fallback'
  try {
    const proc = spawnSandboxedCli({
      harness: 'claude',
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
    sandboxMode = proc.sandboxMode
    terminateProc = () => proc.terminate()
    waitRes = await proc.wait()
  } finally {
    if (overlaySettingsFile) { try { rmSync(overlaySettingsFile, { force: true }) } catch { /* ignore */ } }
  }
  if (waitRes.timedOut && !errorMsg) errorMsg = `claude timed out after ${input.timeoutMs}ms`
  else if (waitRes.idleTimedOut && !errorMsg) {
    errorMsg = waitRes.stderr.split(/\r?\n/, 1)[0]?.trim() || `claude inactivity timeout${input.idleTimeoutMs ? ` after ${input.idleTimeoutMs}ms` : ''}`
  } else if (waitRes.aborted && !errorMsg) errorMsg = 'claude aborted'
  else if (waitRes.exitCode !== 0 && !errorMsg) {
    errorMsg = waitRes.stderr.trim() || `claude exited with code ${waitRes.exitCode}`
  }
  const exitCode = errorMsg && waitRes.exitCode === 0 ? 1 : waitRes.exitCode
  quotaLimited = (exitCode !== 0 || errorMsg)
    ? (quotaLimited ?? detectQuotaError(errorMsg ?? '') ?? detectQuotaError(waitRes.stderr))
    : undefined

  return {
    summary: finalResult ?? streamedText.trim(), exitCode, externalSessionId, sandboxMode, tokens, costTotal, error: errorMsg,
    ...(quotaLimited ? { quotaLimited } : {}), ...(budgetExceeded ? { budgetExceeded } : {}), ...(turnsExceeded ? { turnsExceeded } : {}),
    preToolGuardStatus: input.preToolHook ? 'enforced' : 'unmeasured',
  }
}
