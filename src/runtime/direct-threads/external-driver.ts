/** 通用外部 CLI 直连驱动（Codex / OpenCode / Gemini / agy / DSH）：统一适配既有协议适配器与会话 resume 续聊。 */
import { join } from 'node:path'
import type { Settings } from '../../policy.ts'
import { runExternalWorker } from '../cli-adapters/registry.ts'
import type { ExternalHarnessId, HarnessEffort } from '../cli-adapters/types.ts'
import { toTaskTokenUsage } from '../external-worker-exec.ts'
import { resolveCapabilitySandboxOpts } from '../capabilities.ts'
import type { ProviderManager } from '../providers.ts'
import {
  classifyToolCategory, stripProviderModelPrefix, type DirectSessionDriver, type DirectTurnCallbacks,
  type DirectTurnInput, type DirectTurnResult, type ThreadRecord,
} from './types.ts'

export interface ExternalDirectDriverDeps {
  readonly thread: ThreadRecord
  readonly harness: ExternalHarnessId
  readonly stateDir: string
  readonly getSettings: () => Settings
  readonly providers?: ProviderManager
}

function buildPrompt(input: DirectTurnInput): string {
  const parts: string[] = []
  if (input.files && input.files.length > 0) {
    parts.push(`相关文件上下文：\n${input.files.map(f => `- ${f}`).join('\n')}`)
  }
  if (input.attachments && input.attachments.length > 0) {
    parts.push(`附带图片路径：\n${input.attachments.map(a => `- ${a.path} (${a.name})`).join('\n')}`)
  }
  parts.push(input.prompt)
  return parts.join('\n\n')
}

export class ExternalDirectDriver implements DirectSessionDriver {
  readonly harness: ExternalHarnessId
  readonly canSteer = false

  private externalSessionId?: string
  private activeCtrl?: AbortController
  private disposed = false

  constructor(private readonly deps: ExternalDirectDriverDeps) {
    this.harness = deps.harness
    this.externalSessionId = deps.thread.externalSessionId
  }

  isBusy(): boolean { return Boolean(this.activeCtrl) }

  async sendTurn(input: DirectTurnInput, callbacks: DirectTurnCallbacks): Promise<DirectTurnResult> {
    if (this.disposed) throw new Error('会话已释放')
    const ctrl = new AbortController()
    this.activeCtrl = ctrl
    const settings = this.deps.getSettings()
    const override = settings.harnesses?.overrides?.[this.harness]
    const providerId = this.deps.thread.provider || override?.providerId
    const env = providerId ? this.deps.providers?.resolveExternalCliEnv(providerId, this.harness) : undefined
    const capSandbox = resolveCapabilitySandboxOpts(this.deps.thread.capabilities)
    const normalizedModel = stripProviderModelPrefix(this.deps.thread.model, providerId)
    const mergedCfg = {
      ...(override ?? {}),
      ...(providerId ? { providerId } : {}),
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(this.deps.thread.effort ? { effort: this.deps.thread.effort as HarnessEffort } : {}),
      ...(this.deps.thread.strictIsolation !== undefined ? { strictIsolation: this.deps.thread.strictIsolation } : {}),
    }
    const startedTools = new Map<string, number>()
    let assistantText = ''

    try {
      const res = await runExternalWorker({
        harness: this.harness,
        taskId: this.deps.thread.id,
        mode: 'coding',
        workDir: this.deps.thread.workDir,
        prompt: buildPrompt(input),
        ...(this.externalSessionId ? { resumeSessionId: this.externalSessionId } : {}),
        tempDir: join(this.deps.stateDir, 'task-tmp', this.deps.thread.id),
        extraDenyReadDirs: [join(this.deps.stateDir, 'connectors'), join(this.deps.stateDir, 'models')],
        ...(capSandbox.extraWriteDirs.length ? { extraWriteDirs: capSandbox.extraWriteDirs } : {}),
        ...(capSandbox.preserveXdgConfig ? { preserveXdgConfig: true } : {}),
        timeoutMs: 600_000,
        idleTimeoutMs: 300_000,
        ...(env ? { env } : {}),
        config: mergedCfg,
        signal: ctrl.signal,
        onSessionId: sid => {
          if (sid && sid !== this.externalSessionId) {
            this.externalSessionId = sid
            callbacks.onSessionMeta({ externalSessionId: sid })
          }
        },
        onPgid: pgid => callbacks.onPgid?.(pgid),
        onText: delta => {
          assistantText += delta
          callbacks.onAssistantDelta(delta)
        },
        onTool: ev => {
          const cid = `ext-${ev.name}-${ev.phase === 'start' ? startedTools.size : Math.max(0, startedTools.size - 1)}`
          if (ev.phase === 'start') {
            startedTools.set(cid, Date.now())
            callbacks.onToolStart({
              callId: cid,
              name: ev.name,
              category: classifyToolCategory(ev.name),
              summary: ev.summary,
              inputPreview: ev.summary,
            })
          } else {
            const st = startedTools.get(cid)
            callbacks.onToolEnd({
              callId: cid,
              name: ev.name,
              status: ev.isError ? 'failed' : 'completed',
              outputPreview: ev.summary,
              ...(st ? { durationMs: Date.now() - st } : {}),
            })
          }
        },
        onUsage: (u, cost) => {
          const tu = toTaskTokenUsage(u)
          if (tu) callbacks.onUsage(tu, cost)
        },
      })
      if (res.externalSessionId && res.externalSessionId !== this.externalSessionId) {
        this.externalSessionId = res.externalSessionId
        callbacks.onSessionMeta({ externalSessionId: res.externalSessionId })
      }
      const tokens = toTaskTokenUsage(res.tokens)
      if (tokens) callbacks.onUsage(tokens, res.costTotal)
      const finalText = assistantText || res.summary
      if (!assistantText && res.summary) callbacks.onAssistantDelta(res.summary)
      return {
        assistantText: finalText,
        aborted: ctrl.signal.aborted,
        ...(res.error ? { error: res.error } : {}),
        ...(tokens ? { tokens } : {}),
        ...(res.costTotal !== undefined ? { costTotal: res.costTotal } : {}),
      }
    } catch (err) {
      if (ctrl.signal.aborted) return { assistantText, aborted: true }
      return { assistantText, error: err instanceof Error ? err.message : String(err) }
    } finally {
      callbacks.onPgid?.(null)
      if (this.activeCtrl === ctrl) this.activeCtrl = undefined
    }
  }

  async abort(): Promise<boolean> {
    if (!this.activeCtrl) return false
    this.activeCtrl.abort()
    return true
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.activeCtrl?.abort()
  }
}
