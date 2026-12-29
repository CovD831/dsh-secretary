/** Claude Code 双向 stream-json 控制协议编解码与 can_use_tool 运行时安全裁决器。 */
import { isAbsolute, relative } from 'node:path'
import type { PreToolGuardPolicy } from '../../modules/flywheel.ts'
import type { ApprovalMode, Settings } from '../../policy.ts'
import { deriveGrantEligibility } from '../approval-grants.ts'
import { evaluateWorkerToolPolicy, type AssetPolicyStore } from '../asset-policy.ts'
import { classifyCapabilityCommand, EXTERNAL_CAPABILITY_SPEND_PATTERNS } from '../capabilities.ts'
import { classifyMcpToolRisk } from '../mcp-registry.ts'
import { canonicalPath } from '../process-control.ts'
import type { RulingManager } from '../rulings.ts'
import { classifyToolRisk, isHardRedline } from '../sandbox.ts'
import type { ToolRiskOracle } from '../worker-guard.ts'
import { asStr, checkPreToolPathPolicy, isRec } from './codex-rpc.ts'
import type { DirectTurnCallbacks, ThreadRecord } from './types.ts'

export type ClaudeControlFrame =
  | { readonly kind: 'control_request'; readonly requestId: string; readonly subtype: string; readonly toolName?: string; readonly input?: Record<string, unknown>; readonly toolUseId?: string }
  | { readonly kind: 'control_response'; readonly requestId: string; readonly subtype?: string }

export type ClaudeCanUseToolDecision =
  | { readonly behavior: 'allow'; readonly updatedInput: Record<string, unknown> }
  | { readonly behavior: 'deny'; readonly message: string }

export interface ClaudeControlContext {
  readonly thread: ThreadRecord
  readonly settings: Settings
  readonly policy: PreToolGuardPolicy
  readonly rulings?: RulingManager
  readonly assetPolicy?: AssetPolicyStore
  readonly headless?: boolean
  readonly readOnly?: boolean
  readonly readOnlyMcpAllowlist?: ReadonlySet<string>
  readonly riskOracle?: ToolRiskOracle
  readonly callbacks?: DirectTurnCallbacks
  readonly signal: AbortSignal
}

const READONLY_TOOLS = new Set(['Read', 'View', 'LS', 'ListDir', 'Glob', 'Grep', 'Search', 'TodoRead', 'NotebookRead', 'TaskOutput', 'ToolSearch', 'WebSearch', 'WebFetch'])
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'CreateFile'])
const BASH_TOOLS = new Set(['Bash'])
const VERIFY_CMD_RE = /\b(?:test|vitest|jest|pytest|tsc|typecheck|check|build|lint|pnpm|npm|cargo|go)\b/i
const SWALLOW_RE = /\|\|\s*true\b|;\s*true\b|2>\s*\/dev\/null\s*$/i
const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.|0\.0\.0\.0|localhost|\[::1\])/i

export function resolveClaudePermissionArgs(opts: { readonly readOnly: boolean; readonly hasRulings: boolean; readonly extraArgs?: readonly string[] }): string[] {
  const hasPerm = Boolean(opts.extraArgs?.some(a => a === '--permission-mode' || a.startsWith('--permission-mode=')))
  const hasPrompt = Boolean(opts.extraArgs?.some(a => a === '--permission-prompt-tool' || a.startsWith('--permission-prompt-tool=')))
  const args: string[] = []
  if (!hasPerm) args.push('--permission-mode', opts.readOnly ? 'plan' : (opts.hasRulings ? 'default' : 'acceptEdits'))
  if (opts.hasRulings && !hasPrompt) args.push('--permission-prompt-tool', 'stdio')
  return args
}

export function parseClaudeControlFrame(rawLine: string): ClaudeControlFrame | undefined {
  const trimmed = rawLine.trim()
  if (!trimmed.startsWith('{')) return undefined
  let msg: unknown
  try { msg = JSON.parse(trimmed) } catch { return undefined }
  if (!isRec(msg)) return undefined
  if (msg.type === 'control_request') {
    const requestId = asStr(msg.request_id) ?? asStr(msg.requestId)
    const req = isRec(msg.request) ? msg.request : undefined
    const subtype = req ? (asStr(req.subtype) ?? '') : ''
    if (!requestId || !subtype) return undefined
    return { kind: 'control_request', requestId, subtype, toolName: req ? (asStr(req.tool_name) ?? asStr(req.toolName)) : undefined, input: req && isRec(req.input) ? req.input : undefined, toolUseId: req ? (asStr(req.tool_use_id) ?? asStr(req.toolUseId)) : undefined }
  }
  if (msg.type === 'control_response') {
    const resp = isRec(msg.response) ? msg.response : undefined
    const requestId = (resp && (asStr(resp.request_id) ?? asStr(resp.requestId))) ?? asStr(msg.request_id) ?? asStr(msg.requestId)
    return requestId ? { kind: 'control_response', requestId, subtype: resp ? asStr(resp.subtype) : undefined } : undefined
  }
  return undefined
}

export const formatClaudeInterruptRequest = (requestId: string) => ({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } })
export const formatClaudeControlResponse = (requestId: string, decision: ClaudeCanUseToolDecision) => ({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: decision } })

export async function raceClaudeInterruptGrace(
  proc: { writeStdin: (s: string) => void },
  reqId: string,
  graceMs: number,
  setPending: (handlers: { reqId: string; onAck: () => void; onFinished: () => void } | undefined) => void,
  stillSameTurn: () => boolean,
): Promise<'finished' | 'acked' | 'timeout'> {
  let acked = false, finished = false, wake!: () => void
  const waited = new Promise<void>(r => { wake = r })
  setPending({ reqId, onAck: () => { acked = true; wake() }, onFinished: () => { finished = true; wake() } })
  try { proc.writeStdin(`${JSON.stringify(formatClaudeInterruptRequest(reqId))}\n`) } catch { /* ignore */ }
  const t1 = setTimeout(wake, graceMs); t1.unref?.()
  await waited; clearTimeout(t1)
  if (!finished && acked && stillSameTurn()) {
    let t2: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      new Promise<void>(r => setPending({ reqId, onAck: () => {}, onFinished: () => { finished = true; r() } })),
      new Promise<void>(r => { t2 = setTimeout(r, 80); t2.unref?.() }),
    ]).finally(() => { if (t2) clearTimeout(t2) })
  }
  setPending(undefined)
  return finished || !stillSameTurn() ? 'finished' : acked ? 'acked' : 'timeout'
}

const mapClaudeTool = (name: string): string => (BASH_TOOLS.has(name) ? 'bash' : EDIT_TOOLS.has(name) ? 'edit' : READONLY_TOOLS.has(name) ? 'read' : name)

function collectToolPaths(input: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const k of ['file_path', 'filePath', 'path', 'notebook_path', 'target', 'cwd', 'directory']) {
    const v = asStr(input[k]); if (v) out.push(v)
  }
  return out
}

export async function evaluateClaudeCanUseTool(
  req: { readonly requestId: string; readonly toolName: string; readonly input: Record<string, unknown>; readonly toolUseId?: string },
  ctx: ClaudeControlContext,
): Promise<ClaudeCanUseToolDecision> {
  const rawName = req.toolName, input = req.input, workDir = ctx.thread.workDir
  const mapped = mapClaudeTool(rawName), paths = collectToolPaths(input), cwd = asStr(input.cwd), cmd = asStr(input.command) ?? asStr(input.cmd)
  const deny = (message: string): ClaudeCanUseToolDecision => ({ behavior: 'deny', message })
  const allow = (): ClaudeCanUseToolDecision => ({ behavior: 'allow', updatedInput: input })

  for (const p of paths) {
    if (ctx.policy.rejectTraversal && /(?:^|[\\/])\.\.(?:$|[\\/])/.test(p)) return deny(`禁止目录越界访问: ${p}`)
    if (isHardRedline(mapped === 'edit' ? 'edit' : 'read', { path: p }, workDir)) return deny(`命中硬红线保护路径: ${p}`)
    if (!READONLY_TOOLS.has(rawName) && checkPreToolPathPolicy(p, workDir, ctx.policy)) return deny(`违反预设路径护栏: ${p}`)
  }
  if (cwd && ctx.policy.rejectTraversal) {
    const rel = relative(canonicalPath(workDir), canonicalPath(cwd)).replace(/\\/g, '/')
    if (rel.startsWith('..') || isAbsolute(rel)) return deny(`禁止越界工作目录: ${cwd}`)
  }
  if (cmd) {
    if (isHardRedline('bash', { command: cmd, ...(cwd ? { cwd } : {}) }, workDir)) return deny('命中危险 Shell 命令硬红线')
    if (ctx.policy.forbidPatterns.some(pat => { if (cmd.includes(pat)) return true; try { return new RegExp(pat).test(cmd) } catch { return false } })) return deny('命令命中预设禁用规则')
    if (ctx.policy.commandContractEnforce && VERIFY_CMD_RE.test(cmd) && SWALLOW_RE.test(cmd)) return deny('禁止验证命令吞错掩盖失败')
  }
  if (rawName === 'WebFetch' && LOOPBACK_URL_RE.test(asStr(input.url) ?? '')) return deny('禁止 WebFetch 访问本地回环端口')

  if (ctx.readOnly) {
    if (rawName.startsWith('mcp__')) return ctx.readOnlyMcpAllowlist?.has(rawName) ? allow() : deny(`只读规划模式禁止 MCP 工具: ${rawName}`)
    return READONLY_TOOLS.has(rawName) ? allow() : deny(`只读规划模式禁止写/执行类工具: ${rawName}`)
  }

  const ws = ctx.settings.workspaces.find(w => w.id === ctx.thread.workspaceId), mode: ApprovalMode = ws?.approvalMode ?? ctx.settings.approvalMode ?? 'smart-auto'
  const isSpend = Boolean(cmd && (EXTERNAL_CAPABILITY_SPEND_PATTERNS.some(pat => { try { return new RegExp(pat, 'i').test(cmd) } catch { return false } }) || classifyCapabilityCommand(cmd)?.action === 'spend'))
  const normArgs: Record<string, unknown> = mapped === 'bash' ? { command: cmd ?? '', ...(cwd ? { cwd } : {}) } : (paths[0] ? { path: paths[0] } : input)
  const risk = mapped === 'read' ? { risk: 'safe' as const, rawScore: 0.08 } : classifyToolRisk(mapped, normArgs, workDir)
  const mcpRisk = classifyMcpToolRisk(rawName)
  const summary = cmd ? cmd.slice(0, 240) : (paths.join(', ') || rawName)

  if ((mcpRisk || ctx.headless) && ctx.rulings) {
    const verdict = evaluateWorkerToolPolicy({ toolName: rawName, rawScore: risk.rawScore, reason: risk.reason, hardRedline: risk.risk === 'hard-redline', isSpend, mcpRisk, assetPolicy: ctx.assetPolicy, headless: ctx.headless, taskId: ctx.thread.id, workspaceId: ctx.thread.workspaceId, inputSummary: summary, rulings: ctx.rulings })
    if (verdict.action === 'block') return deny(verdict.reason)
    if (verdict.action === 'allow' && mode !== 'always-ask' && !isSpend) return allow()
  }
  const scored = ctx.riskOracle ? await ctx.riskOracle.scoreToolCall({ taskId: ctx.thread.id, callId: req.toolUseId ?? req.requestId, toolName: rawName, args: normArgs, workDir, ruleScore: risk.rawScore }) : { score: risk.rawScore, source: 'rule' as const }
  const mustAsk = isSpend || Boolean(ctx.headless) || mode === 'always-ask' || (mode === 'smart-auto' && (risk.risk !== 'safe' || scored.decision === 'ask' || scored.decision === 'deny'))
  if (!mustAsk) return allow()
  if (!ctx.rulings) return deny(`缺少审批裁决器，已拦截未授权高危工具: ${rawName}`)
  if (ctx.headless && (isSpend || risk.rawScore >= 0.85)) {
    ctx.rulings.enqueueHeadlessHold({ toolName: rawName, question: `无头线程「${ctx.thread.title}」命中不可逆或高危操作 ${rawName}`, reason: risk.reason ?? '无头模式禁止不可逆写操作', inputSummary: summary, taskId: ctx.thread.id, ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}), rawScore: scored.score })
    return deny('无头模式禁止执行高危操作，已挂起生成待裁决卡')
  }
  const elig = deriveGrantEligibility({ toolName: rawName, args: normArgs, hardRedline: false, isSpend, ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}) })
  if (elig.grantKey && ctx.rulings.grants.findMatch({ grantKey: elig.grantKey, maxScope: elig.maxScope, taskId: ctx.thread.id, ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}) })) return allow()

  ctx.callbacks?.onWaitingApproval?.(true)
  try {
    const res = await ctx.rulings.requestApproval({ question: `线程「${ctx.thread.title}」请求执行 ${rawName}：${mcpRisk?.reason ?? risk.reason ?? '需人工确认'}`, taskId: ctx.thread.id, ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}), toolName: rawName, callId: req.toolUseId ?? req.requestId, rawScore: scored.score, reason: mcpRisk?.reason ?? risk.reason, inputSummary: summary, ...(elig.grantKey ? { grantKey: elig.grantKey } : {}), grantLabel: elig.label, maxGrantScope: elig.maxScope, signal: ctx.signal })
    return res.decision === 'approve' ? allow() : deny(`老板已拒绝执行 ${rawName}`)
  } finally {
    if (!ctx.signal.aborted) ctx.callbacks?.onWaitingApproval?.(false)
  }
}
