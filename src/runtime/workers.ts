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
import type { ProviderManager } from './providers.ts'
import type { RulingManager } from './rulings.ts'
import { createSandboxedBashOperations } from './sandbox.ts'
import {
  createWorkerGuardExtension,
  type DeliveryCard, type TaskMode, type TaskRecord, type ToolRiskOracle, type VerifyCommandOutcome,
} from './worker-guard.ts'
import { collectGitDeliveryPatches } from './worktree-delivery.ts'

export type { DeliveryCard, TaskMode, TaskRecord, TaskStatus, ToolRiskOracle, VerifyCommandOutcome } from './worker-guard.ts'

const execFileAsync = promisify(execFile)
const KV_TASKS = 'v3-tasks'
const READONLY_SPEED_PROMPT = [
  '只读快速侦察模式（必须严控轮次与 Token）：',
  '1. 总工具调用控制在 3–5 轮内快速收束，先用 1 轮 ls/find 掌握目录结构，再用 grep 定位或 read 查看关键文件前 80–120 行，严禁整文件通读超过 300 行的大文件。',
  '2. 严禁访问工作区之外的上级目录（如 ..）或敏感凭据文件。',
  '3. 按 80% ASD-STE100 规范输出客观事实清单（核心结论、模块职责与精确文件路径/行号、关键依赖与风险），禁止客套废话与整段源码粘贴。',
].join('\n')

export interface StartTaskInput {
  readonly mode: TaskMode
  readonly title: string
  readonly prompt: string
  readonly workspaceId?: string
  readonly cwd?: string
  readonly editMode?: 'worktree' | 'in-place'
  readonly verifyCommands?: readonly string[]
  readonly maxTokens?: number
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
  readonly getExtraExtensions?: (ctx: { readonly mode: TaskMode; readonly taskId: string; readonly workDir: string }) => readonly InlineExtension[]
  readonly getExtraExtensionPaths?: () => readonly string[]
  readonly getExtraSkillPaths?: () => readonly string[]
  readonly getRiskOracle?: () => ToolRiskOracle | undefined
  readonly now?: () => Date
}

async function gitChangedFiles(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', timeout: 5000 })
    return stdout.split(/\r?\n/).filter(Boolean).map(l => l.slice(3).trim()).filter(Boolean)
  } catch {
    return []
  }
}

export class TaskRunner {
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly activePromises = new Map<string, Promise<TaskRecord>>()
  private readonly now: () => Date

  constructor(private readonly deps: TaskRunnerDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  private load(): TaskRecord[] {
    return this.deps.store.getRaw<TaskRecord[]>(KV_TASKS) ?? []
  }

  private save(items: readonly TaskRecord[]): void {
    this.deps.store.setRaw(KV_TASKS, items.length > 200 ? items.slice(items.length - 200) : items)
  }

  private upsert(rec: TaskRecord): TaskRecord {
    const items = this.load()
    const idx = items.findIndex(t => t.id === rec.id)
    if (idx >= 0) items[idx] = rec
    else items.push(rec)
    this.save(items)
    return rec
  }

  list(): TaskRecord[] { return this.load() }
  get(id: string): TaskRecord | undefined { return this.load().find(t => t.id === id) }
  async waitFor(id: string): Promise<TaskRecord | undefined> { return this.activePromises.get(id) ?? this.get(id) }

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

  cancel(id: string): boolean {
    const ctrl = this.activeControllers.get(id)
    if (!ctrl) return false
    ctrl.abort()
    return true
  }

  private resolveWorkspace(id?: string): WorkspaceDef | undefined {
    const list = this.deps.getSettings().workspaces
    return id ? list.find(w => w.id === id) : list[0]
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

    const promise = this.execute(initial, { approvalMode, verifyCommands, signal: ctrl.signal, parentSessionFile: input.parentSessionFile, ...(maxTokens ? { maxTokens } : {}) })
      .finally(() => { this.activeControllers.delete(id); this.activePromises.delete(id) })
    this.activePromises.set(id, promise)
    return initial
  }

  private async execute(
    initial: TaskRecord,
    opts: { readonly approvalMode: ApprovalMode; readonly verifyCommands: readonly string[]; readonly signal: AbortSignal; readonly parentSessionFile?: string; readonly maxTokens?: number },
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
    const piSettings = SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: true, maxRetries: 2 } })
    const extraExts = this.deps.getExtraExtensions?.({ mode: initial.mode, taskId: initial.id, workDir: initial.workDir }) ?? []
    const extraExtPaths = [...(this.deps.getExtraExtensionPaths?.() ?? [])]
    const extraSkillPaths = [...(this.deps.getExtraSkillPaths?.() ?? [])]
    const loader = new DefaultResourceLoader({
      cwd: initial.workDir, agentDir, settingsManager: piSettings,
      noExtensions: true, ...(extraExtPaths.length ? { additionalExtensionPaths: extraExtPaths } : {}),
      noSkills: true, ...(extraSkillPaths.length ? { additionalSkillPaths: extraSkillPaths } : {}),
      noPromptTemplates: true, noThemes: true, noContextFiles: true,
      ...(initial.mode === 'readonly' ? { appendSystemPrompt: [READONLY_SPEED_PROMPT] } : {}),
      // 顺序：轨迹采集最先（确保被任何扩展拦截的 call 仍记录 input）→ 用户热插拔模块（确定性先拦省掉无效审批）→ 宿主硬红线与人工审批守卫兜底（同时防模块 patch 绕过红线）
      extensionFactories: [createTraceRecorderExtension({ appender: this.deps.appender, streamId: `ticket:${initial.id}` }), ...extraExts, guardExt],
    })
    await loader.reload()

    const sm = SessionManager.create(initial.workDir, this.deps.sessionsDir)
    sm.newSession({ ...(opts.parentSessionFile ? { parentSession: opts.parentSessionFile } : {}) })
    const thinkingLevel = resolved.roleConfig?.thinkingLevel ?? (initial.mode === 'readonly' ? 'low' : undefined)
    const { session } = await createAgentSession({
      cwd: initial.workDir, agentDir, modelRuntime: this.deps.providers.runtime, model: resolved.model,
      ...(thinkingLevel ? { thinkingLevel } : {}),
      tools: initial.mode === 'readonly' ? ['read', 'grep', 'find', 'ls'] : ['read', 'edit', 'write', 'grep', 'find', 'ls', 'bash'],
      ...(sandboxedBash ? { customTools: [sandboxedBash as unknown as ToolDefinition] } : {}),
      resourceLoader: loader, sessionManager: sm, settingsManager: piSettings,
    })

    const onAbort = () => { void session.abort() }
    opts.signal.addEventListener('abort', onAbort, { once: true })
    let assistantText = ''
    let budgetExceeded: { total: number; limit: number } | undefined
    session.subscribe(ev => {
      if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') assistantText += ev.assistantMessageEvent.delta
      else if (ev.type === 'tool_execution_start') this.deps.bus.emit('task.tool', { id: initial.id, phase: 'start', toolName: ev.toolName, toolCallId: ev.toolCallId })
      else if (ev.type === 'tool_execution_end') this.deps.bus.emit('task.tool', { id: initial.id, phase: 'end', toolName: ev.toolName, toolCallId: ev.toolCallId, isError: ev.isError, durationMs: ev.durationMs })
      else if (ev.type === 'turn_end' && opts.maxTokens && !budgetExceeded) {
        const total = session.getSessionStats().tokens.total
        if (total > opts.maxTokens) {
          budgetExceeded = { total, limit: opts.maxTokens }
          void session.abort()
        }
      }
    })

    try {
      await session.prompt(initial.prompt)
      const sessionId = sm.getSessionId(), sessionFile = sm.getSessionFile(), stats = session.getSessionStats()
      session.dispose()
      opts.signal.removeEventListener('abort', onAbort)
      if (budgetExceeded) {
        return this.finishFailed(initial, `任务 Token 消耗 (${budgetExceeded.total}) 超过预算上限 (${budgetExceeded.limit})，已自动熔断止损`, sessionId, sessionFile)
      }
      if (opts.signal.aborted) {
        const cancelled = this.upsert({ ...this.get(initial.id)!, status: 'cancelled', sessionId, ...(sessionFile ? { sessionFile } : {}), endedAt: this.now().toISOString() })
        this.deps.bus.emit('task.cancelled', cancelled)
        return cancelled
      }
      const changedFiles = initial.mode === 'coding' ? await gitChangedFiles(initial.workDir) : []
      const finalPatches = initial.mode === 'coding' && patches.length === 0
        ? await collectGitDeliveryPatches(initial.workDir)
        : patches
      const delivery: DeliveryCard = {
        summary: assistantText.trim() || '任务已完成', changedFiles, patches: finalPatches, verifyResults, durationMs: Date.now() - t0,
        tokens: { input: stats.tokens.input, output: stats.tokens.output, total: stats.tokens.total }, costTotal: stats.cost,
        ...(sandbox ? { sandboxMode: sandbox.mode } : {}), sessionId,
      }
      const endedAt = this.now().toISOString()
      const done = this.upsert({ ...this.get(initial.id)!, status: 'completed', sessionId, ...(sessionFile ? { sessionFile } : {}), endedAt, delivery })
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

  private finishFailed(initial: TaskRecord, error: string, sessionId?: string, sessionFile?: string): TaskRecord {
    const endedAt = this.now().toISOString()
    const failed = this.upsert({ ...this.get(initial.id)!, status: 'failed', ...(sessionId ? { sessionId } : {}), ...(sessionFile ? { sessionFile } : {}), endedAt, error })
    this.deps.appender.append({
      id: `task:failed:${initial.id}`, at: endedAt, stream: `ticket:${initial.id}`, type: 'ticket.ended',
      source: { kind: 'system', ref: 'task-runner' }, evidence: sessionId ? [{ kind: 'event', ref: `session:${sessionId}` }] : [], taint: 'trusted',
      payload: { ticketId: initial.id, outcome: 'failed', error, ...(sessionId ? { sessionId } : {}) },
    })
    this.deps.bus.emit('task.failed', failed, endedAt)
    return failed
  }
}
