/** Worker 运行时守卫扩展与任务/交付卡核心类型：tool_call 风险拦截审批上浮、diff 收集与结单前验证。 */
import type { BashOperations, InlineExtension } from '@earendil-works/pi-coding-agent'
import type { ApprovalMode } from '../policy.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingManager } from './rulings.ts'
import { checkReadonlyToolGuard, classifyToolRisk, isHardRedline, SAFE_READ_TOOLS } from './sandbox.ts'

export type TaskMode = 'readonly' | 'coding'
export type TaskStatus = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled'

export interface VerifyCommandOutcome {
  readonly command: string
  readonly exitCode: number | null
  readonly outputTail: string
}

export interface DeliveryCard {
  readonly summary: string
  readonly changedFiles: readonly string[]
  readonly patches: readonly { readonly path: string; readonly patch: string }[]
  readonly verifyResults: readonly VerifyCommandOutcome[]
  readonly durationMs: number
  readonly tokens: { readonly input: number; readonly output: number; readonly total: number }
  readonly costTotal: number
  readonly sandboxMode?: string
  readonly sessionId?: string
}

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
  readonly sessionId?: string
  readonly sessionFile?: string
  readonly createdAt: string
  readonly endedAt?: string
  readonly error?: string
  readonly tokens?: TaskTokenUsage
  readonly delivery?: DeliveryCard
  readonly worktreeMergedAt?: string
  readonly worktreeCleanedAt?: string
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
}

/** 创建挂载到 Worker 会话的守卫扩展：处理硬红线、按档位挂起审批、收集统一 diff 及结单前验证循环。 */
export function createWorkerGuardExtension(input: WorkerGuardInput): InlineExtension {
  let verifyRetried = false
  return {
    name: 'v3-worker-guard',
    hidden: true,
    factory: pi => {
      pi.on('tool_call', async ev => {
        if (input.task.mode === 'readonly') {
          const blocked = checkReadonlyToolGuard(ev.toolName, ev.input, input.task.workDir, false)
          if (blocked) return { block: true, reason: blocked }
          return undefined
        }
        if (SAFE_READ_TOOLS.has(ev.toolName)) {
          const blocked = checkReadonlyToolGuard(ev.toolName, ev.input, input.task.workDir, true)
          if (blocked) return { block: true, reason: blocked }
          return undefined
        }
        const risk = classifyToolRisk(ev.toolName, ev.input, input.task.workDir)
        const hard = isHardRedline(ev.toolName, ev.input, input.task.workDir)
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
          || (input.approvalMode === 'always-ask' && !SAFE_READ_TOOLS.has(ev.toolName))
          || (input.approvalMode === 'smart-auto' && (risk.risk !== 'safe' || scored.decision === 'ask' || scored.decision === 'deny'))

        if (!mustAsk) return undefined

        input.setStatus('waiting_approval')
        input.bus.emit('task.updated', { id: input.task.id, status: 'waiting_approval', toolName: ev.toolName })
        const res = await input.rulings.requestApproval({
          question: `任务「${input.task.title}」请求执行 ${ev.toolName}：${hard ?? risk.reason ?? '需人工确认'}`,
          taskId: input.task.id,
          ...(input.task.workspaceId ? { workspaceId: input.task.workspaceId } : {}),
          toolName: ev.toolName,
          callId: ev.toolCallId,
          rawScore: scored.score,
          reason: hard ?? risk.reason,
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
