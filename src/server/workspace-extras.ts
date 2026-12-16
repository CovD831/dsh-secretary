/** 受治理 Worktree GC 与只读 Provider 预设清单路由。 */
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import { isBranchMergedIntoBase, observeWorktrees, runWorkspaceGc, type GcSubject } from '../workspaces/index.ts'
import type { ExtraRouteHandler } from './http-server.ts'

export interface ProviderPreset {
  readonly id: string
  readonly name: string
  readonly api: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai'
  readonly baseUrl: string
  readonly requiresKey: boolean
  readonly note: string
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = Object.freeze([
  { id: 'deepseek', name: 'DeepSeek 官方', api: 'openai-completions', baseUrl: 'https://api.deepseek.com/v1', requiresKey: true, note: '高性价比中文推理与编码主力' },
  { id: 'openai', name: 'OpenAI', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1', requiresKey: true, note: 'GPT-5 / o 系列 Responses 协议' },
  { id: 'anthropic', name: 'Anthropic Claude', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', requiresKey: true, note: 'Claude Messages 原生协议' },
  { id: 'gemini', name: 'Google Gemini', api: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', requiresKey: true, note: 'Gemini 原生协议' },
  { id: 'openrouter', name: 'OpenRouter 聚合', api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1', requiresKey: true, note: '单 Key 聚合多厂商模型' },
  { id: 'siliconflow', name: '硅基流动 SiliconFlow', api: 'openai-completions', baseUrl: 'https://api.siliconflow.cn/v1', requiresKey: true, note: '国内 OpenAI 兼容聚合站' },
  { id: 'ollama', name: 'Ollama 本机', api: 'openai-completions', baseUrl: 'http://127.0.0.1:11434/v1', requiresKey: false, note: '本机离线推理（无需真实 Key）' },
])

function safeReal(p: string): string {
  try { return realpathSync(p) } catch { return resolve(p) }
}

export interface RunWorkspacesGcOptions {
  readonly activeWorkDirs?: readonly string[] | (() => readonly string[])
}

/** 对本进程托管的 worktree 运行受 `workspace.gc` 硬闸保护的安全回收（仅清理已结束、干净且已合并分支）。 */
export async function runWorkspacesGc(host: SecretaryHost, opts?: RunWorkspacesGcOptions): Promise<{
  readonly checked: number
  readonly removed: number
  readonly kept: number
  readonly results: Array<{ readonly workspaceId: string; readonly path: string; readonly branch?: string; readonly removed: boolean; readonly branchRemoved: boolean; readonly reason?: string }>
}> {
  const wtRoot = safeReal(join(host.stateDir, 'worktrees'))
  const tasks = host.tasks.list()
  const rawActive = typeof opts?.activeWorkDirs === 'function' ? opts.activeWorkDirs() : (opts?.activeWorkDirs ?? [])
  const activeDirectDirs = new Set(rawActive.filter(Boolean).map(safeReal))
  const now = new Date().toISOString()
  const results: Array<{ readonly workspaceId: string; readonly path: string; readonly branch?: string; readonly removed: boolean; readonly branchRemoved: boolean; readonly reason?: string }> = []

  for (const ws of host.getSettings().workspaces) {
    if (ws.editMode === 'in-place' || !existsSync(ws.repository)) continue
    let trees
    try { trees = await observeWorktrees(ws.repository) } catch { continue }
    const repoReal = safeReal(ws.repository)

    for (const tree of trees) {
      const treeReal = safeReal(tree.path)
      if (treeReal === repoReal || !treeReal.startsWith(`${wtRoot}${sep}`)) continue
      const task = tasks.find(t => t.workDir && safeReal(t.workDir) === treeReal)
      const endedByTask = !task || (task.status !== 'running' && task.status !== 'queued' && task.status !== 'waiting_approval' && task.status !== 'waiting_quota')
      const ended = endedByTask && !activeDirectDirs.has(treeReal)
      const mergedIntoBase = tree.branch ? await isBranchMergedIntoBase(ws.repository, tree.branch, ws.baseBranch) : undefined
      const subject: GcSubject = {
        ticket: {
          id: task?.id ?? tree.branch ?? tree.path,
          ...(ended ? {
            ended: {
              at: task?.endedAt ?? now,
              by: 'executor' as const,
              outcome: task?.status === 'failed' || task?.status === 'cancelled' ? ('stopped' as const) : ('completed' as const),
            },
          } : {}),
        },
        tree,
        mergedIntoBase,
        now,
      }
      const outcome = await runWorkspaceGc(ws.repository, host.registry, subject)
      if (outcome.removed && task && !task.worktreeCleanedAt) {
        host.tasks.patchRecord(task.id, { worktreeCleanedAt: now })
      }
      const reason = outcome.error
        ?? (outcome.plan.kind === 'keep'
          ? (outcome.plan.because.kind === 'deny' ? outcome.plan.because.blockers.join('；') : outcome.plan.because.kind === 'unmeasured' ? outcome.plan.because.detail : undefined)
          : undefined)
      results.push({
        workspaceId: ws.id, path: tree.path, ...(tree.branch ? { branch: tree.branch } : {}),
        removed: outcome.removed, branchRemoved: outcome.branchRemoved, ...(reason ? { reason } : {}),
      })
    }
  }
  const removed = results.filter(r => r.removed).length
  return { checked: results.length, removed, kept: results.length - removed, results }
}

export function createWorkspaceExtrasRoutes(host: SecretaryHost, opts?: RunWorkspacesGcOptions): ExtraRouteHandler {
  return async (req, _res, url, _readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const p = url.pathname

    if (method === 'GET' && p === '/api/providers/presets') {
      sendJson(200, { items: PROVIDER_PRESETS })
      return true
    }
    if (method === 'POST' && p === '/api/workspaces/gc') {
      sendJson(200, await runWorkspacesGc(host, opts))
      return true
    }
    return false
  }
}
