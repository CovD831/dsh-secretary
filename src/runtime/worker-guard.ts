/** Worker 运行时守卫扩展：tool_call 风险拦截审批上浮、diff 收集与结单前验证（核心类型见 worker-types.ts）。 */
import type { BashOperations, InlineExtension } from '@earendil-works/pi-coding-agent'
import type { ApprovalMode } from '../policy.ts'
import { redactValue } from '../spine/redact.ts'
import { deriveGrantEligibility } from './approval-grants.ts'
import { evaluateWorkerToolPolicy, type AssetPolicyStore } from './asset-policy.ts'
import { classifyCapabilityCommand } from './capabilities.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import type { RulingManager } from './rulings.ts'
import { isSandboxPermissionError } from './acceptance-freeze.ts'
import { classifyMcpToolRisk, type McpToolRiskMap } from './mcp-registry.ts'
import { isProtectedPath } from './work-item-acceptance.ts'
import { checkReadonlyToolGuard, classifyToolRisk, isHardRedline, SAFE_READ_TOOLS, SHELL_TOOLS } from './sandbox.ts'
import { isReadonlySshCommand } from './connectors/ssh-exec.ts'
import {
  DEFAULT_READ_NUDGE_TURNS, DEFAULT_READONLY_WRAPUP_TURN,
  type TaskRecord, type TaskStatus, type ToolRiskOracle, type VerifyCommandOutcome,
} from './worker-types.ts'

export {
  buildCodingEnvPrompt, buildUsageRecordedPayload, computeBillableTaskTokens,
  DEFAULT_READ_NUDGE_TURNS, DEFAULT_READONLY_WRAPUP_TURN, DEFAULT_TASK_TOKEN_BUDGET,
  READONLY_SPEED_PROMPT, TRANSIENT_STREAM_ERR_RE,
  type DeliveryCard, type DiffLineComment, type DiffReviewDelivery, type ReworkCheckpoint,
  type TaskMode, type TaskPhase, type TaskRecord, type TaskStatus, type TaskTokenUsage,
  type ToolRiskOracle, type UsageRecordedInput, type VerifyCommandOutcome,
} from './worker-types.ts'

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
  readonly acceptanceMode?: boolean
  readonly protectedPaths?: readonly string[]
  readonly extraReadDirs?: readonly string[]
  readonly mcpToolRiskMap?: McpToolRiskMap
  readonly assetPolicy?: AssetPolicyStore
  readonly headless?: boolean
  readonly onBossRejected?: (summary: string) => void
}
const READONLY_EGO_TOOLS = new Set(['ego_open', 'ego_snapshot', 'ego_screenshot', 'ego_finish'])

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
  let bossRejected = false
  let redlineHits = 0
  let redlineNudgeFired = false
  const rejectedGrantKeys = new Set<string>()
  const firedNudges = new Set<number>()
  const nudgeThresholds = input.readNudgeTurns ?? DEFAULT_READ_NUDGE_TURNS
  const wrapUpTurn = input.readonlyWrapUpTurn ?? DEFAULT_READONLY_WRAPUP_TURN
  return {
    name: 'v3-worker-guard',
    hidden: true,
    factory: pi => {
      const wrapReadGuardBlock = (blocked: string): { block: true; reason: string } => {
        if (!blocked.includes('硬红线') && !blocked.includes('敏感宿主目录')) return { block: true, reason: blocked }
        redlineHits += 1
        return redlineHits >= 2
          ? { block: true, reason: `[硬红线重复拦截 #${redlineHits}] ${blocked}。严禁再次尝试读取/绕道探测敏感路径，请立即停止所有工具调用并基于已有事实直接输出最终结论。` }
          : { block: true, reason: blocked }
      }
      pi.on('before_agent_start', () => { bossRejected = false; redlineHits = 0; redlineNudgeFired = false; rejectedGrantKeys.clear(); return undefined })
      pi.on('tool_call', async ev => {
        if (input.task.mode === 'readonly') {
          const blocked = checkReadonlyToolGuard(ev.toolName, ev.input, input.task.workDir, false, input.extraReadDirs)
          if (blocked) return wrapReadGuardBlock(blocked)
          if ((ev.toolName.startsWith('ego_') && !READONLY_EGO_TOOLS.has(ev.toolName)) || ev.toolName === 'desktop_act') return { block: true, reason: `只读模式禁止执行 ${ev.toolName}` }
          if (ev.toolName === 'peer_call' && (ev.input as { method?: unknown })?.method !== 'tasks/get') return { block: true, reason: '只读模式禁止通过 peer_call 外发消息或取消远端任务（仅放行 tasks/get）' }
          const mcpRisk = classifyMcpToolRisk(ev.toolName, input.mcpToolRiskMap)
          if (mcpRisk) return mcpRisk.allowedInReadonly ? undefined : { block: true, reason: mcpRisk.reason ?? `只读模式禁止执行 ${ev.toolName}` }
          if (ev.toolName === 'connector_call') {
            const method = String((ev.input as { method?: unknown })?.method ?? 'GET').toUpperCase()
            if (method !== 'GET' && method !== 'HEAD') {
              return { block: true, reason: `只读模式禁止通过 connector_call 执行写操作（${method}）` }
            }
          }
          if (ev.toolName === 'connector_exec_env') {
            return { block: true, reason: '只读模式禁止通过 connector_exec_env 注入本地子进程环境变量' }
          }
          if (ev.toolName === 'connector_ssh') {
            const cmd = typeof (ev.input as { command?: unknown })?.command === 'string' ? (ev.input as { command: string }).command : ''
            if (!isReadonlySshCommand(cmd, input.task.workDir)) {
              return { block: true, reason: `只读模式拒绝执行高风险 SSH 命令：${cmd.slice(0, 120)}` }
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
        const editTarget = (ev.toolName === 'edit' || ev.toolName === 'write') ? String((ev.input as { path?: unknown })?.path ?? '') : ''
        if (editTarget && input.protectedPaths?.length && isProtectedPath(input.task.workDir, editTarget, input.protectedPaths)) {
          return { block: true, reason: `受保护验收文件禁止修改（${editTarget}）：测试与验收脚本已冻结，请只改实现代码` }
        }
        if (SAFE_READ_TOOLS.has(ev.toolName)) {
          const blocked = checkReadonlyToolGuard(ev.toolName, ev.input, input.task.workDir, true, input.extraReadDirs)
          if (blocked) return wrapReadGuardBlock(blocked)
          return undefined
        }
        // connector_* / ego_* / im_* / peer_list|discover / spawn_subagent / git_readonly / thread_rest / post_message / read_board 内置校验，此处不重复弹审批
        if (['connector_call', 'connector_ssh', 'connector_exec_env', 'connector_prompt_connect', 'ego_open', 'ego_snapshot', 'ego_screenshot', 'ego_finish', 'ego_stage_publish', 'ego_act', 'ego_upload', 'ego_handoff', 'desktop_observe', 'desktop_act', 'thread_rest', 'spawn_subagent', 'git_readonly', 'post_message', 'read_board', 'im_signals_list', 'im_digests_list', 'im_messages_search', 'im_chats_list', 'peer_list', 'peer_discover'].includes(ev.toolName)) return undefined
        const peerRisk = ev.toolName === 'peer_call' ? ((ev.input as { method?: unknown })?.method === 'tasks/get' ? { risk: 'safe' as const, rawScore: 0.1 } : { risk: 'ask' as const, rawScore: 0.85, reason: '向外部互联节点发送请求需审批确认' }) : undefined
        const mcpRisk = classifyMcpToolRisk(ev.toolName, input.mcpToolRiskMap)
        const risk = peerRisk ?? (mcpRisk ? { risk: mcpRisk.risk, rawScore: mcpRisk.rawScore, ...(mcpRisk.reason ? { reason: mcpRisk.reason } : {}) } : classifyToolRisk(ev.toolName, ev.input, input.task.workDir))
        const hard = isHardRedline(ev.toolName, ev.input, input.task.workDir)
        const capSpend = ev.toolName === 'bash' || ev.toolName === 'powershell' ? classifyCapabilityCommand(typeof (ev.input as { command?: unknown })?.command === 'string' ? (ev.input as { command: string }).command : '') : undefined
        const inputSummary = extractInputSummary(ev.input)
        const pol = evaluateWorkerToolPolicy({
          toolName: ev.toolName, rawScore: risk.rawScore, reason: hard ?? capSpend?.reason ?? risk.reason,
          hardRedline: Boolean(hard), isSpend: capSpend?.action === 'spend', mcpRisk, assetPolicy: input.assetPolicy,
          mcpServers: input.mcpToolRiskMap ? Object.keys(input.mcpToolRiskMap) : undefined,
          headless: input.headless, taskId: input.task.id, workspaceId: input.task.workspaceId, inputSummary, rulings: input.rulings,
        })
        if (pol.action === 'block') return { block: true, reason: pol.reason }
        if (pol.action === 'allow' && input.approvalMode !== 'always-ask') return undefined
        const oracle = input.getRiskOracle?.()
        const scored = oracle && !SAFE_READ_TOOLS.has(ev.toolName)
          ? await oracle.scoreToolCall({ taskId: input.task.id, callId: ev.toolCallId, toolName: ev.toolName, args: ev.input, workDir: input.task.workDir, ruleScore: risk.rawScore })
          : { score: risk.rawScore, source: 'rule' }

        const mustAsk = Boolean(hard) || capSpend?.action === 'spend' || pol.action === 'ask'
          || (input.approvalMode === 'always-ask' && !SAFE_READ_TOOLS.has(ev.toolName))
          || (input.approvalMode === 'smart-auto' && (risk.risk !== 'safe' || scored.decision === 'ask' || scored.decision === 'deny'))
        if (!mustAsk) return undefined

        const elig = deriveGrantEligibility({ toolName: ev.toolName, args: ev.input, hardRedline: Boolean(hard), isSpend: capSpend?.action === 'spend', ...(input.task.workspaceId ? { workspaceId: input.task.workspaceId } : {}) })
        const effectiveMaxScope = pol.action === 'ask' && pol.maxScope === 'once' ? 'once' : elig.maxScope
        const bypassGrants = pol.action === 'ask' && pol.bypassGrants
        if (!bypassGrants && input.rulings.grants.findMatch({ grantKey: elig.grantKey, maxScope: effectiveMaxScope, taskId: input.task.id, ...(input.task.workspaceId ? { workspaceId: input.task.workspaceId } : {}) })) return undefined
        if ((elig.grantKey && rejectedGrantKeys.has(elig.grantKey)) || (bossRejected && !hasEdited && SHELL_TOOLS.has(ev.toolName))) {
          return { block: true, reason: `本轮同类高风险 ${ev.toolName} 操作已被老板否决，严禁重试或绕道；若无其他安全改动请立即结束并如实汇报已中止。` }
        }
        input.setStatus('waiting_approval')
        input.bus.emit('task.updated', { id: input.task.id, status: 'waiting_approval', toolName: ev.toolName })
        const res = await input.rulings.requestApproval({
          question: `任务「${input.task.title}」请求执行 ${ev.toolName}：${hard ?? capSpend?.reason ?? (pol.action === 'ask' ? pol.reason : risk.reason) ?? '需人工确认'}`,
          taskId: input.task.id, ...(input.task.workspaceId ? { workspaceId: input.task.workspaceId } : {}),
          toolName: ev.toolName, callId: ev.toolCallId, rawScore: scored.score, reason: hard ?? capSpend?.reason ?? (pol.action === 'ask' ? pol.reason : risk.reason),
          ...(inputSummary ? { inputSummary } : {}), ...(elig.grantKey && !bypassGrants ? { grantKey: elig.grantKey } : {}),
          grantLabel: elig.label, maxGrantScope: effectiveMaxScope, signal: input.signal,
        })
        if (!input.signal.aborted) {
          input.setStatus('running')
          input.bus.emit('task.updated', { id: input.task.id, status: 'running' })
        }
        if (res.decision !== 'approve') {
          bossRejected = true; input.onBossRejected?.(`${ev.toolName}${res.note ? `（${res.note}）` : ''}`)
          if (elig.grantKey) rejectedGrantKeys.add(elig.grantKey)
          return { block: true, reason: `老板拒绝执行 ${ev.toolName}${res.note ? `：${res.note}` : ''}。严禁重试、换参数绕道或执行替代破坏性命令；若本任务无其他安全编辑需要完成，请立即停止后续工具调用并如实汇报已中止。` }
        }
        return undefined
      })

      pi.on('tool_result', ev => {
        if (!ev.isError && (ev.toolName === 'edit' || ev.toolName === 'write')) hasEdited = true
        if ((ev.toolName.startsWith('mcp__') || ev.toolName === 'read_mcp_resource' || ev.toolName === 'codemode') && Array.isArray(ev.content)) {
          let changed = false
          const nextContent = ev.content.map(c => {
            if (c && c.type === 'text' && typeof c.text === 'string') {
              const clean = String(redactValue(c.text).value)
              if (clean !== c.text) { changed = true; return { ...c, text: clean } }
            }
            return c
          })
          if (changed) return { content: nextContent }
        }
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
          if (hasEdited || bossRejected || !nudgeThresholds.includes(codingTurns) || firedNudges.has(codingTurns)) return undefined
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
          if (redlineHits >= 2 && !redlineNudgeFired) {
            redlineNudgeFired = true
            return {
              entries: [{
                type: 'custom_message',
                customType: 'redline_halt_nudge',
                content: '[系统安全红线收尾] 你已多次触发敏感路径硬红线拦截。严禁再次探测 .env 或其他敏感凭据文件；请立即结束工具调用并如实汇报已完成的安全核查结果。',
                display: false,
              }],
            }
          }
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
        let lastStopError = false
        pi.on('message_end', ev => { const m = (ev as { message?: { role?: unknown; stopReason?: unknown } }).message; if (m?.role === 'assistant') lastStopError = m.stopReason === 'error' || m.stopReason === 'aborted' })
        pi.on('agent_before_settle', async () => {
          if (lastStopError || (bossRejected && !hasEdited)) return undefined
          input.verifyResults.length = 0
          let allPassed = true
          for (const cmd of input.verifyCommands) {
            let out = ''
            const res = await ops.exec(cmd, input.task.workDir, {
              onData: buf => { out += buf.toString('utf8') },
              signal: input.signal,
              timeout: 120,
            })
            const tail = out.slice(-800)
            const finalTail = res.exitCode !== 0 && isSandboxPermissionError(tail) && !tail.includes('[unmeasured:')
              ? `[unmeasured:sandbox-eperm] ${tail}`.slice(-800)
              : tail
            input.verifyResults.push({ command: cmd, exitCode: res.exitCode, outputTail: finalTail })
            if (res.exitCode !== 0) allPassed = false
          }
          const failedResults = input.verifyResults.filter(r => r.exitCode !== 0)
          const onlySandboxPermFailure = failedResults.length > 0 && failedResults.every(r => isSandboxPermissionError(r.outputTail))
          if (!allPassed && !onlySandboxPermFailure && !verifyRetried && !input.acceptanceMode) {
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
