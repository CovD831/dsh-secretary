/** 验收闭环外层：基线冻结、结单闸门（验真还原→宿主直跑命令→独立裁判→报告）与唯一收敛决策（pass / 未测停机 / 2-strike / 预算 / 返工）。 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { runAcceptanceCommands, verifyAndRestoreProtectedPaths, freezeAcceptanceInWorktree } from './acceptance-freeze.ts'
import type { BrowserCheckResult, BrowserCheckRunner } from './browser-check-types.ts'
import { resolveForkPoint } from './git-diff.ts'
import type { IsolatedDiffReviewer } from './isolated-verifier.ts'
import { allAcceptanceCommands, buildAcceptanceReport, buildAcceptanceReworkPrompt, type AcceptanceContract, type AcceptanceReport } from './work-item-acceptance.ts'
import type { WorkItemManager } from './work-items.ts'
import type { TaskRecord, VerifyCommandOutcome } from './worker-types.ts'

const execFileP = promisify(execFile)
export interface AcceptanceGateInput { readonly changedFiles: readonly string[]; readonly blockers?: readonly string[]; readonly verifyResults?: readonly VerifyCommandOutcome[] }
export interface AcceptanceGateResult { readonly kind: 'pass' | 'halt' | 'rework'; readonly report: AcceptanceReport; readonly error?: string }
export type AcceptanceGate = (input: AcceptanceGateInput) => Promise<AcceptanceGateResult>

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i])

/** 唯一收敛决策（纯函数）：2-strike 与预算熔断绝不再跑下一轮。 */
export function decideAcceptance(a: { readonly report: AcceptanceReport; readonly prevFingerprints?: readonly string[]; readonly reworkCount: number; readonly maxReworkRounds: number }): AcceptanceGateResult {
  const r = a.report, tampered = (r.tamperBlockers?.length ?? 0) > 0
  const halt = (haltedReason: 'unmeasured' | '2-strike' | 'budget_exhausted' | 'tampered', error: string): AcceptanceGateResult => ({ kind: 'halt', report: { ...r, haltedReason }, error })
  if (r.overall === 'pass' && !tampered) return { kind: 'pass', report: { ...r, haltedReason: 'passed' } }
  if (r.overall === 'unmeasured' && !tampered) return halt('unmeasured', '验收存在未测项（命令超时/裁判不可用/无区分力），已停机交老板拍板，不会自动返工')
  if (r.failureFingerprints.length > 0 && sameSet(r.failureFingerprints, [...(a.prevFingerprints ?? [])].sort())) return halt(tampered ? 'tampered' : '2-strike', `验收连续两轮命中相同失败指纹（${r.failureFingerprints.join(', ')}），2-strike 熔断停机，等待老板拍板`)
  if (a.reworkCount >= a.maxReworkRounds) return halt(tampered ? 'tampered' : 'budget_exhausted', `验收返工预算已耗尽（${a.maxReworkRounds} 轮），停机等待老板拍板`)
  return { kind: 'rework', report: r }
}

export interface AcceptanceGateDeps {
  readonly stateDir: string; readonly workItems: WorkItemManager; readonly workItemId: string; readonly contract: AcceptanceContract
  readonly task: TaskRecord; readonly getTask: (id: string) => TaskRecord | undefined; readonly patchTask: (id: string, patch: Partial<TaskRecord>) => unknown
  readonly runDiffReview?: IsolatedDiffReviewer; readonly runBrowserCheck?: BrowserCheckRunner; readonly ops?: BashOperations; readonly signal: AbortSignal; readonly now: () => Date
  readonly onRework: (prompt: string) => void
}

export function createAcceptanceGate(d: AcceptanceGateDeps): AcceptanceGate {
  return async inp => {
    const cur = d.getTask(d.task.id) ?? d.task, workDir = d.task.workDir, reworkCount = cur.reworkCount ?? 0
    const { tamperBlockers } = verifyAndRestoreProtectedPaths({ stateDir: d.stateDir, workItemId: d.workItemId, workDir, contract: d.contract })
    const commandResults = await runAcceptanceCommands(workDir, allAcceptanceCommands(d.contract), d.ops, d.signal)
    const browserCheckResults: Array<{ readonly itemId: string; readonly result: BrowserCheckResult }> = []
    for (const it of d.contract.items.filter(i => !i.command && i.browserCheck)) {
      const spec = it.browserCheck!
      const result: BrowserCheckResult = d.runBrowserCheck
        ? await d.runBrowserCheck(spec, { stateDir: d.stateDir, signal: d.signal }).catch(err => ({
            status: 'unmeasured' as const, url: spec.url, consoleErrors: [], pageErrors: [], failedRequests: [], assertionResults: [], durationMs: 0,
            reason: err instanceof Error ? err.message : String(err),
          }))
        : { status: 'unmeasured', url: spec.url, consoleErrors: [], pageErrors: [], failedRequests: [], assertionResults: [], durationMs: 0, reason: '未配置浏览器验收执行器' }
      browserCheckResults.push({ itemId: it.id, result })
    }
    const rubric = d.contract.items.filter(i => !i.command && !i.browserCheck)
    let judge: Parameters<typeof buildAcceptanceReport>[0]['judge']
    if (rubric.length) {
      const verifySummary = commandResults.map(r => `$ ${r.command} => exit ${r.exitCode}`).join('\n')
      const out = d.runDiffReview
        ? await d.runDiffReview({ taskPrompt: d.task.prompt, workDir, codeChangedPaths: inp.changedFiles, changedPaths: inp.changedFiles, changedCodeLines: 0, verifySummary, acceptanceItems: rubric })
          .catch(err => ({ status: 'unavailable' as const, detail: err instanceof Error ? err.message : String(err) }))
        : { status: 'unavailable' as const, detail: '未配置独立裁判' }
      judge = out.status === 'ok' ? { status: 'ok', verdicts: out.acceptanceVerdicts ?? [] } : { status: 'unavailable', detail: out.detail }
    }
    const contractCmds = new Set(allAcceptanceCommands(d.contract))
    const extra = [...(inp.blockers ?? []), ...(inp.verifyResults ?? []).filter(v => v.exitCode !== 0 && !contractCmds.has(v.command)).map(v => `验证命令失败：${v.command} (exit ${v.exitCode})`)]
    const report = buildAcceptanceReport({ contract: d.contract, workItemId: d.workItemId, round: reworkCount + 1, commandResults, changedFiles: inp.changedFiles, ...(browserCheckResults.length ? { browserCheckResults } : {}), ...(judge ? { judge } : {}), tamperBlockers, ...(extra.length ? { extraFailures: extra } : {}), at: d.now().toISOString() })
    const res = decideAcceptance({ report, prevFingerprints: cur.acceptanceFailureFingerprints, reworkCount, maxReworkRounds: d.contract.maxReworkRounds })
    d.workItems.recordAcceptanceReport(d.workItemId, res.report)
    d.patchTask(d.task.id, { acceptanceFailureFingerprints: res.report.overall === 'fail' ? res.report.failureFingerprints : [] })
    if (res.kind === 'rework') d.onRework(buildAcceptanceReworkPrompt(res.report, d.task.prompt))
    return res
  }
}

async function checkoutBase(workDir: string, stateDir: string, taskId: string, baseBranch?: string): Promise<{ readonly dir: string; readonly cleanup: () => Promise<void> }> {
  const dir = join(stateDir, 'acceptance-base', `${taskId}-${Date.now()}`), forkPoint = await resolveForkPoint(workDir, baseBranch)
  mkdirSync(join(stateDir, 'acceptance-base'), { recursive: true })
  await execFileP('git', ['worktree', 'add', '--detach', dir, forkPoint], { cwd: workDir })
  if (existsSync(join(workDir, 'node_modules'))) { try { symlinkSync(join(workDir, 'node_modules'), join(dir, 'node_modules')) } catch { /* ignore */ } }
  return { dir, cleanup: async () => { await execFileP('git', ['worktree', 'remove', '--force', dir], { cwd: workDir }).catch(() => undefined); rmSync(dir, { recursive: true, force: true }) } }
}

/** 若验收单待冻结则冻结并写回 WorkItem；已在改动过的 worktree 上重冻结时，基线取自 fork point 的临时检出。 */
export async function ensureAcceptanceFrozen(d: { readonly stateDir: string; readonly workItems: WorkItemManager; readonly task: TaskRecord; readonly baseBranch?: string; readonly fromBase: boolean; readonly ops?: BashOperations; readonly signal?: AbortSignal; readonly now: () => Date }): Promise<AcceptanceContract | undefined> {
  const wi = d.task.workItemId ? d.workItems.get(d.task.workItemId) : undefined
  if (!wi?.acceptance || d.task.editMode !== 'worktree') return undefined
  if (wi.acceptance.frozenHash) return wi.acceptance
  const base = d.fromBase ? await checkoutBase(d.task.workDir, d.stateDir, d.task.id, d.baseBranch) : undefined
  try {
    const frozen = await freezeAcceptanceInWorktree({ stateDir: d.stateDir, workItemId: wi.id, workDir: d.task.workDir, contract: wi.acceptance, ...(base ? { baseDir: base.dir } : {}), ...(d.ops ? { sandboxOps: d.ops } : {}), ...(d.signal ? { signal: d.signal } : {}), now: d.now, ...(wi.acceptance.baselineProbes ? { reuseProbes: wi.acceptance.baselineProbes } : {}) })
    d.workItems.updateAcceptance(wi.id, frozen)
    return frozen
  } finally { await base?.cleanup() }
}

/** 冻结契约命令并入验证命令（去重）。 */
export function mergeAcceptanceCommands(base: readonly string[], workItems: WorkItemManager | undefined, task: Pick<TaskRecord, 'workItemId' | 'editMode'>): readonly string[] {
  const c = task.workItemId && task.editMode === 'worktree' ? workItems?.get(task.workItemId)?.acceptance : undefined
  return c ? [...new Set([...base, ...allAcceptanceCommands(c)])] : base
}

/** 存在工作树验收单时从 worker-guard 剥离契约命令，避免与 acceptanceGate 重复执行。 */
export function filterNonAcceptanceCommands(base: readonly string[], workItems: WorkItemManager | undefined, task: Pick<TaskRecord, 'workItemId' | 'editMode'>): readonly string[] {
  const c = task.workItemId && task.editMode === 'worktree' ? workItems?.get(task.workItemId)?.acceptance : undefined
  if (!c) return base
  const acc = new Set(allAcceptanceCommands(c))
  return base.filter(cmd => !acc.has(cmd))
}
