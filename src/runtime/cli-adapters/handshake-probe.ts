/** 异构 Harness 零 Token 消耗实测握手（Pi 端点探活、Claude 版本+端点可达、Codex app-server 初始化、ACP initialize 协商）。 */
import { execFile } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import type { Settings } from '../../policy.ts'
import { redactValue } from '../../spine/redact.ts'
import { AcpRpcClient, parseAcpCapabilities } from '../direct-threads/acp-rpc.ts'
import { asStr, CodexRpcClient, isRec } from '../direct-threads/codex-rpc.ts'
import type { ProviderManager, ReadinessProbeResult } from '../providers.ts'
import { defaultAcpArgs, hasAcpFlag } from './acp-adapter.ts'
import { buildCodexByokArgs } from './codex-adapter.ts'
import { inspectLocalHarnessAuth, inspectLocalHarnessConfig } from './local-config.ts'
import { spawnSandboxedCli } from './sandbox-cli.ts'
import type {
  CliHarnessConfig, ExternalHarnessId, HarnessAuthSource, HarnessHandshakeResult,
  HarnessProtocol, WorkerHarnessId,
} from './types.ts'

const PROTOCOL_OF: Record<WorkerHarnessId, HarnessProtocol> = {
  pi: 'embedded', claude: 'stream-json', codex: 'codex-json', mcode: 'acp', omp: 'acp', dsh: 'acp', opencode: 'acp', agy: 'acp', gemini: 'acp',
}

function safeMsg(err: unknown): string {
  return String(redactValue(err instanceof Error ? err.message : String(err)).value).slice(0, 240)
}

function probeBinaryVersion(command: string, timeoutMs = 2500): Promise<{ readonly ok: boolean; readonly notFound?: boolean; readonly version?: string; readonly error?: string }> {
  return new Promise(resolve => {
    execFile(command, ['--version'], { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOENT') { resolve({ ok: false, notFound: true, error: `未找到命令: ${command}` }); return }
        resolve({ ok: false, error: safeMsg(stderr?.trim() || err.message) }); return
      }
      resolve({ ok: true, version: (stdout || stderr || '').trim().split(/\r?\n/)[0]?.trim() || undefined })
    })
  })
}

function probeHttpEndpoint(
  baseUrl: string,
  authHeader?: string,
  timeoutMs = 3500,
): Promise<{ readonly reachable: boolean; readonly authError?: boolean; readonly status?: number; readonly error?: string }> {
  const clean = baseUrl.trim().replace(/\/+$/, '')
  const urlStr = /\/v\d+(?:alpha|beta)?$/i.test(clean) ? `${clean}/models` : `${clean}/v1/models`
  let parsed: URL
  try { parsed = new URL(urlStr) } catch (err) { return Promise.resolve({ reachable: false, error: safeMsg(err) }) }
  const requester = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise(resolve => {
    let settled = false
    const done = (v: { readonly reachable: boolean; readonly authError?: boolean; readonly status?: number; readonly error?: string }) => {
      if (settled) return
      settled = true
      resolve(v)
    }
    const headers: Record<string, string> = { 'user-agent': 'dsh-secretary/1.0' }
    if (authHeader) headers.authorization = `Bearer ${authHeader}`
    const req = requester(parsed, { method: 'GET', timeout: timeoutMs, headers }, res => {
      const status = res.statusCode ?? 0
      res.resume()
      if (authHeader && (status === 401 || status === 403)) return done({ reachable: false, authError: true, status, error: `认证被拒绝 (HTTP ${status})` })
      if (status >= 500) return done({ reachable: false, status, error: `上游异常 (HTTP ${status})` })
      done({ reachable: true, status })
    })
    req.on('timeout', () => { req.destroy(); done({ reachable: false, error: `连接超时 (${timeoutMs}ms)` }) })
    req.on('error', err => done({ reachable: false, error: safeMsg(err) }))
    req.end()
  })
}

export async function testHarnessHandshake(input: {
  readonly harness: WorkerHarnessId
  readonly override?: CliHarnessConfig
  readonly providers: ProviderManager
  readonly settings: Settings
  readonly workDir: string
  readonly stateDir: string
  readonly homeDir?: string
  readonly timeoutMs?: number
}): Promise<HarnessHandshakeResult> {
  const t0 = Date.now(), h = input.harness, proto = PROTOCOL_OF[h], timeoutMs = input.timeoutMs ?? 8000
  const override = input.override ?? input.settings.harnesses?.overrides?.[h]
  const detected = h === 'pi' ? undefined : inspectLocalHarnessConfig(h, input.homeDir)
  const nativeAuth = h === 'pi' ? { hasNativeAuth: false } : inspectLocalHarnessAuth(h, input.homeDir, detected)
  const providerId = override?.providerId?.trim() || undefined
  const authSource: HarnessAuthSource = h === 'pi' ? (input.providers.listProviders().length ? 'byok' : 'none') : providerId ? 'byok' : nativeAuth.hasNativeAuth ? 'native' : 'none'
  const byokProv = providerId ? input.providers.listProviders().find(p => p.id === providerId) : undefined
  const resolvedModel = override?.model || detected?.model
  const finish = (p: Omit<HarnessHandshakeResult, 'harness' | 'protocol' | 'latencyMs' | 'authSource'>): HarnessHandshakeResult => ({
    harness: h, protocol: proto, latencyMs: Date.now() - t0, authSource, ...(resolvedModel ? { resolvedModel } : {}), ...p,
  })

  if (override?.enabled === false) return finish({ ok: false, status: 'error', summary: '该执行器已在配置中停用' })

  if (h === 'pi') {
    const resolved = input.providers.resolveRoleModel('codingWorker', input.settings) ?? input.providers.resolveRoleModel('secretary', input.settings)
    if (!resolved) return finish({ ok: false, status: 'needs_auth', summary: '尚未配置可用模型接口', detail: '请先在「模型与审批」添加 BYOK 接口或同步网关' })
    const prov = input.providers.listProviders().find(p => p.id === resolved.model.provider)
    const modelStr = `${resolved.model.provider}/${resolved.model.id}`
    const ep = await input.providers.probeTargetReadiness(resolved.model.provider, Math.min(timeoutMs, 4000))
    if (!ep.reachable) {
      return finish({ ok: false, status: ep.authError ? 'needs_auth' : 'unreachable', resolvedModel: modelStr, summary: `${resolved.model.provider}${prov ? ` (${prov.baseUrl})` : ''} 不可达`, detail: ep.error })
    }
    return finish({ ok: true, status: 'ok', resolvedModel: modelStr, summary: `Pi 与网关连通正常（${modelStr}）` })
  }

  const extId = h as ExternalHarnessId
  if (providerId && !input.providers.hasTarget(providerId)) return finish({ ok: false, status: 'needs_auth', summary: `未找到自定义接口 ${providerId}` })
  let overrideEnv: Record<string, string> | undefined
  if (providerId) {
    try { overrideEnv = input.providers.resolveExternalCliEnv(providerId, extId) }
    catch (err) { return finish({ ok: false, status: 'error', summary: safeMsg(err) }) }
  }
  const command = override?.command?.trim() || h
  const ver = await probeBinaryVersion(command, Math.min(timeoutMs, 2500))
  if (!ver.ok) return finish({ ok: false, status: ver.notFound ? 'uninstalled' : 'error', summary: ver.error ?? `无法启动 ${command}`, ...(ver.version ? { version: ver.version } : {}) })

  const activeBaseUrl = providerId
    ? (overrideEnv?.OPENAI_BASE_URL ?? overrideEnv?.ANTHROPIC_BASE_URL ?? overrideEnv?.GOOGLE_GEMINI_BASE_URL ?? byokProv?.baseUrl)
    : detected?.baseUrl
  const probeEndpoint = (ms: number): Promise<ReadinessProbeResult> => providerId
    ? input.providers.probeTargetReadiness(providerId, ms)
    : (activeBaseUrl ? probeHttpEndpoint(activeBaseUrl, undefined, ms) : Promise.resolve({ reachable: true }))

  if (h === 'claude') {
    if (providerId || activeBaseUrl) {
      const ep = await probeEndpoint(Math.min(timeoutMs, 3500))
      if (!ep.reachable) return finish({ ok: false, status: ep.authError ? 'needs_auth' : 'unreachable', version: ver.version, summary: `端点 ${activeBaseUrl ?? providerId} 不可达`, detail: ep.error })
    }
    if (authSource === 'none') return finish({ ok: false, status: 'needs_auth', version: ver.version, summary: 'Claude CLI 已安装，但未检测到原生登录或自定义接口' })
    return finish({ ok: true, status: 'ok', version: ver.version, summary: `Claude CLI 就绪${activeBaseUrl ? `（端点 ${activeBaseUrl} 在线）` : '（原生认证）'}` })
  }

  const tempDir = join(input.stateDir, 'probe-tmp')
  const extraDeny = [join(input.stateDir, 'connectors'), join(input.stateDir, 'models')]
  if (h === 'codex') {
    if (providerId || activeBaseUrl) {
      const ep = await probeEndpoint(Math.min(timeoutMs, 3500))
      if (!ep.reachable) return finish({ ok: false, status: ep.authError ? 'needs_auth' : 'unreachable', version: ver.version, summary: `端点 ${activeBaseUrl ?? providerId} 不可达`, detail: ep.error })
    }
    let writeRaw = (_l: string) => {}
    const rpc = new CodexRpcClient(l => writeRaw(l), { onNotification: () => {}, onServerRequest: async () => ({ decision: 'decline' }) })
    const proc = spawnSandboxedCli({
      harness: 'codex', command, args: ['app-server', '--stdio', ...buildCodexByokArgs(overrideEnv, override?.extraArgs), ...(override?.extraArgs ?? [])],
      workDir: input.workDir, tempDir, extraDenyReadDirs: extraDeny, isolatedHome: override?.isolatedHome, env: overrideEnv, stdin: 'pipe', timeoutMs, idleTimeoutMs: timeoutMs,
      onStdoutLine: l => rpc.handleLine(l),
    })
    writeRaw = l => proc.writeStdin(l)
    void proc.wait().then(res => rpc.rejectPending(res.stderr.trim().slice(0, 200) || `进程已退出 (code=${res.exitCode})`))
    try {
      const init = await rpc.request('initialize', { clientInfo: { name: 'dsh-secretary', title: 'DSH Secretary', version: '0.1.0' }, capabilities: { experimentalApi: true, requestAttestation: false } }, timeoutMs)
      if (authSource === 'none') return finish({ ok: false, status: 'needs_auth', version: ver.version, summary: 'app-server 握手成功，但未检测到 codex login 或自定义接口' })
      const ua = isRec(init) ? asStr(init.userAgent) : undefined
      return finish({ ok: true, status: 'ok', version: ver.version, summary: `Codex app-server 握手通过${ua ? ` · ${ua}` : ''}` })
    } catch (err) {
      return finish({ ok: false, status: 'error', version: ver.version, summary: 'Codex app-server 握手失败', detail: safeMsg(err) })
    } finally { proc.terminate() }
  }

  if (h === 'dsh' && !hasAcpFlag(override?.extraArgs)) {
    return finish({ ok: true, status: 'ok', version: ver.version, summary: `DSH CLI 可执行（${ver.version ?? 'headless'}）` })
  }

  let writeAcp = (_l: string) => {}
  const acpRpc = new AcpRpcClient(l => writeAcp(l), { onNotification: () => {}, onServerRequest: async () => ({ outcome: 'cancelled' }) })
  const acpProc = spawnSandboxedCli({
    harness: extId, command, args: defaultAcpArgs(extId, override?.model, override?.extraArgs),
    workDir: input.workDir, tempDir, extraDenyReadDirs: extraDeny, isolatedHome: override?.isolatedHome, env: overrideEnv, stdin: 'pipe', timeoutMs, idleTimeoutMs: timeoutMs,
    onStdoutLine: l => acpRpc.handleLine(l),
  })
  writeAcp = l => acpProc.writeStdin(l)
  void acpProc.wait().then(res => acpRpc.rejectPending(res.stderr.trim().slice(0, 200) || `进程已退出 (code=${res.exitCode})`))
  try {
    const init = await acpRpc.request('initialize', {
      protocolVersion: 1, clientInfo: { name: 'dsh-secretary', title: 'DSH Secretary', version: '0.1.0' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, timeoutMs)
    const caps = parseAcpCapabilities(init)
    const capTags = [caps.loadSession && '暖会话', caps.mcpHttp && 'MCP', caps.promptImage && '识图'].filter(Boolean).join(' · ')
    if (authSource === 'none') {
      return finish({ ok: false, status: 'needs_auth', version: ver.version, summary: `ACP 握手成功${capTags ? `（${capTags}）` : ''}，但尚未登录或绑定模型` })
    }
    if (providerId || activeBaseUrl) {
      const ep = await probeEndpoint(Math.min(timeoutMs, 3500))
      if (!ep.reachable) return finish({ ok: false, status: ep.authError ? 'needs_auth' : 'unreachable', version: ver.version, summary: `端点 ${activeBaseUrl ?? providerId} 不可达`, detail: ep.error })
    }
    return finish({ ok: true, status: 'ok', version: ver.version, summary: `ACP 握手通过${capTags ? `（${capTags}）` : ''}` })
  } catch (err) {
    return finish({ ok: false, status: 'error', version: ver.version, summary: `${h} ACP 握手失败`, detail: safeMsg(err) })
  } finally { acpProc.terminate() }
}
