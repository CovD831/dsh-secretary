/** 模块运行时绑定组装器：把 Markdown/Skill、单文件 .ts 与跨语言 Sidecar 映射为 Pi 1.8.0 扩展与技能路径。 */
import { statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import type { IsolatedDiffReviewer } from '../runtime/isolated-verifier.ts'
import { buildDepositExtension, type LoadedDepositPackage } from './deposit-runtime.ts'
import { invokeSidecarHook } from './sidecar.ts'
import type {
  LoadedModuleInfo, ModuleInvocationMetric, ModuleRuntimeBindings, SidecarManifest,
} from './types.ts'

export interface BindableModule {
  readonly info: LoadedModuleInfo
  readonly markdownBody?: string
  readonly sidecar?: { readonly manifest: SidecarManifest; readonly dir: string }
  readonly depositPkg?: LoadedDepositPackage
}

export interface BuildBindingsInput {
  readonly modules: Iterable<BindableModule>
  readonly recordMetric: (metric: ModuleInvocationMetric) => void
  readonly mode?: 'secretary' | 'readonly' | 'coding'
  readonly taskId?: string
  readonly workDir?: string
  readonly declaredPaths?: readonly string[]
  readonly taskPrompt?: string
  readonly runDiffReview?: IsolatedDiffReviewer
}

function buildSidecarExtension(
  info: LoadedModuleInfo,
  sc: { readonly manifest: SidecarManifest; readonly dir: string },
  recordMetric: (m: ModuleInvocationMetric) => void,
  ctx: { readonly taskId?: string; readonly workDir?: string },
): InlineExtension {
  const isBlockingStage = info.stage === 'active' || info.stage === 'enforce'
  const baseInput = (hook: SidecarManifest['hooks'][number], event: unknown) => ({
    moduleId: info.id,
    hook,
    stage: info.stage,
    ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
    ...(ctx.workDir ? { workDir: ctx.workDir } : {}),
    event,
  })
  const emitMetric = (
    hook: string,
    res: { readonly action: ModuleInvocationMetric['outcome']; readonly reason?: string },
    durationMs: number,
    wouldBlock?: boolean,
  ) => {
    recordMetric({
      moduleId: info.id,
      hook,
      stage: info.stage,
      outcome: res.action,
      ...(wouldBlock !== undefined ? { wouldBlock } : {}),
      durationMs,
      ...(res.reason ? { reason: res.reason } : {}),
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
    })
  }

  return {
    name: `sidecar:${info.id}`,
    hidden: true,
    factory: pi => {
      for (const hook of sc.manifest.hooks) {
        if (hook === 'tool_call') {
          pi.on('tool_call', async ev => {
            const { result, durationMs } = await invokeSidecarHook(sc.manifest, sc.dir, baseInput(hook, {
              toolName: ev.toolName, toolCallId: ev.toolCallId, input: ev.input,
            }))
            emitMetric(hook, result, durationMs, result.action === 'deny')
            if (!isBlockingStage) return undefined
            if (result.action === 'modify' && result.patch) Object.assign(ev.input, result.patch)
            if (result.action === 'deny') return { block: true, reason: `[module:${info.id}] ${result.reason ?? 'blocked'}` }
            return undefined
          })
        } else if (hook === 'tool_result') {
          pi.on('tool_result', async ev => {
            const { result, durationMs } = await invokeSidecarHook(sc.manifest, sc.dir, baseInput(hook, {
              toolName: ev.toolName, toolCallId: ev.toolCallId, isError: ev.isError,
            }))
            emitMetric(hook, result, durationMs)
            return undefined
          })
        } else if (hook === 'before_agent_start') {
          pi.on('before_agent_start', async ev => {
            const { result, durationMs } = await invokeSidecarHook(sc.manifest, sc.dir, baseInput(hook, {
              systemPromptLen: ev.systemPrompt.length, messageType: ev.messageType,
            }))
            emitMetric(hook, result, durationMs)
            if (isBlockingStage && result.systemPromptAppend) {
              return { systemPrompt: `${ev.systemPrompt}\n\n${result.systemPromptAppend}` }
            }
            return undefined
          })
        } else if (hook === 'turn_end') {
          pi.on('turn_end', async ev => {
            const { result, durationMs } = await invokeSidecarHook(sc.manifest, sc.dir, baseInput(hook, {
              turnIndex: ev.turnIndex, toolResultCount: ev.toolResults.length,
            }))
            emitMetric(hook, result, durationMs)
          })
        } else if (hook === 'agent_before_settle') {
          pi.on('agent_before_settle', async ev => {
            const { result, durationMs } = await invokeSidecarHook(sc.manifest, sc.dir, baseInput(hook, {
              outcome: ev.outcome,
            }))
            emitMetric(hook, result, durationMs, Boolean(result.continue))
            if (isBlockingStage && result.continue) {
              return {
                continue: true,
                entries: [{
                  type: 'custom_message',
                  customType: `module_${info.id}`,
                  content: result.continueMessage ?? result.reason ?? '请复核后再结单',
                  display: false,
                }],
              }
            }
            return undefined
          })
        }
      }
    },
  }
}

/** 根据当前各模块阶段组装单次会话运行时绑定（shadow/observe 绝不阻断或改写主流程；秘书仅注入纯 .md Playbook）。 */
export function buildModuleBindings(input: BuildBindingsInput): ModuleRuntimeBindings {
  const inlineExtensions: InlineExtension[] = []
  const tsExtensionPaths: string[] = []
  const skillPaths: string[] = []
  const isSecretary = input.mode === 'secretary'
  const isReadonly = input.mode === 'readonly'

  const activePlaybooks: Array<{ id: string; stage: LoadedModuleInfo['stage']; body: string }> = []
  const observedPlaybooks: Array<{ id: string; stage: LoadedModuleInfo['stage'] }> = []
  const activeSkills: Array<{ id: string; stage: LoadedModuleInfo['stage'] }> = []

  for (const mod of input.modules) {
    const { info } = mod
    if (info.stage === 'disabled' || info.error) continue
    const isActive = info.stage === 'active' || info.stage === 'enforce'

    if (info.kind === 'markdown') {
      if (basename(info.path) === 'SKILL.md') {
        if (isSecretary) continue
        if (isActive) {
          skillPaths.push(dirname(info.path))
          activeSkills.push({ id: info.id, stage: info.stage })
        } else {
          observedPlaybooks.push({ id: info.id, stage: info.stage })
        }
      } else if (mod.markdownBody) {
        if (isActive) activePlaybooks.push({ id: info.id, stage: info.stage, body: mod.markdownBody })
        else observedPlaybooks.push({ id: info.id, stage: info.stage })
      }
      continue
    }

    if (isSecretary) continue

    if (info.kind === 'ts' && isActive && statSync(info.path).isFile()) {
      tsExtensionPaths.push(info.path)
      continue
    }

    if (info.kind === 'sidecar' && mod.sidecar) {
      inlineExtensions.push(buildSidecarExtension(info, mod.sidecar, input.recordMetric, {
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.workDir ? { workDir: input.workDir } : {}),
      }))
      continue
    }

    if (info.kind === 'deposit' && mod.depositPkg && !isReadonly) {
      const ext = buildDepositExtension(info, mod.depositPkg, input.recordMetric, {
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.workDir ? { workDir: input.workDir } : {}),
        ...(input.declaredPaths ? { declaredPaths: input.declaredPaths } : {}),
        ...(input.taskPrompt !== undefined ? { taskPrompt: input.taskPrompt } : {}),
        ...(input.runDiffReview ? { runDiffReview: input.runDiffReview } : {}),
      })
      if (ext) inlineExtensions.push(ext)
    }
  }

  if (activePlaybooks.length > 0 || observedPlaybooks.length > 0 || activeSkills.length > 0) {
    inlineExtensions.push({
      name: 'v3-markdown-playbooks',
      hidden: true,
      factory: pi => {
        pi.on('before_agent_start', ev => {
          const t0 = Date.now()
          for (const m of observedPlaybooks) {
            input.recordMetric({
              moduleId: m.id, hook: 'before_agent_start', stage: m.stage, outcome: 'observe',
              durationMs: Date.now() - t0, ...(input.taskId ? { taskId: input.taskId } : {}),
            })
          }
          for (const m of activeSkills) {
            input.recordMetric({
              moduleId: m.id, hook: 'before_agent_start', stage: m.stage, outcome: 'modify',
              durationMs: Date.now() - t0, ...(input.taskId ? { taskId: input.taskId } : {}),
            })
          }
          if (activePlaybooks.length === 0) return undefined
          const joined = activePlaybooks.map(m => `## Playbook: ${m.id}\n${m.body}`).join('\n\n')
          for (const m of activePlaybooks) {
            input.recordMetric({
              moduleId: m.id, hook: 'before_agent_start', stage: m.stage, outcome: 'modify',
              durationMs: Date.now() - t0, ...(input.taskId ? { taskId: input.taskId } : {}),
            })
          }
          return { systemPrompt: `${ev.systemPrompt}\n\n${joined}` }
        })
      },
    })
  }

  return { inlineExtensions, tsExtensionPaths, skillPaths }
}
