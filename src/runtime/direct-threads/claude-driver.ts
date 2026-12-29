/** Claude Code 原生双向 stream-json 长会话驱动：零冷启多轮、Seatbelt + 0500 PreToolUse 守卫、结构化流与中断恢复。 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import type { PreToolGuardPolicy } from '../../modules/flywheel.ts'
import type { Settings } from '../../policy.ts'
import { redactValue } from '../../spine/redact.ts'
import { cleanupClaudePreToolHook, prepareClaudePreToolHook, type PreparedClaudePreToolHook } from '../cli-adapters/claude-pretool-hook.ts'
import { inspectLocalHarnessConfig } from '../cli-adapters/local-config.ts'
import { spawnSandboxedCli, type SandboxedCliHandle } from '../cli-adapters/sandbox-cli.ts'
import { EXTERNAL_CAPABILITY_SPEND_PATTERNS, resolveCapabilitySandboxOpts } from '../capabilities.ts'
import { acquireConnectorProxyLease, mergeEnvWithProxyLease, type ConnectorProxyLease, type ConnectorProxyServer } from '../connectors/index.ts'
import { prepareExternalThreadContext, writeClaudeHostMcpConfig } from '../local-mcp-bridge.ts'
import { buildSensitiveStateDenyReadDirs } from '../../workspaces/general-space.ts'
import type { AssetPolicyStore } from '../asset-policy.ts'
import type { ProviderManager } from '../providers.ts'
import type { RulingManager } from '../rulings.ts'
import type { SkillRegistry } from '../skill-registry.ts'
import type { ToolRiskOracle } from '../worker-guard.ts'
import { formatTextAttachmentsExcerpt } from '../workspace-files.ts'
import { evaluateClaudeCanUseTool, formatClaudeControlResponse, parseClaudeControlFrame, raceClaudeInterruptGrace, resolveClaudePermissionArgs, type ClaudeControlFrame } from './claude-control.ts'
import { applyClaudeStreamLine, type ClaudePendingTurn } from './claude-parser.ts'
import { stripProviderModelPrefix, type DirectSessionDriver, type DirectTurnCallbacks, type DirectTurnInput, type DirectTurnResult, type ThreadRecord } from './types.ts'

export interface ClaudeEndpointProbeResult {
  readonly reachable: boolean
  readonly authError?: boolean
  readonly error?: string
}

export interface ClaudeDirectDriverDeps {
  readonly thread: ThreadRecord
  readonly stateDir: string
  readonly memoryDir?: string
  readonly getSettings: () => Settings
  readonly providers?: ProviderManager
  readonly connectorProxy?: ConnectorProxyServer
  readonly skills?: SkillRegistry; readonly rulings?: RulingManager; readonly assetPolicy?: AssetPolicyStore
  readonly getRiskOracle?: () => ToolRiskOracle | undefined; readonly readOnlyMcpAllowlist?: ReadonlySet<string>
  readonly headless?: boolean; readonly interruptGraceMs?: number; readonly readOnly?: boolean
  readonly getPreToolPolicy?: () => PreToolGuardPolicy | undefined
  readonly probeEndpoint?: (opts: { providerId?: string; baseUrl?: string; timeoutMs: number }) => Promise<ClaudeEndpointProbeResult>
}

const COLD_START_PROBE_TIMEOUT_MS = 2500

function probeClaudeHttpEndpoint(baseUrl: string, timeoutMs: number): Promise<ClaudeEndpointProbeResult> {
  const clean = baseUrl.trim().replace(/\/+$/, '')
  const urlStr = /\/v\d+(?:alpha|beta)?$/i.test(clean) ? `${clean}/models` : `${clean}/v1/models`
  let parsed: URL
  try { parsed = new URL(urlStr) } catch (err) {
    return Promise.resolve({ reachable: false, error: String(redactValue(err instanceof Error ? err.message : String(err)).value).slice(0, 240) })
  }
  const requester = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise(resolve => {
    let settled = false
    const done = (v: ClaudeEndpointProbeResult) => { if (!settled) { settled = true; resolve(v) } }
    const req = requester(parsed, { method: 'GET', timeout: timeoutMs, headers: { 'user-agent': 'dsh-secretary/1.0' } }, res => {
      const status = res.statusCode ?? 0
      res.resume()
      if (status >= 500) return done({ reachable: false, error: `上游异常 (HTTP ${status})` })
      done({ reachable: true })
    })
    req.on('timeout', () => { req.destroy(); done({ reachable: false, error: `连接超时 (${timeoutMs}ms)` }) })
    req.on('error', err => done({ reachable: false, error: String(redactValue(err.message).value).slice(0, 240) }))
    req.end()
  })
}

const DEFAULT_POLICY: PreToolGuardPolicy = {
  forbiddenGlobs: [],
  allowedPrefixSets: [],
  rejectTraversal: true,
  forbidPatterns: [],
  commandContractEnforce: false,
}

function buildUserContent(input: DirectTurnInput): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = []
  const prefix = input.files && input.files.length > 0
    ? `相关文件上下文：\n${input.files.map(f => `- ${f}`).join('\n')}\n\n`
    : ''
  const excerpt = formatTextAttachmentsExcerpt(input.attachments ?? [])
  blocks.push({ type: 'text', text: `${prefix}${excerpt ? `${excerpt}\n\n` : ''}${input.prompt}` })
  for (const att of input.attachments ?? []) {
    if (!att.mimeType.startsWith('image/')) continue
    try {
      const data = readFileSync(att.path).toString('base64')
      blocks.push({ type: 'image', source: { type: 'base64', media_type: att.mimeType, data } })
    } catch { /* ignore unreadable attachment */ }
  }
  return blocks
}

export class ClaudeDirectDriver implements DirectSessionDriver {
  readonly harness = 'claude' as const
  readonly canSteer = false

  private proc?: SandboxedCliHandle
  private hook?: PreparedClaudePreToolHook
  private overlaySettingsPath?: string
  private externalSessionId?: string
  private activeTurn?: ClaudePendingTurn
  private readonly abortedByProc = new Map<SandboxedCliHandle, ClaudePendingTurn>()
  private activePolicy: PreToolGuardPolicy = DEFAULT_POLICY
  private turnAbortCtrl?: AbortController
  private pendingInterrupt?: { reqId: string; onAck: () => void; onFinished: () => void }
  private proxyLease?: ConnectorProxyLease
  private disposed = false

  constructor(private readonly deps: ClaudeDirectDriverDeps) {
    this.externalSessionId = deps.thread.externalSessionId
  }

  isBusy(): boolean { return Boolean(this.activeTurn) }

  private ensureProcess(callbacks: DirectTurnCallbacks, extraSysPrompt?: string): SandboxedCliHandle {
    if (this.proc) return this.proc
    const settings = this.deps.getSettings(), override = settings.harnesses?.overrides?.claude, providerId = this.deps.thread.provider || override?.providerId
    const ro = Boolean(this.deps.readOnly)
    const lease = this.proxyLease ??= acquireConnectorProxyLease(this.deps.connectorProxy, { threadId: this.deps.thread.id, workspaceId: this.deps.thread.workspaceId, workDir: this.deps.thread.workDir, role: ro ? 'planner' : 'worker', readOnlyOnly: ro, capabilities: this.deps.thread.capabilities })
    const overrideEnv = providerId ? this.deps.providers?.resolveExternalCliEnv(providerId, 'claude', { token: lease?.token, threadId: this.deps.thread.id, workspaceId: this.deps.thread.workspaceId }) : undefined
    const command = override?.command ?? 'claude', strictIso = this.deps.thread.strictIsolation ?? Boolean(override?.strictIsolation)
    const args: string[] = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose', ...resolveClaudePermissionArgs({ readOnly: ro, hasRulings: Boolean(this.deps.rulings), extraArgs: override?.extraArgs })]
    if (strictIso || ro) args.push('--strict-mcp-config', '--disable-slash-commands')
    if (override?.extraArgs?.length) args.push(...override.extraArgs)
    const appendSys = extraSysPrompt || lease?.hint
    if (appendSys) args.push('--append-system-prompt', appendSys)
    const model = stripProviderModelPrefix(this.deps.thread.model || override?.model, providerId), effort = this.deps.thread.effort || override?.effort
    if (model) args.push('--model', model)
    if (effort?.trim()) args.push('--effort', effort.trim())
    if (this.externalSessionId) args.push('--resume', this.externalSessionId)

    const basePolicy = this.deps.getPreToolPolicy?.() ?? DEFAULT_POLICY
    const policy: PreToolGuardPolicy = { ...basePolicy, forbidPatterns: [...basePolicy.forbidPatterns, ...EXTERNAL_CAPABILITY_SPEND_PATTERNS] }
    this.activePolicy = policy
    this.cleanupFiles()
    this.hook = prepareClaudePreToolHook({ stateDir: this.deps.stateDir, taskId: this.deps.thread.id, workDir: this.deps.thread.workDir, policy })

    const settingsObj: Record<string, unknown> = {}, envOverlay: Record<string, string> = {}
    if (overrideEnv?.ANTHROPIC_BASE_URL) envOverlay.ANTHROPIC_BASE_URL = overrideEnv.ANTHROPIC_BASE_URL
    if (overrideEnv?.ANTHROPIC_AUTH_TOKEN) envOverlay.ANTHROPIC_AUTH_TOKEN = overrideEnv.ANTHROPIC_AUTH_TOKEN
    if (Object.keys(envOverlay).length > 0) settingsObj.env = envOverlay
    settingsObj.hooks = { PreToolUse: [{ matcher: this.hook.matcher, hooks: [{ type: 'command', command: this.hook.command }] }] }
    const dir = join(this.deps.stateDir, 'claude-direct', this.deps.thread.id)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.overlaySettingsPath = join(dir, 'settings.json')
    writeFileSync(this.overlaySettingsPath, JSON.stringify(settingsObj), { mode: 0o600 })
    args.push('--settings', this.overlaySettingsPath)
    const gwOrigin = this.deps.providers?.gateway.getOrigin() ?? this.deps.connectorProxy?.getOrigin()
    if ((ro || !strictIso) && gwOrigin && lease) args.push('--mcp-config', writeClaudeHostMcpConfig(dir, gwOrigin, lease.token))

    const capSandbox = resolveCapabilitySandboxOpts(this.deps.thread.capabilities), cliEnv = mergeEnvWithProxyLease(overrideEnv, lease)
    const proc = spawnSandboxedCli({
      harness: 'claude', command, args, readonly: ro, workDir: this.deps.thread.workDir, tempDir: join(this.deps.stateDir, 'task-tmp', this.deps.thread.id),
      extraDenyReadDirs: buildSensitiveStateDenyReadDirs(this.deps.stateDir), ...(capSandbox.extraWriteDirs.length ? { extraWriteDirs: capSandbox.extraWriteDirs } : {}),
      preserveXdgConfig: !strictIso || capSandbox.preserveXdgConfig, isolatedHome: override?.isolatedHome, env: cliEnv, stdin: 'pipe',
      timeoutMs: 60 * 60_000, idleTimeoutMs: 20 * 60_000, onStdoutLine: line => this.handleLine(line, proc), onPgid: pgid => callbacks.onPgid?.(pgid),
    })
    this.proc = proc
    void proc.wait().then(res => {
      const abortedTurn = this.abortedByProc.get(proc)
      if (abortedTurn) {
        this.abortedByProc.delete(proc)
        abortedTurn.resolve({ assistantText: abortedTurn.assistantText, aborted: true, tokens: abortedTurn.tokens, costTotal: abortedTurn.costTotal })
        return
      }
      if (this.proc !== proc) return
      this.proc = undefined
      callbacks.onPgid?.(null)
      if (!this.activeTurn) return
      const t = this.activeTurn; this.activeTurn = undefined
      this.pendingInterrupt?.onFinished()
      const errText = t.aborted
        ? undefined
        : (res.exitCode !== 0
          ? (res.stderr.trim().slice(0, 300) || `claude 进程退出 (code=${res.exitCode})`)
          : (res.stderr.trim().slice(0, 300) || 'claude 流在收到终态前异常中断 (outcome unknown)'))
      t.resolve({ assistantText: t.assistantText, aborted: t.aborted, ...(errText ? { error: errText } : {}), tokens: t.tokens, costTotal: t.costTotal })
    })
    return proc
  }

  private handleControlRequest(frame: Extract<ClaudeControlFrame, { kind: 'control_request' }>, ownerProc: SandboxedCliHandle): void {
    const turn = this.activeTurn
    if (!turn || this.proc !== ownerProc) return
    const sig = this.turnAbortCtrl?.signal ?? new AbortController().signal
    void (async () => {
      try {
        const res = frame.subtype === 'can_use_tool' && frame.toolName
          ? await evaluateClaudeCanUseTool({ requestId: frame.requestId, toolName: frame.toolName, input: frame.input ?? {}, toolUseId: frame.toolUseId }, { thread: this.deps.thread, settings: this.deps.getSettings(), policy: this.activePolicy, rulings: this.deps.rulings, assetPolicy: this.deps.assetPolicy, headless: this.deps.headless, readOnly: this.deps.readOnly, readOnlyMcpAllowlist: this.deps.readOnlyMcpAllowlist, riskOracle: this.deps.getRiskOracle?.(), callbacks: turn.callbacks, signal: sig })
          : { behavior: 'allow' as const, updatedInput: frame.input ?? {} }
        if (this.proc === ownerProc && !turn.aborted) ownerProc.writeStdin(`${JSON.stringify(formatClaudeControlResponse(frame.requestId, res))}\n`)
      } catch {
        if (this.proc === ownerProc && !turn.aborted) ownerProc.writeStdin(`${JSON.stringify(formatClaudeControlResponse(frame.requestId, { behavior: 'deny', message: '权限校验失败，已安全拦截' }))}\n`)
      }
    })()
  }

  private handleLine(rawLine: string, ownerProc: SandboxedCliHandle): void {
    if (this.proc !== ownerProc) return
    const ctrl = parseClaudeControlFrame(rawLine)
    if (ctrl?.kind === 'control_request') { this.handleControlRequest(ctrl, ownerProc); return }
    if (ctrl?.kind === 'control_response') { if (this.pendingInterrupt?.reqId === ctrl.requestId) this.pendingInterrupt.onAck(); return }
    const out = applyClaudeStreamLine(rawLine, this.activeTurn, this.externalSessionId)
    if (out.sessionId) this.externalSessionId = out.sessionId
    if (out.finished && this.activeTurn) {
      const t = this.activeTurn; this.activeTurn = undefined
      t.resolve(out.finished); this.pendingInterrupt?.onFinished()
    }
  }

  async sendTurn(input: DirectTurnInput, callbacks: DirectTurnCallbacks): Promise<DirectTurnResult> {
    if (this.disposed) throw new Error('会话已释放')
    let extraSysPrompt: string | undefined
    if (!this.proc) {
      const override = this.deps.getSettings().harnesses?.overrides?.claude
      const providerId = this.deps.thread.provider || override?.providerId
      const ro = Boolean(this.deps.readOnly)
      const lease = this.proxyLease ??= acquireConnectorProxyLease(this.deps.connectorProxy, { threadId: this.deps.thread.id, workspaceId: this.deps.thread.workspaceId, workDir: this.deps.thread.workDir, role: ro ? 'planner' : 'worker', readOnlyOnly: ro, capabilities: this.deps.thread.capabilities })
      let overrideEnv: Record<string, string> | undefined
      try {
        overrideEnv = providerId ? this.deps.providers?.resolveExternalCliEnv(providerId, 'claude', { token: lease?.token, threadId: this.deps.thread.id, workspaceId: this.deps.thread.workspaceId }) : undefined
      } catch (err) {
        return { assistantText: '', aborted: false, error: err instanceof Error ? err.message : String(err) }
      }
      const baseUrl = providerId
        ? overrideEnv?.ANTHROPIC_BASE_URL
        : (override?.command ? undefined : inspectLocalHarnessConfig('claude')?.baseUrl)
      if (providerId || baseUrl) {
        const ep = this.deps.probeEndpoint
          ? await this.deps.probeEndpoint({ ...(providerId ? { providerId } : {}), ...(baseUrl ? { baseUrl } : {}), timeoutMs: COLD_START_PROBE_TIMEOUT_MS })
          : (providerId && this.deps.providers
            ? await this.deps.providers.probeTargetReadiness(providerId, COLD_START_PROBE_TIMEOUT_MS)
            : (baseUrl ? await probeClaudeHttpEndpoint(baseUrl, COLD_START_PROBE_TIMEOUT_MS) : undefined))
        if (this.disposed) throw new Error('会话已释放')
        if (ep && !ep.reachable) {
          return {
            assistantText: '',
            aborted: false,
            error: `Claude 端点 ${baseUrl ?? providerId} 不可达（${ep.error ?? '连接失败'}），可在下方救援条切换其他执行器继续`,
          }
        }
      }
      extraSysPrompt = await prepareExternalThreadContext({ memoryDir: this.deps.memoryDir, skills: this.deps.skills, workDir: this.deps.thread.workDir, workspaceId: this.deps.thread.workspaceId, promptHint: input.prompt, leaseHint: lease?.hint })
    }
    const proc = this.ensureProcess(callbacks, extraSysPrompt)
    this.turnAbortCtrl?.abort()
    const abortCtrl = this.turnAbortCtrl = new AbortController()
    return new Promise<DirectTurnResult>(resolve => {
      const turn: ClaudePendingTurn = {
        callbacks, resolve: r => { if (this.turnAbortCtrl === abortCtrl) this.turnAbortCtrl = undefined; resolve(r) },
        assistantText: '', aborted: false, startedTools: new Map(), blockIndexToTool: new Map(),
      }
      this.activeTurn = turn
      const msg = { type: 'user', message: { role: 'user', content: buildUserContent(input) } }
      proc.writeStdin(`${JSON.stringify(msg)}\n`)
    })
  }

  async abort(): Promise<boolean> {
    if (!this.activeTurn) return false
    const t = this.activeTurn, proc = this.proc
    t.aborted = true; this.turnAbortCtrl?.abort()
    if (!proc) { this.activeTurn = undefined; t.resolve({ assistantText: t.assistantText, aborted: true, tokens: t.tokens, costTotal: t.costTotal }); return true }
    if (!this.disposed) {
      const outcome = await raceClaudeInterruptGrace(proc, `int-${randomUUID().slice(0, 8)}`, this.deps.interruptGraceMs ?? 500, h => { this.pendingInterrupt = h }, () => this.activeTurn === t)
      if (outcome === 'finished') return true
      if (outcome === 'acked') { this.activeTurn = undefined; t.resolve({ assistantText: t.assistantText, aborted: true, tokens: t.tokens, costTotal: t.costTotal }); return true }
    }
    this.activeTurn = undefined
    if (this.proc === proc) this.proc = undefined
    this.abortedByProc.set(proc, t); proc.terminate()
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([proc.wait().catch(() => undefined), new Promise<void>(r => { timer = setTimeout(r, 2500); timer.unref?.() })]).finally(() => { if (timer) clearTimeout(timer) })
    if (this.abortedByProc.delete(proc)) t.resolve({ assistantText: t.assistantText, aborted: true, tokens: t.tokens, costTotal: t.costTotal })
    return true
  }

  private cleanupFiles(): void {
    if (this.hook) { cleanupClaudePreToolHook(this.hook.hookDir); this.hook = undefined }
    if (this.overlaySettingsPath) {
      try { rmSync(join(this.overlaySettingsPath, '..'), { recursive: true, force: true }) } catch { /* ignore */ }
      this.overlaySettingsPath = undefined
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true; this.turnAbortCtrl?.abort(); this.pendingInterrupt = undefined
    await this.abort()
    this.proxyLease?.revoke(); this.proxyLease = undefined
    this.deps.providers?.gateway.revokeByThread(this.deps.thread.id)
    this.proc?.terminate()
    this.proc = undefined
    this.cleanupFiles()
  }
}
