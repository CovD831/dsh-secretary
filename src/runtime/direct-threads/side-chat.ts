/** 直连工位旁路只读快问（Side Chat）：基于结构化上下文快照进行零主线污染、只读工具受限的独立问答并诚实入脊用量。 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type InlineExtension, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { Settings } from '../../policy.ts'
import type { SpineAppender } from '../../spine/types.ts'
import { createGitReadonlyToolDefinition } from '../git-readonly-tool.ts'
import type { ProviderManager } from '../providers.ts'
import { checkReadonlyToolGuard, createBudgetedReadToolDefinition } from '../sandbox.ts'
import { scrubVaultAndRedact } from '../vault-scrub.ts'
import { createBudgetedSearchToolDefinitions } from '../worker-context.ts'
import { computeBillableTaskTokens } from '../worker-guard.ts'
import { buildStructuredHandoffPack } from './handoff-pack.ts'
import type { StoredTimelineRow, ThreadRecord } from './types.ts'

export interface SideChatHistoryTurn { readonly role: 'user' | 'assistant'; readonly text: string }

export type SideChatCompleteFn = (input: {
  readonly thread: ThreadRecord
  readonly prompt: string
  readonly question: string
  readonly focusPath?: string
  readonly history: readonly SideChatHistoryTurn[]
}) => Promise<{ readonly answer: string; readonly model: string }>

export interface RunThreadSideChatInput {
  readonly thread: ThreadRecord
  readonly rows: readonly StoredTimelineRow[]
  readonly question: string
  readonly focusPath?: string
  readonly history?: readonly SideChatHistoryTurn[]
  readonly stateDir: string
  readonly providers: ProviderManager
  readonly getSettings: () => Settings
  readonly appender: SpineAppender
  readonly getVaultSecrets?: () => readonly string[]
  readonly completeFn?: SideChatCompleteFn
  readonly now?: () => Date
}

export interface ThreadSideChatResult {
  readonly ok: true
  readonly answer: string
  readonly model: string
  readonly changedFiles: readonly string[]
  readonly focusPath?: string
}

const MAX_QUESTION_CHARS = 8_000
const MAX_HISTORY_TURNS = 6
const MAX_HISTORY_TURN_CHARS = 2_000
const TIMEOUT_MS = 45_000
const MAX_TURNS = 6
const MAX_TOKENS = 60_000
const SIDE_CHAT_SYS = [
  '你是直连工位的「旁路只读快问助手」。你看到的上下文仅作为只读背景参考，严禁修改任何工作区文件或发起副作用操作。',
  '请优先围绕聚焦文件及近期工作区改动，用只读工具（read/grep/find/ls/git_readonly）快速核实事实后给出精炼、准确的中文解答。',
  '所有回答内容不会写回主工位历史。',
].join('\n')

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`)

function resolveSideChatModel(providers: ProviderManager, settings: Settings) {
  for (const role of ['fastWorker', 'codingWorker', 'secretary'] as const) {
    const resolved = providers.resolveRoleModel(role, settings)
    if (resolved) return { role, resolved }
  }
  return undefined
}

export async function runThreadSideChat(input: RunThreadSideChatInput): Promise<ThreadSideChatResult> {
  const question = input.question.trim()
  if (!question) throw httpErr(400, '旁路提问不能为空')
  if (question.length > MAX_QUESTION_CHARS) throw httpErr(400, `旁路提问长度不能超过 ${MAX_QUESTION_CHARS} 字符`)
  const focusPath = input.focusPath?.trim() || undefined
  const cleanQuestion = scrubVaultAndRedact(question, input.getVaultSecrets)
  const history: SideChatHistoryTurn[] = (input.history ?? [])
    .filter(h => (h.role === 'user' || h.role === 'assistant') && typeof h.text === 'string' && h.text.trim())
    .slice(-MAX_HISTORY_TURNS)
    .map(h => ({ role: h.role, text: scrubVaultAndRedact(clip(h.text.trim(), MAX_HISTORY_TURN_CHARS), input.getVaultSecrets) }))

  const packRes = await buildStructuredHandoffPack({ thread: input.thread, rows: input.rows })
  const safeContext = packRes.prompt ? scrubVaultAndRedact(packRes.prompt, input.getVaultSecrets) : ''
  const prompt = [
    '[旁路只读快问边界：以下主工位上下文仅作背景参考，严禁改写工作区文件，也不会入账主线历史]',
    ...(focusPath ? [`当前聚焦文件：${scrubVaultAndRedact(focusPath, input.getVaultSecrets)}`] : []),
    ...(safeContext ? [safeContext] : [`工位：${input.thread.title} (${input.thread.harness})，目录：${input.thread.workDir}`]),
    ...(history.length ? [`## 旁路近期对话\n${history.map(h => `${h.role === 'user' ? '用户' : '助手'}: ${h.text}`).join('\n')}`] : []),
    `## 本次旁路提问\n${cleanQuestion}`,
  ].join('\n\n')

  if (input.completeFn) {
    const out = await input.completeFn({
      thread: input.thread, prompt, question: cleanQuestion, ...(focusPath ? { focusPath } : {}), history,
    })
    return {
      ok: true,
      answer: scrubVaultAndRedact(out.answer, input.getVaultSecrets),
      model: out.model,
      changedFiles: packRes.pack.changedFiles,
      ...(focusPath ? { focusPath } : {}),
    }
  }

  const settings = input.getSettings()
  const picked = resolveSideChatModel(input.providers, settings)
  if (!picked) throw httpErr(400, '尚未配置可用模型，请先在设置中同步或添加模型接口')
  const workDir = existsSync(input.thread.workDir) ? input.thread.workDir : input.stateDir
  const agentDir = join(input.stateDir, 'agent')
  mkdirSync(agentDir, { recursive: true })

  const runOnce = async (model: typeof picked.resolved.model, modelId: string): Promise<{ answer: string; retryable: boolean }> => {
    let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined
    let timer: ReturnType<typeof setTimeout> | undefined, unsub: (() => void) | undefined
    let timedOut = false, turns = 0, streamedText = '', modelError: string | undefined, breakerReason: string | undefined
    try {
      const piSettings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } })
      const guardExt: InlineExtension = {
        name: 'v4-side-chat-readonly-guard', hidden: true,
        factory: pi => {
          pi.on('tool_call', ev => {
            const blocked = checkReadonlyToolGuard(ev.toolName, ev.input, workDir, false)
            return blocked ? { block: true, reason: blocked } : undefined
          })
        },
      }
      const loader = new DefaultResourceLoader({
        cwd: workDir, agentDir, settingsManager: piSettings,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        systemPrompt: SIDE_CHAT_SYS, extensionFactories: [guardExt],
      })
      await loader.reload()
      const customTools: ToolDefinition[] = [
        createBudgetedReadToolDefinition(workDir, 'readonly') as unknown as ToolDefinition,
        ...createBudgetedSearchToolDefinitions(workDir, 'readonly'),
        createGitReadonlyToolDefinition(workDir),
      ]
      session = (await createAgentSession({
        cwd: workDir, agentDir, modelRuntime: input.providers.runtime, model,
        thinkingLevel: picked.resolved.roleConfig?.thinkingLevel ?? 'low',
        tools: ['read', 'grep', 'find', 'ls', 'git_readonly'],
        customTools, resourceLoader: loader, sessionManager: SessionManager.inMemory(workDir), settingsManager: piSettings,
      })).session
      unsub = session.subscribe(ev => {
        if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') streamedText += ev.assistantMessageEvent.delta
        else if (ev.type === 'message_end' && ev.message.role === 'assistant') {
          modelError = ev.message.stopReason === 'error' ? (ev.message.errorMessage?.trim() || '模型请求异常中断') : undefined
        } else if (ev.type === 'turn_end' && !breakerReason) {
          turns += 1
          const billable = computeBillableTaskTokens(session!.getSessionStats().tokens)
          if (billable > MAX_TOKENS) { breakerReason = `旁路快问 Token (${billable}) 超过预算`; void session?.abort() }
          else if (turns >= MAX_TURNS && ev.toolResults.length > 0) { breakerReason = '旁路快问已达轮次上限'; void session?.abort() }
        }
      })
      const waitTimeout = new Promise<void>(r => { timer = setTimeout(() => { timedOut = true; void session?.abort(); r() }, TIMEOUT_MS); timer.unref?.() })
      const pTask = session.prompt(prompt); pTask.catch(() => undefined)
      await Promise.race([pTask, waitTimeout])
      if (timedOut) throw httpErr(504, `旁路快问超时（>${TIMEOUT_MS}ms）`)
      if (modelError) return { answer: modelError, retryable: turns <= 1 && !streamedText.trim() }
      const rawAns = (session.getLastAssistantText() ?? streamedText).trim() || breakerReason || '（无回答内容）'
      return { answer: rawAns, retryable: false }
    } finally {
      if (session) {
        const stats = session.getSessionStats()
        if (stats.tokens.total > 0) {
          input.appender.append({
            id: `usage:sidechat:${input.thread.id}:${randomUUID().slice(0, 8)}`,
            at: (input.now?.() ?? new Date()).toISOString(),
            stream: `thread:${input.thread.id}`, type: 'usage.recorded',
            source: { kind: 'system', ref: 'side-chat' }, evidence: [], taint: 'trusted',
            payload: { threadId: input.thread.id, mode: 'readonly', role: 'side_chat', harness: 'pi', model: modelId, tokens: stats.tokens, billableTokens: computeBillableTaskTokens(stats.tokens), costTotal: stats.cost },
          })
        }
      }
      if (timer) clearTimeout(timer)
      unsub?.(); session?.dispose()
    }
  }

  const primaryId = `${picked.resolved.model.provider}/${picked.resolved.model.id}`
  let modelUsed = primaryId
  let attempt = await runOnce(picked.resolved.model, primaryId)
  if (attempt.retryable) {
    const fb = input.providers.resolveRoleFallbackModel(picked.role, settings, primaryId)
    if (fb) { modelUsed = `${fb.provider}/${fb.id}`; attempt = await runOnce(fb, modelUsed) }
    else throw httpErr(502, `旁路快问模型调用失败：${scrubVaultAndRedact(attempt.answer, input.getVaultSecrets)}`)
  }
  return {
    ok: true,
    answer: scrubVaultAndRedact(attempt.answer, input.getVaultSecrets),
    model: modelUsed,
    changedFiles: packRes.pack.changedFiles,
    ...(focusPath ? { focusPath } : {}),
  }
}
