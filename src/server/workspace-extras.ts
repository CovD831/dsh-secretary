/** 受治理 Worktree GC、命名通用空间创建与只读 Provider 预设清单路由。 */
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { ApprovalMode, Settings } from '../policy.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import { assertValidNamedSpaceId, provisionNamedSpace } from '../workspaces/general-space.ts'
import { pruneStaleWorktrees } from '../workspaces/gc.ts'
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
  try { return realpathSync(p) } catch {
    const parent = dirname(p)
    return parent === p ? resolve(p) : join(safeReal(parent), basename(p))
  }
}

export interface RunWorkspacesGcOptions {
  readonly activeWorkDirs?: readonly string[] | (() => readonly string[])
}

/** 对本进程托管的 worktree 运行受 `workspace.gc` 硬闸保护的安全回收（仅清理已结束、干净且已合并分支）。 */
export async function runWorkspacesGc(host: SecretaryHost, opts?: RunWorkspacesGcOptions): Promise<{
  readonly checked: number
  readonly removed: number
  readonly kept: number
  readonly pruned: number
  readonly results: Array<{ readonly workspaceId: string; readonly path: string; readonly branch?: string; readonly removed: boolean; readonly branchRemoved: boolean; readonly reason?: string }>
}> {
  const wtRoot = safeReal(join(host.stateDir, 'worktrees'))
  const tasks = host.tasks.list()
  const rawActive = typeof opts?.activeWorkDirs === 'function' ? opts.activeWorkDirs() : (opts?.activeWorkDirs ?? [])
  const activeDirectDirs = new Set(rawActive.filter(Boolean).map(safeReal))
  const now = new Date().toISOString()
  let totalPruned = 0
  const results: Array<{ readonly workspaceId: string; readonly path: string; readonly branch?: string; readonly removed: boolean; readonly branchRemoved: boolean; readonly reason?: string }> = []

  for (const ws of host.getSettings().workspaces) {
    if (ws.kind === 'space' || !existsSync(ws.repository)) continue
    try { totalPruned += (await pruneStaleWorktrees(ws.repository)).pruned } catch { continue }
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
  return { checked: results.length, removed, kept: results.length - removed, pruned: totalPruned, results }
}

const VALID_APPROVAL = new Set(['always-ask', 'smart-auto', 'full-trust'])

export function createNamedSpaceOnHost(
  host: SecretaryHost,
  input: { readonly id: string; readonly description?: string; readonly approvalMode?: ApprovalMode; readonly sourceKind?: 'human' | 'secretary'; readonly sourceRef?: string },
): { readonly space: Settings['workspaces'][number]; readonly items: Settings['workspaces'] } {
  const id = assertValidNamedSpaceId(input.id)
  const current = host.getSettings().workspaces
  if (current.some(w => w.id === id)) {
    throw Object.assign(new Error(`空间或工作区 "${id}" 已存在`), { statusCode: 409 })
  }
  const prov = provisionNamedSpace(host.stateDir, id)
  const desc = input.description?.trim().slice(0, 200)
  const space: Settings['workspaces'][number] = {
    id, kind: 'space', ...(desc ? { description: desc } : {}), repository: prov.workDir,
    baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place',
    ...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
  }
  const updated = host.updateSettings({ workspaces: [...current, space] })
  host.appender.append({
    id: `space:created:${id}:${randomUUID().slice(0, 8)}`, at: new Date().toISOString(),
    stream: `space:${id}`, type: 'space.created',
    source: { kind: input.sourceKind ?? 'human', ref: input.sourceRef ?? 'boss' },
    evidence: [], taint: 'trusted',
    payload: { id, kind: 'space', workDir: prov.workDir, ...(desc ? { description: desc } : {}) },
  })
  return { space, items: updated.workspaces }
}

export function createWorkspaceExtrasRoutes(host: SecretaryHost, opts?: RunWorkspacesGcOptions): ExtraRouteHandler {
  return async (req, _res, url, readJson, sendJson) => {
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
    if (method === 'POST' && p === '/api/spaces') {
      try {
        const b = await readJson<{ id?: unknown; description?: unknown; approvalMode?: unknown }>()
        const id = typeof b.id === 'string' ? b.id : ''
        const description = typeof b.description === 'string' ? b.description : undefined
        const rawMode = b.approvalMode
        if (rawMode !== undefined && rawMode !== '' && (typeof rawMode !== 'string' || !VALID_APPROVAL.has(rawMode))) {
          sendJson(400, { error: `非法的 approvalMode: ${String(rawMode)}` }); return true
        }
        const res = createNamedSpaceOnHost(host, {
          id, ...(description ? { description } : {}), ...(typeof rawMode === 'string' && rawMode ? { approvalMode: rawMode as ApprovalMode } : {}),
        })
        sendJson(201, res)
      } catch (err) {
        if (err instanceof SyntaxError) { sendJson(400, { error: `JSON 请求体格式非法：${err.message}` }); return true }
        const code = err && typeof err === 'object' && typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode : 500
        sendJson(code, { error: err instanceof Error ? err.message : String(err) })
      }
      return true
    }
    return false
  }
}
