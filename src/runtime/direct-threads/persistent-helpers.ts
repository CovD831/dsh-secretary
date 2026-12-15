/** 持续模式纯函数、验收冻结/执行与 `thread_rest` 工具构造：协议标签解析、反遗忘检查点压缩、2-Strike 指纹比对。 */
import { defineTool, type BashOperations, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { Settings } from '../../policy.ts'
import type { SpineAppender } from '../../spine/types.ts'
import { freezeAcceptanceInWorktree, runAcceptanceCommands, verifyAndRestoreProtectedPaths } from '../acceptance-freeze.ts'
import { gitChangedFiles } from '../external-worker-helpers.ts'
import { runIsolatedDiffReview, type IsolatedDiffReviewer } from '../isolated-verifier.ts'
import { runSandboxedPrecheck, type PrecheckCommandResult } from '../patrol-scheduler.ts'
import type { ProviderManager } from '../providers.ts'
import { isOsSandboxAvailable } from '../sandbox.ts'
import { clipWatchText, scrubWatchText, validateReadonlyWatchCommand } from '../watch-probes.ts'
import {
  allAcceptanceCommands, buildAcceptanceReport, buildAcceptanceReworkPrompt, normalizeAcceptanceInput,
  type AcceptanceContract, type AcceptanceInput, type AcceptanceReport,
} from '../work-item-acceptance.ts'
import type {
  ThreadPersistentConfig, ThreadPersistentHaltedReason, ThreadRecord, ThreadRestCondition,
} from './types.ts'

export interface ParsedRestRequest { readonly seconds?: number; readonly intervalMs?: number; readonly checkCommand?: string; readonly reason: string }
export interface PersistentRestToolHost {
  hasThread(threadId: string): boolean
  requestRestFromTool(threadId: string, req: ParsedRestRequest): { readonly ok: boolean; readonly message: string }
}

const REST_TAG_RE = /<dsh-rest>([\s\S]*?)<\/dsh-rest>/gi
const NEEDS_BOSS_TAG_RE = /<dsh-needs-boss>([\s\S]*?)<\/dsh-needs-boss>/gi
const GOAL_DONE_TAG_RE = /<dsh-goal-done\s*(?:\/>|>\s*<\/dsh-goal-done>)/i

export function parseRestTag(text: string): ParsedRestRequest | undefined {
  if (!text) return undefined
  let matched: ParsedRestRequest | undefined
  for (const m of text.matchAll(REST_TAG_RE)) {
    const raw = m[1]?.trim()
    if (!raw) continue
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
      const seconds = typeof obj.seconds === 'number' && Number.isFinite(obj.seconds) && obj.seconds > 0 ? obj.seconds : undefined
      const intervalMs = typeof obj.intervalMs === 'number' && Number.isFinite(obj.intervalMs) && obj.intervalMs > 0 ? obj.intervalMs : undefined
      const checkCommand = typeof obj.checkCommand === 'string' && obj.checkCommand.trim() ? obj.checkCommand.trim() : undefined
      const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : '等待外部条件就绪'
      matched = { ...(seconds !== undefined ? { seconds } : {}), ...(intervalMs !== undefined ? { intervalMs } : {}), ...(checkCommand ? { checkCommand } : {}), reason }
    } catch { /* ignore malformed tag JSON */ }
  }
  return matched
}

export function parseNeedsBossTag(text: string): string | undefined {
  if (!text) return undefined
  let reason: string | undefined
  for (const m of text.matchAll(NEEDS_BOSS_TAG_RE)) reason = m[1]?.trim() || '遇到阻塞，需要老板拍板'
  return reason
}

export const hasGoalDoneTag = (text: string): boolean => Boolean(text && GOAL_DONE_TAG_RE.test(text))

export function buildRestCondition(req: ParsedRestRequest, workDir: string, nowMs: number): ThreadRestCondition {
  const rawMs = req.intervalMs !== undefined ? Math.round(req.intervalMs) : req.seconds !== undefined ? Math.round(req.seconds * 1000) : 60_000
  const delayMs = Math.max(100, Math.min(86_400_000, Number.isFinite(rawMs) ? rawMs : 60_000))
  const checkCommand = req.checkCommand?.trim() || undefined
  if (checkCommand) validateReadonlyWatchCommand(checkCommand, workDir)
  return { kind: checkCommand ? 'command' : 'delay', wakeAt: new Date(nowMs + delayMs).toISOString(), intervalMs: delayMs, ...(checkCommand ? { checkCommand } : {}), reason: (req.reason.trim() || '等待外部条件就绪').slice(0, 240) }
}

export function sameFingerprints(a?: readonly string[], b?: readonly string[]): boolean {
  if (!a?.length || !b?.length || a.length !== b.length) return false
  const sa = [...a].sort(), sb = [...b].sort()
  return sa.every((x, i) => x === sb[i])
}

export function summarizeFailedRound(round: number, report?: AcceptanceReport, note?: string): string {
  if (note) return `R${round}: ${note}`.slice(0, 140)
  if (!report) return `R${round}: 尚未满足完成条件`
  const bad = report.items.filter(i => i.status === 'fail' || i.status === 'unmeasured').map(i => i.id)
  const fp = report.failureFingerprints.join(', ')
  return `R${round}: ${bad.length ? `未通过[${bad.slice(0, 4).join(',')}]` : '未通过'}${fp ? ` (${fp})` : ''}`.slice(0, 140)
}

const acceptanceSpecKey = (c?: Pick<AcceptanceContract, 'items' | 'commands' | 'protectedPaths'>): string =>
  c ? JSON.stringify({ items: c.items, commands: c.commands, protectedPaths: c.protectedPaths }) : ''

export function buildPersistentPromptHeader(cfg: ThreadPersistentConfig): string {
  const goal = cfg.goal?.trim() ? ` · 目标：${cfg.goal.trim().slice(0, 180)}` : ''
  return `[持续推进模式 · 第 ${cfg.round + 1}/${cfg.maxRounds} 轮${goal}]\n协议提示：如需零功耗等待外部任务/延迟，可调用 thread_rest 工具或输出 <dsh-rest>{"seconds":60,"checkCommand":"可选只读检查命令","reason":"原因"}</dsh-rest>；若全部目标已达标，输出 <dsh-goal-done />；若阻塞需老板拍板，输出 <dsh-needs-boss>原因</dsh-needs-boss>。`
}

export function buildPersistentCheckpointPrompt(opts: {
  readonly round: number; readonly maxRounds: number; readonly goal?: string
  readonly failedHypotheses?: readonly string[]; readonly report?: AcceptanceReport
}): string {
  const lines = [`[持续模式检查点 #${opts.round}/${opts.maxRounds}]`]
  if (opts.failedHypotheses?.length) {
    lines.push('历史失败尝试（避免重复已证伪路线）：')
    for (const h of opts.failedHypotheses.slice(-5)) lines.push(`- ${h}`)
  }
  if (opts.report) lines.push(buildAcceptanceReworkPrompt(opts.report, opts.goal ?? ''))
  else lines.push(`请继续推进并自检目标${opts.goal ? `（${opts.goal}）` : ''}；全部完成后请输出 <dsh-goal-done />，遇到阻塞请输出 <dsh-needs-boss>原因</dsh-needs-boss>。`)
  return lines.join('\n')
}

export function buildPersistentWakePrompt(reason: string, restReason: string, goal?: string): string {
  return [`[休眠唤醒恢复] 唤醒原因：${reason}`, `原休眠事由：${restReason}`, ...(goal?.trim() ? [`当前目标：${goal.trim()}`] : []),
    '请核查当前工作区与外部状态后继续推进；若条件仍未就绪可再次申请休眠，若已完成请输出 <dsh-goal-done />。'].join('\n')
}

export async function resolveFrozenAcceptance(opts: {
  readonly stateDir: string; readonly thread: ThreadRecord; readonly enabled: boolean; readonly prev?: AcceptanceContract
  readonly commands?: readonly string[]; readonly protectedPaths?: readonly string[]; readonly items?: AcceptanceInput['items']
  readonly verifyCommandsFallback?: readonly string[]; readonly ops?: BashOperations; readonly now: () => Date
}): Promise<AcceptanceContract | undefined> {
  const useWsFallback = opts.enabled && opts.commands === undefined && opts.items === undefined && !opts.prev && Boolean(opts.verifyCommandsFallback?.length)
  if (opts.commands === undefined && opts.items === undefined && opts.protectedPaths === undefined && !useWsFallback) {
    return opts.prev && !opts.prev.frozenHash
      ? freezeAcceptanceInWorktree({ stateDir: opts.stateDir, workItemId: opts.thread.id, workDir: opts.thread.workDir, contract: opts.prev, ...(opts.ops ? { sandboxOps: opts.ops } : {}), now: opts.now })
      : opts.prev
  }
  const accIn: AcceptanceInput = {
    ...(opts.commands !== undefined ? { commands: opts.commands } : useWsFallback ? { commands: opts.verifyCommandsFallback } : {}),
    ...(opts.items !== undefined ? { items: opts.items } : {}),
    ...(opts.protectedPaths !== undefined ? { protectedPaths: opts.protectedPaths } : {}),
  }
  const draft = normalizeAcceptanceInput(accIn, opts.prev)
  if (!draft.items.length && !draft.commands.length && !draft.protectedPaths.length) return undefined
  if (opts.prev?.frozenHash && acceptanceSpecKey(draft) === acceptanceSpecKey(opts.prev)) return opts.prev
  return freezeAcceptanceInWorktree({
    stateDir: opts.stateDir, workItemId: opts.thread.id, workDir: opts.thread.workDir, contract: draft,
    ...(opts.ops ? { sandboxOps: opts.ops } : {}), now: opts.now,
  })
}

export async function executeThreadAcceptance(opts: {
  readonly stateDir: string; readonly thread: ThreadRecord; readonly contract: AcceptanceContract
  readonly round: number; readonly maxRounds: number; readonly goal?: string; readonly assistantText?: string
  readonly signal?: AbortSignal; readonly ops?: BashOperations; readonly getSettings: () => Settings
  readonly providers?: ProviderManager; readonly appender: SpineAppender; readonly runDiffReview?: IsolatedDiffReviewer
  readonly now: () => Date; readonly onRestored: (restored: readonly string[]) => void
}): Promise<AcceptanceReport> {
  const { tamperBlockers, restored } = verifyAndRestoreProtectedPaths({
    stateDir: opts.stateDir, workItemId: opts.thread.id, workDir: opts.thread.workDir, contract: opts.contract,
  })
  if (restored.length) opts.onRestored(restored)
  const cmds = allAcceptanceCommands(opts.contract)
  const commandResults = await runAcceptanceCommands(opts.thread.workDir, cmds, opts.ops, opts.signal)
  const changedFiles = await gitChangedFiles(opts.thread.workDir, opts.thread.baseBranch).catch(() => [])
  const rubric = opts.contract.items.filter(i => !i.command && !i.browserCheck)
  let judge: Parameters<typeof buildAcceptanceReport>[0]['judge']
  if (rubric.length) {
    const verifySummary = commandResults.map(r => `$ ${r.command} => exit ${r.exitCode}`).join('\n')
    const reviewer = opts.runDiffReview ?? (opts.providers
      ? (inp => runIsolatedDiffReview({
        ...inp, stateDir: opts.stateDir, providers: opts.providers!, getSettings: opts.getSettings,
        appender: opts.appender, taskId: opts.thread.id, now: opts.now, signal: opts.signal,
      })) : undefined)
    const out = reviewer
      ? await reviewer({ taskPrompt: opts.goal ?? opts.thread.title, workDir: opts.thread.workDir, codeChangedPaths: changedFiles, changedPaths: changedFiles, changedCodeLines: 0, verifySummary, acceptanceItems: rubric })
        .catch(err => ({ status: 'unavailable' as const, detail: err instanceof Error ? err.message : String(err) }))
      : { status: 'unavailable' as const, detail: '未配置独立裁判' }
    judge = out.status === 'ok' ? { status: 'ok', verdicts: out.acceptanceVerdicts ?? [] } : { status: 'unavailable', detail: out.detail }
  }
  const extraFailures = cmds.length === 0 && opts.contract.items.length === 0 && tamperBlockers.length === 0 && opts.assistantText !== undefined && !hasGoalDoneTag(opts.assistantText)
    ? ['尚未输出 <dsh-goal-done /> 完成标记'] : undefined
  const raw = buildAcceptanceReport({
    contract: opts.contract, workItemId: opts.thread.id, round: opts.round, commandResults, changedFiles,
    ...(judge ? { judge } : {}), tamperBlockers, ...(extraFailures ? { extraFailures } : {}), at: opts.now().toISOString(),
  })
  if (cmds.length === 0 && opts.contract.items.length === 0 && tamperBlockers.length === 0 && !extraFailures?.length) {
    return { ...raw, maxRounds: opts.maxRounds, overall: 'pass', haltedReason: 'passed' }
  }
  return { ...raw, maxRounds: opts.maxRounds }
}

export async function resolveVerifyContract(opts: {
  readonly stateDir: string; readonly thread: ThreadRecord; readonly verifyCommandsFallback?: readonly string[]
  readonly ops?: BashOperations; readonly now: () => Date
}): Promise<AcceptanceContract | undefined> {
  if (opts.thread.persistent?.acceptance) return opts.thread.persistent.acceptance
  if (!opts.verifyCommandsFallback?.length) return undefined
  return freezeAcceptanceInWorktree({
    stateDir: opts.stateDir, workItemId: opts.thread.id, workDir: opts.thread.workDir,
    contract: normalizeAcceptanceInput({ commands: opts.verifyCommandsFallback }),
    ...(opts.ops ? { sandboxOps: opts.ops } : {}), now: opts.now,
  })
}

export function buildConfiguredPersistentState(opts: {
  readonly enabled: boolean; readonly prev?: ThreadPersistentConfig; readonly status: ThreadRecord['status']
  readonly goal?: string; readonly maxRounds?: number; readonly maxTokenBudget?: number
  readonly deadlineMinutes?: number; readonly acceptance?: AcceptanceContract; readonly nowMs: number
}): { readonly config: ThreadPersistentConfig; readonly nextStatus: ThreadRecord['status'] } {
  const p = opts.prev
  const maxRounds = opts.maxRounds !== undefined ? Math.max(1, Math.min(20, Math.round(opts.maxRounds))) : (p?.maxRounds ?? 6)
  const maxTokenBudget = opts.maxTokenBudget !== undefined
    ? (Number.isFinite(opts.maxTokenBudget) && opts.maxTokenBudget > 0 ? Math.round(opts.maxTokenBudget) : undefined) : p?.maxTokenBudget
  const deadlineAt = opts.deadlineMinutes !== undefined
    ? (Number.isFinite(opts.deadlineMinutes) && opts.deadlineMinutes > 0 ? new Date(opts.nowMs + opts.deadlineMinutes * 60_000).toISOString() : undefined)
    : (opts.enabled && p?.haltedReason === 'deadline' ? undefined : p?.deadlineAt)
  const goal = opts.goal !== undefined ? (opts.goal.trim() || undefined) : p?.goal
  const fresh = opts.enabled && (!p?.enabled || Boolean(p?.haltedReason))
  const config: ThreadPersistentConfig = {
    enabled: opts.enabled, maxRounds, round: fresh ? 0 : (p?.round ?? 0),
    ...(goal ? { goal } : {}), ...(maxTokenBudget !== undefined ? { maxTokenBudget } : {}), ...(deadlineAt ? { deadlineAt } : {}),
    ...(!fresh && p?.failedHypotheses?.length ? { failedHypotheses: p.failedHypotheses } : {}),
    ...(!fresh && p?.failureFingerprints?.length ? { failureFingerprints: p.failureFingerprints } : {}),
    ...(opts.enabled ? (!fresh && p?.rest ? { rest: p.rest } : {}) : { haltedReason: (p?.enabled || opts.status === 'resting') ? 'manual_stop' : p?.haltedReason }),
    ...(opts.acceptance ? { acceptance: opts.acceptance } : {}),
    ...(p?.latestAcceptanceReport ? { latestAcceptanceReport: p.latestAcceptanceReport } : {}),
  }
  return { config, nextStatus: !opts.enabled && opts.status === 'resting' ? 'idle' : opts.status }
}

export type PersistentDecision =
  | { readonly kind: 'halt'; readonly reason: ThreadPersistentHaltedReason; readonly summary: string; readonly needsBoss: boolean }
  | { readonly kind: 'rework' }

export function decidePersistentSettlement(report: AcceptanceReport, cur: ThreadPersistentConfig): PersistentDecision {
  const tampered = (report.tamperBlockers?.length ?? 0) > 0
  if (report.overall === 'pass' && !tampered) return { kind: 'halt', reason: 'passed', summary: `第 ${report.round} 轮验收全部通过`, needsBoss: false }
  if (report.overall === 'unmeasured' && !tampered) return { kind: 'halt', reason: 'unmeasured', summary: '验收存在未测项（命令超时/裁判不可用/无区分力），已停机交老板拍板', needsBoss: true }
  if (report.failureFingerprints.length > 0 && sameFingerprints(report.failureFingerprints, cur.failureFingerprints)) {
    return { kind: 'halt', reason: '2-strike', summary: `连续两轮命中相同失败指纹（${report.failureFingerprints.join(', ')}），2-strike 熔断停机`, needsBoss: true }
  }
  if (cur.round + 1 >= cur.maxRounds) return { kind: 'halt', reason: tampered ? 'tampered' : 'max_rounds', summary: `已达最大轮次 (${cur.maxRounds}) 仍未通过验收`, needsBoss: true }
  return { kind: 'rework' }
}

export async function probeRestCommand(opts: {
  readonly command: string; readonly cwd: string; readonly stateDir: string; readonly signal?: AbortSignal
  readonly runCheckCommand?: (input: { readonly command: string; readonly cwd: string; readonly signal: AbortSignal; readonly timeoutMs: number }) => Promise<PrecheckCommandResult>
}): Promise<{ readonly status: 'wake' | 'wait' | 'invalid'; readonly observation: string }> {
  try { validateReadonlyWatchCommand(opts.command, opts.cwd) } catch (err) {
    return { status: 'invalid', observation: err instanceof Error ? err.message : String(err) }
  }
  const ac = new AbortController(), onAbort = () => ac.abort()
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  const res = await (opts.runCheckCommand
    ? opts.runCheckCommand({ command: opts.command, cwd: opts.cwd, signal: ac.signal, timeoutMs: 10_000 })
    : runSandboxedPrecheck({ command: opts.command, cwd: opts.cwd, stateDir: opts.stateDir, signal: ac.signal, timeoutMs: 10_000, checkSandbox: isOsSandboxAvailable }))
    .finally(() => opts.signal?.removeEventListener('abort', onAbort))
  const obsRaw = clipWatchText(scrubWatchText([res.stdout, res.stderr].filter(Boolean).join(' ')), 160)
  if (!res.noSandbox && !res.timedOut && !res.aborted && res.exitCode === 0) {
    return { status: 'wake', observation: `检测命令返回 exit 0${obsRaw ? ` (${obsRaw})` : ''}` }
  }
  return {
    status: 'wait',
    observation: res.noSandbox ? '缺少 OS 沙箱环境' : res.timedOut ? '检测命令超时' : `exit=${res.exitCode}${obsRaw ? ` · ${obsRaw}` : ''}`,
  }
}

export function buildPersistentWorkerTools(
  getHost: () => PersistentRestToolHost | undefined,
  ctx?: { readonly taskId: string; readonly workspaceId?: string },
): ToolDefinition[] {
  const taskId = ctx?.taskId
  if (!taskId || !getHost()?.hasThread(taskId)) return []
  return [
    defineTool({
      name: 'thread_rest',
      label: 'Enter Zero-Token Rest Mode',
      description: '让当前直连线程进入零 Token 休眠态（等待定时到期或只读检测命令返回 exit 0 后自动唤醒），调用后请立即结束本轮回复。',
      parameters: Type.Object({
        seconds: Type.Optional(Type.Number({ description: '最长休眠秒数（默认 60）' })),
        checkCommand: Type.Optional(Type.String({ description: '可选：只读状态检测命令（exit 0 即触发唤醒，在 Seatbelt 断网只读沙箱运行）' })),
        reason: Type.String({ description: '休眠等待的原因说明' }),
      }),
      execute: async (_id, params) => {
        const host = getHost()
        if (!host) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: '持续模式控制器未就绪' }) }], details: { ok: false } }
        const res = host.requestRestFromTool(taskId, {
          ...(params.seconds !== undefined ? { seconds: params.seconds } : {}),
          ...(params.checkCommand?.trim() ? { checkCommand: params.checkCommand.trim() } : {}),
          reason: params.reason,
        })
        return { content: [{ type: 'text', text: JSON.stringify(res) }], details: { ok: res.ok } }
      },
    }) as unknown as ToolDefinition,
  ]
}
