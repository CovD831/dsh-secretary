export type WorkerHarnessId = 'pi' | 'claude' | 'codex' | 'mcode' | 'omp' | 'dsh' | 'opencode' | 'agy' | 'gemini'

export type ExternalHarnessId = Exclude<WorkerHarnessId, 'pi'>

export type HarnessProtocol = 'embedded' | 'stream-json' | 'codex-json' | 'acp'

export type HarnessEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type HarnessReadiness = 'ready' | 'needs_auth' | 'uninstalled' | 'disabled'

export type HarnessAuthSource = 'native' | 'byok' | 'none'

export interface CliHarnessConfig {
  readonly command?: string
  readonly model?: string
  readonly effort?: HarnessEffort
  readonly providerId?: string
  readonly extraArgs?: readonly string[]
  readonly enabled?: boolean
  readonly strictIsolation?: boolean
  readonly isolatedHome?: string
}

export interface HarnessDetectedConfig {
  readonly model?: string
  readonly baseUrl?: string
  readonly effort?: string
  readonly availableModels?: readonly string[]
  readonly source?: string
}

export interface HarnessProbeInfo {
  readonly id: WorkerHarnessId
  readonly label: string
  readonly protocol: HarnessProtocol
  readonly available: boolean
  readonly command: string
  readonly version?: string
  readonly reason?: string
  readonly detectedConfig?: HarnessDetectedConfig
  readonly readiness?: HarnessReadiness
  readonly authSource?: HarnessAuthSource
  readonly authHint?: string
  readonly installHint?: string
}

export interface HarnessHandshakeResult {
  readonly ok: boolean
  readonly harness: WorkerHarnessId
  readonly status: 'ok' | 'needs_auth' | 'unreachable' | 'uninstalled' | 'error'
  readonly protocol: HarnessProtocol
  readonly latencyMs: number
  readonly authSource: HarnessAuthSource
  readonly summary: string
  readonly detail?: string
  readonly version?: string
  readonly resolvedModel?: string
}

export interface ExternalToolEvent {
  readonly phase: 'start' | 'end'
  readonly name: string
  readonly summary?: string
  readonly isError?: boolean
}

export interface ExternalTokenUsage {
  readonly input?: number
  readonly output?: number
  readonly cachedInput?: number
  readonly cacheWrite?: number
  readonly total?: number
}

export interface ExternalQuotaError {
  readonly retryAfterMs?: number
  readonly reason: string
}

export interface ExternalWorkerRunInput {
  readonly harness: ExternalHarnessId
  readonly taskId: string
  readonly mode: 'readonly' | 'coding'
  readonly workDir: string
  readonly prompt: string
  readonly resumeSessionId?: string
  readonly stateDir?: string
  readonly mcpServers?: readonly Record<string, unknown>[]
  readonly hostMcp?: Record<string, unknown>
  readonly attachments?: readonly { readonly id: string; readonly path: string; readonly mimeType: string; readonly name: string }[]
  readonly tempDir?: string
  readonly extraWriteDirs?: readonly string[]
  readonly extraDenyReadDirs?: readonly string[]
  readonly preserveXdgConfig?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly maxTurns?: number
  readonly maxTokens?: number
  readonly useBare?: boolean
  readonly preToolHook?: { readonly command: string; readonly matcher: string }
  readonly config?: CliHarnessConfig
  readonly onTool?: (event: ExternalToolEvent) => void
  readonly onText?: (delta: string) => void
  readonly onSessionId?: (sessionId: string) => void
  readonly onUsage?: (usage: ExternalTokenUsage, costTotal?: number) => void
  readonly onPgid?: (pgid: number) => void
}

export interface ExternalWorkerRunResult {
  readonly summary: string
  readonly exitCode: number
  readonly externalSessionId?: string
  readonly sandboxMode: 'macos-seatbelt' | 'local-fallback'
  readonly tokens?: ExternalTokenUsage
  readonly costTotal?: number
  readonly error?: string
  readonly quotaLimited?: ExternalQuotaError
  readonly budgetExceeded?: boolean
  readonly turnsExceeded?: boolean
  readonly preToolGuardStatus?: 'unmeasured' | 'enforced'
}
