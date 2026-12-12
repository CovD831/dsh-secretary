import { execFile } from 'node:child_process'
import { runAcpAdapter } from './acp-adapter.ts'
import { runClaudeAdapter } from './claude-adapter.ts'
import { runCodexAdapter } from './codex-adapter.ts'
import { inspectLocalHarnessConfig } from './local-config.ts'
import type {
  CliHarnessConfig,
  ExternalHarnessId,
  ExternalWorkerRunInput,
  ExternalWorkerRunResult,
  HarnessProbeInfo,
  HarnessProtocol,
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
  { id: 'omp', label: 'Oh My Pi (omp)', protocol: 'acp', defaultCommand: 'omp' },
  { id: 'dsh', label: 'DSH CLI', protocol: 'acp', defaultCommand: 'dsh' },
  { id: 'opencode', label: 'OpenCode', protocol: 'acp', defaultCommand: 'opencode' },
  { id: 'agy', label: 'Antigravity CLI', protocol: 'acp', defaultCommand: 'agy' },
  { id: 'gemini', label: 'Gemini CLI', protocol: 'acp', defaultCommand: 'gemini' },
]

function probeExternalBinary(meta: HarnessMeta, cfg?: CliHarnessConfig): Promise<HarnessProbeInfo> {
  const command = cfg?.command ?? meta.defaultCommand
  const detectedConfig = inspectLocalHarnessConfig(meta.id)
  if (cfg?.enabled === false) {
    return Promise.resolve({
      id: meta.id,
      label: meta.label,
      protocol: meta.protocol,
      available: false,
      command,
      reason: 'disabled by config',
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
        resolve({ id: meta.id, label: meta.label, protocol: meta.protocol, available: false, command, reason, ...(detectedConfig ? { detectedConfig } : {}) })
        return
      }
      const rawVer = (stdout || stderr || '').trim().split(/\r?\n/)[0]?.trim()
      resolve({
        id: meta.id,
        label: meta.label,
        protocol: meta.protocol,
        available: true,
        command,
        version: rawVer || undefined,
        ...(detectedConfig ? { detectedConfig } : {}),
      })
    })
  })
}

/** 探测全部 8 个 Worker Harness 的本地可用性与版本（pi 恒可用，其余 2.5s 超时安全探针，默认 60s TTL 缓存）。 */
export async function probeHarnesses(
  overrides?: Partial<Record<WorkerHarnessId, CliHarnessConfig>>,
  opts?: { readonly forceRefresh?: boolean; readonly ttlMs?: number },
): Promise<readonly HarnessProbeInfo[]> {
  const ttlMs = opts?.ttlMs ?? DEFAULT_HARNESS_PROBE_TTL_MS
  const key = normalizeOverridesKey(overrides)
  const now = Date.now()
  if (!opts?.forceRefresh && ttlMs > 0) {
    const cached = probeCache.get(key)
    if (cached && now < cached.expiresAt) return cached.value
  }

  const results = await Promise.all(
    HARNESS_CATALOG.map(meta => {
      if (meta.id === 'pi') {
        return Promise.resolve<HarnessProbeInfo>({
          id: 'pi',
          label: meta.label,
          protocol: meta.protocol,
          available: true,
          command: meta.defaultCommand,
        })
      }
      return probeExternalBinary(meta, overrides?.[meta.id])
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
    omp: runAcpAdapter,
    opencode: runAcpAdapter,
    agy: runAcpAdapter,
    gemini: runAcpAdapter,
    dsh: runAcpAdapter,
  }
  return dispatch[input.harness](input)
}
