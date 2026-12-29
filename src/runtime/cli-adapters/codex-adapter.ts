/** Codex CLI adapter powered by persistent `codex app-server --stdio` JSON-RPC 2.0 protocol. */
import { asStr, CodexRpcClient, EMPTY_CODEX_USAGE, extractCodexUsageDelta, isRec, type CumulativeCodexUsage } from '../direct-threads/codex-rpc.ts'
import { classifyToolRisk, isHardRedline } from '../sandbox.ts'
import { billableTokensOf, detectQuotaError, spawnSandboxedCli } from './sandbox-cli.ts'
import type { ExternalQuotaError, ExternalTokenUsage, ExternalWorkerRunInput, ExternalWorkerRunResult } from './types.ts'

export function buildCodexByokArgs(env?: Record<string, string | undefined>, extraArgs?: readonly string[]): string[] {
  const baseUrl = env?.OPENAI_BASE_URL?.trim()
  if (!baseUrl || extraArgs?.some(a => /model_provider\s*=/.test(a))) return []
  const escaped = baseUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const auth = env?.OPENAI_API_KEY?.trim() ? 'env_key="OPENAI_API_KEY",' : 'requires_openai_auth=false,'
  return ['-c', 'model_provider=dsh_byok', '-c', `model_providers.dsh_byok={name="dsh_byok",base_url="${escaped}",${auth}wire_api="responses"}`]
}

function addExtUsage(prev: ExternalTokenUsage | undefined, next: ExternalTokenUsage): ExternalTokenUsage {
  if (!prev) return next
  const input = (prev.input ?? 0) + (next.input ?? 0), output = (prev.output ?? 0) + (next.output ?? 0)
  const hasCached = prev.cachedInput !== undefined || next.cachedInput !== undefined
  const hasWrite = prev.cacheWrite !== undefined || next.cacheWrite !== undefined
  const cachedInput = hasCached ? (prev.cachedInput ?? 0) + (next.cachedInput ?? 0) : undefined
  const cacheWrite = hasWrite ? (prev.cacheWrite ?? 0) + (next.cacheWrite ?? 0) : undefined
  return { input, output, ...(cachedInput !== undefined ? { cachedInput } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}), total: input + output + (cachedInput ?? 0) + (cacheWrite ?? 0) }
}

function evaluateAdapterApproval(method: string, params: unknown, mode: 'readonly' | 'coding', workDir: string): unknown {
  const p = isRec(params) ? params : {}
  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    const cmd = asStr(p.command) ?? (Array.isArray(p.command) ? p.command.filter(c => typeof c === 'string').join(' ') : '')
    const cwd = asStr(p.cwd)
    const hard = !cmd || isHardRedline('bash', { command: cmd, ...(cwd ? { cwd } : {}) }, workDir)
    const unsafeRo = mode === 'readonly' && classifyToolRisk('bash', { command: cmd, ...(cwd ? { cwd } : {}) }, workDir).risk !== 'safe'
    const dec = hard || unsafeRo ? 'decline' : 'accept'
    return method === 'execCommandApproval' ? { decision: dec === 'accept' ? 'approved' : { denied: { rejection: 'blocked' } } } : { decision: dec }
  }
  if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
    const paths = [
      ...(Array.isArray(p.changes) ? p.changes.map(c => (isRec(c) ? asStr(c.path) : undefined)).filter((x): x is string => Boolean(x)) : []),
      ...(isRec(p.fileChanges) ? Object.keys(p.fileChanges) : []),
      ...(asStr(p.grantRoot) ? [asStr(p.grantRoot)!] : []),
    ]
    const blocked = mode === 'readonly' || paths.some(fp => isHardRedline('edit', { path: fp }, workDir))
    const dec = blocked ? 'decline' : 'accept'
    return method === 'applyPatchApproval' ? { decision: dec === 'accept' ? 'approved' : { denied: { rejection: 'blocked' } } } : { decision: dec }
  }
  if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' }
  if (method === 'item/tool/requestUserInput') return { answers: {} }
  throw new Error(`Unsupported server request: ${method}`)
}

/** 通过常驻 `codex app-server --stdio` 双向 JSON-RPC 运行 Codex Worker 并实时采集增量、工具、限流与用量。 */
export async function runCodexAdapter(input: ExternalWorkerRunInput): Promise<ExternalWorkerRunResult> {
  const args = ['app-server', '--stdio', ...buildCodexByokArgs(input.env, input.config?.extraArgs), ...(input.config?.extraArgs ?? [])]
  let writeRaw = (_l: string) => {}, terminateProc = () => {}
  let externalSessionId: string | undefined = input.resumeSessionId, activeThreadId: string | undefined, activeTurnId: string | undefined
  let streamedText = '', tokens: ExternalTokenUsage | undefined, baseline: CumulativeCodexUsage = EMPTY_CODEX_USAGE
  let errorMsg: string | undefined, quotaLimited: ExternalQuotaError | undefined, turns = 0, turnsExceeded = false, budgetExceeded = false
  const streamedItems = new Set<string>()
  let resolveTurn!: () => void
  const turnDone = new Promise<void>(r => { resolveTurn = r })

  const rpc = new CodexRpcClient(line => writeRaw(line), {
    onNotification: (method, params) => {
      if (!isRec(params)) return
      if (method === 'turn/started' && isRec(params.turn)) { activeTurnId = activeTurnId ?? asStr(params.turn.id); return }
      if (method === 'item/agentMessage/delta') {
        const id = asStr(params.itemId), d = typeof params.delta === 'string' ? params.delta : ''
        if (id) streamedItems.add(id)
        if (d) { streamedText += d; input.onText?.(d) }
        return
      }
      if ((method === 'item/started' || method === 'item/completed') && isRec(params.item)) {
        const it = params.item, type = asStr(it.type) ?? 'item', id = asStr(it.id) ?? ''
        if (type === 'agentMessage' || type === 'agent_message') {
          if (method === 'item/completed' && (!id || !streamedItems.has(id))) {
            const text = asStr(it.text)
            if (text) { streamedText += (streamedText ? '\n' : '') + text; input.onText?.(text) }
          }
          return
        }
        const name = asStr(it.tool) ?? asStr(it.name) ?? (type === 'commandExecution' ? 'bash' : type === 'fileChange' ? 'apply_patch' : type)
        const summary = asStr(it.command) ?? asStr(it.path) ?? asStr(it.query)
        input.onTool?.({ phase: method === 'item/started' ? 'start' : 'end', name, ...(summary ? { summary: summary.slice(0, 120) } : {}), isError: it.status === 'failed' || it.status === 'declined' })
        return
      }
      if (method === 'thread/tokenUsage/updated') {
        const res = extractCodexUsageDelta(params.tokenUsage, baseline); baseline = res.next
        if (!res.delta) return
        const ext: ExternalTokenUsage = { input: res.delta.input, output: res.delta.output, ...(res.delta.cacheRead !== undefined ? { cachedInput: res.delta.cacheRead } : {}), ...(res.delta.cacheWrite ? { cacheWrite: res.delta.cacheWrite } : {}), total: res.delta.total }
        tokens = addExtUsage(tokens, ext); input.onUsage?.(ext)
        if (input.maxTokens && billableTokensOf(tokens) > input.maxTokens && !budgetExceeded) {
          budgetExceeded = true; errorMsg = errorMsg ?? `codex token budget exceeded (${billableTokensOf(tokens)} > ${input.maxTokens})`; terminateProc()
        }
        return
      }
      if (method === 'error' && isRec(params.error) && !params.willRetry) {
        errorMsg = asStr(params.error.message) ?? 'codex error'; quotaLimited = quotaLimited ?? detectQuotaError(errorMsg); return
      }
      if (method === 'turn/completed' && isRec(params.turn)) {
        turns += 1
        if (asStr(params.turn.status) === 'failed') {
          errorMsg = (isRec(params.turn.error) ? asStr(params.turn.error.message) : undefined) ?? errorMsg ?? 'codex turn failed'
          quotaLimited = quotaLimited ?? detectQuotaError(errorMsg)
        }
        if (input.maxTurns && turns > input.maxTurns && !turnsExceeded) {
          turnsExceeded = true; errorMsg = errorMsg ?? `codex max turns exceeded (${turns} > ${input.maxTurns})`
        }
        resolveTurn()
      }
    },
    onServerRequest: async (_id, method, params) => evaluateAdapterApproval(method, params, input.mode, input.workDir),
  })

  const proc = spawnSandboxedCli({
    harness: 'codex', command: input.config?.command ?? 'codex', args, workDir: input.workDir, readonly: input.mode === 'readonly',
    tempDir: input.tempDir, extraWriteDirs: input.extraWriteDirs, ...(input.extraDenyReadDirs?.length ? { extraDenyReadDirs: input.extraDenyReadDirs } : {}),
    preserveXdgConfig: input.preserveXdgConfig, env: input.env, signal: input.signal, timeoutMs: input.timeoutMs, idleTimeoutMs: input.idleTimeoutMs, stdin: 'pipe',
    onStdoutLine: l => rpc.handleLine(l), onPgid: input.onPgid,
  })
  writeRaw = l => proc.writeStdin(l)
  terminateProc = () => proc.terminate()
  const onAbort = () => {
    if (activeThreadId && activeTurnId) void rpc.request('turn/interrupt', { threadId: activeThreadId, turnId: activeTurnId }, 1500).catch(() => {})
    setTimeout(() => proc.terminate(), 250).unref?.()
  }
  input.signal?.addEventListener('abort', onAbort, { once: true })
  const waitPromise = proc.wait().then(res => { rpc.rejectPending(res.stderr.trim() || `codex exited with code ${res.exitCode}`); resolveTurn(); return res })

  let rpcError: string | undefined
  try {
    await rpc.request('initialize', { clientInfo: { name: 'dsh-secretary', title: 'DSH Secretary', version: '0.1.0' }, capabilities: { experimentalApi: true, requestAttestation: false } }, Math.min(30_000, input.timeoutMs ?? 30_000))
    rpc.notify('initialized')
    const model = input.config?.model?.trim(), sandbox = input.mode === 'readonly' ? 'read-only' : (proc.sandboxMode === 'macos-seatbelt' ? 'danger-full-access' : 'workspace-write')
    const common = { cwd: input.workDir, approvalPolicy: 'on-request', sandbox, ...(model ? { model } : {}) }
    const thrRes = input.resumeSessionId ? await rpc.request('thread/resume', { threadId: input.resumeSessionId, ...common }) : await rpc.request('thread/start', common)
    activeThreadId = (isRec(thrRes) && isRec(thrRes.thread) ? asStr(thrRes.thread.id) : undefined) ?? input.resumeSessionId
    if (!activeThreadId) throw new Error('codex app-server 未返回 thread.id')
    if (activeThreadId !== externalSessionId) { externalSessionId = activeThreadId; input.onSessionId?.(activeThreadId) }
    else if (input.resumeSessionId) input.onSessionId?.(activeThreadId)
    const rawEffort = input.config?.effort?.trim(), effort = rawEffort === 'max' ? 'xhigh' : rawEffort
    const tRes = await rpc.request('turn/start', { threadId: activeThreadId, input: [{ type: 'text', text: input.prompt, text_elements: [] }], cwd: input.workDir, approvalPolicy: 'on-request', ...(model ? { model } : {}), ...(effort ? { effort } : {}) })
    activeTurnId = isRec(tRes) && isRec(tRes.turn) ? asStr(tRes.turn.id) : activeTurnId
    await turnDone
  } catch (err) {
    if (!input.signal?.aborted) rpcError = err instanceof Error ? err.message : String(err)
  } finally {
    input.signal?.removeEventListener('abort', onAbort)
    proc.closeStdin(); proc.terminate()
  }

  const waitRes = await waitPromise
  if (!budgetExceeded && !turnsExceeded) {
    if (waitRes.timedOut) errorMsg = `codex timed out after ${input.timeoutMs}ms`
    else if (waitRes.idleTimedOut) errorMsg = waitRes.stderr.split(/\r?\n/, 1)[0]?.trim() || `codex inactivity timeout${input.idleTimeoutMs ? ` after ${input.idleTimeoutMs}ms` : ''}`
    else if (waitRes.aborted) errorMsg = errorMsg ?? 'codex aborted'
    else if (!errorMsg) errorMsg = rpcError ?? (waitRes.exitCode !== 0 && turns === 0 ? (waitRes.stderr.trim() || `codex exited with code ${waitRes.exitCode}`) : undefined)
  }
  const exitCode = errorMsg ? (waitRes.exitCode || 1) : 0
  quotaLimited = (exitCode !== 0 || errorMsg) ? (quotaLimited ?? detectQuotaError(errorMsg ?? '') ?? detectQuotaError(waitRes.stderr)) : undefined
  return {
    summary: streamedText.trim(), exitCode, externalSessionId, sandboxMode: proc.sandboxMode,
    tokens, error: errorMsg, ...(quotaLimited ? { quotaLimited } : {}),
    ...(budgetExceeded ? { budgetExceeded } : {}), ...(turnsExceeded ? { turnsExceeded } : {}), preToolGuardStatus: 'unmeasured',
  }
}
