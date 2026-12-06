/** 开放插入点三档热插拔模块契约（.md / 单文件 .ts / 跨语言 Sidecar / 严格 Deposit）。 */
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import type { UnmeasuredCause } from '../judgement/types.ts'

export type ModuleKind = 'markdown' | 'ts' | 'sidecar' | 'deposit'
export type ModuleStage = 'shadow' | 'observe' | 'active' | 'enforce' | 'disabled'

/** 覆盖 Pi 1.8.0 原生执行核点与编排治理点的开放钩子名（允许自定义 scope.stage 扩展）。 */
export type OpenHookName =
  | 'input'
  | 'before_agent_start'
  | 'context'
  | 'context_with_system'
  | 'before_provider_request'
  | 'after_provider_response'
  | 'tool_call'
  | 'tool_result'
  | 'turn_end'
  | 'agent_before_settle'
  | 'session_before_compact'
  | 'session_compact'
  | `${string}.${string}`

export interface SidecarManifest {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly hooks: readonly OpenHookName[]
  readonly command?: readonly string[]
  readonly url?: string
  readonly timeoutMs?: number
  readonly stage?: ModuleStage
  readonly casesPath?: string
}

export interface SidecarHookInput {
  readonly moduleId: string
  readonly hook: OpenHookName
  readonly stage: ModuleStage
  readonly taskId?: string
  readonly workDir?: string
  readonly event: unknown
}

export interface SidecarHookResult {
  readonly action: 'allow' | 'deny' | 'modify' | 'observe' | 'unmeasured'
  readonly cause?: UnmeasuredCause
  readonly reason?: string
  readonly patch?: Record<string, unknown>
  readonly systemPromptAppend?: string
  readonly continue?: boolean
  readonly continueMessage?: string
}

export type ModuleRuntimeCapability = 'executable' | 'playbook' | 'host_scope_only'

export interface LoadedModuleInfo {
  readonly id: string
  readonly name: string
  readonly kind: ModuleKind
  readonly stage: ModuleStage
  readonly path: string
  readonly hooks: readonly string[]
  readonly description?: string
  readonly hasCases: boolean
  readonly builtin?: boolean
  readonly runtimeCapability?: ModuleRuntimeCapability
  readonly runtimeNote?: string
  readonly error?: string
}

export interface ModuleInvocationMetric {
  readonly moduleId: string
  readonly hook: string
  readonly stage: ModuleStage
  readonly outcome: 'allow' | 'deny' | 'modify' | 'observe' | 'unmeasured'
  readonly wouldBlock?: boolean
  readonly durationMs: number
  readonly reason?: string
  readonly taskId?: string
}

export interface ModuleRuntimeBindings {
  readonly inlineExtensions: readonly InlineExtension[]
  readonly tsExtensionPaths: readonly string[]
  readonly skillPaths: readonly string[]
}
