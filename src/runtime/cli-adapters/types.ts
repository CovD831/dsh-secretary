export type WorkerHarnessId = 'pi' | 'claude' | 'codex' | 'dsh' | 'opencode' | 'agy' | 'gemini'

export type ExternalHarnessId = Exclude<WorkerHarnessId, 'pi'>

export type HarnessProtocol = 'embedded' | 'stream-json' | 'codex-json' | 'acp'

export type HarnessEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface CliHarnessConfig {
  readonly command?: string
  readonly model?: string
  readonly effort?: HarnessEffort
  readonly providerId?: string
  readonly extraArgs?: readonly string[]
  readonly enabled?: boolean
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

export interface ExternalWorkerRunInput {
  readonly harness: ExternalHarnessId
  readonly taskId: string
  readonly mode: 'readonly' | 'coding'
  readonly workDir: string
  readonly prompt: string
  readonly resumeSessionId?: string
  readonly tempDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly config?: CliHarnessConfig
  readonly onTool?: (event: ExternalToolEvent) => void
  readonly onText?: (delta: string) => void
  readonly onSessionId?: (sessionId: string) => void
}

export interface ExternalWorkerRunResult {
  readonly summary: string
  readonly exitCode: number
  readonly externalSessionId?: string
  readonly sandboxMode: 'macos-seatbelt' | 'local-fallback'
  readonly tokens?: ExternalTokenUsage
  readonly costTotal?: number
  readonly error?: string
  readonly preToolGuardStatus: 'unmeasured' | 'enforced'
}
