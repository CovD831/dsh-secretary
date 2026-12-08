/** 快慢双轨任务调度器：只读轻轨免 Worktree 秒启，编码重轨按策略开 Worktree 或原地修改并生成持久化交付卡。 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  createAgentSession, createBashToolDefinition, DefaultResourceLoader, SessionManager, SettingsManager,
  type InlineExtension, type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type { ApprovalMode, Settings } from '../policy.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'
import { createTraceRecorderExtension } from '../trace/recorder.ts'
import { checkMandateIsolation, provisionWorktree, type WorkspaceDef } from '../workspaces/index.ts'
import type { WorkerHarnessId } from './cli-adapters/types.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { buildDiffCommentReworkPrompt, executeExternalTask, gitChangedFiles } from './external-worker-exec.ts'
import { runIsolatedDiffReview, type IsolatedDiffReviewer } from './isolated-verifier.ts'
import { createInactivityWatchdog, DEFAULT_IDLE_TIMEOUT_MS, type InactivityWatchdog } from './process-control.ts'
import type { ProviderManager } from './providers.ts'
import type { RulingManager } from './rulings.ts'
import { createSandboxedBashOperations } from './sandbox.ts'
import {
  buildCodingEnvPrompt, computeBillableTaskTokens, createWorkerGuardExtension, READONLY_SPEED_PROMPT, TRANSIENT_STREAM_ERR_RE,
  type DeliveryCard, type DiffLineComment, type TaskMode, type TaskRecord, type TaskTokenUsage, type ToolRiskOracle, type VerifyCommandOutcome,
} from './worker-guard.ts'
import { collectGitDeliveryPatches } from './worktree-delivery.ts'

export { filterTransientChangedFiles, gitChangedFiles } from './external-worker-exec.ts'
export { computeBillableTaskTokens, type DeliveryCard, type DiffLineComment, type TaskMode, type TaskRecord, type TaskStatus, type TaskTokenUsage, type ToolRiskOracle, type VerifyCommandOutcome } from './worker-guard.ts'

const KV_TASKS = 'v3-tasks'
const DEFAULT_MAX_TURNS = { readonly: 10, coding: 35 } as const
const MAX_CONSECUTIVE_TOOL_ERRORS = 5
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

export interface StartTaskInput {
  readonly mode: TaskMode; readonly title: string; readonly prompt: string
  readonly workspaceId?: string; readonly workItemId?: string; readonly harness?: WorkerHarnessId
  readonly cwd?: string; readonly editMode?: 'worktree' | 'in-place'
  readonly verifyCommands?: readonly string[]; readonly declaredPaths?: readonly string[]
  readonly maxTokens?: number; readonly maxTurns?: number; readonly idleTimeoutMs?: number; readonly parentSessionFile?: string
}

export interface TaskRunnerDeps {
  readonly stateDir: string; readonly sessionsDir: string; readonly store: StateStore
  readonly appender: SpineAppender; readonly bus: RuntimeEventBus
  readonly providers: ProviderManager; readonly rulings: RulingManager; readonly getSettings: () => Settings
  readonly getExtraExtensions?: (ctx: { readonly mode: TaskMode; readonly taskId: string; readonly workDir: string; readonly declaredPaths?: readonly string[]; readonly taskPrompt?: string; readonly runDiffReview?: IsolatedDiffReviewer }) => readonly InlineExtension[]
  readonly getExtraExtensionPaths?: () => readonly string[]; readonly getExtraSkillPaths?: () => readonly string[]
  readonly getRiskOracle?: () => ToolRiskOracle | undefined; readonly idleTimeoutMs?: number; readonly now?: () => Date
}

interface LaunchExtra {
  readonly verifyCommands?: readonly string[]; readonly approvalMode?: ApprovalMode; readonly maxTokens?: number; readonly maxTurns?: number
  readonly idleTimeoutMs?: number; readonly parentSessionFile?: string; readonly declaredPaths?: readonly string[]
  readonly resumePrompt?: string; readonly resumeExternalSessionId?: string
}
interface ExecuteOpts extends LaunchExtra { readonly approvalMode: ApprovalMode; readonly verifyCommands: readonly string[]; readonly signal: AbortSignal; readonly maxTurns: number }

export class TaskRunner {
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly activePromises = new Map<string, Promise<TaskRecord>>()
  private readonly shutdownCtrl = new AbortController()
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
    this.shutdownCtrl.abort()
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
    const endedAt = this.now().toISOString()
    let changed = 0
    const next = this.load().map(t => {
      if ((t.status !== 'running' && t.status !== 'queued' && t.status !== 'waiting_approval') || this.activeControllers.has(t.id)) return t
      changed += 1; return { ...t, status: 'cancelled' as const, endedAt, error: t.error ?? '服务重启，原后台任务已中断' }
    })
    if (changed > 0) this.save(next)
    return changed
  }

  patchRecord(id: string, patch: Partial<TaskRecord>): TaskRecord | undefined {
    const cur = this.get(id)
    if (!cur) return undefined
    const updated = this.upsert({ ...cur, ...patch }); this.deps.bus.emit('task.updated', updated); return updated
  }

  private appendTicketEvent(id: string, at: string, ticketId: string, type: 'ticket.created' | 'ticket.ended', payload: Record<string, unknown>, evidence: readonly { readonly kind: 'event'; readonly ref: string }[] = []): void {
    this.deps.appender.append({ id, at, stream: `ticket:${ticketId}`, type, source: { kind: 'system', ref: 'task-runner' }, evidence, taint: 'trusted', payload })
  }

  async start(input: StartTaskInput): Promise<TaskRecord> {
    const settings = this.deps.getSettings()
    if (input.workspaceId && !this.resolveWorkspace(input.workspaceId)) {
      const avail = settings.workspaces.map(w => w.id).join(', ')
      throw httpErr(400, `找不到工作区 "${input.workspaceId}"${avail ? `（当前可用：${avail}）` : '（尚未配置任何工作区）'}`)
    }
    const ws = this.resolveWorkspace(input.workspaceId), baseWorkDir = input.cwd ?? ws?.repository
    if (!baseWorkDir) throw httpErr(400, '未指定工作目录且尚未在「设置」中配置工作区')
    if (input.mode === 'coding' && ws) {
      const iso = checkMandateIsolation('local-write', ws)
      if (iso.kind === 'deny') throw httpErr(403, iso.blockers.join('; '))
    }
    const id = `tk-${randomUUID().slice(0, 10)}`, createdAt = this.now().toISOString()
    const resolvedEditMode: TaskRecord['editMode'] = input.mode === 'readonly' ? 'readonly' : (input.editMode ?? ws?.editMode ?? 'worktree')
    let workDir = baseWorkDir, branch: string | undefined
    if (resolvedEditMode === 'worktree') {
      if (!ws) throw httpErr(400, 'worktree 模式需要已注册的 Git 工作区')
      const wtDir = join(this.deps.stateDir, 'worktrees', id)
      const prov = await provisionWorktree({ ticketId: id, workspace: ws, executionName: id, targetDir: wtDir, appender: this.deps.appender })
      workDir = wtDir; branch = prov.branch
    }
    const harness: WorkerHarnessId = input.harness ?? settings.harnesses?.defaults?.[input.mode] ?? 'pi'
    const initial: TaskRecord = {
      id, mode: input.mode, title: input.title, prompt: input.prompt, harness, workDir, editMode: resolvedEditMode, status: 'running', createdAt,
      ...(input.workItemId ? { workItemId: input.workItemId } : {}), ...(ws ? { workspaceId: ws.id } : {}), ...(branch ? { branch } : {}),
    }
    this.upsert(initial)
    this.appendTicketEvent(`task:started:${id}`, createdAt, id, 'ticket.created', { ticketId: id, mode: input.mode, editMode: resolvedEditMode, workspace: ws?.id })
    this.deps.bus.emit('task.started', initial, createdAt)
    return this.launchExecution(initial, ws, input)
  }

  async commentAndRework(taskId: string, input: { readonly path: string; readonly line: number; readonly comment: string }): Promise<TaskRecord> {
    const cur = this.get(taskId)
    if (!cur) throw httpErr(404, `未找到任务: ${taskId}`)
    if (cur.editMode !== 'worktree' || !cur.branch || cur.worktreeMergedAt || cur.worktreeCleanedAt) throw httpErr(400, '仅未合并且未清理的 worktree 任务支持行内批注返工')
    if (!existsSync(cur.workDir)) throw httpErr(400, '任务 worktree 目录不存在')
    const relPath = input.path.trim(), text = input.comment.trim()
    if (!relPath || relPath.startsWith('/') || /[\r\n\0]/.test(relPath) || relPath.split(/[\\/]+/).includes('..')) throw httpErr(400, '批注路径非法，必须为工作区内的相对路径')
    if (!Number.isInteger(input.line) || input.line <= 0) throw httpErr(400, '批注行号必须为正整数')
    if (!text) throw httpErr(400, '批注内容不能为空')
    if (this.activeControllers.has(taskId)) throw httpErr(409, '任务仍在运行中，请等待完成后再批注')
    const note: DiffLineComment = { id: `cmt-${randomUUID().slice(0, 8)}`, path: relPath, line: input.line, comment: text, at: this.now().toISOString() }
    const { endedAt: _e, error: _err, ...rest } = cur
    const updated: TaskRecord = { ...rest, comments: [...(cur.comments ?? []), note], reworkCount: (cur.reworkCount ?? 0) + 1, status: 'running' }
    this.upsert(updated); this.deps.bus.emit('task.updated', updated)
    return this.launchExecution(updated, this.resolveWorkspace(cur.workspaceId), {
      resumePrompt: buildDiffCommentReworkPrompt(note, cur.prompt), ...(cur.externalSessionId ? { resumeExternalSessionId: cur.externalSessionId } : {}),
    })
  }

  private launchExecution(rec: TaskRecord, ws: WorkspaceDef | undefined, extra: LaunchExtra): TaskRecord {
    const settings = this.deps.getSettings(), ctrl = new AbortController()
    this.activeControllers.set(rec.id, ctrl)
    const verifyCommands = rec.mode === 'coding' ? (extra.verifyCommands?.length ? extra.verifyCommands : (ws?.verifyCommands ?? [])) : []
    const maxTokens = extra.maxTokens ?? settings.maxTaskTokens
    const promise = this.execute(rec, {
      ...extra, approvalMode: ws?.approvalMode ?? settings.approvalMode, verifyCommands, signal: ctrl.signal,
      maxTurns: extra.maxTurns ?? DEFAULT_MAX_TURNS[rec.mode], ...(maxTokens ? { maxTokens } : {}),
    }).finally(() => { this.activeControllers.delete(rec.id); this.activePromises.delete(rec.id) })
    this.activePromises.set(rec.id, promise); return rec
  }

  private async execute(initial: TaskRecord, opts: ExecuteOpts): Promise<TaskRecord> {
    const reviewSignal = AbortSignal.any([opts.signal, this.shutdownCtrl.signal])
    const runDiffReview: IsolatedDiffReviewer = req => runIsolatedDiffReview({
      ...req, stateDir: this.deps.stateDir, providers: this.deps.providers, getSettings: this.deps.getSettings, signal: reviewSignal,
    })
    const configuredIdleMs = opts.idleTimeoutMs ?? this.deps.idleTimeoutMs
    if (initial.harness && initial.harness !== 'pi') {
      const rev = this.deps.getSettings().harnesses?.defaults?.diffReview
      return executeExternalTask({
        task: initial, prompt: opts.resumePrompt ?? initial.prompt, verifyCommands: opts.verifyCommands, signal: opts.signal,
        ...(configuredIdleMs !== undefined ? { idleTimeoutMs: configuredIdleMs } : {}),
        stateDir: this.deps.stateDir, bus: this.deps.bus, appender: this.deps.appender, getSettings: this.deps.getSettings, providers: this.deps.providers,
        getTask: id => this.get(id), upsert: r => this.upsert(r), finishFailed: (...a) => this.finishFailed(...a),
        isClosed: () => this.closed, now: this.now,
        ...(opts.resumeExternalSessionId ? { resumeSessionId: opts.resumeExternalSessionId } : {}),
        ...(rev && this.deps.providers.resolveRoleModel('fastWorker', this.deps.getSettings()) ? { runDiffReview } : {}),
      })
    }
    const t0 = Date.now()
    const resolved = this.deps.providers.resolveRoleModel(initial.mode === 'readonly' ? 'fastWorker' : 'codingWorker', this.deps.getSettings())
    if (!resolved) return this.finishFailed(initial, '未配置可用模型接口，请先通过 /api/providers 添加模型')

    const patches: Array<{ path: string; patch: string }> = [], verifyResults: VerifyCommandOutcome[] = []
    const taskTempDir = initial.mode === 'coding' ? join(this.deps.stateDir, 'task-tmp', initial.id) : undefined
    const sandbox = initial.mode === 'coding' ? createSandboxedBashOperations(initial.workDir, { ...(taskTempDir ? { tempDir: taskTempDir } : {}) }) : undefined
    const sandboxedBash = sandbox ? createBashToolDefinition(initial.workDir, { operations: sandbox.operations }) : undefined
    let activeWatchdog: InactivityWatchdog | undefined
    const guardExt = createWorkerGuardExtension({
      task: initial, approvalMode: opts.approvalMode, verifyCommands: opts.verifyCommands,
      ...(sandbox ? { sandboxOps: sandbox.operations } : {}), signal: opts.signal,
      bus: this.deps.bus, rulings: this.deps.rulings, patches, verifyResults,
      setStatus: status => { this.upsert({ ...this.get(initial.id)!, status }); if (status === 'waiting_approval') activeWatchdog?.pause(); else if (status === 'running') activeWatchdog?.touch() },
      ...(this.deps.getRiskOracle ? { getRiskOracle: this.deps.getRiskOracle } : {}),
    })

    const agentDir = join(this.deps.stateDir, 'agent')
    mkdirSync(agentDir, { recursive: true }); mkdirSync(this.deps.sessionsDir, { recursive: true })
    const piSettings = SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: true, maxRetries: 3 } })
    const extraExts = this.deps.getExtraExtensions?.({
      mode: initial.mode, taskId: initial.id, workDir: initial.workDir,
      ...(opts.declaredPaths ? { declaredPaths: opts.declaredPaths } : {}),
      ...(initial.mode === 'coding' ? { taskPrompt: initial.prompt, runDiffReview } : {}),
    }) ?? []
    const extraExtPaths = [...(this.deps.getExtraExtensionPaths?.() ?? [])], extraSkillPaths = [...(this.deps.getExtraSkillPaths?.() ?? [])]
    const hasSettleHooks = extraExts.length > 0 || (initial.mode === 'coding' && opts.verifyCommands.length > 0)
    const settlePauseExt: InlineExtension = { name: 'v3-settle-pause', hidden: true, factory: pi => { pi.on('agent_before_settle', () => { activeWatchdog?.pause(); return undefined }) } }
    const settleResumeExt: InlineExtension = { name: 'v3-settle-resume', hidden: true, factory: pi => { pi.on('agent_before_settle', () => { if (!opts.signal.aborted) activeWatchdog?.touch(); return undefined }) } }
    const loader = new DefaultResourceLoader({
      cwd: initial.workDir, agentDir, settingsManager: piSettings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      ...(extraExtPaths.length ? { additionalExtensionPaths: extraExtPaths } : {}), ...(extraSkillPaths.length ? { additionalSkillPaths: extraSkillPaths } : {}),
      appendSystemPrompt: [initial.mode === 'readonly' ? READONLY_SPEED_PROMPT : buildCodingEnvPrompt(initial.workDir)],
      extensionFactories: [...(hasSettleHooks ? [settlePauseExt] : []), createTraceRecorderExtension({ appender: this.deps.appender, streamId: `ticket:${initial.id}` }), ...extraExts, guardExt, ...(hasSettleHooks ? [settleResumeExt] : [])],
    })
    await loader.reload()
    const canResume = Boolean(opts.resumePrompt && initial.sessionFile && existsSync(initial.sessionFile))
    const sm = canResume ? SessionManager.open(initial.sessionFile!, this.deps.sessionsDir) : SessionManager.create(initial.workDir, this.deps.sessionsDir)
    if (!canResume) sm.newSession({ ...(opts.parentSessionFile ? { parentSession: opts.parentSessionFile } : {}) })
    const thinkingLevel = resolved.roleConfig?.thinkingLevel ?? 'low'
    const { session } = await createAgentSession({
      cwd: initial.workDir, agentDir, modelRuntime: this.deps.providers.runtime, model: resolved.model, ...(thinkingLevel ? { thinkingLevel } : {}),
      tools: initial.mode === 'readonly' ? ['read', 'grep', 'find', 'ls'] : ['read', 'edit', 'write', 'grep', 'find', 'ls', 'bash'],
      ...(sandboxedBash ? { customTools: [sandboxedBash as unknown as ToolDefinition] } : {}),
      resourceLoader: loader, sessionManager: sm, settingsManager: piSettings,
    })
    const onAbort = () => { void session.abort() }
    opts.signal.addEventListener('abort', onAbort, { once: true })
    let assistantText = '', turns = 0, consecutiveErrors = 0, breakerReason: string | undefined, lastModelError: string | undefined
    const idleMs = configuredIdleMs ?? DEFAULT_IDLE_TIMEOUT_MS[initial.mode]
    const watchdog = activeWatchdog = createInactivityWatchdog({
      idleMs,
      onTimeout: () => { if (!breakerReason && !opts.signal.aborted) { breakerReason = `任务静默无进展超过 ${idleMs}ms（inactivity timeout），已自动中止`; void session.abort() } },
    })
    session.subscribe(ev => {
      if (ev.type === 'message_update' || ev.type === 'tool_execution_start' || ev.type === 'tool_execution_end' || ev.type === 'turn_end') watchdog.touch()
      if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') assistantText += ev.assistantMessageEvent.delta
      else if (ev.type === 'message_end' && ev.message.role === 'assistant') lastModelError = ev.message.stopReason === 'error' ? (ev.message.errorMessage?.trim() || '模型请求异常中断') : undefined
      else if (ev.type === 'auto_retry_end' && !ev.success && ev.finalError) lastModelError = ev.finalError.trim()
      else if (ev.type === 'tool_execution_start') this.deps.bus.emit('task.tool', { id: initial.id, phase: 'start', toolName: ev.toolName, toolCallId: ev.toolCallId })
      else if (ev.type === 'tool_execution_end') {
        this.deps.bus.emit('task.tool', { id: initial.id, phase: 'end', toolName: ev.toolName, toolCallId: ev.toolCallId, isError: ev.isError, durationMs: ev.durationMs })
        consecutiveErrors = ev.isError ? consecutiveErrors + 1 : 0
        if (!breakerReason && consecutiveErrors >= MAX_CONSECUTIVE_TOOL_ERRORS) { breakerReason = `连续 ${consecutiveErrors} 次工具调用报错或被拦截，已自动熔断防止死循环`; void session.abort() }
      } else if (ev.type === 'turn_end' && !breakerReason) {
        turns += 1
        const tok = session.getSessionStats().tokens, billable = computeBillableTaskTokens(tok)
        if (opts.maxTokens && billable > opts.maxTokens) breakerReason = `任务非缓存 Token 消耗 (${billable}，含缓存总计 ${tok.total}) 超过预算上限 (${opts.maxTokens})，已自动熔断止损`
        else if (turns >= opts.maxTurns) breakerReason = `任务执行已达轮次上限 (${opts.maxTurns} 轮)，已自动熔断止损`
        if (breakerReason) void session.abort()
      }
    })
    let disposed = false
    const cleanupSession = () => { if (!disposed) { disposed = true; watchdog.stop(); opts.signal.removeEventListener('abort', onAbort); session.dispose() } }
    try {
      await session.prompt(opts.resumePrompt ?? initial.prompt)
      if (lastModelError && !breakerReason && !opts.signal.aborted && TRANSIENT_STREAM_ERR_RE.test(lastModelError) && turns < opts.maxTurns - 2) {
        lastModelError = undefined; watchdog.touch()
        await session.prompt('[系统恢复] 上一轮上游模型连接意外中断，请基于当前工作区现状继续完成剩余修改、补单测并跑通验证后结单。')
      }
      const sessionId = sm.getSessionId(), sessionFile = sm.getSessionFile(), stats = session.getSessionStats(), st = stats.tokens
      const tokenUsage: TaskTokenUsage = { input: st.input, output: st.output, cacheRead: st.cacheRead, cacheWrite: st.cacheWrite, billable: computeBillableTaskTokens(st), total: st.total }
      cleanupSession()
      if (this.closed) return { ...initial, status: 'cancelled', sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: tokenUsage, endedAt: this.now().toISOString() }
      if (breakerReason) return this.finishFailed(initial, breakerReason, sessionId, sessionFile, tokenUsage)
      if (lastModelError && !opts.signal.aborted) return this.finishFailed(initial, `上游模型请求中断：${lastModelError}`, sessionId, sessionFile, tokenUsage)
      if (opts.signal.aborted) {
        const cancelled = this.upsert({ ...this.get(initial.id)!, status: 'cancelled', sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: tokenUsage, endedAt: this.now().toISOString() })
        this.deps.bus.emit('task.cancelled', cancelled); return cancelled
      }
      const changedFiles = initial.mode === 'coding' ? await gitChangedFiles(initial.workDir) : []
      const finalPatches = initial.mode === 'coding' && patches.length === 0 ? await collectGitDeliveryPatches(initial.workDir) : patches
      const delivery: DeliveryCard = {
        summary: assistantText.trim() || '任务已完成', changedFiles, patches: finalPatches, verifyResults, durationMs: Date.now() - t0,
        tokens: { input: st.input, output: st.output, total: st.total }, costTotal: stats.cost, ...(sandbox ? { sandboxMode: sandbox.mode } : {}), sessionId,
      }
      const endedAt = this.now().toISOString(), done = this.upsert({ ...this.get(initial.id)!, status: 'completed', sessionId, ...(sessionFile ? { sessionFile } : {}), tokens: tokenUsage, endedAt, delivery })
      this.appendTicketEvent(`task:ended:${initial.id}${initial.reworkCount ? `:r${initial.reworkCount}` : ''}`, endedAt, initial.id, 'ticket.ended', { ticketId: initial.id, outcome: 'completed', mode: initial.mode, changedFiles, sessionId }, [{ kind: 'event', ref: `session:${sessionId}` }])
      this.deps.bus.emit('task.completed', done, endedAt); return done
    } catch (err) {
      cleanupSession()
      return this.finishFailed(initial, breakerReason ?? (err instanceof Error ? err.message : String(err)), sm.getSessionId(), sm.getSessionFile())
    } finally {
      watchdog.stop(); cleanupSession()
      if (taskTempDir) { try { rmSync(taskTempDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    }
  }

  private finishFailed(initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string, tokens?: TaskTokenUsage): TaskRecord {
    const endedAt = this.now().toISOString()
    const base = { ...(sessionId ? { sessionId } : {}), ...(sessionFile ? { sessionFile } : {}), ...(tokens ? { tokens } : {}), endedAt, error }
    if (this.closed) return { ...initial, status: 'failed', ...base }
    const failed = this.upsert({ ...(this.get(initial.id) ?? initial), status: 'failed', ...base })
    this.appendTicketEvent(`task:failed:${initial.id}${initial.reworkCount ? `:r${initial.reworkCount}` : ''}`, endedAt, initial.id, 'ticket.ended', { ticketId: initial.id, outcome: 'failed', error, ...(sessionId ? { sessionId } : {}), ...(tokens ? { tokens } : {}) }, sessionId ? [{ kind: 'event', ref: `session:${sessionId}` }] : [])
    this.deps.bus.emit('task.failed', failed, endedAt); return failed
  }
}
