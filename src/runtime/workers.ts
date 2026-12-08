/** 快慢双轨任务调度器：只读轻轨免 Worktree 秒启，编码重轨按策略开 Worktree 或原地修改并生成持久化交付卡。 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  createAgentSession, createBashToolDefinition, DefaultResourceLoader, SessionManager, SettingsManager,
  type InlineExtension, type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type { ApprovalMode, Settings } from '../policy.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import { createTraceRecorderExtension } from '../trace/recorder.ts'
import { checkMandateIsolation, provisionWorktree, type WorkspaceDef } from '../workspaces/index.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { runIsolatedDiffReview, type IsolatedDiffReviewer } from './isolated-verifier.ts'
import type { ProviderManager } from './providers.ts'
import type { RulingManager } from './rulings.ts'
import { createSandboxedBashOperations } from './sandbox.ts'
import {
  buildCodingEnvPrompt, computeBillableTaskTokens, createWorkerGuardExtension, READONLY_SPEED_PROMPT, TRANSIENT_STREAM_ERR_RE,
  type DeliveryCard, type TaskMode, type TaskRecord, type TaskTokenUsage, type ToolRiskOracle, type VerifyCommandOutcome,
} from './worker-guard.ts'
import { collectGitDeliveryPatches } from './worktree-delivery.ts'

export { computeBillableTaskTokens, type DeliveryCard, type TaskMode, type TaskRecord, type TaskStatus, type TaskTokenUsage, type ToolRiskOracle, type VerifyCommandOutcome } from './worker-guard.ts'

const execFileAsync = promisify(execFile)
const KV_TASKS = 'v3-tasks'
const DEFAULT_MAX_TURNS = { readonly: 10, coding: 35 } as const
const MAX_CONSECUTIVE_TOOL_ERRORS = 5

export interface StartTaskInput {
  readonly mode: TaskMode
  readonly title: string
  readonly prompt: string
  readonly workspaceId?: string
  readonly cwd?: string
  readonly editMode?: 'worktree' | 'in-place'
  readonly verifyCommands?: readonly string[]
  readonly declaredPaths?: readonly string[]
  readonly maxTokens?: number
  readonly maxTurns?: number
  readonly parentSessionFile?: string
}

export interface TaskRunnerDeps {
  readonly stateDir: string
  readonly sessionsDir: string
  readonly store: StateStore
  readonly appender: SpineAppender
  readonly bus: RuntimeEventBus
  readonly providers: ProviderManager
  readonly rulings: RulingManager
  readonly getSettings: () => Settings
  readonly getExtraExtensions?: (ctx: { readonly mode: TaskMode; readonly taskId: string; readonly workDir: string; readonly declaredPaths?: readonly string[]; readonly taskPrompt?: string; readonly runDiffReview?: IsolatedDiffReviewer }) => readonly InlineExtension[]
  readonly getExtraExtensionPaths?: () => readonly string[]
  readonly getExtraSkillPaths?: () => readonly string[]
  readonly getRiskOracle?: () => ToolRiskOracle | undefined
  readonly now?: () => Date
}

const TRANSIENT_JUNK_RE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$|(?:^|\/)\.DS_Store$/

export function filterTransientChangedFiles(paths: readonly string[]): string[] {
  return paths.map(p => p.trim()).filter(p => Boolean(p) && !TRANSIENT_JUNK_RE.test(p))
}

export async function gitChangedFiles(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', timeout: 5000 })
    return filterTransientChangedFiles(stdout.split(/\r?\n/).filter(Boolean).map(l => l.slice(3)))
  } catch { return [] }
}

export class TaskRunner {
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly activePromises = new Map<string, Promise<TaskRecord>>()
  private readonly now: () => Date
  private closed = false

  constructor(private readonly deps: TaskRunnerDeps) { this.now = deps.now ?? (() => new Date()) }

  private load(): TaskRecord[] { return this.closed ? [] : (this.deps.store.getRaw<TaskRecord[]>(KV_TASKS) ?? []) }
  private save(items: readonly TaskRecord[]): void { if (!this.closed) this.deps.store.setRaw(KV_TASKS, items.length > 200 ? items.slice(items.length - 200) : items) }
  private upsert(rec: TaskRecord): TaskRecord {
    if (this.closed) return rec
    const items = this.load(), idx = items.findIndex(t => t.id === rec.id)
    if (idx >= 0) items[idx] = rec; else items.push(rec)
    this.save(items); return rec
  }

  async shutdown(timeoutMs = 3000): Promise<void> {
    this.closed = true
    for (const ctrl of this.activeControllers.values()) ctrl.abort()
    const pending = [...this.activePromises.values()]
    if (pending.length) await Promise.race([Promise.allSettled(pending), new Promise<void>(r => setTimeout(r, timeoutMs))])
  }

  list(): TaskRecord[] { return this.load() }
  get(id: string): TaskRecord | undefined { return this.load().find(t => t.id === id) }
  async waitFor(id: string): Promise<TaskRecord | undefined> { return this.activePromises.get(id) ?? this.get(id) }
  cancel(id: string): boolean { const c = this.activeControllers.get(id); if (!c) return false; c.abort(); return true }
  private resolveWorkspace(id?: string): WorkspaceDef | undefined { const list = this.deps.getSettings().workspaces; return id ? list.find(w => w.id === id) : list[0] }

  /** 服务重启后将上一进程遗留的孤儿运行中/挂起任务标记为已取消，防止前端顶部徽章永久卡死。 */
  reconcileStaleOnBoot(): number {
    const items = this.load()
    const endedAt = this.now().toISOString()
    let changed = 0
    const next = items.map(t => {
      if ((t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval') && !this.activeControllers.has(t.id)) {
        changed += 1
        return { ...t, status: 'cancelled' as const, endedAt, error: t.error ?? '服务重启，原后台任务已中断' }
      }
      return t
    })
    if (changed > 0) this.save(next)
    return changed
  }

  patchRecord(id: string, patch: Partial<TaskRecord>): TaskRecord | undefined {
    const cur = this.get(id)
    if (!cur) return undefined
    const updated = this.upsert({ ...cur, ...patch })
    this.deps.bus.emit('task.updated', updated)
    return updated
  }

  async start(input: StartTaskInput): Promise<TaskRecord> {
    const settings = this.deps.getSettings()
    if (input.workspaceId && !this.resolveWorkspace(input.workspaceId)) {
      const avail = settings.workspaces.map(w => w.id).join(', ')
      throw Object.assign(new Error(`找不到工作区 "${input.workspaceId}"${avail ? `（当前可用：${avail}）` : '（尚未配置任何工作区）'}`), { statusCode: 400 })
    }
    const ws = this.resolveWorkspace(input.workspaceId)
    const baseWorkDir = input.cwd ?? ws?.repository
    if (!baseWorkDir) throw Object.assign(new Error('未指定工作目录且尚未在「设置」中配置工作区'), { statusCode: 400 })

    if (input.mode === 'coding' && ws) {
      const iso = checkMandateIsolation('local-write', ws)
      if (iso.kind === 'deny') throw Object.assign(new Error(iso.blockers.join('; ')), { statusCode: 403 })
    }

    const id = `tk-${randomUUID().slice(0, 10)}`
    const createdAt = this.now().toISOString()
    const resolvedEditMode: TaskRecord['editMode'] = input.mode === 'readonly'
      ? 'readonly'
      : (input.editMode ?? ws?.editMode ?? 'worktree')

    let workDir = baseWorkDir
    let branch: string | undefined
    if (resolvedEditMode === 'worktree') {
      if (!ws) throw Object.assign(new Error('worktree 模式需要已注册的 Git 工作区'), { statusCode: 400 })
      const wtDir = join(this.deps.stateDir, 'worktrees', id)
      const prov = await provisionWorktree({ ticketId: id, workspace: ws, executionName: id, targetDir: wtDir, appender: this.deps.appender })
      workDir = wtDir
      branch = prov.branch
    }

    const initial: TaskRecord = {
      id, mode: input.mode, title: input.title, prompt: input.prompt,
      ...(ws ? { workspaceId: ws.id } : {}), workDir, editMode: resolvedEditMode,
      ...(branch ? { branch } : {}), status: 'running', createdAt,
    }
    this.upsert(initial)
    this.deps.appender.append({
      id: `task:started:${id}`, at: createdAt, stream: `ticket:${id}`, type: 'ticket.created',
      source: { kind: 'system', ref: 'task-runner' }, evidence: [], taint: 'trusted',
      payload: { ticketId: id, mode: input.mode, editMode: resolvedEditMode, workspace: ws?.id },
    })
    this.deps.bus.emit('task.started', initial, createdAt)

    const ctrl = new AbortController()
    this.activeControllers.set(id, ctrl)
    const verifyCommands = input.mode === 'coding' ? (input.verifyCommands?.length ? input.verifyCommands : (ws?.verifyCommands ?? [])) : []
    const approvalMode: ApprovalMode = ws?.approvalMode ?? settings.approvalMode
    const maxTokens = input.maxTokens ?? settings.maxTaskTokens
    const maxTurns = input.maxTurns ?? DEFAULT_MAX_TURNS[input.mode]

    const promise = this.execute(initial, { approvalMode, verifyCommands, signal: ctrl.signal, parentSessionFile: input.parentSessionFile, maxTurns, ...(input.declaredPaths ? { declaredPaths: input.declaredPaths } : {}), ...(maxTokens ? { maxTokens } : {}) })
      .finally(() => { this.activeControllers.delete(id); this.activePromises.delete(id) })
    this.activePromises.set(id, promise)
    return initial
  }

  private async execute(
    initial: TaskRecord,
    opts: { readonly approvalMode: ApprovalMode; readonly verifyCommands: readonly string[]; readonly signal: AbortSignal; readonly parentSessionFile?: string; readonly declaredPaths?: readonly string[]; readonly maxTokens?: number; readonly maxTurns: number },
  ): Promise<TaskRecord> {
    const t0 = Date.now()
    const resolved = this.deps.providers.resolveRoleModel(initial.mode === 'readonly' ? 'fastWorker' : 'codingWorker', this.deps.getSettings())
    if (!resolved) return this.finishFailed(initial, '未配置可用模型接口，请先通过 /api/providers 添加模型')

    const patches: Array<{ path: string; patch: string }> = []
    const verifyResults: VerifyCommandOutcome[] = []
    const taskTempDir = initial.mode === 'coding' ? join(this.deps.stateDir, 'task-tmp', initial.id) : undefined
    const sandbox = initial.mode === 'coding' ? createSandboxedBashOperations(initial.workDir, { ...(taskTempDir ? { tempDir: taskTempDir } : {}) }) : undefined
    const sandboxedBash = sandbox ? createBashToolDefinition(initial.workDir, { operations: sandbox.operations }) : undefined

    const guardExt = createWorkerGuardExtension({
      task: initial, approvalMode: opts.approvalMode, verifyCommands: opts.verifyCommands,
      ...(sandbox ? { sandboxOps: sandbox.operations } : {}), signal: opts.signal,
      bus: this.deps.bus, rulings: this.deps.rulings, patches, verifyResults,
      setStatus: status => { this.upsert({ ...this.get(initial.id)!, status }) },
      ...(this.deps.getRiskOracle ? { getRiskOracle: this.deps.getRiskOracle } : {}),
    })

    const agentDir = join(this.deps.stateDir, 'agent')
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(this.deps.sessionsDir, { recursive: true })
    const piSettings = SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: true, maxRetries: 3 } })
    const runDiffReview: IsolatedDiffReviewer = req => runIsolatedDiffReview({
      ...req, stateDir: this.deps.stateDir, providers: this.deps.providers, getSettings: this.deps.getSettings, signal: opts.signal,
    })
    const extraExts = this.deps.getExtraExtensions?.({
      mode: initial.mode, taskId: initial.id, workDir: initial.workDir,
      ...(opts.declaredPaths ? { declaredPaths: opts.declaredPaths } : {}),
      ...(initial.mode === 'coding' ? { taskPrompt: initial.prompt, runDiffReview } : {}),
    }) ?? []
    const extraExtPaths = [...(this.deps.getExtraExtensionPaths?.() ?? [])]
    const extraSkillPaths = [...(this.deps.getExtraSkillPaths?.() ?? [])]
    const loader = new DefaultResourceLoader({
      cwd: initial.workDir, agentDir, settingsManager: piSettings,
      noExtensions: true, ...(extraExtPaths.length ? { additionalExtensionPaths: extraExtPaths } : {}),
      noSkills: true, ...(extraSkillPaths.length ? { additionalSkillPaths: extraSkillPaths } : {}),
      noPromptTemplates: true, noThemes: true, noContextFiles: true,
      appendSystemPrompt: [initial.mode === 'readonly' ? READONLY_SPEED_PROMPT : buildCodingEnvPrompt(initial.workDir)],
      // 顺序：轨迹采集最先（确保被任何扩展拦截的 call 仍记录 input）→ 用户热插拔模块（确定性先拦省掉无效审批）→ 宿主硬红线与人工审批守卫兜底（同时防模块 patch 绕过红线）
      extensionFactories: [createTraceRecorderExtension({ appender: this.deps.appender, streamId: `ticket:${initial.id}` }), ...extraExts, guardExt],
    })
    await loader.reload()

    const sm = SessionManager.create(initial.workDir, this.deps.sessionsDir)
    sm.newSession({ ...(opts.parentSessionFile ? { parentSession: opts.parentSessionFile } : {}) })
    const thinkingLevel = resolved.roleConfig?.thinkingLevel ?? 'low'
    const { session } = await createAgentSession({
      cwd: initial.workDir, agentDir, modelRuntime: this.deps.providers.runtime, model: resolved.model,
      ...(thinkingLevel ? { thinkingLevel } : {}),
      tools: initial.mode === 'readonly' ? ['read', 'grep', 'find', 'ls'] : ['read', 'edit', 'write', 'grep', 'find', 'ls', 'bash'],
      ...(sandboxedBash ? { customTools: [sandboxedBash as unknown as ToolDefinition] } : {}),
      resourceLoader: loader, sessionManager: sm, settingsManager: piSettings,
    })

    const onAbort = () => { void session.abort() }
    opts.signal.addEventListener('abort', onAbort, { once: true })
    let assistantText = '', turns = 0, consecutiveErrors = 0, breakerReason: string | undefined, lastModelError: string | undefined
    session.subscribe(ev => {
      if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') assistantText += ev.assistantMessageEvent.delta
      else if (ev.type === 'message_end' && ev.message.role === 'assistant') lastModelError = ev.message.stopReason === 'error' ? (ev.message.errorMessage?.trim() || '模型请求异常中断') : undefined
      else if (ev.type === 'auto_retry_end' && !ev.success && ev.finalError) lastModelError = ev.finalError.trim()
      else if (ev.type === 'tool_execution_start') this.deps.bus.emit('task.tool', { id: initial.id, phase: 'start', toolName: ev.toolName, toolCallId: ev.toolCallId })
      else if (ev.type === 'tool_execution_end') {
        this.deps.bus.emit('task.tool', { id: initial.id, phase: 'end', toolName: ev.toolName, toolCallId: ev.toolCallId, isError: ev.isError, durationMs: ev.durationMs })
        consecutiveErrors = ev.isError ? consecutiveErrors + 1 : 0
        if (!breakerReason && consecutiveErrors >= MAX_CONSECUTIVE_TOOL_ERRORS) {
          breakerReason = `连续 ${consecutiveErrors} 次工具调用报错或被拦截，已自动熔断防止死循环`
          void session.abort()
        }
      } else if (ev.type === 'turn_end' && !breakerReason) {
        turns += 1
        const tok = session.getSessionStats().tokens
        const billable = computeBillableTaskTokens(tok)
        if (opts.maxTokens && billable > opts.maxTokens) breakerReason = `任务非缓存 Token 消耗 (${billable}，含缓存总计 ${tok.total}) 超过预算上限 (${opts.maxTokens})，已自动熔断止损`
        else if (turns >= opts.maxTurns) breakerReason = `任务执行已达轮次上限 (${opts.maxTurns} 轮)，已自动熔断止损`
        if (breakerReason) void session.abort()
      }
    })

    try {
      await session.prompt(initial.prompt)
      if (lastModelError && !breakerReason && !opts.signal.aborted && TRANSIENT_STREAM_ERR_RE.test(lastModelError) && turns < opts.maxTurns - 2) {
        lastModelError = undefined
        await session.prompt('[系统恢复] 上一轮上游模型连接意外中断，请基于当前工作区现状继续完成剩余修改、补单测并跑通验证后结单。')
      }
      const sessionId = sm.getSessionId(), sessionFile = sm.getSessionFile(), stats = session.getSessionStats(), st = stats.tokens
      const tokenUsage: TaskTokenUsage = { input: st.input, output: st.output, cacheRead: st.cacheRead, cacheWrite: st.cacheWrite, billable: computeBillableTaskTokens(st), total: st.total }
      session.dispose()
      opts.signal.removeEventListener('abort', onAbort)
      if (this.closed) return { ...initial, status: 'cancelled', sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: tokenUsage, endedAt: this.now().toISOString() }
      if (breakerReason) return this.finishFailed(initial, breakerReason, sessionId, sessionFile, tokenUsage)
      if (lastModelError && !opts.signal.aborted) return this.finishFailed(initial, `上游模型请求中断：${lastModelError}`, sessionId, sessionFile, tokenUsage)
      if (opts.signal.aborted) {
        const cancelled = this.upsert({ ...this.get(initial.id)!, status: 'cancelled', sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: tokenUsage, endedAt: this.now().toISOString() })
        this.deps.bus.emit('task.cancelled', cancelled)
        return cancelled
      }
      const changedFiles = initial.mode === 'coding' ? await gitChangedFiles(initial.workDir) : []
      const finalPatches = initial.mode === 'coding' && patches.length === 0 ? await collectGitDeliveryPatches(initial.workDir) : patches
      const delivery: DeliveryCard = {
        summary: assistantText.trim() || '任务已完成', changedFiles, patches: finalPatches, verifyResults, durationMs: Date.now() - t0,
        tokens: { input: stats.tokens.input, output: stats.tokens.output, total: stats.tokens.total }, costTotal: stats.cost,
        ...(sandbox ? { sandboxMode: sandbox.mode } : {}), sessionId,
      }
      const endedAt = this.now().toISOString()
      const done = this.upsert({ ...this.get(initial.id)!, status: 'completed', sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: tokenUsage, endedAt, delivery })
      this.deps.appender.append({
        id: `task:ended:${initial.id}`, at: endedAt, stream: `ticket:${initial.id}`, type: 'ticket.ended',
        source: { kind: 'system', ref: 'task-runner' }, evidence: [{ kind: 'event', ref: `session:${sessionId}` }], taint: 'trusted',
        payload: { ticketId: initial.id, outcome: 'completed', mode: initial.mode, changedFiles, sessionId },
      })
      this.deps.bus.emit('task.completed', done, endedAt)
      return done
    } catch (err) {
      session.dispose()
      opts.signal.removeEventListener('abort', onAbort)
      return this.finishFailed(initial, err instanceof Error ? err.message : String(err), sm.getSessionId(), sm.getSessionFile())
    } finally {
      if (taskTempDir) { try { rmSync(taskTempDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    }
  }

  private finishFailed(initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string, tokens?: TaskTokenUsage): TaskRecord {
    const endedAt = this.now().toISOString()
    if (this.closed) return { ...initial, status: 'failed', ...(sessionId ? { sessionId } : {}), ...(sessionFile ? { sessionFile } : {}), ...(tokens ? { tokens } : {}), endedAt, error }
    const failed = this.upsert({ ...(this.get(initial.id) ?? initial), status: 'failed', ...(sessionId ? { sessionId } : {}), ...(sessionFile ? { sessionFile } : {}), ...(tokens ? { tokens } : {}), endedAt, error })
    this.deps.appender.append({
      id: `task:failed:${initial.id}`, at: endedAt, stream: `ticket:${initial.id}`, type: 'ticket.ended',
      source: { kind: 'system', ref: 'task-runner' }, evidence: sessionId ? [{ kind: 'event', ref: `session:${sessionId}` }] : [], taint: 'trusted',
      payload: { ticketId: initial.id, outcome: 'failed', error, ...(sessionId ? { sessionId } : {}), ...(tokens ? { tokens } : {}) },
    })
    this.deps.bus.emit('task.failed', failed, endedAt)
    return failed
  }
}
