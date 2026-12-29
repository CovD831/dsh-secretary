/** ACP JSON-RPC 2.0 双向客户端、L2 MCP 投影、多模态 Prompt 构造与 RulingManager 事前审批桥接。 */
import { readFileSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import type { PreToolGuardPolicy } from '../../modules/flywheel.ts'
import type { ApprovalMode } from '../../policy.ts'
import { deriveGrantEligibility } from '../approval-grants.ts'
import { evaluateWorkerToolPolicy } from '../asset-policy.ts'
import { classifyCapabilityCommand, EXTERNAL_CAPABILITY_SPEND_PATTERNS } from '../capabilities.ts'
import { classifyMcpToolRisk, listEnabledMcpConfigs } from '../mcp-registry.ts'
import { canonicalPath } from '../process-control.ts'
import { classifyToolRisk, isHardRedline } from '../sandbox.ts'
import { formatTextAttachmentsExcerpt } from '../workspace-files.ts'
import { asStr, checkPreToolPathPolicy, isRec, type ApprovalEvalContext, type RpcHandlers, type RpcId } from './codex-rpc.ts'
import type { DirectTurnInput, ToolCallCategory } from './types.ts'

export interface AcpAgentCapabilities {
  readonly loadSession: boolean
  readonly mcpHttp: boolean
  readonly promptImage: boolean
}

interface PendingRpc { readonly resolve: (val: unknown) => void; readonly reject: (err: Error) => void; readonly timer?: ReturnType<typeof setTimeout> }

export class AcpRpcClient {
  private nextId = 1
  private readonly pending = new Map<RpcId, PendingRpc>()

  constructor(private readonly writeLine: (line: string) => void, private readonly handlers: RpcHandlers) {}

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => { this.pending.delete(id); reject(new Error(`acp rpc timeout: ${method}`)) }, timeoutMs) : undefined
      timer?.unref?.()
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.writeLine(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`)
    })
  }

  notify(method: string, params?: unknown): void {
    this.writeLine(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })}\n`)
  }

  respond(id: RpcId, result: unknown): void { this.writeLine(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`) }

  respondError(id: RpcId, code: number, message: string): void {
    this.writeLine(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
  }

  handleLine(rawLine: string): void {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('{')) return
    let msg: unknown
    try { msg = JSON.parse(trimmed) } catch { return }
    if (!isRec(msg)) return
    const hasId = typeof msg.id === 'string' || typeof msg.id === 'number'
    const method = asStr(msg.method)
    if (hasId && method) {
      const id = msg.id as RpcId
      void this.handlers.onServerRequest(id, method, msg.params)
        .then(res => this.respond(id, res))
        .catch(err => this.respondError(id, -32000, err instanceof Error ? err.message : String(err)))
      return
    }
    if (hasId) {
      const entry = this.pending.get(msg.id as RpcId)
      if (!entry) return
      this.pending.delete(msg.id as RpcId)
      if (entry.timer) clearTimeout(entry.timer)
      if (isRec(msg.error)) entry.reject(new Error(asStr(msg.error.message) ?? 'ACP RPC error'))
      else entry.resolve(msg.result)
      return
    }
    if (method) this.handlers.onNotification(method, msg.params)
  }

  rejectPending(reason: string): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
  }
}

export function parseAcpCapabilities(initResult: unknown): AcpAgentCapabilities {
  const caps = isRec(initResult) && isRec(initResult.agentCapabilities) ? initResult.agentCapabilities : {}
  const mcp = isRec(caps.mcpCapabilities) ? caps.mcpCapabilities : {}
  const prompt = isRec(caps.promptCapabilities) ? caps.promptCapabilities : {}
  return {
    loadSession: caps.loadSession === true,
    mcpHttp: mcp.http === true,
    promptImage: prompt.image === true,
  }
}

export function buildAcpMcpServers(
  stateDir: string,
  caps: AcpAgentCapabilities,
  opts?: { readonly readOnly?: boolean; readonly hostMcp?: Record<string, unknown> },
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  if (!opts?.readOnly) {
    for (const { name, config } of listEnabledMcpConfigs(stateDir)) {
      if (config.url && !config.command) {
        if (!caps.mcpHttp) continue
        out.push({
          type: 'http', name, url: config.url,
          headers: Object.entries(config.headers ?? {}).map(([k, v]) => ({ name: k, value: String(v) })),
        })
      } else if (config.command) {
        out.push({
          name, command: config.command, args: [...(config.args ?? [])],
          env: Object.entries(config.env ?? {}).map(([k, v]) => ({ name: k, value: String(v) })),
        })
      }
    }
  }
  if (opts?.hostMcp && caps.mcpHttp) out.push(opts.hostMcp)
  return out
}

export function buildAcpPromptBlocks(input: DirectTurnInput, supportsImage: boolean): Array<Record<string, unknown>> {
  const prefix = input.files?.length ? `相关文件上下文：\n${input.files.map(f => `- ${f}`).join('\n')}\n\n` : ''
  const excerpt = formatTextAttachmentsExcerpt(input.attachments ?? [])
  const imgAtts = (input.attachments ?? []).filter(a => a.mimeType.startsWith('image/'))
  const imgFallback = !supportsImage && imgAtts.length
    ? `附带图片路径：\n${imgAtts.map(a => `- ${a.path} (${a.name})`).join('\n')}\n\n`
    : ''
  const blocks: Array<Record<string, unknown>> = [{ type: 'text', text: `${prefix}${excerpt ? `${excerpt}\n\n` : ''}${imgFallback}${input.prompt}` }]
  if (supportsImage) {
    for (const att of imgAtts) {
      try { blocks.push({ type: 'image', data: readFileSync(att.path).toString('base64'), mimeType: att.mimeType }) } catch { /* ignore */ }
    }
  }
  return blocks
}

export function mapAcpKindCategory(kind?: string): ToolCallCategory | undefined {
  switch (kind) {
    case 'read': return 'read'
    case 'edit': case 'delete': case 'move': return 'edit'
    case 'execute': return 'bash'
    case 'search': return 'search'
    case 'fetch': return 'web'
    default: return undefined
  }
}

const READONLY_ACP_KINDS = new Set(['read', 'search', 'think'])
const VERIFY_CMD_RE = /\b(?:test|vitest|jest|pytest|mocha|ava|tap|tsc|typecheck|check|build|lint|eslint|biome|mypy|ruff|phpunit|rspec|cargo\s+test|go\s+test|npm\s+run\s+(?:test|check|build|lint)|pnpm\s+(?:test|check|build|lint))\b/i
const SWALLOW_RE = /(?:\|\|\s*(?:true|:|exit\s+0)(?=\s|$|[;&|])|;\s*(?:true|:|exit\s+0)(?=\s|$|[;&|])|\|\s*(?:tail|head|cat|true|:|exit\s+0)(?=\s|$|[;&|]))/i

function selectOption(options: readonly Record<string, unknown>[], preferredKinds: readonly string[]): Record<string, unknown> {
  for (const k of preferredKinds) {
    const hit = options.find(o => o.kind === k && asStr(o.optionId))
    if (hit) return { outcome: { outcome: 'selected', optionId: asStr(hit.optionId) } }
  }
  return { outcome: { outcome: 'cancelled' } }
}

function extractAcpToolPaths(tc: Record<string, unknown>, rawInput: Record<string, unknown>): string[] {
  const out = new Set<string>()
  if (Array.isArray(tc.locations)) {
    for (const loc of tc.locations) {
      const p = isRec(loc) ? asStr(loc.path) : undefined
      if (p) out.add(p)
    }
  }
  for (const k of ['path', 'file_path', 'filePath', 'target']) {
    const v = asStr(rawInput[k])
    if (v) out.add(v)
  }
  return [...out]
}

function matchesForbidPolicy(cmd: string, policy: PreToolGuardPolicy): boolean {
  if (policy.forbidPatterns.some(pat => {
    if (cmd.includes(pat)) return true
    try { return new RegExp(pat).test(cmd) } catch { return false }
  })) return true
  return Boolean(policy.commandContractEnforce && VERIFY_CMD_RE.test(cmd) && SWALLOW_RE.test(cmd))
}

export async function evaluateAcpPermission(params: unknown, ctx: ApprovalEvalContext): Promise<Record<string, unknown>> {
  if (!isRec(params)) return { outcome: { outcome: 'cancelled' } }
  const options = Array.isArray(params.options) ? params.options.filter(isRec) : []
  const tc = isRec(params.toolCall) ? params.toolCall : {}
  const rawInput = isRec(tc.rawInput) ? tc.rawInput : {}
  const kind = asStr(tc.kind) ?? 'other'
  const title = asStr(tc.title)
  const callId = asStr(tc.toolCallId) ?? `acp-perm-${Date.now()}`
  const workDir = ctx.thread.workDir
  const paths = extractAcpToolPaths(tc, rawInput)
  const rawCmd = asStr(rawInput.command) ?? asStr(rawInput.cmd) ?? asStr(rawInput.script) ?? ''
  const cmd = rawCmd.replace(/\\\r?\n/g, ' ').trim()
  const cwd = asStr(rawInput.cwd)
  const mappedTool = kind === 'execute' ? 'bash'
    : (kind === 'edit' || kind === 'delete' || kind === 'move') ? 'edit'
      : READONLY_ACP_KINDS.has(kind) ? 'read'
        : kind === 'fetch' ? 'web_fetch'
          : (title || kind || 'tool')

  const isReadonlyKind = READONLY_ACP_KINDS.has(kind)
  for (const p of paths) {
    const hasTraversal = /(?:^|[\\/])\.\.(?:$|[\\/])/.test(p)
    if (isHardRedline(mappedTool === 'edit' ? 'edit' : 'read', { path: p }, workDir) || hasTraversal) {
      return selectOption(options, ['reject_once', 'reject_always'])
    }
    if (!isReadonlyKind && checkPreToolPathPolicy(p, workDir, ctx.policy)) {
      return selectOption(options, ['reject_once', 'reject_always'])
    }
  }
  if (cwd && ctx.policy.rejectTraversal) {
    const rel = relative(canonicalPath(workDir), canonicalPath(cwd)).replace(/\\/g, '/')
    if (rel.startsWith('..') || isAbsolute(rel)) return selectOption(options, ['reject_once', 'reject_always'])
  }
  if (cmd) {
    if (isHardRedline('bash', { command: cmd, ...(cwd ? { cwd } : {}) }, workDir) || matchesForbidPolicy(cmd, ctx.policy)) {
      return selectOption(options, ['reject_once', 'reject_always'])
    }
  }
  if (ctx.readOnly) {
    const allowedMcp = ctx.readOnlyMcpAllowlist && ((title && ctx.readOnlyMcpAllowlist.has(title)) || ctx.readOnlyMcpAllowlist.has(mappedTool))
    return (READONLY_ACP_KINDS.has(kind) || allowedMcp)
      ? selectOption(options, ['allow_once', 'allow_always'])
      : selectOption(options, ['reject_once', 'reject_always'])
  }
  if (READONLY_ACP_KINDS.has(kind)) return selectOption(options, ['allow_once', 'allow_always'])

  let risk: { risk: 'safe' | 'ask' | 'hard-redline'; rawScore: number; reason?: string } = { risk: 'ask', rawScore: 0.72, reason: title }
  let isSpend = false
  let toolArgs: Record<string, unknown> = rawInput
  if (mappedTool === 'bash') {
    toolArgs = { command: cmd, ...(cwd ? { cwd } : {}) }
    isSpend = EXTERNAL_CAPABILITY_SPEND_PATTERNS.some(pat => { try { return new RegExp(pat, 'i').test(cmd) } catch { return false } })
      || classifyCapabilityCommand(cmd)?.action === 'spend'
    risk = cmd ? classifyToolRisk('bash', toolArgs, workDir) : { risk: 'ask', rawScore: 0.85, reason: title || 'execute 缺少可校验命令' }
  } else if (mappedTool === 'edit') {
    toolArgs = paths.length ? { path: paths[0] } : {}
    risk = paths.length ? { risk: 'safe', rawScore: 0.12 } : { risk: 'ask', rawScore: 0.85, reason: title || 'edit 缺少可校验路径' }
    for (const p of paths) {
      const r = classifyToolRisk('edit', { path: p }, workDir)
      if (r.rawScore > risk.rawScore) risk = r
    }
  } else {
    risk = classifyToolRisk(mappedTool, rawInput, workDir)
  }

  const ws = ctx.settings.workspaces.find(w => w.id === ctx.thread.workspaceId)
  const mode: ApprovalMode = ws?.approvalMode ?? ctx.settings.approvalMode ?? 'smart-auto'
  const mcpRisk = classifyMcpToolRisk(mappedTool)
  const mcpPolicy = mcpRisk || ctx.headless ? evaluateWorkerToolPolicy({
    toolName: mappedTool, rawScore: risk.rawScore, reason: risk.reason, hardRedline: risk.risk === 'hard-redline',
    isSpend, mcpRisk, assetPolicy: ctx.assetPolicy, headless: ctx.headless,
    taskId: ctx.thread.id, workspaceId: ctx.thread.workspaceId,
    inputSummary: cmd ? cmd.slice(0, 240) : (paths.join(', ') || title || mappedTool), rulings: ctx.rulings,
  }) : { action: 'defer' as const }
  if (mcpPolicy.action === 'block') return selectOption(options, ['reject_once', 'reject_always'])
  if (mcpPolicy.action === 'allow' && mode !== 'always-ask') return selectOption(options, ['allow_once', 'allow_always'])
  const scored = ctx.riskOracle
    ? await ctx.riskOracle.scoreToolCall({ taskId: ctx.thread.id, callId, toolName: mappedTool, args: toolArgs, workDir, ruleScore: risk.rawScore })
    : { score: risk.rawScore, source: 'rule' as const }
  const mustAsk = isSpend || mcpPolicy.action === 'ask' || mode === 'always-ask'
    || (mode === 'smart-auto' && (risk.risk !== 'safe' || scored.decision === 'ask' || scored.decision === 'deny'))
  if (!mustAsk) return selectOption(options, ['allow_once', 'allow_always'])

  const elig = deriveGrantEligibility({
    toolName: mappedTool, args: toolArgs, hardRedline: false, isSpend,
    ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}),
  })
  const bypassGrants = mcpPolicy.action === 'ask' && mcpPolicy.bypassGrants
  const maxGrantScope = mcpPolicy.action === 'ask' && mcpPolicy.maxScope === 'once' ? 'once' : elig.maxScope
  if (!bypassGrants && elig.grantKey && ctx.rulings.grants.findMatch({
    grantKey: elig.grantKey, maxScope: maxGrantScope, taskId: ctx.thread.id,
    ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}),
  })) return selectOption(options, ['allow_once', 'allow_always'])

  ctx.callbacks?.onWaitingApproval?.(true)
  try {
    const res = await ctx.rulings.requestApproval({
      question: `线程「${ctx.thread.title}」请求执行 ${title ?? mappedTool}：${(mcpPolicy.action === 'ask' ? mcpPolicy.reason : risk.reason) ?? '需人工确认'}`,
      taskId: ctx.thread.id, ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}),
      toolName: mappedTool, callId, rawScore: scored.score, reason: mcpPolicy.action === 'ask' ? mcpPolicy.reason : risk.reason,
      inputSummary: cmd ? cmd.slice(0, 240) : (paths.join(', ') || title || mappedTool),
      ...(elig.grantKey && !bypassGrants ? { grantKey: elig.grantKey } : {}),
      grantLabel: elig.label, maxGrantScope, signal: ctx.signal,
    })
    if (res.cancelled || ctx.signal.aborted) return { outcome: { outcome: 'cancelled' } }
    if (res.decision !== 'approve') return selectOption(options, ['reject_once', 'reject_always'])
    const scope = ctx.rulings.list().find(r => r.callId === callId && r.taskId === ctx.thread.id)?.appliedGrantScope
    return scope === 'thread' || scope === 'persistent'
      ? selectOption(options, ['allow_always', 'allow_once'])
      : selectOption(options, ['allow_once', 'allow_always'])
  } finally {
    if (!ctx.signal.aborted) ctx.callbacks?.onWaitingApproval?.(false)
  }
}
