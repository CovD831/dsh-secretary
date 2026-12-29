/** Codex app-server 常驻双向 JSON-RPC 2.0 驱动：Seatbelt 隔离、暖进程复用、实时 steer/interrupt 与事前审批门禁。 */
import { join } from 'node:path'
import type { PreToolGuardPolicy } from '../../modules/flywheel.ts'
import type { ApprovalMode, Settings } from '../../policy.ts'
import { buildSensitiveStateDenyReadDirs } from '../../workspaces/general-space.ts'
import { buildCapabilityPrompt, resolveCapabilitySandboxOpts } from '../capabilities.ts'
import { acquireConnectorProxyLease, mergeEnvWithProxyLease, type ConnectorProxyLease, type ConnectorProxyServer } from '../connectors/index.ts'
import { buildCodexByokArgs } from '../cli-adapters/codex-adapter.ts'
import { spawnSandboxedCli, type SandboxedCliHandle, type SandboxedCliWaitResult } from '../cli-adapters/sandbox-cli.ts'
import type { AssetPolicyStore } from '../asset-policy.ts'
import { buildCodexHostMcpArgs, prepareExternalThreadContext } from '../local-mcp-bridge.ts'
import type { ProviderManager } from '../providers.ts'
import type { RulingManager } from '../rulings.ts'
import type { SkillRegistry } from '../skill-registry.ts'
import type { ToolRiskOracle } from '../worker-guard.ts'
import {
  asStr, buildCodexUserInput, CodexRpcClient, EMPTY_CODEX_USAGE, extractCodexUsageDelta,
  handleCodexServerRequest, isRec, type CumulativeCodexUsage,
} from './codex-rpc.ts'
import {
  classifyToolCategory, stripProviderModelPrefix, type DirectSessionDriver, type DirectTurnCallbacks,
  type DirectTurnInput, type DirectTurnResult, type ThreadRecord, type ToolCallStatus,
} from './types.ts'

export interface CodexAppServerDriverDeps {
  readonly thread: ThreadRecord; readonly stateDir: string; readonly memoryDir?: string; readonly getSettings: () => Settings
  readonly providers?: ProviderManager; readonly connectorProxy?: ConnectorProxyServer; readonly rulings: RulingManager; readonly skills?: SkillRegistry
  readonly assetPolicy?: AssetPolicyStore; readonly getPreToolPolicy?: () => PreToolGuardPolicy | undefined; readonly getRiskOracle?: () => ToolRiskOracle | undefined
  readonly abortGraceMs?: number
}

interface PendingCodexTurn {
  readonly callbacks: DirectTurnCallbacks; readonly abortController: AbortController
  readonly resolve: (res: DirectTurnResult) => void; readonly resolveDone: () => void; readonly donePromise: Promise<void>
  turnId?: string; assistantText: string; error?: string; aborted: boolean; settled: boolean
}

const DEFAULT_POLICY: PreToolGuardPolicy = { forbiddenGlobs: [], allowedPrefixSets: [], rejectTraversal: true, forbidPatterns: [], commandContractEnforce: false }

export class CodexAppServerDriver implements DirectSessionDriver {
  readonly harness = 'codex' as const
  readonly canSteer = true

  private proc?: SandboxedCliHandle
  private rpc?: CodexRpcClient
  private externalSessionId?: string
  private codexThreadId?: string
  private activeTurn?: PendingCodexTurn
  private abortTimer?: ReturnType<typeof setTimeout>
  private disposed = false
  private proxyLease?: ConnectorProxyLease
  private usageBaseline: CumulativeCodexUsage = EMPTY_CODEX_USAGE
  private readonly itemFilePaths = new Map<string, string[]>()
  private readonly toolStartedAt = new Map<string, { name: string; startedAt: number }>()
  private readonly cmdOutputTails = new Map<string, string>()
  private readonly streamedAgentItems = new Set<string>()

  constructor(private readonly deps: CodexAppServerDriverDeps) { this.externalSessionId = deps.thread.externalSessionId }

  isBusy(): boolean { return Boolean(this.activeTurn) }

  private approvalPolicyFor(settings: Settings): 'untrusted' | 'on-request' {
    const ws = settings.workspaces.find(w => w.id === this.deps.thread.workspaceId)
    const mode: ApprovalMode = ws?.approvalMode ?? settings.approvalMode ?? 'smart-auto'
    return mode === 'always-ask' ? 'untrusted' : 'on-request'
  }

  private async ensureThread(callbacks: DirectTurnCallbacks): Promise<{ rpc: CodexRpcClient; threadId: string }> {
    if (this.proc && this.rpc && this.codexThreadId) { if (this.proc.child?.pid) callbacks.onPgid?.(this.proc.child.pid); return { rpc: this.rpc, threadId: this.codexThreadId } }
    const settings = this.deps.getSettings(), override = settings.harnesses?.overrides?.codex, providerId = this.deps.thread.provider || override?.providerId
    const lease = this.proxyLease ??= acquireConnectorProxyLease(this.deps.connectorProxy, { threadId: this.deps.thread.id, workspaceId: this.deps.thread.workspaceId, workDir: this.deps.thread.workDir, role: 'worker', capabilities: this.deps.thread.capabilities, ...(this.deps.thread.headless ? { headless: true } : {}) })
    const overrideEnv = providerId ? this.deps.providers?.resolveExternalCliEnv(providerId, 'codex', { token: lease?.token, threadId: this.deps.thread.id, workspaceId: this.deps.thread.workspaceId }) : undefined
    const strictIso = this.deps.thread.strictIsolation ?? Boolean(override?.strictIsolation)
    const cliEnv = mergeEnvWithProxyLease(overrideEnv, lease), capSandbox = resolveCapabilitySandboxOpts(this.deps.thread.capabilities)
    const gwOrigin = this.deps.providers?.gateway.getOrigin() ?? this.deps.connectorProxy?.getOrigin()
    const mcpArgs = !strictIso && gwOrigin && lease ? buildCodexHostMcpArgs(gwOrigin) : []
    let procRef: SandboxedCliHandle | undefined
    const rpc = new CodexRpcClient(line => procRef?.writeStdin(line), {
      onNotification: (method, params) => { if (this.rpc === rpc) this.handleNotification(method, params) },
      onServerRequest: (_id, method, params) => handleCodexServerRequest(method, params, { thread: this.deps.thread, settings: this.deps.getSettings(), policy: this.deps.getPreToolPolicy?.() ?? DEFAULT_POLICY, rulings: this.deps.rulings, assetPolicy: this.deps.assetPolicy, headless: this.deps.thread.headless, riskOracle: this.deps.getRiskOracle?.(), callbacks: this.activeTurn?.callbacks, signal: this.activeTurn?.abortController.signal ?? AbortSignal.abort() }, this.itemFilePaths),
    })
    const proc = spawnSandboxedCli({
      harness: 'codex', command: override?.command ?? 'codex', args: ['app-server', '--stdio', ...buildCodexByokArgs(overrideEnv, override?.extraArgs), ...mcpArgs, ...(override?.extraArgs ?? [])],
      workDir: this.deps.thread.workDir, tempDir: join(this.deps.stateDir, 'task-tmp', this.deps.thread.id), extraDenyReadDirs: buildSensitiveStateDenyReadDirs(this.deps.stateDir),
      ...(capSandbox.extraWriteDirs.length ? { extraWriteDirs: capSandbox.extraWriteDirs } : {}), preserveXdgConfig: !strictIso || capSandbox.preserveXdgConfig,
      isolatedHome: override?.isolatedHome, env: cliEnv, stdin: 'pipe', timeoutMs: 60 * 60_000, idleTimeoutMs: 20 * 60_000,
      onStdoutLine: line => rpc.handleLine(line), onPgid: pgid => (this.activeTurn?.callbacks ?? callbacks).onPgid?.(pgid),
    })
    procRef = proc; this.proc = proc; this.rpc = rpc; this.usageBaseline = EMPTY_CODEX_USAGE
    void proc.wait().then(res => this.handleProcessExit(proc, res))

    try {
      await rpc.request('initialize', { clientInfo: { name: 'dsh-secretary', title: 'DSH Secretary', version: '0.1.0' }, capabilities: { experimentalApi: true, requestAttestation: false } })
      rpc.notify('initialized')
      const model = stripProviderModelPrefix(this.deps.thread.model || override?.model, providerId), capPrompt = buildCapabilityPrompt(this.deps.thread.capabilities, this.deps.thread.workDir)
      const devInst = await prepareExternalThreadContext({ memoryDir: this.deps.memoryDir, skills: this.deps.skills, workDir: this.deps.thread.workDir, workspaceId: this.deps.thread.workspaceId, promptHint: this.deps.thread.title, capPrompt, leaseHint: lease?.hint })
      const sandbox = proc.sandboxMode === 'macos-seatbelt' ? 'danger-full-access' : 'workspace-write'
      const common = { cwd: this.deps.thread.workDir, approvalPolicy: this.approvalPolicyFor(settings), sandbox, ...(model ? { model } : {}), ...(devInst ? { developerInstructions: devInst } : {}) }
      const res = this.externalSessionId
        ? await rpc.request('thread/resume', { threadId: this.externalSessionId, ...common })
        : await rpc.request('thread/start', common)
      const tid = (isRec(res) && isRec(res.thread) ? asStr(res.thread.id) : undefined) ?? this.externalSessionId
      if (!tid) throw new Error('codex app-server 未返回 thread.id')
      this.codexThreadId = tid; this.externalSessionId = tid
      const resolvedModel = isRec(res) ? asStr(res.model) : undefined
      callbacks.onSessionMeta({ externalSessionId: tid, ...(resolvedModel ? { model: resolvedModel } : {}) })
      return { rpc, threadId: tid }
    } catch (err) {
      this.resetProcess(proc, true)
      throw err
    }
  }

  private resetProcess(target: SandboxedCliHandle | undefined, terminate: boolean): void {
    if (target && this.proc !== target) return
    const p = this.proc, r = this.rpc
    this.proc = undefined; this.rpc = undefined; this.codexThreadId = undefined
    r?.rejectPending('codex app-server 进程已关闭')
    if (terminate) p?.terminate()
  }

  private settleTurn(turn: PendingCodexTurn, result: DirectTurnResult): void {
    if (turn.settled) return
    turn.settled = true
    if (this.abortTimer) { clearTimeout(this.abortTimer); this.abortTimer = undefined }
    if (this.activeTurn === turn) this.activeTurn = undefined
    turn.resolve(result); turn.resolveDone()
  }

  private handleProcessExit(proc: SandboxedCliHandle, res: SandboxedCliWaitResult): void {
    if (this.proc !== proc) return
    const turn = this.activeTurn
    this.resetProcess(proc, false)
    turn?.callbacks.onPgid?.(null)
    if (!turn) return
    turn.abortController.abort()
    if (turn.aborted || res.aborted) { this.settleTurn(turn, { assistantText: turn.assistantText, aborted: true }); return }
    const errText = res.stderr.trim().slice(0, 300) || `codex app-server 进程退出 (code=${res.exitCode})`
    this.settleTurn(turn, { assistantText: turn.assistantText, error: turn.error ?? errText })
  }

  private handleNotification(method: string, params: unknown): void {
    const turn = this.activeTurn
    if (!turn || !isRec(params)) return
    if (method === 'turn/started' && isRec(params.turn)) { turn.turnId = turn.turnId ?? asStr(params.turn.id); return }
    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '', itemId = asStr(params.itemId)
      if (itemId) this.streamedAgentItems.add(itemId)
      if (delta) { turn.assistantText += delta; turn.callbacks.onAssistantDelta(delta) }
      return
    }
    if (method === 'item/reasoning/textDelta' || method === 'item/reasoning/summaryTextDelta') {
      if (typeof params.delta === 'string' && params.delta) turn.callbacks.onReasoningDelta(params.delta)
      return
    }
    if (method === 'item/commandExecution/outputDelta') {
      const id = asStr(params.itemId), delta = typeof params.delta === 'string' ? params.delta : ''
      if (id && delta) this.cmdOutputTails.set(id, ((this.cmdOutputTails.get(id) ?? '') + delta).slice(-800))
      return
    }
    if (method === 'item/fileChange/patchUpdated') {
      const id = asStr(params.itemId)
      if (id && Array.isArray(params.changes)) {
        this.itemFilePaths.set(id, params.changes.map(c => (isRec(c) ? asStr(c.path) : undefined)).filter((x): x is string => Boolean(x)))
      }
      return
    }
    if (method === 'item/started' && isRec(params.item)) { this.onItemStarted(params.item, turn); return }
    if (method === 'item/completed' && isRec(params.item)) { this.onItemCompleted(params.item, turn); return }
    if (method === 'thread/tokenUsage/updated') {
      const out = extractCodexUsageDelta(params.tokenUsage, this.usageBaseline)
      this.usageBaseline = out.next
      if (out.delta) turn.callbacks.onUsage(out.delta)
      return
    }
    if (method === 'error' && isRec(params.error)) {
      const msg = asStr(params.error.message) ?? 'codex error'
      if (params.willRetry) turn.callbacks.onReasoningDelta(`\n[重试中: ${msg}]`)
      else turn.error = msg
      return
    }
    if (method === 'turn/completed' && isRec(params.turn)) {
      const status = asStr(params.turn.status)
      if (status === 'interrupted' || turn.aborted) this.settleTurn(turn, { assistantText: turn.assistantText, aborted: true })
      else if (status === 'failed') {
        const errMsg = (isRec(params.turn.error) ? asStr(params.turn.error.message) : undefined) ?? turn.error ?? 'codex turn failed'
        this.settleTurn(turn, { assistantText: turn.assistantText, error: errMsg })
      } else this.settleTurn(turn, { assistantText: turn.assistantText, ...(turn.error ? { error: turn.error } : {}) })
    }
  }

  private onItemStarted(item: Record<string, unknown>, turn: PendingCodexTurn): void {
    const type = asStr(item.type), id = asStr(item.id) ?? `cx-${Date.now()}`
    if (type === 'commandExecution') {
      const cmd = asStr(item.command) ?? ''
      this.toolStartedAt.set(id, { name: 'bash', startedAt: Date.now() })
      turn.callbacks.onToolStart({ callId: id, name: 'bash', category: 'bash', summary: cmd.slice(0, 140), inputPreview: JSON.stringify({ command: cmd, cwd: asStr(item.cwd) }).slice(0, 500) })
    } else if (type === 'fileChange') {
      const paths = (Array.isArray(item.changes) ? item.changes.filter(isRec) : []).map(c => asStr(c.path)).filter((x): x is string => Boolean(x))
      if (paths.length) this.itemFilePaths.set(id, paths)
      this.toolStartedAt.set(id, { name: 'apply_patch', startedAt: Date.now() })
      turn.callbacks.onToolStart({ callId: id, name: 'apply_patch', category: 'edit', summary: paths.join(', ').slice(0, 140) || undefined })
    } else if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
      const name = type === 'mcpToolCall' ? `mcp__${asStr(item.server) ?? 'mcp'}__${asStr(item.tool) ?? 'tool'}` : (asStr(item.tool) ?? 'tool')
      this.toolStartedAt.set(id, { name, startedAt: Date.now() })
      turn.callbacks.onToolStart({ callId: id, name, category: type === 'mcpToolCall' ? 'mcp' : classifyToolCategory(name), inputPreview: item.arguments !== undefined ? JSON.stringify(item.arguments).slice(0, 500) : undefined })
    } else if (type === 'webSearch' || type === 'imageView') {
      const name = type === 'webSearch' ? 'web_search' : 'read_image'
      this.toolStartedAt.set(id, { name, startedAt: Date.now() })
      turn.callbacks.onToolStart({ callId: id, name, category: type === 'webSearch' ? 'web' : 'read', summary: asStr(item.query) ?? asStr(item.path) })
    }
  }

  private onItemCompleted(item: Record<string, unknown>, turn: PendingCodexTurn): void {
    const type = asStr(item.type), id = asStr(item.id) ?? ''
    if (type === 'agentMessage') {
      const text = asStr(item.text)
      if (text && (!id || !this.streamedAgentItems.has(id))) { turn.assistantText += text; turn.callbacks.onAssistantDelta(text) }
      return
    }
    const started = this.toolStartedAt.get(id)
    if (!started && type !== 'commandExecution' && type !== 'fileChange' && type !== 'mcpToolCall' && type !== 'dynamicToolCall' && type !== 'webSearch' && type !== 'imageView') return
    const name = started?.name ?? (type === 'commandExecution' ? 'bash' : type === 'fileChange' ? 'apply_patch' : asStr(item.tool) ?? type ?? 'tool')
    const rawStatus = asStr(item.status)
    const status: ToolCallStatus = rawStatus === 'declined' ? 'canceled' : rawStatus === 'failed' || item.success === false || isRec(item.error) ? 'failed' : 'completed'
    const diffPreview = type === 'fileChange' && Array.isArray(item.changes)
      ? item.changes.filter(isRec).map(c => asStr(c.diff) ?? '').filter(Boolean).join('\n').slice(0, 2000) || undefined
      : undefined
    const outputPreview = (asStr(item.aggregatedOutput) ?? this.cmdOutputTails.get(id) ?? (isRec(item.error) ? asStr(item.error.message) : undefined))?.slice(0, 800)
    const durationMs = (typeof item.durationMs === 'number' ? item.durationMs : undefined) ?? (started ? Date.now() - started.startedAt : undefined)
    turn.callbacks.onToolEnd({ callId: id, name, status, ...(outputPreview ? { outputPreview } : {}), ...(diffPreview ? { diffPreview } : {}), ...(durationMs !== undefined ? { durationMs } : {}) })
  }

  async sendTurn(input: DirectTurnInput, callbacks: DirectTurnCallbacks): Promise<DirectTurnResult> {
    if (this.disposed) throw new Error('会话已释放')
    if (this.activeTurn) throw new Error('当前回合尚未结束')
    this.itemFilePaths.clear(); this.toolStartedAt.clear(); this.cmdOutputTails.clear(); this.streamedAgentItems.clear()
    let resolveDone!: () => void
    const donePromise = new Promise<void>(r => { resolveDone = r })
    return new Promise<DirectTurnResult>(resolve => {
      const turn: PendingCodexTurn = { callbacks, abortController: new AbortController(), resolve, resolveDone, donePromise, assistantText: '', aborted: false, settled: false }
      this.activeTurn = turn
      void (async () => {
        try {
          const { rpc, threadId } = await this.ensureThread(callbacks)
          if (turn.aborted) { this.settleTurn(turn, { assistantText: turn.assistantText, aborted: true }); return }
          const settings = this.deps.getSettings(), override = settings.harnesses?.overrides?.codex
          const model = stripProviderModelPrefix(this.deps.thread.model || override?.model, this.deps.thread.provider || override?.providerId)
          const rawEffort = (this.deps.thread.effort || override?.effort)?.trim()
          const effort = rawEffort === 'max' ? 'xhigh' : rawEffort
          const res = await rpc.request('turn/start', {
            threadId, input: buildCodexUserInput(input), cwd: this.deps.thread.workDir, approvalPolicy: this.approvalPolicyFor(settings),
            ...(model ? { model } : {}), ...(effort ? { effort } : {}),
          })
          const tid = isRec(res) && isRec(res.turn) ? asStr(res.turn.id) : undefined
          if (tid) turn.turnId = turn.turnId ?? tid
        } catch (err) {
          this.settleTurn(turn, turn.aborted ? { assistantText: turn.assistantText, aborted: true } : { assistantText: turn.assistantText, error: err instanceof Error ? err.message : String(err) })
        }
      })()
    })
  }

  async steer(text: string): Promise<boolean> {
    const turn = this.activeTurn
    if (this.disposed || !this.rpc || !this.codexThreadId || !turn || !turn.turnId || turn.aborted || turn.settled) return false
    try { await this.rpc.request('turn/steer', { threadId: this.codexThreadId, expectedTurnId: turn.turnId, input: [{ type: 'text', text, text_elements: [] }] }); return true } catch { return false }
  }

  async compact(): Promise<{ readonly ok: boolean; readonly summary?: string }> {
    if (!this.rpc || !this.codexThreadId || this.activeTurn) return { ok: false }
    try {
      const r = await this.rpc.request('thread/compact/start', { threadId: this.codexThreadId }).catch(() => this.rpc!.request('thread/compact', { threadId: this.codexThreadId }))
      const summary = isRec(r) ? asStr(r.summary) : undefined
      return { ok: true, ...(summary ? { summary } : {}) }
    } catch { return { ok: false } }
  }

  async abort(): Promise<boolean> {
    const turn = this.activeTurn
    if (!turn || turn.settled) return false
    if (turn.aborted) { await turn.donePromise; return true }
    turn.aborted = true; turn.abortController.abort()
    if (this.rpc && this.codexThreadId && turn.turnId) {
      void this.rpc.request('turn/interrupt', { threadId: this.codexThreadId, turnId: turn.turnId }, 3000).catch(() => {})
      this.abortTimer = setTimeout(() => {
        if (!turn.settled) { this.resetProcess(this.proc, true); this.settleTurn(turn, { assistantText: turn.assistantText, aborted: true }) }
      }, this.deps.abortGraceMs ?? 1500)
      this.abortTimer.unref?.()
    } else {
      this.resetProcess(this.proc, true)
      this.settleTurn(turn, { assistantText: turn.assistantText, aborted: true })
    }
    await turn.donePromise
    return true
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.abort()
    this.proxyLease?.revoke(); this.proxyLease = undefined
    this.deps.providers?.gateway.revokeByThread(this.deps.thread.id)
    this.resetProcess(this.proc, true)
  }
}
