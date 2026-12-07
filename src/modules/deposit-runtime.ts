/** 将 DEPOSIT.md 沉淀包真实绑定到 Pi 1.8.0 Worker 生命周期钩子（支持声明式规则、内置编码闸门与 Playbook，诚实标注作用域能力）。 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import { compileDeclarativeEntry, evaluateCompiledEntry } from '../judgement/declarative.ts'
import type { loadDepositPackage } from '../judgement/deposit.ts'
export type LoadedDepositPackage = Awaited<ReturnType<typeof loadDepositPackage>>
import {
  evaluateChangeTestCoverage, evaluateChangedPaths, evaluateCommandContract, evaluateDiffReview, inspectVerifyCommand,
} from '../judgement/gates/index.ts'
import type { DepositManifest, Verdict } from '../judgement/types.ts'
import { classifyDiffRiskTier, type IsolatedDiffReviewer } from '../runtime/isolated-verifier.ts'
import { FILE_WRITE_TOOLS, SHELL_TOOLS } from '../runtime/sandbox.ts'
import type { LoadedModuleInfo, ModuleInvocationMetric, ModuleRuntimeCapability } from './types.ts'

const execFileAsync = promisify(execFile)
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:spec|test)\.[a-z0-9]+$/i
const DOC_PATH_RE = /\.(?:md|mdx|txt|rst)$/i
export const VERIFY_LIKE_CMD_RE = /\b(?:test|vitest|jest|pytest|mocha|ava|tap|tsc|typecheck|check|build|lint|eslint|biome|mypy|ruff|phpunit|rspec|cargo\s+test|go\s+test|npm\s+run\s+(?:test|check|build|lint)|pnpm\s+(?:test|check|build|lint))\b/i
const EXECUTABLE_BUILTIN_GATES = new Set([
  'verify.command-contract', 'verify.change-test-coverage', 'verify.changed-paths', 'verify.rerun', 'verify.diff-review',
])

export interface DepositCapabilityInfo {
  readonly capability: ModuleRuntimeCapability
  readonly hooks: readonly string[]
  readonly note: string
}

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))

export function toRelWorkPath(rawPath: string, workDir?: string): string {
  const clean = rawPath.trim().replace(/\\/g, '/')
  if (!workDir || !clean) return clean
  if (isAbsolute(clean)) {
    const rel = relative(resolve(workDir), resolve(clean)).replace(/\\/g, '/')
    return rel || clean
  }
  return clean.replace(/^\.\//, '')
}

function extractPathArg(input: unknown): string | undefined {
  if (!isRec(input)) return undefined
  for (const k of ['path', 'file_path', 'filePath', 'target']) {
    if (typeof input[k] === 'string' && input[k].trim()) return input[k].trim()
  }
  return undefined
}

function extractCommandArg(input: unknown): string {
  if (!isRec(input)) return ''
  for (const k of ['command', 'cmd', 'script']) {
    if (typeof input[k] === 'string' && input[k].trim()) return input[k].trim()
  }
  return ''
}

/** 诚实分类每个 DEPOSIT.md 在当前 Pi Worker 运行时的真实可执行能力，严禁把未接通的作用域洗白为可拦截。 */
export function classifyDepositCapability(manifest: DepositManifest, hasPlaybook: boolean): DepositCapabilityInfo {
  if (manifest.rule?.kind === 'path_rules') {
    return { capability: 'executable', hooks: ['tool_call', 'agent_before_settle'], note: '声明式路径规则：实时拦截违规写入并在结单前复核改动路径' }
  }
  if (manifest.rule?.kind === 'command_check') {
    return { capability: 'executable', hooks: ['tool_call', 'agent_before_settle'], note: '声明式命令规则：实时拦截禁用命令并在结单前核验必跑验证命令' }
  }
  if (EXECUTABLE_BUILTIN_GATES.has(manifest.id)) {
    if (manifest.id === 'verify.diff-review') {
      return { capability: 'executable', hooks: ['agent_before_settle'], note: '内置异上下文对抗 diff 复核门：高风险代码改动在结单前由独立只读会话审阅' }
    }
    const hooks = manifest.id === 'verify.command-contract'
      ? ['before_agent_start', 'tool_call', 'agent_before_settle']
      : ['tool_call', 'agent_before_settle']
    return { capability: 'executable', hooks, note: '内置编码验证闸门：已接入 Worker 运行时并在结单前自动校验' }
  }
  if (hasPlaybook) {
    return { capability: 'playbook', hooks: ['before_agent_start'], note: '已附带操作手册步骤，自动注入 Worker 提示词' }
  }
  const scopeNote = manifest.kind === 'evaluator'
    ? '离线评估器（用于回放/CI 评测，非单次 Worker 钩子）'
    : manifest.kind === 'counter-rule'
      ? 'RSI 摩擦提案计数器（用于全局摩擦聚合，非 Worker 钩子）'
      : manifest.kind === 'standing-order'
        ? '巡逻常驻指令（需定时巡逻触发，非 Worker 钩子）'
        : `依赖宿主编排或外部源上下文（point=${manifest.point ?? manifest.kind}），尚未绑定到单次 Worker 工具流`
  return { capability: 'host_scope_only', hooks: manifest.point ? [manifest.point] : [manifest.kind], note: scopeNote }
}

async function gitWorktreeDiffSummary(cwd: string): Promise<{
  readonly gitDirty: string[] | null
  readonly untracked: string[] | null
  readonly codePaths: string[]
  readonly testPaths: string[]
  readonly changedCodeLines: number
}> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', timeout: 5000 })
    const dirty: string[] = []
    const untracked: string[] = []
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue
      const p = line.slice(3).trim().replace(/^"(.*)"$/, '$1')
      if (line.startsWith('??')) untracked.push(p)
      else dirty.push(p)
    }
    const all = [...new Set([...dirty, ...untracked])]
    const testPaths = all.filter(p => TEST_PATH_RE.test(p))
    const codePaths = all.filter(p => !TEST_PATH_RE.test(p) && !DOC_PATH_RE.test(p))
    let changedCodeLines = 0
    try {
      const { stdout: numstat } = await execFileAsync('git', ['diff', 'HEAD', '--numstat'], { cwd, encoding: 'utf8', timeout: 5000 })
      for (const line of numstat.split(/\r?\n/)) {
        const [add, del, file] = line.split('\t')
        if (!file || TEST_PATH_RE.test(file) || DOC_PATH_RE.test(file)) continue
        const a = Number(add), d = Number(del)
        if (Number.isFinite(a)) changedCodeLines += a; if (Number.isFinite(d)) changedCodeLines += d
      }
    } catch { /* ignore numstat on unborn repo */ }
    for (const p of untracked) if (!TEST_PATH_RE.test(p) && !DOC_PATH_RE.test(p)) try { changedCodeLines += readFileSync(resolve(cwd, p), 'utf8').split(/\r?\n/).length } catch { /* ignore */ }
    return { gitDirty: dirty, untracked, codePaths, testPaths, changedCodeLines }
  } catch {
    return { gitDirty: null, untracked: null, codePaths: [], testPaths: [], changedCodeLines: 0 }
  }
}

function toOutcome(v: Verdict): ModuleInvocationMetric['outcome'] {
  return v.kind === 'allow' ? 'allow' : v.kind === 'deny' ? 'deny' : 'unmeasured'
}

function verdictReason(v: Verdict): string | undefined {
  if (v.kind === 'deny') return v.blockers.join('；')
  if (v.kind === 'unmeasured') return `${v.cause}: ${v.detail ?? ''}`
  return undefined
}

/** 为可执行 DEPOSIT.md 构造 Pi 1.8.0 内联扩展（含 M0 遥测、observe 不阻断、active/enforce 真实阻断与有限结单重试）。 */
export function buildDepositExtension(
  info: LoadedModuleInfo,
  pkg: LoadedDepositPackage,
  recordMetric: (m: ModuleInvocationMetric) => void,
  ctx: { readonly taskId?: string; readonly workDir?: string; readonly declaredPaths?: readonly string[]; readonly taskPrompt?: string; readonly runDiffReview?: IsolatedDiffReviewer },
): InlineExtension | undefined {
  if (!pkg.admission.admitted) return undefined
  const manifest = pkg.admission.manifest
  const playbookSteps = manifest.playbook?.steps ?? []
  const cap = classifyDepositCapability(manifest, playbookSteps.length > 0)
  if (cap.capability === 'host_scope_only') return undefined

  const isBlocking = info.stage === 'active' || info.stage === 'enforce'
  const compiled = manifest.rule ? compileDeclarativeEntry(manifest) : undefined

  const emit = (hook: string, v: Verdict, durationMs: number) => {
    recordMetric({
      moduleId: info.id, hook, stage: info.stage, outcome: toOutcome(v),
      ...(v.kind === 'deny' ? { wouldBlock: true } : {}),
      durationMs, ...(verdictReason(v) ? { reason: verdictReason(v) } : {}),
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
    })
  }

  return {
    name: `deposit:${info.id}`,
    hidden: true,
    factory: pi => {
      const observedWrites = new Set<string>()
      const observedShells: Array<{ command: string; exitCode: number; isError: boolean; writeEpoch: number }> = []
      const pendingCmds = new Map<string, string>()
      const observedTools: Array<{ tool: string; hasDiff?: boolean }> = []
      const baselineDirty = new Set<string>()
      let baselineCaptured = false, writeEpoch = 0, settleRetries = 0, diffReviewRejects = 0

      pi.on('before_agent_start', async ev => {
        if (!baselineCaptured && ctx.workDir) {
          baselineCaptured = true
          const snap = await gitWorktreeDiffSummary(ctx.workDir)
          for (const p of [...(snap.gitDirty ?? []), ...(snap.untracked ?? [])]) baselineDirty.add(p)
        }
        if (playbookSteps.length === 0) return undefined
        const t0 = Date.now()
        const header = manifest.playbook?.summary ? `${manifest.playbook.summary}\n` : ''
        const text = `## Deposit Playbook: ${info.id}\n${header}${playbookSteps.map(s => `- ${s}`).join('\n')}`
        recordMetric({
          moduleId: info.id, hook: 'before_agent_start', stage: info.stage,
          outcome: isBlocking ? 'modify' : 'observe', durationMs: Date.now() - t0,
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        })
        return isBlocking ? { systemPrompt: `${ev.systemPrompt}\n\n${text}` } : undefined
      })

      pi.on('tool_call', async ev => {
        const t0 = Date.now()
        if (FILE_WRITE_TOOLS.has(ev.toolName)) {
          const raw = extractPathArg(ev.input)
          const rel = raw ? toRelWorkPath(raw, ctx.workDir) : ''
          if (compiled && manifest.rule?.kind === 'path_rules' && rel) {
            const candidatePaths = [...new Set([...observedWrites, rel])]
            const v = await evaluateCompiledEntry(compiled, { [manifest.rule.inputField ?? 'changedPaths']: candidatePaths })
            emit('tool_call', v, Date.now() - t0)
            if (isBlocking && v.kind === 'deny') return { block: true, reason: `[deposit:${info.id}] ${v.blockers.join('；')}` }
          }
          if (rel) observedWrites.add(rel)
          writeEpoch += 1
          observedTools.push({ tool: ev.toolName, hasDiff: true })
          return undefined
        }
        if (SHELL_TOOLS.has(ev.toolName)) {
          const cmd = extractCommandArg(ev.input)
          if (cmd) pendingCmds.set(ev.toolCallId, cmd)
          observedTools.push({ tool: ev.toolName, hasDiff: false })
          if (compiled && manifest.rule?.kind === 'command_check' && cmd && manifest.rule.forbidPatterns?.length) {
            const v = await evaluateCompiledEntry(compiled, { [manifest.rule.inputField ?? 'commands']: [{ command: cmd, exitCode: 0 }] })
            const forbidHit = v.kind === 'deny' && v.blockers.some(b => b.includes('禁止命令模式'))
            if (forbidHit) {
              emit('tool_call', v, Date.now() - t0)
              if (isBlocking) return { block: true, reason: `[deposit:${info.id}] ${v.blockers.filter(b => b.includes('禁止命令模式')).join('；')}` }
            }
          }
          if (manifest.id === 'verify.command-contract' && cmd && VERIFY_LIKE_CMD_RE.test(cmd)) {
            const err = inspectVerifyCommand(cmd)
            if (err && err.includes('吞掉')) {
              emit('tool_call', { kind: 'deny', blockers: [err] }, Date.now() - t0)
              if (isBlocking) return { block: true, reason: `[deposit:${info.id}] 禁止吞退出码命令：${err}` }
            }
          }
        }
        return undefined
      })

      pi.on('tool_result', ev => {
        if (!SHELL_TOOLS.has(ev.toolName)) return
        const cmd = pendingCmds.get(ev.toolCallId)
        pendingCmds.delete(ev.toolCallId)
        if (!cmd) return
        const exitCode = isRec(ev.details) && typeof ev.details['exitCode'] === 'number'
          ? (ev.details['exitCode'] as number)
          : (ev.isError ? 1 : 0)
        observedShells.push({ command: cmd, exitCode, isError: Boolean(ev.isError), writeEpoch })
      })

      pi.on('agent_before_settle', async () => {
        const t0 = Date.now()
        const diff = ctx.workDir ? await gitWorktreeDiffSummary(ctx.workDir) : { gitDirty: null, untracked: null, codePaths: [], testPaths: [], changedCodeLines: 0 }
        const freshGit = [...(diff.gitDirty ?? []), ...(diff.untracked ?? [])].filter(p => !baselineDirty.has(p))
        const allChanged = [...new Set([...observedWrites, ...freshGit])]
        const codeChanged = allChanged.filter(p => !TEST_PATH_RE.test(p) && !DOC_PATH_RE.test(p))
        const postEditShells = observedShells.filter(s => s.writeEpoch === writeEpoch)
        let v: Verdict | undefined

        if (compiled && manifest.rule?.kind === 'path_rules' && allChanged.length > 0) {
          v = await evaluateCompiledEntry(compiled, { [manifest.rule.inputField ?? 'changedPaths']: allChanged })
        } else if (compiled && manifest.rule?.kind === 'command_check') {
          if (allChanged.length > 0 || observedShells.length > 0) {
            const forbidRes = (manifest.rule.forbidPatterns ?? []).map(p => { try { return new RegExp(p) } catch { return undefined } })
            const forbiddenRan = observedShells.filter(s => (manifest.rule as { forbidPatterns?: string[] }).forbidPatterns?.some((p, i) => forbidRes[i]?.test(s.command) || s.command.includes(p)))
            const reqs = manifest.rule.requiredCommands ?? []
            const postPassing = postEditShells.filter(s => s.exitCode === 0)
            const failedReq = reqs.flatMap(r => {
              const runs = postEditShells.filter(s => s.command === r || s.command.includes(r))
              const last = runs.at(-1)
              return last && last.exitCode !== 0 ? [last] : []
            })
            const selected = [...new Set([...forbiddenRan, ...postPassing, ...failedReq])].map(({ command, exitCode }) => ({ command, exitCode }))
            if (selected.length > 0 || (allChanged.length > 0 && reqs.length > 0)) {
              v = await evaluateCompiledEntry(compiled, { [manifest.rule.inputField ?? 'commands']: selected })
            }
          }
        } else if (manifest.id === 'verify.command-contract' && codeChanged.length > 0) {
          const swallowed = postEditShells.filter(s => inspectVerifyCommand(s.command)?.includes('吞掉')).map(s => s.command)
          const valid = postEditShells.filter(s => !inspectVerifyCommand(s.command)).map(s => s.command)
          const verifyCommands = swallowed.length ? swallowed : (valid.length ? valid : postEditShells.map(s => s.command))
          v = evaluateCommandContract({ codeChangedPaths: codeChanged, verifyCommands })
        } else if (manifest.id === 'verify.change-test-coverage' && codeChanged.length > 0) {
          v = evaluateChangeTestCoverage({ codeChangedPaths: codeChanged, testChangedPaths: allChanged.filter(p => TEST_PATH_RE.test(p)), changedCodeLines: diff.changedCodeLines })
        } else if (manifest.id === 'verify.changed-paths' && ctx.declaredPaths?.length && allChanged.length > 0) {
          v = evaluateChangedPaths({ declaredPaths: ctx.declaredPaths, sessionDiffPaths: [...observedWrites], gitDirtyPaths: diff.gitDirty, untrackedPaths: diff.untracked, toolCalls: observedTools })
        } else if (manifest.id === 'verify.rerun' && codeChanged.length > 0) {
          const passedCmd = postEditShells.find(s => s.exitCode === 0 && !inspectVerifyCommand(s.command))
          v = passedCmd ? { kind: 'allow', produced: { verifiedBy: passedCmd.command } } : { kind: 'deny', blockers: ['修改代码后尚未执行并通过任何真实可证伪验证命令（exitCode=0）'] }
        } else if (manifest.id === 'verify.diff-review' && codeChanged.length > 0) {
          const tier = classifyDiffRiskTier({ codeChangedPaths: codeChanged, changedCodeLines: diff.changedCodeLines })
          if (tier === 'fast') {
            v = evaluateDiffReview({ workflowRiskTier: 'fast', codeChangedPaths: codeChanged, changedPaths: allChanged })
          } else if (diffReviewRejects >= 2) {
            v = evaluateDiffReview({ workflowRiskTier: 'elevated', codeChangedPaths: codeChanged, changedPaths: allChanged, rejectedRounds: diffReviewRejects })
          } else if (!ctx.runDiffReview) {
            v = evaluateDiffReview({ workflowRiskTier: 'elevated', codeChangedPaths: codeChanged, changedPaths: allChanged, review: { status: 'unavailable', detail: '宿主未挂载独立复核执行器' } })
          } else {
            const verifySummary = postEditShells.slice(-4).map(s => `$ ${s.command} => exit ${s.exitCode}`).join('\n')
            const review = await ctx.runDiffReview({
              taskPrompt: ctx.taskPrompt ?? '', workDir: ctx.workDir ?? '',
              codeChangedPaths: codeChanged, changedPaths: allChanged, changedCodeLines: diff.changedCodeLines, verifySummary,
            }).catch((err: unknown) => ({ status: 'unavailable' as const, detail: err instanceof Error ? err.message : String(err) }))
            v = evaluateDiffReview({ workflowRiskTier: 'elevated', codeChangedPaths: codeChanged, changedPaths: allChanged, review, rejectedRounds: diffReviewRejects })
            if (v.kind === 'deny') diffReviewRejects += 1
          }
        }

        if (!v) return undefined
        emit('agent_before_settle', v, Date.now() - t0)
        const maxRetries = manifest.id === 'verify.diff-review' ? 2 : 1
        if (isBlocking && v.kind === 'deny' && settleRetries < maxRetries) {
          settleRetries += 1
          return {
            continue: true,
            entries: [{
              type: 'custom_message',
              customType: `deposit_${info.id}`,
              content: `[规则 ${info.id} 拦截结单] ${v.blockers.join('；')}。请修复或补齐真实验证后再汇报完成。`,
              display: false,
            }],
          }
        }
        return undefined
      })
    },
  }
}
