/** Codex app-server JSON-RPC 2.0 通信客户端、消息映射与事前门禁评估器。 */
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { PreToolGuardPolicy } from '../../modules/flywheel.ts'
import type { ApprovalMode, Settings } from '../../policy.ts'
import { deriveGrantEligibility } from '../approval-grants.ts'
import { classifyCapabilityCommand, EXTERNAL_CAPABILITY_SPEND_PATTERNS } from '../capabilities.ts'
import { canonicalPath } from '../process-control.ts'
import type { AssetPolicyStore } from '../asset-policy.ts'
import type { RulingManager } from '../rulings.ts'
import { classifyToolRisk, isHardRedline } from '../sandbox.ts'
import { computeBillableTaskTokens, type TaskTokenUsage, type ToolRiskOracle } from '../worker-guard.ts'
import { formatTextAttachmentsExcerpt } from '../workspace-files.ts'
import type { DirectTurnCallbacks, DirectTurnInput, ThreadRecord } from './types.ts'

export const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
export const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
export const asNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export type RpcId = string | number
export interface RpcHandlers {
  readonly onNotification: (method: string, params: unknown) => void
  readonly onServerRequest: (id: RpcId, method: string, params: unknown) => Promise<unknown>
}

interface PendingRpc { readonly resolve: (val: unknown) => void; readonly reject: (err: Error) => void; readonly timer?: ReturnType<typeof setTimeout> }

export class CodexRpcClient {
  private nextId = 1
  private readonly pending = new Map<RpcId, PendingRpc>()

  constructor(private readonly writeLine: (line: string) => void, private readonly handlers: RpcHandlers) {}

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => { this.pending.delete(id); reject(new Error(`codex rpc timeout: ${method}`)) }, timeoutMs) : undefined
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
      if (isRec(msg.error)) entry.reject(new Error(asStr(msg.error.message) ?? 'codex rpc error'))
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

export function buildCodexUserInput(input: DirectTurnInput): Array<Record<string, unknown>> {
  const prefix = input.files?.length ? `相关文件上下文：\n${input.files.map(f => `- ${f}`).join('\n')}\n\n` : ''
  const excerpt = formatTextAttachmentsExcerpt(input.attachments ?? [])
  const items: Array<Record<string, unknown>> = [{ type: 'text', text: `${prefix}${excerpt ? `${excerpt}\n\n` : ''}${input.prompt}`, text_elements: [] }]
  for (const att of input.attachments ?? []) {
    if (att.path && (!att.mimeType || att.mimeType.startsWith('image/'))) items.push({ type: 'localImage', path: att.path })
  }
  return items
}

export interface CumulativeCodexUsage {
  inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number; totalTokens: number
}
export const EMPTY_CODEX_USAGE: CumulativeCodexUsage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, totalTokens: 0 }

export function extractCodexUsageDelta(raw: unknown, prev: CumulativeCodexUsage): { readonly delta?: TaskTokenUsage; readonly next: CumulativeCodexUsage } {
  if (!isRec(raw) || !isRec(raw.total)) return { next: prev }
  const t = raw.total
  const inputTokens = asNum(t.inputTokens) ?? 0, cachedInputTokens = asNum(t.cachedInputTokens) ?? 0
  const cacheWriteInputTokens = asNum(t.cacheWriteInputTokens) ?? 0, outputTokens = asNum(t.outputTokens) ?? 0
  const totalTokens = asNum(t.totalTokens) ?? (inputTokens + outputTokens)
  const base = totalTokens < prev.totalTokens ? EMPTY_CODEX_USAGE : prev
  const rawInputDelta = Math.max(0, inputTokens - base.inputTokens)
  const cacheRead = Math.max(0, cachedInputTokens - base.cachedInputTokens)
  const cacheWrite = Math.max(0, cacheWriteInputTokens - base.cacheWriteInputTokens)
  const output = Math.max(0, outputTokens - base.outputTokens)
  const input = Math.max(0, rawInputDelta - cacheRead)
  const total = Math.max(0, totalTokens - base.totalTokens)
  const next: CumulativeCodexUsage = { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, totalTokens }
  if (total === 0 && input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return { next }
  const effTotal = total > 0 ? total : input + output + cacheRead + cacheWrite
  return { next, delta: { input, output, cacheRead, cacheWrite, total: effTotal, billable: computeBillableTaskTokens({ input, output, cacheWrite, total: effTotal }) } }
}

const VERIFY_CMD_RE = /\b(?:test|vitest|jest|pytest|mocha|ava|tap|tsc|typecheck|check|build|lint|eslint|biome|mypy|ruff|phpunit|rspec|cargo\s+test|go\s+test|npm\s+run\s+(?:test|check|build|lint)|pnpm\s+(?:test|check|build|lint))\b/i
const SWALLOW_RE = /(?:\|\|\s*(?:true|:|exit\s+0)(?=\s|$|[;&|])|;\s*(?:true|:|exit\s+0)(?=\s|$|[;&|])|\|\s*(?:tail|head|cat|true|:|exit\s+0)(?=\s|$|[;&|]))/i

function globToRegex(glob: string): RegExp {
  const body = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\0DS\0').replace(/\*\*/g, '\0DD\0')
    .replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0DS\0/g, '(?:.*/)?').replace(/\0DD\0/g, '.*')
  return new RegExp(`^${body}$`, 'i')
}

export function checkPreToolPathPolicy(rawPath: string, workDir: string, policy: PreToolGuardPolicy): string | undefined {
  const expanded = rawPath === '~' ? homedir() : rawPath.startsWith('~/') ? join(homedir(), rawPath.slice(2)) : rawPath
  const targetAbs = isAbsolute(expanded) ? expanded : resolve(workDir || '.', expanded)
  const canonTarget = canonicalPath(targetAbs).replace(/\\/g, '/')
  const rel = workDir ? relative(canonicalPath(workDir), canonTarget).replace(/\\/g, '/') : rawPath.replace(/\\/g, '/')
  if (policy.rejectTraversal && (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(rawPath) || (Boolean(workDir) && (rel.startsWith('..') || isAbsolute(rel))))) {
    return `路径越界阻断 (${rawPath})`
  }
  const normRel = rel.replace(/^\.\//, '')
  for (const g of policy.forbiddenGlobs) {
    if (globToRegex(g).test(normRel)) return `禁止修改路径 (${g}): ${normRel}`
  }
  const ci = process.platform === 'darwin' || process.platform === 'win32'
  const cmpNorm = ci ? normRel.toLowerCase() : normRel
  for (const rawSet of policy.allowedPrefixSets) {
    const prefixes = rawSet.map(p => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean)
    if (prefixes.length > 0 && !prefixes.some(pre => (/[*?]/.test(pre) ? globToRegex(pre).test(normRel) : cmpNorm === (ci ? pre.toLowerCase() : pre) || cmpNorm.startsWith(`${ci ? pre.toLowerCase() : pre}/`)))) {
      return `路径 "${normRel}" 不在允许前缀集内`
    }
  }
  return undefined
}

export interface ApprovalEvalContext {
  readonly thread: ThreadRecord
  readonly settings: Settings
  readonly policy: PreToolGuardPolicy
  readonly rulings: RulingManager
  readonly assetPolicy?: AssetPolicyStore
  readonly headless?: boolean
  readonly readOnly?: boolean
  readonly readOnlyMcpAllowlist?: ReadonlySet<string>
  readonly riskOracle?: ToolRiskOracle
  readonly callbacks?: DirectTurnCallbacks
  readonly signal: AbortSignal
}

export async function evaluateCodexApproval(
  kind: 'command' | 'file',
  input: { readonly callId: string; readonly command?: string; readonly cwd?: string; readonly paths?: readonly string[]; readonly reason?: string; readonly hasGrantRoot?: boolean },
  ctx: ApprovalEvalContext,
): Promise<'accept' | 'acceptForSession' | 'decline'> {
  const workDir = ctx.thread.workDir
  const ws = ctx.settings.workspaces.find(w => w.id === ctx.thread.workspaceId)
  const mode: ApprovalMode = ws?.approvalMode ?? ctx.settings.approvalMode ?? 'smart-auto'
  let toolName = 'bash', toolArgs: Record<string, unknown> = {}, isSpend = false
  let risk: { risk: 'safe' | 'ask' | 'hard-redline'; rawScore: number; reason?: string } = { risk: 'safe', rawScore: 0.1 }

  if (kind === 'command') {
    const cmd = (input.command ?? '').replace(/\\\r?\n/g, ' ').trim()
    toolArgs = { command: cmd, ...(input.cwd ? { cwd: input.cwd } : {}) }
    if (isHardRedline('bash', toolArgs, workDir)) return 'decline'
    if ((input.paths ?? []).some(p => isHardRedline('read', { path: p }, workDir))) return 'decline'
    if (input.cwd && ctx.policy.rejectTraversal) {
      const rel = relative(canonicalPath(workDir), canonicalPath(input.cwd)).replace(/\\/g, '/')
      if (rel.startsWith('..') || isAbsolute(rel)) return 'decline'
    }
    if (ctx.policy.forbidPatterns.some(pat => {
      if (cmd.includes(pat)) return true
      try { return new RegExp(pat).test(cmd) } catch { return false }
    })) return 'decline'
    if (ctx.policy.commandContractEnforce && VERIFY_CMD_RE.test(cmd) && SWALLOW_RE.test(cmd)) return 'decline'
    const spendMatch = EXTERNAL_CAPABILITY_SPEND_PATTERNS.some(pat => { try { return new RegExp(pat, 'i').test(cmd) } catch { return false } })
    isSpend = spendMatch || classifyCapabilityCommand(cmd)?.action === 'spend'
    risk = cmd ? classifyToolRisk('bash', toolArgs, workDir) : { risk: 'ask', rawScore: 0.85, reason: input.reason || 'commandExecution 缺少可校验命令' }
  } else {
    toolName = 'apply_patch'
    const paths = input.paths ?? []
    toolArgs = paths.length > 0 ? { path: paths[0] } : {}
    for (const p of paths) {
      if (isHardRedline('edit', { path: p }, workDir) || checkPreToolPathPolicy(p, workDir, ctx.policy)) return 'decline'
      const r = classifyToolRisk('edit', { path: p }, workDir)
      if (r.rawScore > risk.rawScore) risk = r
    }
    if (paths.length === 0) risk = { risk: 'ask', rawScore: 0.85, reason: input.reason || 'fileChange 缺少可校验路径参数' }
  }

  const scored = ctx.riskOracle
    ? await ctx.riskOracle.scoreToolCall({ taskId: ctx.thread.id, callId: input.callId, toolName, args: toolArgs, workDir, ruleScore: risk.rawScore })
    : { score: risk.rawScore, source: 'rule' as const }
  const mustAsk = isSpend || Boolean(input.hasGrantRoot) || ctx.headless || mode === 'always-ask'
    || (mode === 'smart-auto' && (risk.risk !== 'safe' || scored.decision === 'ask' || scored.decision === 'deny'))
  if (!mustAsk) return 'accept'
  if (ctx.headless && (isSpend || risk.rawScore >= 0.85)) {
    ctx.rulings.enqueueHeadlessHold({
      toolName, question: `无头线程「${ctx.thread.title}」命中不可逆或高危操作 ${toolName}`,
      reason: input.reason ?? risk.reason ?? '无头模式禁止执行不可逆写操作',
      inputSummary: kind === 'command' ? (input.command ?? '').slice(0, 240) : (input.paths?.join(', ') || 'fileChange'),
      taskId: ctx.thread.id, ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}), rawScore: scored.score,
    })
    return 'decline'
  }

  const elig = deriveGrantEligibility({
    toolName, args: toolArgs, hardRedline: false, isSpend,
    ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}),
  })
  if (!input.hasGrantRoot && elig.grantKey && ctx.rulings.grants.findMatch({
    grantKey: elig.grantKey, maxScope: elig.maxScope, taskId: ctx.thread.id,
    ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}),
  })) return 'accept'

  ctx.callbacks?.onWaitingApproval?.(true)
  try {
    const res = await ctx.rulings.requestApproval({
      question: `线程「${ctx.thread.title}」请求执行 ${toolName}：${input.reason ?? risk.reason ?? '需人工确认'}`,
      taskId: ctx.thread.id, ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}),
      toolName, callId: input.callId, rawScore: scored.score, reason: input.reason ?? risk.reason,
      inputSummary: kind === 'command' ? (input.command ?? '').slice(0, 240) : (input.paths?.join(', ') || input.reason || 'fileChange'),
      ...(elig.grantKey && !input.hasGrantRoot ? { grantKey: elig.grantKey } : {}),
      grantLabel: elig.label, maxGrantScope: input.hasGrantRoot ? 'once' : elig.maxScope, signal: ctx.signal,
    })
    if (res.decision !== 'approve') return 'decline'
    const updated = ctx.rulings.list().find(r => r.callId === input.callId && r.taskId === ctx.thread.id)
    return updated?.appliedGrantScope === 'thread' ? 'acceptForSession' : 'accept'
  } finally {
    if (!ctx.signal.aborted) ctx.callbacks?.onWaitingApproval?.(false)
  }
}

export async function handleCodexServerRequest(
  method: string,
  params: unknown,
  ctx: ApprovalEvalContext,
  itemFilePaths: ReadonlyMap<string, readonly string[]>,
): Promise<unknown> {
  const p = isRec(params) ? params : {}
  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    const cmd = asStr(p.command) ?? (Array.isArray(p.command) ? p.command.filter(c => typeof c === 'string').join(' ') : '')
    const actionPaths = Array.isArray(p.commandActions)
      ? p.commandActions.map(a => (isRec(a) ? asStr(a.path) : undefined)).filter((x): x is string => Boolean(x))
      : []
    const decision = await evaluateCodexApproval('command', {
      callId: asStr(p.approvalId) ?? asStr(p.itemId) ?? asStr(p.callId) ?? `cmd-${Date.now()}`,
      command: cmd, cwd: asStr(p.cwd), paths: actionPaths, reason: asStr(p.reason),
    }, ctx)
    if (method === 'execCommandApproval') {
      return { decision: decision === 'accept' ? 'approved' : decision === 'acceptForSession' ? 'approved_for_session' : { denied: { rejection: 'blocked' } } }
    }
    return { decision }
  }
  if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
    const itemId = asStr(p.itemId) ?? asStr(p.callId) ?? ''
    const tracked = itemId ? (itemFilePaths.get(itemId) ?? []) : []
    const direct = Array.isArray(p.changes) ? p.changes.map(c => (isRec(c) ? asStr(c.path) : undefined)).filter((x): x is string => Boolean(x)) : []
    const patchKeys = isRec(p.fileChanges) ? Object.keys(p.fileChanges) : []
    const grantRoot = asStr(p.grantRoot)
    const paths = [...new Set([...tracked, ...direct, ...patchKeys, ...(grantRoot ? [grantRoot] : [])])]
    const decision = await evaluateCodexApproval('file', {
      callId: itemId || `fc-${Date.now()}`, paths, reason: asStr(p.reason), hasGrantRoot: Boolean(grantRoot),
    }, ctx)
    if (method === 'applyPatchApproval') {
      return { decision: decision === 'accept' ? 'approved' : decision === 'acceptForSession' ? 'approved_for_session' : { denied: { rejection: 'blocked' } } }
    }
    return { decision }
  }
  if (method === 'item/permissions/requestApproval') {
    ctx.callbacks?.onWaitingApproval?.(true)
    try {
      const res = await ctx.rulings.requestApproval({
        question: `线程「${ctx.thread.title}」请求额外权限：${asStr(p.reason) ?? 'permissions'}`,
        taskId: ctx.thread.id, ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}),
        toolName: 'permissions', callId: asStr(p.itemId), reason: asStr(p.reason), signal: ctx.signal,
      })
      return { permissions: res.decision === 'approve' ? (isRec(p.permissions) ? p.permissions : {}) : {}, scope: 'turn' }
    } finally { if (!ctx.signal.aborted) ctx.callbacks?.onWaitingApproval?.(false) }
  }
  if (method === 'item/tool/requestUserInput') {
    const qs = Array.isArray(p.questions) ? p.questions.filter(isRec) : []
    if (qs.length === 0) return { answers: {} }
    const answers: Record<string, { answers: string[] }> = {}
    ctx.callbacks?.onWaitingApproval?.(true)
    try {
      for (let i = 0; i < qs.length; i++) {
        const q = qs[i]!, qid = asStr(q.id) ?? `q-${i + 1}`, qText = asStr(q.question) ?? asStr(q.header) ?? '请确认进一步输入'
        const rawOpts = Array.isArray(q.options) ? q.options.filter(isRec).slice(0, 3) : []
        const options = rawOpts.length ? rawOpts.map((o, j) => ({ id: asStr(o.label) ?? `opt-${j + 1}`, label: asStr(o.label) ?? `选项 ${j + 1}`, consequence: asStr(o.description) ?? '按此项继续执行' })) : [{ id: 'confirm', label: '确认继续', consequence: '按建议或批注继续' }]
        const item = ctx.rulings.enqueueQuestion({ question: `[Codex] ${qText}`, options, taskId: ctx.thread.id, ...(ctx.thread.workspaceId ? { workspaceId: ctx.thread.workspaceId } : {}) })
        const res = await ctx.rulings.waitForResolution(item.id, ctx.signal, true)
        if (res.decision !== 'approve') return { answers: {} }
        const val = res.note?.trim() || options.find(o => o.id === res.selectedOptionId)?.label || res.selectedOptionId || options[0]!.label
        answers[qid] = { answers: [val] }
      }
      return { answers }
    } finally { if (!ctx.signal.aborted) ctx.callbacks?.onWaitingApproval?.(false) }
  }
  throw new Error(`Unsupported server request: ${method}`)
}
