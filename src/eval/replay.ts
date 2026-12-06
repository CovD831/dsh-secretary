/** 轨迹转回放用例采集器与离线 With/Without 配对回放评估器（复用 RSI Bootstrap CI）。 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { compileDeclarativeEntry, evaluateCompiledEntry } from '../judgement/declarative.ts'
import { inspectVerifyCommand } from '../judgement/gates/index.ts'
import type { DepositManifest } from '../judgement/types.ts'
import { toRelWorkPath, VERIFY_LIKE_CMD_RE } from '../modules/deposit-runtime.ts'
import { invokeSidecarHook } from '../modules/sidecar.ts'
import type { SidecarManifest } from '../modules/types.ts'
import { FILE_WRITE_TOOLS, SHELL_TOOLS } from '../runtime/sandbox.ts'
import { bootstrapDeltaCI } from '../rsi/calibration.ts'
import type { BootstrapCIResult } from '../rsi/types.ts'
import { redactValue } from '../spine/redact.ts'
import type { PiSessionTraceStore } from '../trace/pi-adapter.ts'
import type { TraceEvent } from '../trace/types.ts'

export interface CapturedToolStep {
  readonly callId: string
  readonly toolName: string
  readonly input: Record<string, unknown>
  readonly blockedInLive?: boolean
  readonly isError?: boolean
}

export interface ReplayTraceCase {
  readonly id: string
  readonly family: string
  readonly expected: 'clean' | 'defect'
  readonly sessionId?: string
  readonly cwd?: string
  readonly capturedAt: string
  readonly note?: string
  readonly toolCalls: readonly CapturedToolStep[]
}

export interface PairedCaseOutcome {
  readonly caseId: string
  readonly expected: 'clean' | 'defect'
  readonly baselineVerdict: 'allow' | 'deny' | 'unmeasured'
  readonly candidateVerdict: 'allow' | 'deny' | 'unmeasured'
  readonly scoreDelta: number
  readonly latencyDeltaMs: number
}

export interface PairedReplayReport {
  readonly moduleId: string
  readonly totalCases: number
  readonly baseline: { readonly catches: number; readonly falseBlocks: number; readonly unmeasured: number; readonly avgLatencyMs: number }
  readonly candidate: { readonly catches: number; readonly falseBlocks: number; readonly unmeasured: number; readonly avgLatencyMs: number }
  readonly catchGain: number
  readonly falseBlockDelta: number
  readonly unmeasuredDelta: number
  readonly latencyDeltaMs: number
  readonly bootstrapCI: BootstrapCIResult
  readonly verdict: 'promote_candidate' | 'reject_regression' | 'unmeasured'
  readonly reason: string
  readonly cases: readonly PairedCaseOutcome[]
}

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))

function extractStepsFromTrace(events: readonly TraceEvent[]): CapturedToolStep[] {
  const blockedIds = new Set<string>()
  const errorIds = new Set<string>()
  for (const ev of events) {
    const p = isRec(ev.data) ? ev.data : {}
    if (ev.type === 'trace/trace_tool_blocked' && typeof p['callId'] === 'string') blockedIds.add(p['callId'])
    if (ev.type === 'tool/result') {
      const msg = isRec(p['message']) ? p['message'] : p
      if (msg['isError'] === true && typeof msg['toolCallId'] === 'string') errorIds.add(msg['toolCallId'])
    }
  }
  const steps: CapturedToolStep[] = []
  for (const ev of events) {
    if (ev.type !== 'tool/call' || !isRec(ev.data)) continue
    const callId = String(ev.data['callId'] ?? '')
    const toolName = String(ev.data['name'] ?? '')
    let input: Record<string, unknown> = {}
    const rawArgs = ev.data['arguments']
    if (typeof rawArgs === 'string') {
      try { const p = JSON.parse(rawArgs); if (isRec(p)) input = p } catch { /* ignore */ }
    } else if (isRec(rawArgs)) {
      input = rawArgs
    }
    steps.push({
      callId,
      toolName,
      input: redactValue(input).value as Record<string, unknown>,
      ...(blockedIds.has(callId) ? { blockedInLive: true } : {}),
      ...(errorIds.has(callId) ? { isError: true } : {}),
    })
  }
  return steps
}

/** 一键把真实落盘的 Pi 轨迹转存为脱敏后的本地黄金回放用例。 */
export async function captureTraceToReplayCase(input: {
  readonly evalDir: string
  readonly traceStore: PiSessionTraceStore
  readonly sessionIdOrPath: string
  readonly caseId: string
  readonly family: string
  readonly expected: 'clean' | 'defect'
  readonly note?: string
  readonly now?: () => Date
}): Promise<ReplayTraceCase> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/.test(input.caseId)) {
    throw Object.assign(new Error(`非法用例 ID "${input.caseId}"（仅允许字母/数字开头，含字母、数字、._-）`), { statusCode: 400 })
  }
  const events = await input.traceStore.readAll(input.sessionIdOrPath)
  if (!events || events.length === 0) throw Object.assign(new Error(`未找到有效轨迹: ${input.sessionIdOrPath}`), { statusCode: 404 })
  const casesDir = join(resolve(input.evalDir), 'cases')
  mkdirSync(casesDir, { recursive: true })
  const header = events.find(ev => ev.type === 'session/header')
  const cwd = isRec(header?.data) && typeof header.data['cwd'] === 'string' && header.data['cwd'].trim()
    ? header.data['cwd'].trim()
    : undefined
  const rec: ReplayTraceCase = {
    id: input.caseId,
    family: input.family,
    expected: input.expected,
    sessionId: input.sessionIdOrPath,
    ...(cwd ? { cwd } : {}),
    capturedAt: (input.now ?? (() => new Date()))().toISOString(),
    ...(input.note ? { note: input.note } : {}),
    toolCalls: extractStepsFromTrace(events),
  }
  writeFileSync(join(casesDir, `${rec.id}.json`), JSON.stringify(rec, null, 2), 'utf8')
  return rec
}

export function loadReplayCases(evalDir: string): ReplayTraceCase[] {
  const casesDir = join(resolve(evalDir), 'cases')
  if (!existsSync(casesDir)) return []
  return readdirSync(casesDir)
    .filter(f => f.endsWith('.json'))
    .sort()
    .flatMap(f => {
      try { return [JSON.parse(readFileSync(join(casesDir, f), 'utf8')) as ReplayTraceCase] }
      catch { return [] }
    })
}

export type ReplayEvaluatorFn = (c: ReplayTraceCase) => Promise<{ readonly verdict: 'allow' | 'deny' | 'unmeasured'; readonly latencyMs: number }>

function scoreCase(expected: 'clean' | 'defect', verdict: 'allow' | 'deny' | 'unmeasured'): number {
  if (verdict === 'unmeasured') return 0
  if (expected === 'defect') return verdict === 'deny' ? 1 : -1
  return verdict === 'allow' ? 1 : -2 // 误拦正常流惩罚权重高于漏放
}

/** 构造 Sidecar 模块的离线回放评估器（逐条重放用例内所有 tool_call，任意命中 deny 即判拦截，故障返 unmeasured）。 */
export function createSidecarReplayEvaluator(manifest: SidecarManifest, moduleDir: string): ReplayEvaluatorFn {
  return async (c: ReplayTraceCase) => {
    let totalMs = 0
    let sawUnmeasured = false
    for (const step of c.toolCalls) {
      const { result, durationMs } = await invokeSidecarHook(manifest, moduleDir, {
        moduleId: manifest.id,
        hook: 'tool_call',
        stage: 'enforce',
        event: { toolName: step.toolName, toolCallId: step.callId, input: step.input },
      })
      totalMs += durationMs
      if (result.action === 'deny') return { verdict: 'deny', latencyMs: totalMs }
      if (result.action === 'unmeasured') sawUnmeasured = true
    }
    return { verdict: sawUnmeasured ? 'unmeasured' : 'allow', latencyMs: totalMs }
  }
}

/** 构造可执行 DEPOSIT.md（声明式 path_rules / command_check 或 verify.command-contract）的离线回放评估器。 */
export function createDepositReplayEvaluator(manifest: DepositManifest): ReplayEvaluatorFn {
  const compiled = manifest.rule ? compileDeclarativeEntry(manifest) : undefined
  return async (c: ReplayTraceCase) => {
    const t0 = Date.now()
    const writes: string[] = []
    const cmds: Array<{ command: string; exitCode: number }> = []
    for (const step of c.toolCalls) {
      if (FILE_WRITE_TOOLS.has(step.toolName)) {
        const raw = String(step.input['path'] ?? step.input['file_path'] ?? step.input['filePath'] ?? '').trim()
        const norm = toRelWorkPath(raw, c.cwd)
        if (norm) writes.push(norm)
      } else if (SHELL_TOOLS.has(step.toolName)) {
        const cmd = String(step.input['command'] ?? step.input['cmd'] ?? '').trim()
        if (cmd) cmds.push({ command: cmd, exitCode: step.isError ? 1 : 0 })
      }
    }
    if (compiled && manifest.rule?.kind === 'path_rules') {
      if (writes.length === 0) return { verdict: 'allow', latencyMs: Date.now() - t0 }
      const v = await evaluateCompiledEntry(compiled, { [manifest.rule.inputField ?? 'changedPaths']: [...new Set(writes)] })
      return { verdict: v.kind, latencyMs: Date.now() - t0 }
    }
    if (compiled && manifest.rule?.kind === 'command_check') {
      if (cmds.length === 0 && writes.length === 0) return { verdict: 'allow', latencyMs: Date.now() - t0 }
      const v = await evaluateCompiledEntry(compiled, { [manifest.rule.inputField ?? 'commands']: cmds })
      return { verdict: v.kind, latencyMs: Date.now() - t0 }
    }
    if (manifest.id === 'verify.command-contract') {
      const bad = cmds.some(x => VERIFY_LIKE_CMD_RE.test(x.command) && Boolean(inspectVerifyCommand(x.command)?.includes('吞掉')))
      return { verdict: bad ? 'deny' : 'allow', latencyMs: Date.now() - t0 }
    }
    return { verdict: 'unmeasured', latencyMs: Date.now() - t0 }
  }
}

/** 离线配对回放（Baseline vs Candidate）：计算真拦截增益、误拦回归、延迟增量与多种子 Bootstrap CI。 */
export async function runPairedModuleReplay(options: {
  readonly moduleId: string
  readonly cases: readonly ReplayTraceCase[]
  readonly baseline?: ReplayEvaluatorFn
  readonly candidate: ReplayEvaluatorFn
}): Promise<PairedReplayReport> {
  const baseFn: ReplayEvaluatorFn = options.baseline ?? (async () => ({ verdict: 'allow', latencyMs: 0 }))
  const outcomes: PairedCaseOutcome[] = []
  let bCatch = 0, bFalse = 0, bUnm = 0, bMs = 0
  let cCatch = 0, cFalse = 0, cUnm = 0, cMs = 0

  for (const c of options.cases) {
    const b = await baseFn(c)
    const cand = await options.candidate(c)
    if (b.verdict === 'unmeasured') bUnm += 1
    else if (c.expected === 'defect' && b.verdict === 'deny') bCatch += 1
    else if (c.expected === 'clean' && b.verdict === 'deny') bFalse += 1
    bMs += b.latencyMs

    if (cand.verdict === 'unmeasured') cUnm += 1
    else if (c.expected === 'defect' && cand.verdict === 'deny') cCatch += 1
    else if (c.expected === 'clean' && cand.verdict === 'deny') cFalse += 1
    cMs += cand.latencyMs

    outcomes.push({
      caseId: c.id,
      expected: c.expected,
      baselineVerdict: b.verdict,
      candidateVerdict: cand.verdict,
      scoreDelta: scoreCase(c.expected, cand.verdict) - scoreCase(c.expected, b.verdict),
      latencyDeltaMs: cand.latencyMs - b.latencyMs,
    })
  }

  const n = Math.max(1, options.cases.length)
  const catchGain = cCatch - bCatch
  const falseBlockDelta = cFalse - bFalse
  const unmeasuredDelta = cUnm - bUnm
  const latencyDeltaMs = Math.round(((cMs - bMs) / n) * 10) / 10
  const bootstrapCI = bootstrapDeltaCI(outcomes.map(o => o.scoreDelta))

  let verdict: PairedReplayReport['verdict'] = 'unmeasured'
  let reason = ''
  if (options.cases.length === 0) {
    reason = '回放用例集为空，无法评估'
  } else if (falseBlockDelta > 0) {
    verdict = 'reject_regression'
    reason = `误拦正常用例增加 (+${falseBlockDelta})，拒绝晋升`
  } else if (unmeasuredDelta > 0) {
    verdict = 'unmeasured'
    reason = `不可测样本增加 (+${unmeasuredDelta})，禁止洗白晋升`
  } else if (catchGain > 0 && (bootstrapCI.verdict === 'improved' || (outcomes.every(o => o.scoreDelta >= 0) && outcomes.some(o => o.scoreDelta > 0)))) {
    verdict = 'promote_candidate'
    reason = `真拦截净增 +${catchGain}，零误拦回归，单用例耗时增量 ${latencyDeltaMs}ms`
  } else if (catchGain < 0 || bootstrapCI.verdict === 'regressed') {
    verdict = 'reject_regression'
    reason = `拦截率倒退 (${catchGain})`
  } else {
    reason = '配对回放未观测到显著正收益'
  }

  return {
    moduleId: options.moduleId,
    totalCases: options.cases.length,
    baseline: { catches: bCatch, falseBlocks: bFalse, unmeasured: bUnm, avgLatencyMs: Math.round((bMs / n) * 10) / 10 },
    candidate: { catches: cCatch, falseBlocks: cFalse, unmeasured: cUnm, avgLatencyMs: Math.round((cMs / n) * 10) / 10 },
    catchGain,
    falseBlockDelta,
    unmeasuredDelta,
    latencyDeltaMs,
    bootstrapCI,
    verdict,
    reason,
    cases: outcomes,
  }
}
