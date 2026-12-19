/** `run_readonly` 内联等待与脱敏限长返回格式辅助（从 secretary-context.ts 拆分保持 <= 300 行）。 */
import { redactValue } from '../spine/redact.ts'
import type { TaskRecord } from './worker-guard.ts'

export const DEFAULT_INLINE_READONLY_TIMEOUT_MS = 6_000
const MAX_INLINE_READONLY_BYTES = 4096

export async function waitForInlineReadonly(
  tasks: { waitFor?(id: string): Promise<TaskRecord | undefined>; get(id: string): TaskRecord | undefined },
  taskId: string,
  timeoutMs = DEFAULT_INLINE_READONLY_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<TaskRecord | undefined> {
  if (typeof tasks.waitFor !== 'function' || timeoutMs <= 0 || signal?.aborted) return tasks.get(taskId)
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const raced = await Promise.race([
      tasks.waitFor(taskId).catch(() => tasks.get(taskId)),
      new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs)
        timer.unref?.()
        if (signal) { onAbort = () => resolve('timeout'); signal.addEventListener('abort', onAbort, { once: true }) }
      }),
    ])
    return raced === 'timeout' ? undefined : raced
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export function formatInlineReadonlyPayload(rec: TaskRecord): string {
  const scrub = (s: string | undefined) => (s === undefined ? undefined : String(redactValue(s).value))
  const clip = (s: string | undefined, max: number) => (!s || s.length <= max ? s : `${s.slice(0, max)}…[truncated]`)
  const rawSummary = scrub(rec.delivery?.summary?.trim() || rec.delivery?.brief?.trim() || '')
  const rawErr = scrub(rec.error)
  const tokens = rec.tokens ?? rec.delivery?.tokens
  const build = (sMax: number, eMax: number, withTokens: boolean) => JSON.stringify({
    taskId: rec.id, status: rec.status, inlineFastPath: true,
    ...(rawSummary ? { summary: clip(rawSummary, sMax) } : {}),
    ...(rawErr ? { error: clip(rawErr, eMax) } : {}),
    ...(withTokens && tokens ? { tokens } : {}),
  })
  for (const [sMax, eMax, withTokens] of [[3200, 400, true], [1800, 300, true], [900, 200, true], [300, 120, false]] as const) {
    const json = build(sMax, eMax, withTokens)
    if (Buffer.byteLength(json, 'utf8') <= MAX_INLINE_READONLY_BYTES) return json
  }
  return JSON.stringify({ taskId: rec.id, status: rec.status, inlineFastPath: true, truncated: true })
}
