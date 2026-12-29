import { execFile } from 'node:child_process'
import { runAcpAdapter } from './acp-adapter.ts'
import { runClaudeAdapter } from './claude-adapter.ts'
import { runCodexAdapter } from './codex-adapter.ts'
import { inspectLocalHarnessAuth, inspectLocalHarnessConfig } from './local-config.ts'
import type {
  CliHarnessConfig,
  ExternalHarnessId,
  ExternalWorkerRunInput,
  ExternalWorkerRunResult,
  HarnessAuthSource,
  HarnessProbeInfo,
  HarnessProtocol,
  HarnessReadiness,
  WorkerHarnessId,
} from './types.ts'

const PROBE_TIMEOUT_MS = 2500
export const DEFAULT_HARNESS_PROBE_TTL_MS = 60_000

const probeCache = new Map<string, { readonly expiresAt: number; readonly value: readonly HarnessProbeInfo[] }>()

/** 清空 Harness 探测缓存（供测试与手动强制刷新使用）。 */
export function clearHarnessProbeCache(): void {
  probeCache.clear()
}

function normalizeOverridesKey(overrides?: Partial<Record<WorkerHarnessId, CliHarnessConfig>>): string {
  if (!overrides) return 'default'
  const entries = (Object.keys(overrides) as WorkerHarnessId[])
    .sort()
    .flatMap(id => {
      const cfg = overrides[id]
      if (!cfg) return []
      return [[id, {
        command: cfg.command ?? null,
        model: cfg.model ?? null,
        effort: cfg.effort ?? null,
        providerId: cfg.providerId ?? null,
        enabled: cfg.enabled ?? null,
        strictIsolation: cfg.strictIsolation ?? null,
        isolatedHome: cfg.isolatedHome ?? null,
        extraArgs: cfg.extraArgs ? [...cfg.extraArgs] : null,
      }]] as const
    })
  return entries.length === 0 ? 'default' : JSON.stringify(entries)
}

interface HarnessMeta {
  readonly id: WorkerHarnessId
  readonly label: string
  readonly protocol: HarnessProtocol
  readonly defaultCommand: string
}

const HARNESS_CATALOG: readonly HarnessMeta[] = [
  { id: 'pi', label: 'Pi (Embedded)', protocol: 'embedded', defaultCommand: 'embedded' },
  { id: 'claude', label: 'Claude Code', protocol: 'stream-json', defaultCommand: 'claude' },
  { id: 'codex', label: 'Codex CLI', protocol: 'codex-json', defaultCommand: 'codex' },
  { id: 'mcode', label: 'MiniMax Code', protocol: 'acp', defaultCommand: 'mcode' },
  { id: 'omp', label: 'Oh My Pi (omp)', protocol: 'acp', defaultCommand: 'omp' },
  { id: 'dsh', label: 'DSH CLI', protocol: 'acp', defaultCommand: 'dsh' },
  { id: 'opencode', label: 'OpenCode', protocol: 'acp', defaultCommand: 'opencode' },
  { id: 'agy', label: 'Antigravity CLI', protocol: 'acp', defaultCommand: 'agy' },
  { id: 'gemini', label: 'Gemini CLI', protocol: 'acp', defaultCommand: 'gemini' },
]

const INSTALL_HINTS: Partial<Record<WorkerHarnessId, string>> = {
  claude: 'npm i -g @anthropic-ai/claude-code && claude login',
  codex: 'npm i -g @openai/codex && codex login',
  mcode: 'npm i -g @minimax-ai/code && mcode login',
  omp: 'npm i -g @oh-my-pi/pi-coding-agent',
  opencode: 'brew install sst/tap/opencode',
  gemini: 'npm i -g @google/gemini-cli && gemini',
  agy: '安装 Antigravity CLI 并确认 `agy --version` 可执行（复用 Gemini 订阅）',
  dsh: '需安装深求桌面版 / DSH CLI 并确认 `dsh --version` 可用',
}

const LOGIN_HINTS: Partial<Record<WorkerHarnessId, string>> = {
  mcode: '终端运行 mcode login 登录（保留闲时半价），或点「自定义」改用已配 BYOK 接口',
  codex: '终端运行 codex login 登录官方账号，或点「自定义」绑定 BYOK 接口',
  claude: '终端运行 claude login，或点「自定义」绑定 BYOK 接口',
  gemini: '运行 gemini 完成 Google 账号授权，或点「自定义」绑定 BYOK 接口',
  agy: '运行 agy 完成 Antigravity 登录，或检查 ~/.gemini/antigravity-cli/settings.json 与 ~/.gemini/config/',
  omp: '在 ~/.omp/settings.json 配置模型，或点「自定义」绑定接口',
  opencode: '在 ~/.config/opencode/opencode.json 配置模型，或点「自定义」绑定接口',
  dsh: '在 DSH CLI 完成登录或按需传入隔离主目录',
}

function buildAuthState(
  id: WorkerHarnessId,
  available: boolean,
  cfg: CliHarnessConfig | undefined,
  detected: HarnessProbeInfo['detectedConfig'],
  homeDir: string | undefined,
): { readiness: HarnessReadiness; authSource: HarnessAuthSource; authHint?: string } {
  if (cfg?.enabled === false) return { readiness: 'disabled', authSource: 'none', authHint: '已在配置中停用' }
  if (!available) return { readiness: 'uninstalled', authSource: 'none' }
  if (cfg?.providerId) {
    return {
      readiness: 'ready',
      authSource: 'byok',
      authHint: `已绑定自定义接口：${cfg.providerId}${cfg.model ? ` / ${cfg.model}` : ''}`,
    }
  }
  const auth = inspectLocalHarnessAuth(id, homeDir, detected)
  if (auth.hasNativeAuth) {
    return {
      readiness: 'ready',
      authSource: 'native',
      authHint: auth.detail ?? '已检测到原生登录与本机配置',
    }
  }
  return {
    readiness: 'needs_auth',
    authSource: 'none',
    authHint: LOGIN_HINTS[id] ?? '未检测到原生登录，请先登录客户端或绑定自定义模型',
  }
}

function probeExternalBinary(meta: HarnessMeta, cfg?: CliHarnessConfig, homeDir?: string): Promise<HarnessProbeInfo> {
  const command = cfg?.command ?? meta.defaultCommand
  const detectedConfig = inspectLocalHarnessConfig(meta.id, homeDir)
  const installHint = INSTALL_HINTS[meta.id]
  if (cfg?.enabled === false) {
    return Promise.resolve({
      id: meta.id,
      label: meta.label,
      protocol: meta.protocol,
      available: false,
      command,
      reason: 'disabled by config',
      readiness: 'disabled',
      authSource: 'none',
      authHint: '已在配置中停用',
      ...(installHint ? { installHint } : {}),
      ...(detectedConfig ? { detectedConfig } : {}),
    })
  }

  return new Promise(resolve => {
    execFile(command, ['--version'], { timeout: PROBE_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code
        const killed = (err as { killed?: boolean }).killed
        const reason = code === 'ENOENT'
          ? `command not found: ${command}`
          : killed
            ? `probe timeout (${PROBE_TIMEOUT_MS}ms)`
            : (stderr?.trim() || err.message)
        resolve({
          id: meta.id,
          label: meta.label,
          protocol: meta.protocol,
          available: false,
          command,
          reason,
          readiness: 'uninstalled',
          authSource: 'none',
          ...(installHint ? { installHint } : {}),
          ...(detectedConfig ? { detectedConfig } : {}),
        })
        return
      }
      const rawVer = (stdout || stderr || '').trim().split(/\r?\n/)[0]?.trim()
      const auth = buildAuthState(meta.id, true, cfg, detectedConfig, homeDir)
      resolve({
        id: meta.id,
        label: meta.label,
        protocol: meta.protocol,
        available: true,
        command,
        version: rawVer || undefined,
        readiness: auth.readiness,
        authSource: auth.authSource,
        ...(auth.authHint ? { authHint: auth.authHint } : {}),
        ...(installHint ? { installHint } : {}),
        ...(detectedConfig ? { detectedConfig } : {}),
      })
    })
  })
}

/** 探测全部 9 个 Worker Harness 的本地可用性与版本（pi 恒可用，其余 2.5s 超时安全探针，默认 60s TTL 缓存）。 */
export async function probeHarnesses(
  overrides?: Partial<Record<WorkerHarnessId, CliHarnessConfig>>,
  opts?: { readonly forceRefresh?: boolean; readonly ttlMs?: number; readonly hasProviders?: boolean; readonly homeDir?: string },
): Promise<readonly HarnessProbeInfo[]> {
  const ttlMs = opts?.ttlMs ?? DEFAULT_HARNESS_PROBE_TTL_MS
  const key = `${normalizeOverridesKey(overrides)}|hp=${opts?.hasProviders !== false}|hd=${opts?.homeDir ?? ''}`
  const now = Date.now()
  if (!opts?.forceRefresh && ttlMs > 0) {
    const cached = probeCache.get(key)
    if (cached && now < cached.expiresAt) return cached.value
  }

  const results = await Promise.all(
    HARNESS_CATALOG.map(meta => {
      if (meta.id === 'pi') {
        const noProv = opts?.hasProviders === false
        return Promise.resolve<HarnessProbeInfo>({
          id: 'pi',
          label: meta.label,
          protocol: meta.protocol,
          available: true,
          command: meta.defaultCommand,
          readiness: noProv ? 'needs_auth' : 'ready',
          authSource: noProv ? 'none' : 'byok',
          authHint: noProv ? '尚未配置模型接口，请先添加接口或同步网关' : '内置执行器，跟随全局模型接口',
        })
      }
      return probeExternalBinary(meta, overrides?.[meta.id], opts?.homeDir)
    }),
  )
  if (ttlMs > 0) probeCache.set(key, { expiresAt: Date.now() + ttlMs, value: results })
  return results
}

/** 按 harness 分发外部 CLI Worker 任务到对应的协议适配器。 */
export async function runExternalWorker(input: ExternalWorkerRunInput): Promise<ExternalWorkerRunResult> {
  const dispatch: Record<ExternalHarnessId, (inp: ExternalWorkerRunInput) => Promise<ExternalWorkerRunResult>> = {
    claude: runClaudeAdapter,
    codex: runCodexAdapter,
    mcode: runAcpAdapter,
    omp: runAcpAdapter,
    opencode: runAcpAdapter,
    agy: runAcpAdapter,
    gemini: runAcpAdapter,
    dsh: runAcpAdapter,
  }
  return dispatch[input.harness](input)
}
