/** 跨语言 Sidecar Hook 执行器（stdin/stdout JSON 或本地 HTTP），带超时隔离与三态诚实（故障绝不洗白为 allow）。 */
import { spawn } from 'node:child_process'
import { redactValue } from '../spine/redact.ts'
import type { SidecarHookInput, SidecarHookResult, SidecarManifest } from './types.ts'

const DEFAULT_TIMEOUT_MS = 5000
const MAX_STDOUT_BYTES = 262_144

function parseSidecarResult(raw: string): SidecarHookResult {
  const trimmed = raw.trim()
  if (!trimmed) return { action: 'unmeasured', cause: 'parse-failed', reason: 'sidecar 输出为空' }
  try {
    const parsed = JSON.parse(trimmed) as Partial<SidecarHookResult>
    const validActions = new Set(['allow', 'deny', 'modify', 'observe', 'unmeasured'])
    if (!parsed || typeof parsed !== 'object' || !parsed.action || !validActions.has(parsed.action)) {
      return { action: 'unmeasured', cause: 'parse-failed', reason: `sidecar 返回非法 action: ${String(parsed?.action)}` }
    }
    return {
      action: parsed.action,
      ...(parsed.cause ? { cause: parsed.cause } : {}),
      ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
      ...(parsed.patch && typeof parsed.patch === 'object' && !Array.isArray(parsed.patch) ? { patch: parsed.patch } : {}),
      ...(typeof parsed.systemPromptAppend === 'string' ? { systemPromptAppend: parsed.systemPromptAppend } : {}),
      ...(typeof parsed.continue === 'boolean' ? { continue: parsed.continue } : {}),
      ...(typeof parsed.continueMessage === 'string' ? { continueMessage: parsed.continueMessage } : {}),
    }
  } catch (err) {
    return {
      action: 'unmeasured',
      cause: 'parse-failed',
      reason: `sidecar JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

async function invokeHttpSidecar(url: string, payload: SidecarHookInput, timeoutMs: number): Promise<SidecarHookResult> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(redactValue(payload).value),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return { action: 'unmeasured', cause: 'threw', reason: `sidecar HTTP ${res.status}` }
    return parseSidecarResult(await res.text())
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    return {
      action: 'unmeasured',
      cause: isTimeout ? 'timeout' : 'threw',
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}

function invokeCommandSidecar(
  command: readonly string[],
  cwd: string,
  payload: SidecarHookInput,
  timeoutMs: number,
): Promise<SidecarHookResult> {
  const [bin, ...args] = command
  if (!bin) return Promise.resolve({ action: 'unmeasured', cause: 'missing-input', reason: 'sidecar 缺少 command' })
  return new Promise(resolveExec => {
    let settled = false
    const done = (res: SidecarHookResult) => { if (!settled) { settled = true; resolveExec(res) } }
    let child
    try {
      child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) {
      done({ action: 'unmeasured', cause: 'threw', reason: err instanceof Error ? err.message : String(err) })
      return
    }
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      done({ action: 'unmeasured', cause: 'timeout', reason: `sidecar 执行超时 (${timeoutMs}ms)` })
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString('utf8')
    })
    child.once('error', err => {
      clearTimeout(timer)
      done({ action: 'unmeasured', cause: 'threw', reason: err.message })
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (code !== 0) {
        done({ action: 'unmeasured', cause: 'threw', reason: `sidecar 退出码 ${String(code)}: ${stderr.trim().slice(0, 200)}` })
        return
      }
      done(parseSidecarResult(stdout))
    })
    child.stdin?.on('error', () => undefined)
    try {
      child.stdin?.end(JSON.stringify(redactValue(payload).value))
    } catch { /* ignore broken pipe */ }
  })
}

/** 调用跨语言 Sidecar 模块并保证耗时计量与故障隔离。 */
export async function invokeSidecarHook(
  manifest: SidecarManifest,
  moduleDir: string,
  input: SidecarHookInput,
): Promise<{ readonly result: SidecarHookResult; readonly durationMs: number }> {
  const t0 = Date.now()
  const timeoutMs = Math.max(100, manifest.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const result = manifest.url
    ? await invokeHttpSidecar(manifest.url, input, timeoutMs)
    : await invokeCommandSidecar(manifest.command ?? [], moduleDir, input, timeoutMs)
  return { result, durationMs: Date.now() - t0 }
}
