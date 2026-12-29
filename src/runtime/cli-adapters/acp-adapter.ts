import { buildAcpMcpServers, buildAcpPromptBlocks, parseAcpCapabilities } from '../direct-threads/acp-rpc.ts'
import { billableTokensOf, detectQuotaError, spawnSandboxedCli } from './sandbox-cli.ts'
import type {
  ExternalHarnessId, ExternalQuotaError, ExternalTokenUsage, ExternalWorkerRunInput, ExternalWorkerRunResult,
} from './types.ts'

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
const asNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const READONLY_KINDS = new Set(['read', 'search', 'think'])
const idleTimeoutMsg = (harness: string, stderr: string, idleMs?: number): string =>
  stderr.split(/\r?\n/, 1)[0]?.trim() || `${harness} inactivity timeout${idleMs ? ` after ${idleMs}ms` : ''}`

export function parseAcpUsage(raw: unknown): ExternalTokenUsage | undefined {
  if (!isRec(raw)) return undefined
  const input = asNum(raw.input_tokens) ?? asNum(raw.inputTokens) ?? asNum(raw.input)
  const output = asNum(raw.output_tokens) ?? asNum(raw.outputTokens) ?? asNum(raw.output)
  const cached = asNum(raw.cached_input_tokens) ?? asNum(raw.cachedReadTokens) ?? asNum(raw.cacheReadTokens) ?? asNum(raw.cachedInput)
  const cacheWrite = asNum(raw.cache_write_tokens) ?? asNum(raw.cachedWriteTokens) ?? asNum(raw.cacheWriteTokens) ?? asNum(raw.cacheWrite)
  if (input === undefined && output === undefined && cached === undefined && cacheWrite === undefined) return undefined
  const total = asNum(raw.total_tokens) ?? asNum(raw.totalTokens) ?? asNum(raw.total)
    ?? ((input ?? 0) + (output ?? 0) + (cached ?? 0) + (cacheWrite ?? 0))
  return {
    input, output,
    ...(cached !== undefined ? { cachedInput: cached } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    total,
  }
}

export function defaultAcpArgs(harness: ExternalHarnessId, model?: string, extra?: readonly string[]): string[] {
  const base: Record<ExternalHarnessId, string[]> = {
    mcode: ['acp'],
    opencode: ['acp'],
    omp: ['acp'],
    agy: ['acp'],
    gemini: ['--acp', '--approval-mode', 'default'],
    dsh: [],
    claude: [],
    codex: [],
  }
  const out = [...base[harness]]
  if (model?.trim() && (harness === 'gemini' || harness === 'opencode' || harness === 'omp')) out.push('-m', model.trim())
  if (extra?.length) out.push(...extra)
  return out
}

export function hasAcpFlag(args?: readonly string[]): boolean {
  return Boolean(args?.some(a => a === 'acp' || a === '--acp'))
}

function buildPermissionOutcome(mode: 'readonly' | 'coding', params: unknown): Record<string, unknown> {
  if (!isRec(params)) return { outcome: 'cancelled' }
  const toolKind = isRec(params.toolCall) ? asStr(params.toolCall.kind) : undefined
  const allow = mode === 'coding' || (toolKind !== undefined && READONLY_KINDS.has(toolKind))
  const options = Array.isArray(params.options) ? params.options.filter(isRec) : []

  if (allow) {
    const opt = options.find(o => o.kind === 'allow_once' || o.kind === 'allow_always') ?? options[0]
    const optionId = opt ? asStr(opt.optionId) : undefined
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
  }
  const rejectOpt = options.find(o => o.kind === 'reject_once' || o.kind === 'reject_always')
  const rejectId = rejectOpt ? asStr(rejectOpt.optionId) : undefined
  return rejectId ? { outcome: 'selected', optionId: rejectId } : { outcome: 'cancelled' }
}

async function runDshHeadlessFallback(input: ExternalWorkerRunInput): Promise<ExternalWorkerRunResult> {
  let output = ''
  const proc = spawnSandboxedCli({
    harness: 'dsh',
    command: input.config?.command ?? 'dsh',
    args: ['headless', input.prompt, ...(input.config?.extraArgs ?? [])],
    workDir: input.workDir,
    readonly: input.mode === 'readonly',
    tempDir: input.tempDir,
    extraWriteDirs: input.extraWriteDirs,
    ...(input.extraDenyReadDirs?.length ? { extraDenyReadDirs: input.extraDenyReadDirs } : {}),
    preserveXdgConfig: input.preserveXdgConfig,
    isolatedHome: input.config?.isolatedHome,
    env: input.env,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    idleTimeoutMs: input.idleTimeoutMs,
    onStdoutLine: line => {
      output += (output ? '\n' : '') + line
      input.onText?.(line + '\n')
    },
    onPgid: input.onPgid,
  })
  const waitRes = await proc.wait()
  const error = waitRes.timedOut
    ? `dsh timed out after ${input.timeoutMs}ms`
    : waitRes.idleTimedOut
      ? idleTimeoutMsg('dsh', waitRes.stderr, input.idleTimeoutMs)
      : waitRes.aborted
        ? 'dsh aborted'
        : waitRes.exitCode !== 0
          ? (waitRes.stderr.trim() || `dsh exited with code ${waitRes.exitCode}`)
          : undefined
  const quotaLimited = (waitRes.exitCode !== 0 || error)
    ? (detectQuotaError(error ?? '') ?? detectQuotaError(waitRes.stderr))
    : undefined
  return {
    summary: output.trim(),
    exitCode: waitRes.exitCode,
    sandboxMode: proc.sandboxMode,
    error,
    ...(quotaLimited ? { quotaLimited } : {}),
    preToolGuardStatus: 'unmeasured',
  }
}

/** 轻量 JSON-RPC 2.0 over stdio ACP 客户端，统一驱动 opencode/agy/gemini/dsh（含 dsh headless 回退）。 */
export async function runAcpAdapter(input: ExternalWorkerRunInput): Promise<ExternalWorkerRunResult> {
  if (input.harness === 'dsh' && !hasAcpFlag(input.config?.extraArgs)) {
    return runDshHeadlessFallback(input)
  }

  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  let textBuf = ''
  let externalSessionId: string | undefined
  let tokens: ExternalTokenUsage | undefined
  let budgetExceeded = false
  let quotaLimited: ExternalQuotaError | undefined
  let budgetError: string | undefined
  let terminateProc: () => void = () => {}

  const recordUsage = (raw: unknown) => {
    const parsed = parseAcpUsage(raw)
    if (!parsed) return
    tokens = parsed
    input.onUsage?.(parsed)
    if (input.maxTokens && billableTokensOf(parsed) > input.maxTokens && !budgetExceeded) {
      budgetExceeded = true
      budgetError = `${input.harness} token budget exceeded (${billableTokensOf(parsed)} > ${input.maxTokens})`
      terminateProc()
    }
  }

  const rejectAll = (err: Error) => {
    for (const p of pending.values()) p.reject(err)
    pending.clear()
  }

  let writeRaw: (s: string) => void = () => {}

  const handleNotification = (method: string, params: unknown) => {
    if (method !== 'session/update' || !isRec(params)) return
    const upd = isRec(params.update) ? params.update : params
    const kind = asStr(upd.sessionUpdate)
    if (kind === 'agent_message_chunk') {
      const text = isRec(upd.content) ? asStr(upd.content.text) : asStr(upd.text)
      if (text) {
        textBuf += text
        input.onText?.(text)
      }
    } else if (kind === 'tool_call') {
      input.onTool?.({
        phase: 'start',
        name: asStr(upd.title) ?? asStr(upd.kind) ?? 'tool',
        summary: asStr(upd.kind),
      })
    } else if (kind === 'tool_call_update' && (upd.status === 'completed' || upd.status === 'failed')) {
      input.onTool?.({
        phase: 'end',
        name: asStr(upd.title) ?? asStr(upd.kind) ?? 'tool',
        isError: upd.status === 'failed',
      })
    }
    if (upd.usage !== undefined) recordUsage(upd.usage)
  }

  const handleLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let msg: unknown
    try { msg = JSON.parse(trimmed) } catch { return }
    if (!isRec(msg)) return

    if (typeof msg.id === 'number' && !msg.method) {
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      if (isRec(msg.error)) entry.reject(new Error(asStr(msg.error.message) ?? 'ACP RPC error'))
      else entry.resolve(msg.result)
      return
    }

    if (typeof msg.method === 'string' && msg.id !== undefined) {
      if (msg.method === 'session/request_permission') {
        const outcome = buildPermissionOutcome(input.mode, msg.params)
        writeRaw(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { outcome } }) + '\n')
      } else {
        writeRaw(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\n')
      }
      return
    }

    if (typeof msg.method === 'string') handleNotification(msg.method, msg.params)
  }

  const proc = spawnSandboxedCli({
    harness: input.harness,
    command: input.config?.command ?? input.harness,
    args: defaultAcpArgs(input.harness, input.config?.model, input.config?.extraArgs),
    workDir: input.workDir,
    readonly: input.mode === 'readonly',
    tempDir: input.tempDir,
    extraWriteDirs: input.extraWriteDirs,
    ...(input.extraDenyReadDirs?.length ? { extraDenyReadDirs: input.extraDenyReadDirs } : {}),
    preserveXdgConfig: input.preserveXdgConfig,
    isolatedHome: input.config?.isolatedHome,
    env: input.env,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    idleTimeoutMs: input.idleTimeoutMs,
    stdin: 'pipe',
    onStdoutLine: handleLine,
    onPgid: input.onPgid,
  })
  writeRaw = s => proc.writeStdin(s)
  terminateProc = () => proc.terminate()

  let exited = false
  let exitError: Error | undefined
  const waitPromise = proc.wait().then(res => {
    exited = true
    const msg = res.idleTimedOut
      ? idleTimeoutMsg(input.harness, res.stderr, input.idleTimeoutMs)
      : (res.stderr.trim() || `ACP process exited with code ${res.exitCode}`)
    exitError = new Error(msg)
    rejectAll(exitError)
    return res
  })

  const sendRequest = (method: string, params: Record<string, unknown>) => {
    if (exited) return Promise.reject(exitError ?? new Error('ACP process exited'))
    return new Promise<unknown>((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      proc.writeStdin(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  let rpcError: string | undefined
  let rpcCompleted = false
  try {
    const initRes = await sendRequest('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })
    const caps = parseAcpCapabilities(initRes)
    const mcpServers = input.mcpServers
      ? input.mcpServers.filter(s => s['type'] !== 'http' || caps.mcpHttp)
      : (input.stateDir ? buildAcpMcpServers(input.stateDir, caps, { readOnly: input.mode === 'readonly', ...(input.hostMcp ? { hostMcp: input.hostMcp } : {}) }) : [])
    const sessRes = input.resumeSessionId
      ? await sendRequest('session/load', { sessionId: input.resumeSessionId, cwd: input.workDir, mcpServers })
      : await sendRequest('session/new', { cwd: input.workDir, mcpServers })
    externalSessionId = (isRec(sessRes) ? asStr(sessRes.sessionId) : undefined) ?? input.resumeSessionId
    if (externalSessionId) input.onSessionId?.(externalSessionId)

    const promptRes = await sendRequest('session/prompt', {
      sessionId: externalSessionId,
      prompt: buildAcpPromptBlocks({ prompt: input.prompt, ...(input.attachments ? { attachments: input.attachments } : {}) }, caps.promptImage),
    })
    if (isRec(promptRes) && promptRes.usage !== undefined) recordUsage(promptRes.usage)
    if (!budgetExceeded) rpcCompleted = true
  } catch (err) {
    rpcError = err instanceof Error ? err.message : String(err)
  } finally {
    proc.closeStdin()
    proc.terminate()
  }

  const waitRes = await waitPromise
  const error = budgetError ?? (rpcCompleted
    ? undefined
    : (waitRes.timedOut
      ? `${input.harness} timed out after ${input.timeoutMs}ms`
      : waitRes.idleTimedOut
        ? idleTimeoutMsg(input.harness, waitRes.stderr, input.idleTimeoutMs)
        : waitRes.aborted
          ? `${input.harness} aborted`
          : (rpcError ?? (waitRes.stderr.trim() || `${input.harness} exited with code ${waitRes.exitCode}`))))
  const exitCode = rpcCompleted && !budgetExceeded ? 0 : (waitRes.exitCode || 1)
  quotaLimited = (exitCode !== 0 || error)
    ? (detectQuotaError(error ?? '') ?? detectQuotaError(waitRes.stderr))
    : undefined

  return {
    summary: textBuf.trim(),
    exitCode,
    externalSessionId,
    sandboxMode: proc.sandboxMode,
    ...(tokens ? { tokens } : {}),
    error,
    ...(quotaLimited ? { quotaLimited } : {}),
    ...(budgetExceeded ? { budgetExceeded } : {}),
    preToolGuardStatus: 'unmeasured',
  }
}
