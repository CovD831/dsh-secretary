/** 隔离态对抗 diff 复核内核：高风险分级、独立无历史只读 Pi 会话审阅与三态诚实 JSON 解析。 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type InlineExtension } from '@earendil-works/pi-coding-agent'
import type { DiffReviewFinding, DiffReviewOutcome, DiffReviewSeverity } from '../judgement/gates/diff-review.ts'
import type { Settings } from '../policy.ts'
import { redactValue } from '../spine/redact.ts'
import type { SpineAppender } from '../spine/types.ts'
import { collectForkPointDiffSummary } from './git-diff.ts'
import type { ProviderManager } from './providers.ts'
import { checkReadonlyToolGuard } from './sandbox.ts'
import { appendCustomReviewRules } from './settings-runtime.ts'
import { computeBillableTaskTokens } from './worker-guard.ts'
import { ACCEPTANCE_JUDGE_SYSTEM_HINT, buildAcceptanceJudgePrompt, parseAcceptanceVerdicts, type AcceptanceItem } from './work-item-acceptance.ts'

export interface IsolatedDiffReviewRequest {
  readonly taskPrompt: string
  readonly workDir: string
  readonly codeChangedPaths: readonly string[]
  readonly changedPaths: readonly string[]
  readonly changedCodeLines: number
  readonly verifySummary?: string
  readonly baseBranch?: string
  readonly callerContext?: string
  readonly acceptanceItems?: readonly AcceptanceItem[]
}

export type IsolatedDiffReviewer = (input: IsolatedDiffReviewRequest) => Promise<DiffReviewOutcome>

export interface IsolatedDiffReviewInput extends IsolatedDiffReviewRequest {
  readonly stateDir: string
  readonly providers: ProviderManager
  readonly getSettings: () => Settings
  readonly appender?: SpineAppender
  readonly taskId?: string
  readonly now?: () => Date
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly maxTurns?: number
  readonly maxTokens?: number
  readonly role?: keyof Settings['models']
  readonly zeroTools?: boolean
}

const MAX_DIFF_CHARS = 16_000, DEFAULT_TIMEOUT_MS = 120_000, DEFAULT_MAX_TURNS = 6, DEFAULT_MAX_TOKENS = 100_000
const HIGH_RISK_FILE_RE = /(?:^|\/)(?:sandbox|worker-guard|policy|auth|rulings|secretary-tools|deposit-runtime|http-server)\.[a-z0-9]+$/i
const VALID_SEVERITIES = new Set<DiffReviewSeverity>(['critical', 'high', 'medium', 'low'])

const REVIEW_SYSTEM_PROMPT = [
  '你是冷酷独立的对抗代码审阅者。仅凭「原始任务诉求 + git diff + 只读查证调用链」判断修复是否真正在主运行时入口生效，是否存在未接入调用链、遗漏边界或安全越界缺陷。',
  '重点核查：新增或修改的函数、守卫与逻辑是否真正被主运行时入口调用（严防只测新辅助函数而漏接主调用链）。',
  'R0 与防假绿核查：严查空 catch / || true 吞错、失败路径部分写入或事务未提交前提前发送外部副作用、路径/ID/URL 别名绕过及误删历史回归断言；针对核心改动推演 2 个破坏性边界反例。',
  '只能使用只读工具（read/grep/find/ls）定向查证关键入口调用点，严控在 2–3 轮内完成（单次 read ≤120 行、勿通读测试文件），尽快收敛并输出最终 JSON 裁决。',
  '凡提出阻断级（critical/high）问题：findings[].file 必须严格填写本次 changedPaths 清单中的真实相对路径；若漏接发生在未改动入口，仍在 findings[].file 填对应已改动核心文件的相对路径，并在 issue 与 evidence 写明未接线入口文件与行号。',
  '最终回复只输出严格 JSON（禁止附带多余闲聊）：{"verdict":"approve"|"request_changes","summary":"...","findings":[{"severity":"critical|high|medium|low","file":"...","line":1,"issue":"...","evidence":"..."}]}',
].join('\n')

export function classifyDiffRiskTier(input: {
  readonly codeChangedPaths: readonly string[]
  readonly changedCodeLines: number
  readonly forceElevated?: boolean
}): 'fast' | 'elevated' {
  if (input.codeChangedPaths.length === 0) return 'fast'
  if (input.forceElevated || input.codeChangedPaths.length >= 2 || input.changedCodeLines >= 30) return 'elevated'
  return input.codeChangedPaths.some(p => HIGH_RISK_FILE_RE.test(p.trim().replace(/\\/g, '/'))) ? 'elevated' : 'fast'
}

const isPlainObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const trimStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

function tryParseObj(text: string): Record<string, unknown> | undefined {
  try { const parsed: unknown = JSON.parse(text); return isPlainObj(parsed) ? parsed : undefined } catch { return undefined }
}

function collectBalancedObjects(text: string): string[] {
  const out: string[] = [], starts: number[] = []
  let inStr = false, esc = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') starts.push(i)
    else if (ch === '}' && starts.length > 0) out.push(text.slice(starts.pop()!, i + 1))
  }
  return out
}

function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const direct = tryParseObj(trimmed)
  if (direct) return direct
  const fenced = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(m => m[1]?.trim() ?? '').reverse()
  let fallback: Record<string, unknown> | undefined
  for (const cand of [...fenced, ...collectBalancedObjects(trimmed).reverse()]) {
    const parsed = tryParseObj(cand)
    if (!parsed) continue
    if ('verdict' in parsed) return parsed
    fallback ??= parsed
  }
  return fallback
}

export function parseDiffReviewOutcome(rawText: string, reviewerModel?: string): DiffReviewOutcome {
  if (typeof rawText !== 'string' || !rawText.trim()) return { status: 'parse-failed', detail: '独立复核输出为空' }
  const obj = extractJsonObject(rawText)
  if (!obj) return { status: 'parse-failed', detail: '独立复核输出未包含可解析的 JSON 对象' }
  const verdict = obj['verdict']
  if (verdict !== 'approve' && verdict !== 'request_changes') {
    return { status: 'parse-failed', detail: `独立复核 verdict 非法: ${String(verdict)}` }
  }
  const rawFindings = obj['findings']
  if (rawFindings !== undefined && !Array.isArray(rawFindings)) {
    return { status: 'parse-failed', detail: '独立复核 findings 字段必须为数组' }
  }
  const findings: DiffReviewFinding[] = []
  for (const item of rawFindings ?? []) {
    if (!isPlainObj(item)) continue
    const file = trimStr(item['file']), issue = trimStr(item['issue']), evidence = trimStr(item['evidence'])
    if (!file || !issue) continue
    const rawSev = trimStr(item['severity']).toLowerCase()
    const severity: DiffReviewSeverity = VALID_SEVERITIES.has(rawSev as DiffReviewSeverity) ? (rawSev as DiffReviewSeverity) : 'low'
    const line = typeof item['line'] === 'number' && Number.isInteger(item['line']) && item['line'] > 0 ? item['line'] : undefined
    findings.push({ severity, file, ...(line !== undefined ? { line } : {}), issue, evidence })
  }
  const summary = trimStr(obj['summary']), acceptanceVerdicts = parseAcceptanceVerdicts(obj['acceptanceVerdicts'])
  return { status: 'ok', verdict, findings, ...(summary ? { summary } : {}), ...(reviewerModel ? { reviewerModel } : {}), ...(acceptanceVerdicts ? { acceptanceVerdicts } : {}) }
}

export async function collectReviewDiffText(workDir: string, baseBranch?: string): Promise<string> {
  const summary = await collectForkPointDiffSummary(workDir, {
    ...(baseBranch ? { baseBranch } : {}),
    maxDiffBytes: MAX_DIFF_CHARS,
  })
  if (summary.forkPoint === null) return '(无法采集 git diff，请使用只读工具核查改动路径)'
  if (!summary.diffText) return '(git diff 为空；如涉及新增未跟踪文件请用只读工具核查)'
  return summary.diffText
}

function buildReviewPrompt(input: IsolatedDiffReviewInput, diffText: string): string {
  const allChanged = [...new Set([...input.codeChangedPaths, ...input.changedPaths])]
  return [
    `## 原始任务诉求\n${input.taskPrompt}`,
    `## 改动清单（阻断项 findings[].file 必须取自下列真实相对路径）\n代码文件 (${input.codeChangedPaths.length} 个，约 ${input.changedCodeLines} 行): ${input.codeChangedPaths.join(', ') || '(无)'}\n全部改动 (${allChanged.length} 个): ${allChanged.join(', ') || '(无)'}`,
    ...(input.verifySummary?.trim() ? [`## 确定性验证摘要\n${input.verifySummary.trim().slice(0, 2000)}`] : []),
    ...(input.callerContext?.trim() ? [`## 1-Hop 调用方上下文\n${input.callerContext.trim()}`] : []),
    ...(input.acceptanceItems?.length ? [buildAcceptanceJudgePrompt(input.acceptanceItems)] : []),
    `## git diff\n\`\`\`diff\n${diffText}\n\`\`\``,
    input.zeroTools ? '单轮 0 工具快速复核：禁止调用任何工具，请结合上下文与 diff 直接输出严格 JSON。' : '请按需用只读工具查证主运行时入口调用链，最终只输出严格 JSON。',
  ].join('\n')
}

export async function runIsolatedDiffReview(input: IsolatedDiffReviewInput): Promise<DiffReviewOutcome> {
  const role = input.role ?? 'reviewer', settings = input.getSettings()
  if (!input.acceptanceItems?.length && settings.review?.deliveryMode === 'off') {
    return { status: 'unavailable', detail: '用户设置已关闭独立 LLM Diff 复核' }
  }
  const resolved = input.providers.resolveRoleModel(role, settings)
  if (!resolved) return { status: 'unavailable', detail: '未配置独立复核模型接口' }
  if (input.signal?.aborted) return { status: 'unavailable', detail: '独立对抗 diff 复核已取消' }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxTurns = input.maxTurns ?? DEFAULT_MAX_TURNS, maxTokens = input.maxTokens ?? DEFAULT_MAX_TOKENS
  const diffText = await collectReviewDiffText(input.workDir, input.baseBranch)
  if (input.signal?.aborted) return { status: 'unavailable', detail: '独立对抗 diff 复核已取消' }
  const thinkingLevel = resolved.roleConfig?.thinkingLevel ?? 'low'

  const runAttempt = async (
    model: typeof resolved.model,
    reviewerModel: string,
  ): Promise<{ readonly outcome: DiffReviewOutcome; readonly canFallback: boolean }> => {
    let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined
    let timer: ReturnType<typeof setTimeout> | undefined, unsub: (() => void) | undefined, onExternalAbort: (() => void) | undefined
    let timedOut = false, externalAborted = false, turns = 0, streamedText = ''
    let breakerReason: string | undefined, modelError: string | undefined, thrownErr: unknown
    try {
      const agentDir = join(input.stateDir, 'agent')
      mkdirSync(agentDir, { recursive: true })
      const piSettings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } })
      const guardExt: InlineExtension = {
        name: 'v3-isolated-verifier-guard', hidden: true,
        factory: pi => {
          let guardTurns = 0
          pi.on('tool_call', ev => {
            const blocked = checkReadonlyToolGuard(ev.toolName, ev.input, input.workDir, false)
            return blocked ? { block: true, reason: blocked } : undefined
          })
          if (maxTurns >= 3) {
            pi.on('turn_end', () => {
              guardTurns += 1
              if (guardTurns !== maxTurns - 2) return undefined
              return { entries: [{ type: 'custom_message', customType: 'verifier_wrapup', content: '[系统提醒] 审阅轮次接近上限，请立刻停止继续读文件，直接基于已查证事实输出最终严格 JSON 裁决。', display: false }] }
            })
          }
        },
      }
      const baseSys = input.acceptanceItems?.length ? `${REVIEW_SYSTEM_PROMPT}\n${ACCEPTANCE_JUDGE_SYSTEM_HINT}` : REVIEW_SYSTEM_PROMPT
      const loader = new DefaultResourceLoader({
        cwd: input.workDir, agentDir, settingsManager: piSettings,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        systemPrompt: appendCustomReviewRules(baseSys, settings), extensionFactories: [guardExt],
      })
      await loader.reload()
      session = (await createAgentSession({
        cwd: input.workDir, agentDir, modelRuntime: input.providers.runtime, model, thinkingLevel,
        tools: input.zeroTools ? [] : ['read', 'grep', 'find', 'ls'],
        resourceLoader: loader, sessionManager: SessionManager.inMemory(input.workDir), settingsManager: piSettings,
      })).session

      let resolveGuard: (() => void) | undefined
      onExternalAbort = () => { externalAborted = true; void session?.abort(); resolveGuard?.() }
      input.signal?.addEventListener('abort', onExternalAbort, { once: true })
      if (input.signal?.aborted) return { outcome: { status: 'unavailable', detail: '独立对抗 diff 复核已取消' }, canFallback: false }

      unsub = session.subscribe(ev => {
        if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') {
          streamedText += ev.assistantMessageEvent.delta
        } else if (ev.type === 'message_end' && ev.message.role === 'assistant') {
          modelError = ev.message.stopReason === 'error' ? (ev.message.errorMessage?.trim() || '模型请求异常中断') : undefined
        } else if (ev.type === 'turn_end' && !breakerReason) {
          turns += 1
          const billable = computeBillableTaskTokens(session!.getSessionStats().tokens)
          if (maxTokens > 0 && billable > maxTokens) {
            breakerReason = `独立复核非缓存 Token 消耗 (${billable}) 超过上限 (${maxTokens})`; void session?.abort()
          } else if (maxTurns > 0 && turns >= maxTurns && ev.toolResults.length > 0) {
            breakerReason = `独立复核已达轮次上限 (${maxTurns} 轮)`; void session?.abort()
          }
        }
      })

      const waitGuard = new Promise<void>(resolve => {
        resolveGuard = resolve
        if (timeoutMs > 0) { timer = setTimeout(() => { timedOut = true; void session?.abort(); resolve() }, timeoutMs); timer.unref?.() }
      })
      const promptTask = session.prompt(buildReviewPrompt(input, diffText))
      // 防止超时分支先胜出后，底层被中止的 promptTask 产生未捕获 rejection。
      promptTask.catch(() => undefined)
      try { await Promise.race([promptTask, waitGuard]) } catch (err) { thrownErr = err }
      if (timedOut) return { outcome: { status: 'timeout', detail: `独立对抗 diff 复核超时（>${timeoutMs}ms）` }, canFallback: false }
      if (externalAborted || input.signal?.aborted) return { outcome: { status: 'unavailable', detail: '独立对抗 diff 复核已被取消' }, canFallback: false }
      if (breakerReason) return { outcome: { status: 'timeout', detail: breakerReason }, canFallback: false }
      if (thrownErr) throw thrownErr
      if (modelError) {
        return { outcome: { status: 'unavailable', detail: `独立复核模型请求失败：${String(redactValue(modelError).value)}` }, canFallback: turns <= 1 && !streamedText.trim() }
      }
      return { outcome: parseDiffReviewOutcome(session.getLastAssistantText() ?? streamedText, reviewerModel), canFallback: false }
    } catch (err) {
      const msg = String(redactValue(err instanceof Error ? err.message : String(err)).value)
      return { outcome: { status: 'unavailable', detail: `独立复核模型请求失败：${msg}` }, canFallback: turns <= 1 && !streamedText.trim() }
    } finally {
      if (session && input.appender) {
        const stats = session.getSessionStats()
        if (stats.tokens.total > 0) {
          const billableTokens = computeBillableTaskTokens(stats.tokens)
          const usageRole = input.acceptanceItems?.length ? 'acceptance_judge' : 'diff_review'
          input.appender.append({
            id: `usage:${input.taskId ?? 'review'}:${usageRole}:${randomUUID().slice(0, 8)}`,
            at: (input.now?.() ?? new Date()).toISOString(),
            stream: input.taskId ? `ticket:${input.taskId}` : 'system:diff-review',
            type: 'usage.recorded', source: { kind: 'system', ref: 'diff-review' }, evidence: [], taint: 'trusted',
            payload: { ...(input.taskId ? { taskId: input.taskId } : {}), mode: 'readonly', role: usageRole, harness: 'pi', model: reviewerModel, tokens: stats.tokens, billableTokens, costTotal: stats.cost },
          })
        }
      }
      if (timer) clearTimeout(timer)
      if (onExternalAbort) input.signal?.removeEventListener('abort', onExternalAbort)
      unsub?.(); session?.dispose()
    }
  }

  const primaryId = `${resolved.model.provider}/${resolved.model.id}`
  const first = await runAttempt(resolved.model, primaryId)
  if (first.canFallback) {
    const fb = input.providers.resolveRoleFallbackModel(role, input.getSettings(), primaryId)
    if (fb) return (await runAttempt(fb, `${fb.provider}/${fb.id}`)).outcome
  }
  return first.outcome
}
