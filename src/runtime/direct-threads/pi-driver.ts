/** Pi 内置长会话直连驱动：常驻 AgentSession，完整复用 Seatbelt、Deposit 扩展、审批门禁与实时 steer。 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  createAgentSession, createBashToolDefinition, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession, type InlineExtension, type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type { ApprovalMode, Settings } from '../../policy.ts'
import type { SpineAppender } from '../../spine/types.ts'
import { createTraceRecorderExtension } from '../../trace/recorder.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import type { ProviderManager } from '../providers.ts'
import { resolveSessionMcpWiring, shutdownSessionExtensions } from '../mcp-registry.ts'
import type { RulingManager } from '../rulings.ts'
import { createBudgetedReadToolDefinition, createSandboxedBashOperations } from '../sandbox.ts'
import { buildPiSessionSettings, formatPersonalizationPrompt } from '../settings-runtime.ts'
import { buildCapabilityPrompt, resolveCapabilitySandboxOpts } from '../capabilities.ts'
import { buildWorkspacePitfallAppend, createBudgetedSearchToolDefinitions, createContextMaskExtension } from '../worker-context.ts'
import {
  buildCodingEnvPrompt, computeBillableTaskTokens, createWorkerGuardExtension,
  type TaskRecord, type TaskTokenUsage, type ToolRiskOracle,
} from '../worker-guard.ts'
import { formatPromptWithFiles, isRec, previewText, summarizeToolArgs } from './pi-driver-helpers.ts'
import {
  classifyToolCategory, type DirectSessionDriver, type DirectTurnCallbacks,
  type DirectTurnInput, type DirectTurnResult, type ThreadRecord,
} from './types.ts'

export interface PiDirectDriverDeps {
  readonly thread: ThreadRecord
  readonly stateDir: string
  readonly sessionsDir: string
  readonly providers: ProviderManager
  readonly bus: RuntimeEventBus
  readonly appender: SpineAppender
  readonly rulings: RulingManager
  readonly getSettings: () => Settings
  readonly getExtraExtensions?: (ctx: { readonly mode: 'coding'; readonly taskId: string; readonly workDir: string }) => readonly InlineExtension[]
  readonly getExtraSkillPaths?: (ctx: { readonly workDir: string; readonly mode: 'coding' }) => readonly string[]
  readonly getExtraWorkerTools?: (ctx?: { readonly taskId: string; readonly workspaceId?: string }) => readonly ToolDefinition[]
  readonly getRiskOracle?: () => ToolRiskOracle | undefined
}

export class PiDirectDriver implements DirectSessionDriver {
  readonly harness = 'pi' as const
  readonly canSteer = true

  private session?: AgentSession
  private sessionManager?: SessionManager
  private modelKey = ''
  private busy = false
  private activeAbort?: AbortController
  private currentSignal?: AbortSignal
  private currentCallbacks?: DirectTurnCallbacks
  private disposed = false

  constructor(private readonly deps: PiDirectDriverDeps) {}

  isBusy(): boolean { return this.busy }

  private createDynamicSignal(): AbortSignal {
    const self = this
    return {
      get aborted() { return self.currentSignal?.aborted ?? false },
      get reason() { return self.currentSignal?.reason },
      addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) {
        self.currentSignal?.addEventListener(type, listener, options)
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions | boolean) {
        self.currentSignal?.removeEventListener(type, listener, options)
      },
      dispatchEvent(ev: Event) { return self.currentSignal?.dispatchEvent(ev) ?? false },
      throwIfAborted() { self.currentSignal?.throwIfAborted?.() },
      onabort: null,
    } as unknown as AbortSignal
  }

  private async ensureSession(): Promise<AgentSession> {
    const settings = this.deps.getSettings()
    const explicitModel = this.deps.thread.model
      ? this.deps.providers.resolveExplicitModel(this.deps.thread.provider, this.deps.thread.model)
      : undefined
    const resolved = explicitModel
      ? { model: explicitModel }
      : (this.deps.providers.resolveRoleModel('codingWorker', settings)
        ?? this.deps.providers.resolveRoleModel('secretary', settings))
    if (!resolved) {
      throw Object.assign(
        new Error(this.deps.thread.model ? `未找到指定模型 ${this.deps.thread.provider ? `${this.deps.thread.provider}/` : ''}${this.deps.thread.model}` : '尚未配置可用模型接口，请先在「设置」添加模型'),
        { statusCode: 400 },
      )
    }
    const key = `${resolved.model.provider}/${resolved.model.id}@${this.deps.providers.getRevision()}`
    if (this.session) {
      if (this.modelKey !== key) { await this.session.setModel(resolved.model); this.modelKey = key }
      return this.session
    }

    const agentDir = join(this.deps.stateDir, 'agent')
    const taskTempDir = join(this.deps.stateDir, 'task-tmp', this.deps.thread.id)
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(this.deps.sessionsDir, { recursive: true })
    const capSandbox = resolveCapabilitySandboxOpts(this.deps.thread.capabilities)
    const capPrompt = buildCapabilityPrompt(this.deps.thread.capabilities, this.deps.thread.workDir)
    const pitfallPrompt = await buildWorkspacePitfallAppend(join(this.deps.stateDir, 'memory'), this.deps.thread.workspaceId)
    const sandbox = createSandboxedBashOperations(this.deps.thread.workDir, {
      tempDir: taskTempDir,
      ...(capSandbox.extraWriteDirs.length ? { extraWriteDirs: capSandbox.extraWriteDirs } : {}),
      extraDenyReadDirs: [join(this.deps.stateDir, 'connectors'), join(this.deps.stateDir, 'models')],
      ...(capSandbox.preserveXdgConfig ? { preserveXdgConfig: true } : {}),
    })
    const ws = settings.workspaces.find(w => w.id === this.deps.thread.workspaceId)
    const approvalMode: ApprovalMode = ws?.approvalMode ?? settings.approvalMode ?? 'smart-auto'
    const pseudoTask: TaskRecord = {
      id: this.deps.thread.id, title: this.deps.thread.title, mode: 'coding', status: 'running', harness: 'pi',
      workspaceId: this.deps.thread.workspaceId, workDir: this.deps.thread.workDir, editMode: this.deps.thread.editMode,
      prompt: '', createdAt: this.deps.thread.createdAt,
    }
    const skillPaths = this.deps.getExtraSkillPaths?.({ workDir: this.deps.thread.workDir, mode: 'coding' }) ?? []
    const guardReadDirs = [taskTempDir, ...skillPaths.map(p => (p.endsWith('.md') ? dirname(p) : p))]
    const guardExt = createWorkerGuardExtension({
      task: pseudoTask,
      approvalMode,
      verifyCommands: [],
      sandboxOps: sandbox.operations,
      signal: this.createDynamicSignal(),
      bus: this.deps.bus,
      rulings: this.deps.rulings,
      patches: [],
      verifyResults: [],
      extraReadDirs: guardReadDirs,
      setStatus: status => { this.currentCallbacks?.onWaitingApproval?.(status === 'waiting_approval') },
      ...(this.deps.getRiskOracle ? { getRiskOracle: this.deps.getRiskOracle } : {}),
    })
    const mcp = resolveSessionMcpWiring(this.deps.stateDir, 'coding')
    const extraExts = this.deps.getExtraExtensions?.({ mode: 'coding', taskId: this.deps.thread.id, workDir: this.deps.thread.workDir }) ?? []
    const piSettings = SettingsManager.inMemory(buildPiSessionSettings(settings, 'thread')), persPrompt = formatPersonalizationPrompt(settings, 'worker')
    const loader = new DefaultResourceLoader({
      cwd: this.deps.thread.workDir,
      agentDir,
      settingsManager: piSettings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      ...(skillPaths.length ? { additionalSkillPaths: [...skillPaths] } : {}),
      systemPrompt: '你是运行在本地受控工作区的工程协作助手，具备文件读写、搜索与终端执行能力。请先查证再修改，简洁直接汇报结果与文件路径。',
      appendSystemPrompt: [buildCodingEnvPrompt(this.deps.thread.workDir), ...(capPrompt ? [capPrompt] : []), ...(pitfallPrompt ? [pitfallPrompt] : []), ...(persPrompt ? [persPrompt] : [])],
      extensionFactories: [
        createTraceRecorderExtension({ appender: this.deps.appender, streamId: `thread:${this.deps.thread.id}` }),
        createContextMaskExtension(),
        guardExt,
        ...extraExts,
        ...mcp.extensions,
      ],
    })
    await loader.reload()

    const savedFile = this.deps.thread.sessionFile
    const sm = savedFile && existsSync(savedFile)
      ? SessionManager.open(savedFile, this.deps.sessionsDir)
      : SessionManager.create(this.deps.thread.workDir, this.deps.sessionsDir)
    const extraTools = this.deps.getExtraWorkerTools?.({ taskId: this.deps.thread.id, ...(this.deps.thread.workspaceId ? { workspaceId: this.deps.thread.workspaceId } : {}) }) ?? []
    const customTools: ToolDefinition[] = [
      createBashToolDefinition(this.deps.thread.workDir, { operations: sandbox.operations }) as unknown as ToolDefinition,
      createBudgetedReadToolDefinition(this.deps.thread.workDir, 'coding') as unknown as ToolDefinition,
      ...createBudgetedSearchToolDefinitions(this.deps.thread.workDir, 'coding'),
      ...extraTools,
    ]
    const { session } = await createAgentSession({
      cwd: this.deps.thread.workDir,
      agentDir,
      modelRuntime: this.deps.providers.runtime,
      model: resolved.model,
      thinkingLevel: (this.deps.thread.effort === 'max' ? 'xhigh' : this.deps.thread.effort as 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined)
        ?? ('roleConfig' in resolved ? resolved.roleConfig?.thinkingLevel : undefined) ?? 'medium',
      tools: ['read', 'edit', 'write', 'grep', 'find', 'ls', 'bash', ...extraTools.map(t => t.name), ...mcp.extraToolNames],
      customTools,
      resourceLoader: loader,
      sessionManager: sm,
      settingsManager: piSettings,
    })
    if (mcp.enabledCount > 0) await session.bindExtensions({})
    this.session = session
    this.sessionManager = sm
    this.modelKey = key
    this.currentCallbacks?.onSessionMeta({
      sessionId: sm.getSessionId(),
      sessionFile: sm.getSessionFile(),
      ...(!this.deps.thread.provider ? { provider: resolved.model.provider } : {}),
      model: resolved.model.id,
    })
    return session
  }

  async sendTurn(input: DirectTurnInput, callbacks: DirectTurnCallbacks): Promise<DirectTurnResult> {
    if (this.disposed) throw new Error('会话已释放')
    this.busy = true
    const ctrl = new AbortController()
    this.activeAbort = ctrl
    this.currentSignal = ctrl.signal
    this.currentCallbacks = callbacks
    let assistantText = ''
    let needMessageGap = false
    const toolStartedAt = new Map<string, number>()
    let unsub: (() => void) | undefined

    try {
      const session = await this.ensureSession()
      const baseStats = session.getSessionStats()
      unsub = session.subscribe(ev => {
        if (ev.type === 'message_update') {
          const ae = ev.assistantMessageEvent
          if (ae.type === 'text_delta' && ae.delta) {
            if (needMessageGap) {
              if (assistantText.trim().length > 0) assistantText += '\n\n'
              needMessageGap = false
            }
            assistantText += ae.delta
            callbacks.onAssistantDelta(ae.delta)
          } else if (ae.type === 'thinking_delta' && ae.delta) {
            callbacks.onReasoningDelta(ae.delta)
          }
        } else if (ev.type === 'message_end' && (ev as { message?: { role?: unknown } }).message?.role === 'assistant') {
          callbacks.onAssistantMessageEnd?.()
          needMessageGap = true
        } else if (ev.type === 'tool_execution_start') {
          const cid = ev.toolCallId || `tc-${Date.now()}`
          toolStartedAt.set(cid, Date.now())
          callbacks.onToolStart({
            callId: cid,
            name: ev.toolName,
            category: classifyToolCategory(ev.toolName),
            summary: summarizeToolArgs(ev.args),
            inputPreview: previewText(ev.args, 500),
          })
        } else if (ev.type === 'tool_execution_end') {
          const cid = ev.toolCallId || ''
          const started = toolStartedAt.get(cid)
          const diffPreview = isRec(ev.result) && isRec(ev.result.details) && typeof ev.result.details.patch === 'string'
            ? ev.result.details.patch.slice(0, 2000)
            : undefined
          callbacks.onToolEnd({
            callId: cid,
            name: ev.toolName,
            status: ev.isError ? 'failed' : 'completed',
            outputPreview: previewText(ev.result, 800),
            ...(diffPreview ? { diffPreview } : {}),
            ...(started ? { durationMs: Date.now() - started } : {}),
          })
        }
      })

      const images = (input.attachments ?? []).filter(att => att.mimeType.startsWith('image/')).flatMap(att => {
        try {
          const data = readFileSync(att.path).toString('base64')
          return [{ type: 'image' as const, data, mimeType: att.mimeType }]
        } catch { return [] }
      })
      const promptText = formatPromptWithFiles(input)
      await session.prompt(promptText, images.length > 0 ? { images } : undefined)

      const endStats = session.getSessionStats()
      const inputTok = Math.max(0, endStats.tokens.input - baseStats.tokens.input)
      const outputTok = Math.max(0, endStats.tokens.output - baseStats.tokens.output)
      const cacheRead = Math.max(0, endStats.tokens.cacheRead - baseStats.tokens.cacheRead)
      const cacheWrite = Math.max(0, endStats.tokens.cacheWrite - baseStats.tokens.cacheWrite)
      const total = Math.max(0, endStats.tokens.total - baseStats.tokens.total)
      const tokens: TaskTokenUsage = {
        input: inputTok, output: outputTok, cacheRead, cacheWrite, total,
        billable: computeBillableTaskTokens({ input: inputTok, output: outputTok, cacheWrite, total }),
      }
      const costDelta = Math.max(0, endStats.cost - baseStats.cost)
      if (total > 0) callbacks.onUsage(tokens, costDelta)
      return { assistantText, aborted: ctrl.signal.aborted, tokens, costTotal: costDelta }
    } catch (err) {
      if (ctrl.signal.aborted) return { assistantText, aborted: true }
      return { assistantText, error: err instanceof Error ? err.message : String(err) }
    } finally {
      unsub?.()
      this.busy = false
      if (this.activeAbort === ctrl) this.activeAbort = undefined
      if (this.currentSignal === ctrl.signal) this.currentSignal = undefined
      if (this.currentCallbacks === callbacks) this.currentCallbacks = undefined
    }
  }

  async steer(text: string): Promise<boolean> {
    if (!this.session || !this.busy || !this.session.isStreaming) return false
    await this.session.steer(text)
    return true
  }

  async abort(): Promise<boolean> {
    if (!this.busy) return false
    this.activeAbort?.abort()
    await this.session?.abort().catch(() => undefined)
    return true
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.activeAbort?.abort()
    if (this.session) { await shutdownSessionExtensions(this.session); this.session.dispose() }
    this.session = undefined
    this.sessionManager = undefined
    try { rmSync(join(this.deps.stateDir, 'task-tmp', this.deps.thread.id), { recursive: true, force: true }) } catch { /* ignore */ }
  }
}
