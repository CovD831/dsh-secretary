/** Worker 运行时守卫扩展与任务/交付卡核心类型：tool_call 风险拦截审批上浮、diff 收集与结单前验证。 */
import type { BashOperations, InlineExtension } from '@earendil-works/pi-coding-agent'
import type { ApprovalMode, CapabilityId } from '../policy.ts'
import type { HarnessEffort, WorkerHarnessId } from './cli-adapters/types.ts'
import { deriveGrantEligibility } from './approval-grants.ts'
import { classifyCapabilityCommand } from './capabilities.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { redactValue } from '../spine/redact.ts'
import type { RulingManager } from './rulings.ts'
import { checkReadonlyToolGuard, classifyToolRisk, isHardRedline, SAFE_READ_TOOLS } from './sandbox.ts'

export type TaskMode = 'readonly' | 'coding'
export type TaskStatus = 'queued' | 'running' | 'waiting_approval' | 'waiting_quota' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type TaskPhase = 'provisioning' | 'preparing' | 'running' | 'diff_review' | 'distilling' | 'waiting_quota'
export const DEFAULT_TASK_TOKEN_BUDGET = { readonly: 80_000, coding: 400_000 } as const

export interface VerifyCommandOutcome {
  readonly command: string
  readonly exitCode: number | null
  readonly outputTail: string
}

export interface DiffReviewDelivery {
  readonly kind: 'allow' | 'deny' | 'unmeasured'
  readonly cause?: string
  readonly detail?: string
  readonly tier: string
  readonly harness: string
  readonly mode: string
  readonly at: string
}

export interface DeliveryCard {
  readonly summary: string
  readonly brief?: string
  readonly briefStatus?: 'pending' | 'ready' | 'fallback'
  readonly briefError?: string
  readonly changedFiles: readonly string[]
  readonly patches: readonly { readonly path: string; readonly patch: string }[]
  readonly verifyResults: readonly VerifyCommandOutcome[]
  readonly durationMs: number
  readonly tokens: { readonly input: number; readonly output: number; readonly total: number }
  readonly costTotal: number
  readonly sandboxMode?: string
  readonly sessionId?: string
  readonly preToolGuardStatus?: 'enforced' | 'unmeasured'
  readonly harness?: WorkerHarnessId
  readonly diffReview?: DiffReviewDelivery
}

export interface DiffLineComment {
  readonly id: string
  readonly path: string
  readonly line: number
  readonly side?: 'old' | 'new'
  readonly comment: string
  readonly at: string
  readonly resolved?: boolean
  readonly resolvedAt?: string
}

export interface ReworkCheckpoint { readonly ref: string; readonly at: string; readonly label: string }

export interface TaskTokenUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly billable?: number
  readonly total: number
}

/** 计算预算熔断用的非缓存净消耗 Token（排除每轮重复累加的 cacheRead；无分项时回退 total）。 */
export function computeBillableTaskTokens(t: { readonly input: number; readonly output: number; readonly cacheWrite?: number; readonly total: number }): number {
  const nonCached = t.input + t.output + (t.cacheWrite ?? 0)
  return nonCached > 0 ? nonCached : t.total
}

export interface UsageRecordedInput {
  readonly taskId: string
  readonly mode: TaskMode
  readonly harness?: WorkerHarnessId
  readonly model?: string
  readonly workspaceId?: string
  readonly tokens: TaskTokenUsage
  readonly costTotal?: number
  readonly durationMs?: number
}

export function buildUsageRecordedPayload(input: UsageRecordedInput): UsageRecordedInput & { readonly billableTokens: number } {
  return { ...input, billableTokens: input.tokens.billable ?? computeBillableTaskTokens(input.tokens) }
}

export interface TaskRecord {
  readonly id: string
  readonly mode: TaskMode
  readonly title: string
  readonly prompt: string
  readonly workspaceId?: string
  readonly workDir: string
  readonly editMode: 'readonly' | 'worktree' | 'in-place'
  readonly branch?: string
  readonly status: TaskStatus
  readonly phase?: TaskPhase
  readonly activePgid?: number
  readonly quotaRetryCount?: number
  readonly nextRetryAt?: string
  readonly externalTracePath?: string
  readonly prepareOutput?: string
  readonly workItemId?: string
  readonly harness?: WorkerHarnessId
  readonly provider?: string
  readonly model?: string
  readonly effort?: HarnessEffort
  readonly profileId?: string
  readonly capabilities?: readonly CapabilityId[]
  readonly strictIsolation?: boolean
  readonly spendGateApproved?: boolean
  readonly workflowRunId?: string
  readonly workflowStepId?: string
  readonly externalSessionId?: string
  readonly reworkCount?: number
  readonly comments?: readonly DiffLineComment[]
  readonly checkpoints?: readonly ReworkCheckpoint[]
  readonly prUrl?: string
  readonly retryOf?: string
  readonly sessionId?: string
  readonly sessionFile?: string
  readonly createdAt: string
  readonly endedAt?: string
  readonly error?: string
  readonly tokens?: TaskTokenUsage
  readonly delivery?: DeliveryCard
  readonly declaredPaths?: readonly string[]
  readonly worktreeMergedAt?: string; readonly worktreeCleanedAt?: string
}

export interface ToolRiskOracle {
  scoreToolCall(input: {
    readonly taskId: string
    readonly callId?: string
    readonly toolName: string
    readonly args: unknown
    readonly workDir: string
    readonly ruleScore: number
  }): Promise<{ readonly score: number; readonly source: string; readonly decision?: 'allow' | 'ask' | 'deny' }>
}

export const READONLY_SPEED_PROMPT = [
  '只读快速侦察模式（严控轮次与 Token）：',
  '1. 总工具调用控制在 3–5 轮内：先 1 轮 ls/find 掌握目录，再并行批量 read 关键文件（单文件超过 180 行只读关键片段，勿逐行全读或反复重跑空 grep）。',
  '2. 严禁访问工作区之外的上级目录（如 ..）或敏感凭据文件。',
  '3. 按 80% ASD-STE100 输出客观事实清单（核心结论、模块职责与精确文件路径/行号、关键风险），禁止客套与整段源码粘贴。',
].join('\n')

export const TRANSIENT_STREAM_ERR_RE = /stream ended|socket disconnected|ECONNRESET|ETIMEDOUT|fetch failed|premature close/i

const STATIC_CODING_ENV_PROMPT = [
  '编码沙箱纪律：当前工作目录为隔离 git worktree（或当前任务锁定工作区），直接用相对路径执行 read/edit/write/bash，无需反复 cd。',
  '短思考快落刀：每轮思考保持简短，先改最小核心文件再增量推进，禁止在单轮思考里一次性推演整仓；优先读仓库 src/ 与现有 tests/，严禁翻找 node_modules/ 源码；定位用 grep 与分段 read（单次 ≤150 行），确认根因后立即 edit/write。',
  '定向验证即结单：改完后只跑本次改动对应的单个测试文件与类型检查，禁止将测试或类型检查命令通过 | tail / | head 管道或 ; echo 拼接吞掉非零退出码，必须直接运行命令（如 npx vitest run tests/<目标>.spec.ts、npx tsc --noEmit，或 pytest tests/<目标>.py）确保真实退出码可见，全绿即可立即结单汇报；严禁盲跑耗时全仓测试套件（除非任务明确要求），也严禁执行 git stash、git archive、sandbox-exec 或 rm -rf 临时目录做手工翻面或沙箱实验。',
  '严禁访问工作区外宿主路径或尝试绕过沙箱；若工具连续报错请立即停手汇报根因，禁止死循环重试。',
].join('\n')

export const buildCodingEnvPrompt = (_workDir?: string): string => STATIC_CODING_ENV_PROMPT

export const DEFAULT_READ_NUDGE_TURNS: readonly number[] = [10, 16]
export const DEFAULT_READONLY_WRAPUP_TURN = 8

export interface WorkerGuardInput {
  readonly task: TaskRecord
  readonly approvalMode: ApprovalMode
  readonly verifyCommands: readonly string[]
  readonly sandboxOps?: BashOperations
  readonly signal: AbortSignal
  readonly bus: RuntimeEventBus
  readonly rulings: RulingManager
  readonly setStatus: (status: TaskStatus) => void
  readonly patches: Array<{ path: string; patch: string }>
  readonly verifyResults: VerifyCommandOutcome[]
  readonly getRiskOracle?: () => ToolRiskOracle | undefined
  readonly readNudgeTurns?: readonly number[]
  readonly readonlyWrapUpTurn?: number
}

function extractInputSummary(raw: unknown): string | undefined {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
  const picked = rec ? (['command', 'cmd', 'script', 'path', 'file_path', 'filePath', 'target'].map(k => rec[k]).find(v => typeof v === 'string' && v.trim()) ?? (Object.keys(rec).length ? JSON.stringify(redactValue(rec).value) : '')) : raw
  const s = picked !== undefined && picked !== null ? String(redactValue(picked).value).replace(/\s+/g, ' ').trim() : ''
  return s ? (s.length <= 240 ? s : `${s.slice(0, 239)}…`) : undefined
}

/** 创建挂载到 Worker 会话的守卫扩展：处理硬红线、按档位挂起审批、收集统一 diff 及结单前验证循环。 */
export function createWorkerGuardExtension(input: WorkerGuardInput): InlineExtension {
  let verifyRetried = false
  let codingTurns = 0
  let hasEdited = false
  const firedNudges = new Set<number>()
  const nudgeThresholds = input.readNudgeTurns ?? DEFAULT_READ_NUDGE_TURNS
  const wrapUpTurn = input.readonlyWrapUpTurn ?? DEFAULT_READONLY_WRAPUP_TURN
  return {
    name: 'v3-worker-guard',
    hidden: true,
    factory: pi => {
      pi.on('tool_call', async ev => {
        if (input.task.mode === 'readonly') {
          const blocked = checkReadonlyToolGuard(ev.toolName, ev.input, input.task.workDir, false)
          if (blocked) return { block: true, reason: blocked }
          if (ev.toolName === 'connector_call') {
            const method = String((ev.input as { method?: unknown })?.method ?? 'GET').toUpperCase()
            if (method !== 'GET' && method !== 'HEAD') {
              return { block: true, reason: `只读模式禁止通过 connector_call 执行写操作（${method}）` }
            }
          }
          if (ev.toolName === 'bash' || ev.toolName === 'powershell') {
            const cmd = typeof (ev.input as { command?: unknown })?.command === 'string' ? (ev.input as { command: string }).command : ''
            const cap = classifyCapabilityCommand(cmd)
            if (!cap || cap.action !== 'readonly' || !input.task.capabilities?.includes(cap.capability)) {
              return { block: true, reason: `只读模式仅允许已挂载能力包的只读查询命令，拒绝执行：${cmd.slice(0, 120)}` }
            }
          }
          return undefined
        }
        if (SAFE_READ_TOOLS.has(ev.toolName)) {
          const blocked = checkReadonlyToolGuard(ev.toolName, ev.input, input.task.workDir, true)
          if (blocked) return { block: true, reason: blocked }
          return undefined
        }
        // connector_call 内置只读放行/三档作用域审批/敏感破坏强单次门禁，此处不重复弹二次审批
        if (ev.toolName === 'connector_call') return undefined
        const risk = classifyToolRisk(ev.toolName, ev.input, input.task.workDir)
        const hard = isHardRedline(ev.toolName, ev.input, input.task.workDir)
        const capSpend = ev.toolName === 'bash' || ev.toolName === 'powershell'
          ? classifyCapabilityCommand(typeof (ev.input as { command?: unknown })?.command === 'string' ? (ev.input as { command: string }).command : '')
          : undefined
        const oracle = input.getRiskOracle?.()
        const scored = oracle && !SAFE_READ_TOOLS.has(ev.toolName)
          ? await oracle.scoreToolCall({
              taskId: input.task.id,
              callId: ev.toolCallId,
              toolName: ev.toolName,
              args: ev.input,
              workDir: input.task.workDir,
              ruleScore: risk.rawScore,
            })
          : { score: risk.rawScore, source: 'rule' }

        const mustAsk = Boolean(hard)
          || capSpend?.action === 'spend'
          || (input.approvalMode === 'always-ask' && !SAFE_READ_TOOLS.has(ev.toolName))
          || (input.approvalMode === 'smart-auto' && (risk.risk !== 'safe' || scored.decision === 'ask' || scored.decision === 'deny'))

        if (!mustAsk) return undefined

        const elig = deriveGrantEligibility({
          toolName: ev.toolName,
          args: ev.input,
          hardRedline: Boolean(hard),
          isSpend: capSpend?.action === 'spend',
          ...(input.task.workspaceId ? { workspaceId: input.task.workspaceId } : {}),
        })
        if (input.rulings.grants.findMatch({
          grantKey: elig.grantKey,
          maxScope: elig.maxScope,
          taskId: input.task.id,
          ...(input.task.workspaceId ? { workspaceId: input.task.workspaceId } : {}),
        })) {
          return undefined
        }

        input.setStatus('waiting_approval')
        input.bus.emit('task.updated', { id: input.task.id, status: 'waiting_approval', toolName: ev.toolName })
        const inputSummary = extractInputSummary(ev.input)
        const res = await input.rulings.requestApproval({
          question: `任务「${input.task.title}」请求执行 ${ev.toolName}：${hard ?? capSpend?.reason ?? risk.reason ?? '需人工确认'}`,
          taskId: input.task.id, ...(input.task.workspaceId ? { workspaceId: input.task.workspaceId } : {}),
          toolName: ev.toolName, callId: ev.toolCallId, rawScore: scored.score, reason: hard ?? capSpend?.reason ?? risk.reason,
          ...(inputSummary ? { inputSummary } : {}),
          ...(elig.grantKey ? { grantKey: elig.grantKey } : {}),
          grantLabel: elig.label,
          maxGrantScope: elig.maxScope,
          signal: input.signal,
        })
        if (!input.signal.aborted) {
          input.setStatus('running')
          input.bus.emit('task.updated', { id: input.task.id, status: 'running' })
        }
        if (res.decision !== 'approve') {
          return { block: true, reason: `老板拒绝执行 ${ev.toolName}${res.note ? `：${res.note}` : ''}` }
        }
        return undefined
      })

      pi.on('tool_result', ev => {
        if (!ev.isError && (ev.toolName === 'edit' || ev.toolName === 'write')) hasEdited = true
        if (ev.toolName === 'edit' && ev.details && typeof ev.details === 'object' && 'patch' in ev.details) {
          const p = String((ev.details as { patch?: unknown }).patch ?? '')
          const targetPath = String((ev.input as { path?: unknown }).path ?? '')
          if (p) input.patches.push({ path: targetPath, patch: p })
        } else if (ev.toolName === 'write' && !ev.isError) {
          const targetPath = String((ev.input as { path?: unknown }).path ?? '')
          const content = String((ev.input as { content?: unknown }).content ?? '')
          if (targetPath && content) {
            const preview = content.split(/\r?\n/).slice(0, 60).map(l => `+${l}`).join('\n')
            input.patches.push({ path: targetPath, patch: `--- /dev/null\n+++ b/${targetPath}\n@@ -0,0 +1,${Math.min(60, content.split(/\r?\n/).length)} @@\n${preview}` })
          }
        }
      })

      if (input.task.mode === 'coding' && nudgeThresholds.length > 0) {
        pi.on('turn_end', () => {
          codingTurns += 1
          if (hasEdited || !nudgeThresholds.includes(codingTurns) || firedNudges.has(codingTurns)) return undefined
          firedNudges.add(codingTurns)
          return {
            entries: [{
              type: 'custom_message',
              customType: 'coding_edit_nudge',
              content: `[系统进度硬提醒] 你已连续探索 ${codingTurns} 轮且尚未修改任何代码文件。严禁继续泛读无关文件或翻找 node_modules！请立刻对核心目标文件调用 edit/write 落地第一版修复，再跑定向单测迭代；若存在阻塞无法定位，请立即停止探索并如实汇报根因。`,
              display: false,
            }],
          }
        })
      }

      if (input.task.mode === 'readonly' && wrapUpTurn > 0) {
        let readonlyTurns = 0
        let wrapUpFired = false
        pi.on('turn_end', () => {
          readonlyTurns += 1
          if (wrapUpFired || readonlyTurns !== wrapUpTurn) return undefined
          wrapUpFired = true
          return {
            entries: [{
              type: 'custom_message',
              customType: 'readonly_wrapup_nudge',
              content: `[系统进度提醒] 只读侦察已用 ${readonlyTurns} 轮，剩余轮次紧张。请立即停止继续翻找文件，基于已掌握事实立刻输出简洁结构化侦察结论（含精确文件路径、行号与现状）结束任务。`,
              display: false,
            }],
          }
        })
      }

      if (input.task.mode === 'coding' && input.verifyCommands.length > 0 && input.sandboxOps) {
        const ops = input.sandboxOps
        pi.on('agent_before_settle', async () => {
          input.verifyResults.length = 0
          let allPassed = true
          for (const cmd of input.verifyCommands) {
            let out = ''
            const res = await ops.exec(cmd, input.task.workDir, {
              onData: buf => { out += buf.toString('utf8') },
              signal: input.signal,
              timeout: 120,
            })
            input.verifyResults.push({ command: cmd, exitCode: res.exitCode, outputTail: out.slice(-800) })
            if (res.exitCode !== 0) allPassed = false
          }
          if (!allPassed && !verifyRetried) {
            verifyRetried = true
            const summary = input.verifyResults.map(r => `$ ${r.command} => exit ${r.exitCode}\n${r.outputTail}`).join('\n---\n')
            return {
              continue: true,
              entries: [{
                type: 'custom_message',
                customType: 'verify_failed',
                content: `验证命令未通过，请修复后重试：\n${summary}`,
                display: false,
              }],
            }
          }
          return undefined
        })
      }
    },
  }
}
