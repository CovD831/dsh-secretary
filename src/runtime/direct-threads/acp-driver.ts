/** 常驻治理化 ACP 长会话驱动：暖进程复用、session/cancel 优雅中断、RulingManager 审批与 L2 MCP 投影。 */
import { join } from 'node:path'
import type { PreToolGuardPolicy } from '../../modules/flywheel.ts'
import type { Settings } from '../../policy.ts'
import { buildSensitiveStateDenyReadDirs } from '../../workspaces/general-space.ts'
import { resolveCapabilitySandboxOpts } from '../capabilities.ts'
import { acquireConnectorProxyLease, mergeEnvWithProxyLease, type ConnectorProxyLease, type ConnectorProxyServer } from '../connectors/index.ts'
import { defaultAcpArgs, parseAcpUsage } from '../cli-adapters/acp-adapter.ts'
import { spawnSandboxedCli, type SandboxedCliHandle, type SandboxedCliWaitResult } from '../cli-adapters/sandbox-cli.ts'
import type { ExternalHarnessId, ExternalTokenUsage } from '../cli-adapters/types.ts'
import { toTaskTokenUsage } from '../external-worker-exec.ts'
import type { AssetPolicyStore } from '../asset-policy.ts'
import { buildHostAcpMcpEntry, PLANNER_HOST_MCP_ALLOWLIST, prepareExternalThreadContext } from '../local-mcp-bridge.ts'
import type { ProviderManager } from '../providers.ts'
import type { RulingManager } from '../rulings.ts'
import type { SkillRegistry } from '../skill-registry.ts'
import type { ToolRiskOracle } from '../worker-guard.ts'
import {
  AcpRpcClient, buildAcpMcpServers, buildAcpPromptBlocks, evaluateAcpPermission,
  mapAcpKindCategory, parseAcpCapabilities, type AcpAgentCapabilities,
} from './acp-rpc.ts'
import { asStr, isRec } from './codex-rpc.ts'
import {
  classifyToolCategory, stripProviderModelPrefix, type DirectSessionDriver, type DirectTurnCallbacks,
  type DirectTurnInput, type DirectTurnResult, type ThreadRecord, type ToolCallStatus,
} from './types.ts'

export interface AcpDirectDriverDeps {
  readonly thread: ThreadRecord; readonly harness: ExternalHarnessId; readonly stateDir: string; readonly memoryDir?: string
  readonly getSettings: () => Settings; readonly providers?: ProviderManager; readonly connectorProxy?: ConnectorProxyServer; readonly rulings: RulingManager
  readonly assetPolicy?: AssetPolicyStore; readonly skills?: SkillRegistry; readonly readOnly?: boolean
  readonly getPreToolPolicy?: () => PreToolGuardPolicy | undefined; readonly getRiskOracle?: () => ToolRiskOracle | undefined
  readonly abortGraceMs?: number
}

interface PendingAcpTurn {
  readonly callbacks: DirectTurnCallbacks; readonly abortController: AbortController
  readonly resolve: (res: DirectTurnResult) => void; readonly resolveDone: () => void; readonly donePromise: Promise<void>
  assistantText: string; latestUsage?: ExternalTokenUsage; aborted: boolean; settled: boolean
}

const DEFAULT_POLICY: PreToolGuardPolicy = {
  forbiddenGlobs: [], allowedPrefixSets: [], rejectTraversal: true, forbidPatterns: [], commandContractEnforce: false,
}

function summarizeInput(tc: Record<string, unknown>): string | undefined {
  if (Array.isArray(tc.locations)) {
    const p = tc.locations.map(l => (isRec(l) ? asStr(l.path) : undefined)).find(Boolean)
    if (p) return p.slice(0, 140)
  }
  if (isRec(tc.rawInput)) {
    for (const k of ['command', 'file_path', 'path', 'query', 'url']) {
      const v = asStr(tc.rawInput[k])
      if (v) return v.slice(0, 140)
    }
  }
  return asStr(tc.kind)
}

function extractOutputPreview(upd: Record<string, unknown>): string | undefined {
  if (typeof upd.rawOutput === 'string') return upd.rawOutput.trim().slice(0, 800) || undefined
  if (isRec(upd.rawOutput)) return JSON.stringify(upd.rawOutput).slice(0, 800)
  if (Array.isArray(upd.content)) {
    const joined = upd.content.map(c => (isRec(c) && isRec(c.content) ? asStr(c.content.text) : isRec(c) ? asStr(c.text) : undefined)).filter(Boolean).join('\n').trim()
    if (joined) return joined.slice(0, 800)
  }
  return undefined
}

export class AcpDirectDriver implements DirectSessionDriver {
  readonly harness: ExternalHarnessId
  readonly canSteer = false

  private proc?: SandboxedCliHandle
  private rpc?: AcpRpcClient
  private caps: AcpAgentCapabilities = { loadSession: false, mcpHttp: false, promptImage: false }
  private externalSessionId?: string
  private acpSessionId?: string
  private activeTurn?: PendingAcpTurn
  private abortTimer?: ReturnType<typeof setTimeout>
  private disposed = false
  private proxyLease?: ConnectorProxyLease
  private contextPrefix = ''
  private sentProxyHint = false
  private toolSeq = 0
  private readonly startedTools = new Map<string, { callId: string; name: string; startedAt: number }>()
  private readonly openToolsByName = new Map<string, Array<{ callId: string; name: string; startedAt: number }>>()

  constructor(private readonly deps: AcpDirectDriverDeps) {
    this.harness = deps.harness
    this.externalSessionId = deps.thread.externalSessionId
    this.sentProxyHint = Boolean(deps.thread.externalSessionId)
  }

  isBusy(): boolean { return Boolean(this.activeTurn) }

  private async ensureSession(callbacks: DirectTurnCallbacks): Promise<{ rpc: AcpRpcClient; sessionId: string; caps: AcpAgentCapabilities }> {
    if (this.proc && this.rpc && this.acpSessionId) {
      if (this.proc.child?.pid) callbacks.onPgid?.(this.proc.child.pid)
      return { rpc: this.rpc, sessionId: this.acpSessionId, caps: this.caps }
    }
    const settings = this.deps.getSettings(), override = settings.harnesses?.overrides?.[this.harness], providerId = this.deps.thread.provider || override?.providerId
    const ro = Boolean(this.deps.readOnly)
    const lease = this.proxyLease ??= acquireConnectorProxyLease(this.deps.connectorProxy, { threadId: this.deps.thread.id, workspaceId: this.deps.thread.workspaceId, workDir: this.deps.thread.workDir, role: ro ? 'planner' : 'worker', readOnlyOnly: ro, capabilities: this.deps.thread.capabilities, ...(this.deps.thread.headless ? { headless: true } : {}) })
    const overrideEnv = providerId ? this.deps.providers?.resolveExternalCliEnv(providerId, this.harness, { token: lease?.token, threadId: this.deps.thread.id, workspaceId: this.deps.thread.workspaceId }) : undefined
    const model = stripProviderModelPrefix(this.deps.thread.model || override?.model, providerId), strictIso = this.deps.thread.strictIsolation ?? Boolean(override?.strictIsolation)
    const cliEnv = mergeEnvWithProxyLease(overrideEnv, lease), capSandbox = resolveCapabilitySandboxOpts(this.deps.thread.capabilities)
    this.contextPrefix = await prepareExternalThreadContext({ memoryDir: this.deps.memoryDir, skills: this.deps.skills, workDir: this.deps.thread.workDir, workspaceId: this.deps.thread.workspaceId, promptHint: this.deps.thread.title, leaseHint: lease?.hint })
    let procRef: SandboxedCliHandle | undefined

    const rpc = new AcpRpcClient(line => procRef?.writeStdin(line), {
      onNotification: (method, params) => { if (this.rpc === rpc) this.handleNotification(method, params) },
      onServerRequest: (_id, method, params) => {
        if (method !== 'session/request_permission') return Promise.reject(new Error(`Unsupported ACP request: ${method}`))
        const turn = this.activeTurn
        return evaluateAcpPermission(params, {
          thread: this.deps.thread, settings: this.deps.getSettings(), policy: this.deps.getPreToolPolicy?.() ?? DEFAULT_POLICY,
          rulings: this.deps.rulings, assetPolicy: this.deps.assetPolicy, headless: this.deps.thread.headless,
          readOnly: ro, ...(ro ? { readOnlyMcpAllowlist: PLANNER_HOST_MCP_ALLOWLIST } : {}),
          riskOracle: this.deps.getRiskOracle?.(), callbacks: turn?.callbacks, signal: turn?.abortController.signal ?? AbortSignal.abort(),
        })
      },
    })

    const acpArgs = defaultAcpArgs(this.harness, model, override?.extraArgs)
    if (ro && this.harness === 'agy' && !acpArgs.includes('--no-sandbox')) acpArgs.push('--no-sandbox')
    const proc = spawnSandboxedCli({
      harness: this.harness, command: override?.command ?? this.harness, args: acpArgs, readonly: ro,
      workDir: this.deps.thread.workDir, tempDir: join(this.deps.stateDir, 'task-tmp', this.deps.thread.id),
      extraDenyReadDirs: buildSensitiveStateDenyReadDirs(this.deps.stateDir),
      ...(capSandbox.extraWriteDirs.length ? { extraWriteDirs: capSandbox.extraWriteDirs } : {}),
      preserveXdgConfig: !strictIso || capSandbox.preserveXdgConfig, isolatedHome: override?.isolatedHome, env: cliEnv, stdin: 'pipe',
      timeoutMs: 60 * 60_000, idleTimeoutMs: 20 * 60_000, onStdoutLine: line => rpc.handleLine(line),
      onPgid: pgid => (this.activeTurn?.callbacks ?? callbacks).onPgid?.(pgid),
    })
    procRef = proc; this.proc = proc; this.rpc = rpc
    void proc.wait().then(res => this.handleProcessExit(proc, res))

    try {
      const initRes = await rpc.request('initialize', { protocolVersion: 1, clientInfo: { name: 'dsh-secretary', title: 'DSH Secretary', version: '0.1.0' }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
      this.caps = parseAcpCapabilities(initRes)
      const gwOrigin = this.deps.providers?.gateway.getOrigin() ?? this.deps.connectorProxy?.getOrigin()
      const hostMcp = (ro || !strictIso) && lease && gwOrigin ? buildHostAcpMcpEntry(gwOrigin, lease.token) : undefined
      const mcpServers = buildAcpMcpServers(this.deps.stateDir, this.caps, { readOnly: ro, ...(hostMcp ? { hostMcp } : {}) })
      let sessRes: unknown
      if (this.externalSessionId && this.caps.loadSession) {
        sessRes = await rpc.request('session/load', { sessionId: this.externalSessionId, cwd: this.deps.thread.workDir, mcpServers })
          .catch(() => { this.sentProxyHint = false; return rpc.request('session/new', { cwd: this.deps.thread.workDir, mcpServers }) })
      } else {
        this.sentProxyHint = false
        sessRes = await rpc.request('session/new', { cwd: this.deps.thread.workDir, mcpServers })
      }
      const sid = (isRec(sessRes) ? asStr(sessRes.sessionId) : undefined) ?? this.externalSessionId
      if (!sid) throw new Error(`${this.harness} ACP 未返回 sessionId`)
      this.acpSessionId = sid; this.externalSessionId = sid
      if (model && this.harness === 'mcode') {
        await rpc.request('session/set_model', { sessionId: sid, modelId: model }).catch(() => undefined)
      }
      callbacks.onSessionMeta({ externalSessionId: sid })
      return { rpc, sessionId: sid, caps: this.caps }
    } catch (err) {
      this.resetProcess(proc, true)
      throw err
    }
  }

  private resetProcess(target: SandboxedCliHandle | undefined, terminate: boolean): void {
    if (target && this.proc !== target) return
    const p = this.proc, r = this.rpc
    this.proc = undefined; this.rpc = undefined; this.acpSessionId = undefined
    r?.rejectPending(`${this.harness} ACP 进程已关闭`)
    if (terminate) p?.terminate()
  }

  private settleTurn(turn: PendingAcpTurn, result: DirectTurnResult): void {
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
    const errText = res.stderr.trim().slice(0, 300) || `${this.harness} ACP 进程退出 (code=${res.exitCode})`
    this.settleTurn(turn, { assistantText: turn.assistantText, error: errText })
  }

  private handleNotification(method: string, params: unknown): void {
    const turn = this.activeTurn
    if (!turn || method !== 'session/update' || !isRec(params)) return
    const upd = isRec(params.update) ? params.update : params
    const kind = asStr(upd.sessionUpdate)
    if (kind === 'agent_message_chunk') {
      const text = isRec(upd.content) ? asStr(upd.content.text) : asStr(upd.text)
      if (text) { turn.assistantText += text; turn.callbacks.onAssistantDelta(text) }
    } else if (kind === 'agent_thought_chunk') {
      const text = isRec(upd.content) ? asStr(upd.content.text) : asStr(upd.text)
      if (text) turn.callbacks.onReasoningDelta(text)
    } else if (kind === 'tool_call') {
      const explicitId = asStr(upd.toolCallId)
      const name = asStr(upd.title) ?? asStr(upd.kind) ?? 'tool'
      if (!explicitId || !this.startedTools.has(explicitId)) {
        const callId = explicitId ?? `acp-${++this.toolSeq}`
        const entry = { callId, name, startedAt: Date.now() }
        this.startedTools.set(callId, entry)
        if (!explicitId) {
          const q = this.openToolsByName.get(name) ?? []
          q.push(entry)
          this.openToolsByName.set(name, q)
        }
        turn.callbacks.onToolStart({
          callId, name, category: mapAcpKindCategory(asStr(upd.kind)) ?? classifyToolCategory(name),
          summary: summarizeInput(upd),
          ...(upd.rawInput !== undefined ? { inputPreview: JSON.stringify(upd.rawInput).slice(0, 500) } : {}),
        })
      }
    } else if (kind === 'tool_call_update' && (upd.status === 'completed' || upd.status === 'failed' || upd.status === 'cancelled')) {
      const explicitId = asStr(upd.toolCallId)
      const fallbackName = asStr(upd.title) ?? asStr(upd.kind) ?? 'tool'
      const started = explicitId ? this.startedTools.get(explicitId) : this.openToolsByName.get(fallbackName)?.shift()
      const callId = started?.callId ?? explicitId ?? `acp-${++this.toolSeq}`
      this.startedTools.delete(callId)
      const status: ToolCallStatus = upd.status === 'failed' ? 'failed' : upd.status === 'cancelled' ? 'canceled' : 'completed'
      const outputPreview = extractOutputPreview(upd)
      turn.callbacks.onToolEnd({
        callId, name: started?.name ?? fallbackName, status,
        ...(outputPreview ? { outputPreview } : {}), ...(started ? { durationMs: Date.now() - started.startedAt } : {}),
      })
    }
    const parsed = parseAcpUsage(upd.usage !== undefined ? upd.usage : (kind === 'usage_update' ? upd : undefined))
    if (parsed) turn.latestUsage = parsed
  }

  async sendTurn(input: DirectTurnInput, callbacks: DirectTurnCallbacks): Promise<DirectTurnResult> {
    if (this.disposed) throw new Error('会话已释放')
    if (this.activeTurn) throw new Error('当前回合尚未结束')
    this.startedTools.clear()
    this.openToolsByName.clear()
    let resolveDone!: () => void
    const donePromise = new Promise<void>(r => { resolveDone = r })
    return new Promise<DirectTurnResult>(resolve => {
      const turn: PendingAcpTurn = {
        callbacks, abortController: new AbortController(), resolve, resolveDone, donePromise,
        assistantText: '', aborted: false, settled: false,
      }
      this.activeTurn = turn
      void (async () => {
        try {
          const { rpc, sessionId, caps } = await this.ensureSession(callbacks)
          if (turn.aborted) { this.settleTurn(turn, { assistantText: turn.assistantText, aborted: true }); return }
          const prefix = this.contextPrefix || this.proxyLease?.hint || ''
          const promptInput = prefix && !this.sentProxyHint
            ? (this.sentProxyHint = true, { ...input, prompt: `${prefix}\n\n${input.prompt}` })
            : input
          const promptRes = await rpc.request('session/prompt', {
            sessionId, prompt: buildAcpPromptBlocks(promptInput, caps.promptImage),
          }, 0)
          const rawUsage = isRec(promptRes) && promptRes.usage !== undefined ? promptRes.usage : undefined
          const finalUsage = parseAcpUsage(rawUsage) ?? turn.latestUsage
          const tokens = toTaskTokenUsage(finalUsage)
          if (tokens) callbacks.onUsage(tokens)
          const stopReason = isRec(promptRes) ? asStr(promptRes.stopReason) : undefined
          const aborted = turn.aborted || stopReason === 'cancelled'
          this.settleTurn(turn, { assistantText: turn.assistantText, ...(aborted ? { aborted: true } : {}), ...(tokens ? { tokens } : {}) })
        } catch (err) {
          this.settleTurn(turn, turn.aborted ? { assistantText: turn.assistantText, aborted: true } : { assistantText: turn.assistantText, error: err instanceof Error ? err.message : String(err) })
        }
      })()
    })
  }

  async abort(): Promise<boolean> {
    const turn = this.activeTurn
    if (!turn || turn.settled) return false
    if (turn.aborted) { await turn.donePromise; return true }
    turn.aborted = true; turn.abortController.abort()
    if (this.rpc && this.acpSessionId) {
      this.rpc.notify('session/cancel', { sessionId: this.acpSessionId })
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
