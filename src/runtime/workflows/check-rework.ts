/** 工作流零 Token 脚本校验门（check）执行与有界打回返工（reworkToStep）状态转移辅助。 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Settings } from '../../policy.ts'
import { buildSensitiveStateDenyReadDirs } from '../../workspaces/general-space.ts'
import { isUnmeasuredExit } from '../acceptance-freeze.ts'
import type { RulingManager } from '../rulings.ts'
import { classifyToolRisk, createSandboxedBashOperations, isHardRedline } from '../sandbox.ts'
import { scrubVaultAndRedact } from '../vault-scrub.ts'
import { MAX_WORKFLOW_STEP_REWORKS, type WorkflowCheckStep, type WorkflowRecipe, type WorkflowRunRecord, type WorkflowStepRun } from './types.ts'

export function resolveWorkflowCheckWorkDir(
  step: WorkflowCheckStep,
  run: WorkflowRunRecord,
  stepWorkDirs: ReadonlyMap<string, string>,
  settings: Settings,
): string {
  return (step.cwdFromStep ? stepWorkDirs.get(step.cwdFromStep) : undefined)
    ?? run.cwd
    ?? settings.workspaces.find(w => w.id === run.workspaceId)?.repository
    ?? settings.workspaces[0]?.repository
    ?? ''
}

export function buildCheckFailureDetail(step: WorkflowCheckStep, chk: CheckStepOutcome, getVaultSecrets?: () => readonly string[]): string {
  return [
    `校验命令：${scrubVaultAndRedact(step.command, getVaultSecrets)}`,
    `退出码：${String(chk.exitCode)}`,
    chk.output.trim() ? `输出摘要：\n${chk.output.trim()}` : scrubVaultAndRedact(chk.error ?? '校验失败', getVaultSecrets),
  ].join('\n')
}

export interface CheckStepOutcome {
  readonly ok: boolean
  readonly exitCode: number | null
  readonly output: string
  readonly unmeasured?: boolean
  readonly cancelled?: boolean
  readonly error?: string
}

export async function executeWorkflowCheckStep(inp: {
  readonly run: WorkflowRunRecord
  readonly step: WorkflowCheckStep
  readonly workDir: string
  readonly stateDir: string
  readonly rulings: RulingManager
  readonly spendGateApproved: boolean
  readonly signal: AbortSignal
  readonly getVaultSecrets?: () => readonly string[]
  readonly onRulingCreated?: (rulingId: string) => void
}): Promise<CheckStepOutcome> {
  const { run, step, workDir, stateDir, rulings, spendGateApproved, signal, getVaultSecrets } = inp
  const cmd = step.command.trim()
  if (!cmd) return { ok: false, unmeasured: true, exitCode: null, output: '', error: '校验命令不能为空' }

  const redline = isHardRedline('bash', { command: cmd }, workDir)
  if (redline) return { ok: false, unmeasured: true, exitCode: 126, output: '', error: redline }

  const risk = classifyToolRisk('bash', { command: cmd }, workDir)
  if (risk.risk === 'ask' && !spendGateApproved) {
    const p = rulings.requestApproval({
      question: `[/${run.recipeId} · ${step.label ?? step.id}] 校验步骤请求执行高风险命令`,
      taskId: run.id,
      ...(run.workspaceId ? { workspaceId: run.workspaceId } : {}),
      toolName: 'workflow.check',
      reason: risk.reason,
      inputSummary: cmd,
      signal,
    })
    const pending = rulings.list({ status: 'pending' }).find(r => r.taskId === run.id && r.toolName === 'workflow.check')
    if (pending) inp.onRulingCreated?.(pending.id)
    const res = await p
    if (signal.aborted || res.decision !== 'approve') {
      return { ok: false, cancelled: true, exitCode: 130, output: '', error: res.note ? `审批拒绝：${res.note}` : '老板拒绝执行高风险校验命令' }
    }
  }

  if (!workDir || !existsSync(workDir)) {
    return { ok: false, unmeasured: true, exitCode: null, output: '', error: '校验步骤缺少有效工作目录（请配置工作区或 cwdFromStep）' }
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-wf-chk-'))
  const { operations, mode } = createSandboxedBashOperations(workDir, {
    tempDir,
    extraDenyReadDirs: buildSensitiveStateDenyReadDirs(stateDir),
    defaultTimeoutSeconds: step.timeoutSeconds ?? 120,
    filterOutput: false,
    maxOutputChars: 8_000,
  })
  let rawOutput = ''
  try {
    if (mode === 'unmeasured-no-sandbox') {
      return { ok: false, unmeasured: true, exitCode: 126, output: '', error: '[unmeasured:no-sandbox] 当前环境缺少 OS 沙箱，拒绝执行校验命令' }
    }
    const execRes = await operations.exec(cmd, workDir, {
      onData: buf => {
        rawOutput += buf.toString('utf8')
        if (rawOutput.length > 1_048_576) rawOutput = scrubVaultAndRedact(rawOutput, getVaultSecrets).slice(-262_144)
      },
      signal,
      timeout: step.timeoutSeconds ?? 120,
    })
    const output = scrubVaultAndRedact(rawOutput, getVaultSecrets).slice(-8_000)
    if (signal.aborted) return { ok: false, cancelled: true, exitCode: 130, output, error: '校验命令已被中止' }
    if (isUnmeasuredExit(execRes.exitCode, output)) {
      return { ok: false, unmeasured: true, exitCode: execRes.exitCode, output, error: `校验命令未能完成实测（exit=${String(execRes.exitCode)}）` }
    }
    if (execRes.exitCode === 0) return { ok: true, exitCode: 0, output }
    return { ok: false, exitCode: execRes.exitCode, output, error: `校验未通过（exit=${String(execRes.exitCode)}）：${scrubVaultAndRedact(cmd, getVaultSecrets).slice(0, 100)}` }
  } catch (err) {
    const msg = scrubVaultAndRedact(err instanceof Error ? err.message : String(err), getVaultSecrets)
    return { ok: false, unmeasured: true, exitCode: null, output: scrubVaultAndRedact(rawOutput, getVaultSecrets).slice(-8_000), error: `校验执行异常：${msg}` }
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

function resetStepForRework(s: WorkflowStepRun, preserveGateNote: boolean, reworkCount?: number): WorkflowStepRun {
  return {
    id: s.id,
    kind: s.kind,
    label: s.label,
    status: 'pending',
    ...(s.profile ? { profile: s.profile } : {}),
    ...(s.command ? { command: s.command } : {}),
    ...(s.taskId ? { taskId: s.taskId } : {}),
    ...(s.reworkToStep ? { reworkToStep: s.reworkToStep } : {}),
    ...(s.maxReworks !== undefined ? { maxReworks: s.maxReworks } : {}),
    ...(preserveGateNote && s.gateNote ? { gateNote: s.gateNote } : {}),
    ...(reworkCount !== undefined ? { reworkCount } : {}),
    ...(s.branches ? { branches: s.branches.map(b => ({ id: b.id, label: b.label, profile: b.profile, status: 'pending' as const })) } : {}),
  }
}

export function tryPrepareWorkflowRework(inp: {
  readonly run: WorkflowRunRecord
  readonly recipe: WorkflowRecipe
  readonly fromIndex: number
  readonly targetStepId: string
  readonly maxReworks?: number
  readonly reworkCounts: Map<string, number>
  readonly stepOutputs: Map<string, string>
  readonly sourceLabel: string
  readonly detail: string
  readonly getVaultSecrets?: () => readonly string[]
}): { readonly targetIdx: number; readonly reworkCount: number; readonly feedback: string; readonly steps: WorkflowStepRun[] } | undefined {
  const triggerStep = inp.recipe.steps[inp.fromIndex]
  if (!triggerStep) return undefined
  const targetIdx = inp.recipe.steps.findIndex((s, idx) => idx < inp.fromIndex && s.id === inp.targetStepId && s.kind === 'agent')
  if (targetIdx < 0) return undefined
  const cap = Math.min(MAX_WORKFLOW_STEP_REWORKS, Math.max(1, inp.maxReworks ?? 1))
  const used = inp.reworkCounts.get(triggerStep.id) ?? 0
  if (used >= cap) return undefined
  const nextCount = used + 1
  inp.reworkCounts.set(triggerStep.id, nextCount)
  for (let k = targetIdx; k < inp.fromIndex; k += 1) inp.stepOutputs.delete(inp.recipe.steps[k]!.id)
  const targetTotal = (inp.run.steps[targetIdx]?.reworkCount ?? 0) + 1
  const steps = inp.run.steps.map((s, idx) => {
    if (idx < targetIdx || idx > inp.fromIndex) return s
    if (idx === targetIdx) return resetStepForRework(s, false, targetTotal)
    if (idx === inp.fromIndex) return resetStepForRework(s, true, nextCount)
    return resetStepForRework(s, false, s.reworkCount)
  })
  const safeDetail = scrubVaultAndRedact(inp.detail, inp.getVaultSecrets).trim().slice(0, 3000)
  const feedback = `[工作流打回返工 · 第 ${nextCount}/${cap} 次 · 来源：${inp.sourceLabel}]\n${safeDetail}`
  return { targetIdx, reworkCount: nextCount, feedback, steps }
}
