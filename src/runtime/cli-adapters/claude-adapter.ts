import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSandboxedCli } from './sandbox-cli.ts'
import type { ExternalTokenUsage, ExternalWorkerRunInput, ExternalWorkerRunResult } from './types.ts'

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
    input,
    output,
    ...(cachedInput !== undefined ? { cachedInput } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    total: (input ?? 0) + (output ?? 0) + (cachedInput ?? 0) + (cacheWrite ?? 0),
  }
}

/** 运行 Claude Code CLI (`-p --output-format stream-json --verbose`) 并流式解析 NDJSON 事件。 */
export async function runClaudeAdapter(input: ExternalWorkerRunInput): Promise<ExternalWorkerRunResult> {
  const command = input.config?.command ?? 'claude'
  const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose']
  args.push('--permission-mode', input.mode === 'readonly' ? 'plan' : 'acceptEdits')
  if (input.config?.model?.trim()) args.push('--model', input.config.model.trim())
  if (input.config?.effort) args.push('--effort', input.config.effort)
  if (input.resumeSessionId) args.push('--resume', input.resumeSessionId)
  let overlaySettingsFile: string | undefined
  if (input.env && (input.env.ANTHROPIC_BASE_URL || input.env.ANTHROPIC_AUTH_TOKEN)) {
    const dir = input.tempDir ?? tmpdir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    overlaySettingsFile = join(dir, `claude-overlay-${input.taskId}-${Date.now()}.json`)
    const envOverlay: Record<string, string> = {}
    if (input.env.ANTHROPIC_BASE_URL) envOverlay.ANTHROPIC_BASE_URL = input.env.ANTHROPIC_BASE_URL
    if (input.env.ANTHROPIC_AUTH_TOKEN) envOverlay.ANTHROPIC_AUTH_TOKEN = input.env.ANTHROPIC_AUTH_TOKEN
    writeFileSync(overlaySettingsFile, JSON.stringify({ env: envOverlay }), { mode: 0o600 })
    args.push('--settings', overlaySettingsFile)
  }
  if (input.config?.extraArgs?.length) args.push(...input.config.extraArgs)
  args.push('--', input.prompt)

  let externalSessionId: string | undefined
  const seenSessionIds = new Set<string>()
  let finalResult: string | undefined
  let streamedText = ''
  let tokens: ExternalTokenUsage | undefined
  let costTotal: number | undefined
  let errorMsg: string | undefined
  let terminateProc: () => void = () => {}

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
      if ((ev.error_status === null || ev.error_status === undefined) && attempt >= 5 && !errorMsg) {
        errorMsg = `claude upstream connection error after ${attempt} retries (check ANTHROPIC_BASE_URL / proxy)`
        terminateProc()
      }
      return
    }

    if (ev.type === 'assistant' && isRec(ev.message) && Array.isArray(ev.message.content)) {
      for (const block of ev.message.content) {
        if (!isRec(block)) continue
        if (block.type === 'tool_use') {
          input.onTool?.({
            phase: 'start',
            name: asStr(block.name) ?? 'tool',
            summary: summarizeToolInput(block.input),
          })
        } else if (block.type === 'text') {
          const text = asStr(block.text)
          if (text) {
            streamedText += text
            input.onText?.(text)
          }
        }
      }
      return
    }

    if (ev.type === 'result') {
      const resText = asStr(ev.result)
      if (resText) finalResult = resText
      tokens = parseClaudeUsage(ev.usage) ?? tokens
      costTotal = asNum(ev.total_cost_usd) ?? asNum(ev.cost_usd) ?? costTotal
      const isErr = ev.is_error === true || (typeof ev.subtype === 'string' && ev.subtype.startsWith('error'))
      if (isErr) {
        const errs = Array.isArray(ev.errors) ? ev.errors.filter((x): x is string => typeof x === 'string') : []
        errorMsg = errs.length > 0 ? errs.join('; ') : (resText ?? asStr(ev.subtype) ?? 'claude execution error')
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
      env: input.env,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      idleTimeoutMs: input.idleTimeoutMs,
      onStdoutLine: handleLine,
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

  return {
    summary: finalResult ?? streamedText.trim(),
    exitCode: errorMsg && waitRes.exitCode === 0 ? 1 : waitRes.exitCode,
    externalSessionId,
    sandboxMode,
    tokens,
    costTotal,
    error: errorMsg,
    preToolGuardStatus: 'unmeasured',
  }
}
