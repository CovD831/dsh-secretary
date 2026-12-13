/** 工作区增强与常用 BYOK 预设路由：嵌套 Git 仓库探测、安全 git init、受治理 Worktree GC 与只读 Provider 预设清单。 */
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import { isBranchMergedIntoBase, observeWorktrees, runWorkspaceGc, type GcSubject } from '../workspaces/index.ts'
import type { ExtraRouteHandler } from './http-server.ts'
import { detectWorkspaceCowPaths, expandLocalPath, inspectDirectory, type DirectoryInspectResult } from './workspace-helper.ts'

const execFileAsync = promisify(execFile)
const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.next', '.turbo', 'vendor', 'coverage', '.venv', 'venv', '__pycache__'])
const MAX_DISCOVER_REPOS = 50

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

function isProtectedInitTarget(targetPath: string): boolean {
  const real = safeReal(targetPath)
  const home = safeReal(homedir())
  const blocked = new Set([
    '/', '/tmp', '/private/tmp', '/var', '/etc', '/usr', '/System', '/Applications',
    home, join(home, 'Desktop'), join(home, 'Documents'), join(home, 'Downloads'),
  ].map(safeReal))
  return blocked.has(real)
}

/** 扫描目录下嵌套的 Git 仓库（跳过 node_modules / target 等重目录，最多返回 50 个）。 */
export async function discoverNestedGitRepos(rawRoot: string, maxDepth = 3): Promise<{ readonly root: string; readonly items: DirectoryInspectResult[] }> {
  const root = expandLocalPath(rawRoot)
  if (!root || !isAbsolute(root) || !existsSync(root) || !statSync(root).isDirectory()) {
    throw Object.assign(new Error(`扫描目录不存在或不是有效绝对路径：${rawRoot}`), { statusCode: 400 })
  }
  const depthLimit = Math.max(1, Math.min(4, Math.floor(maxDepth)))
  const found: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]

  while (queue.length > 0 && found.length < MAX_DISCOVER_REPOS) {
    const cur = queue.shift()!
    if (existsSync(join(cur.dir, '.git'))) {
      found.push(cur.dir)
      continue
    }
    if (cur.depth >= depthLimit) continue
    let entries
    try { entries = readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith('.') || SKIP_SCAN_DIRS.has(ent.name)) continue
      queue.push({ dir: join(cur.dir, ent.name), depth: cur.depth + 1 })
    }
  }
  const items = await Promise.all(found.map(d => inspectDirectory(d)))
  return { root, items }
}

/** 安全初始化普通文件夹为 Git 仓库（禁止系统/主目录/桌面，支持可选初始提交以启用 worktree）。 */
export async function initGitWorkspace(rawPath: string, initialCommit = false): Promise<{ readonly ok: true; readonly alreadyGitRepo: boolean; readonly probe: DirectoryInspectResult }> {
  const dir = expandLocalPath(rawPath)
  if (!dir || !isAbsolute(dir) || !existsSync(dir) || !statSync(dir).isDirectory()) {
    throw Object.assign(new Error(`目录不存在或不是有效绝对路径：${rawPath}`), { statusCode: 400 })
  }
  if (isProtectedInitTarget(dir)) {
    throw Object.assign(new Error(`出于安全保护，禁止在系统目录或用户公共目录执行 git init：${dir}`), { statusCode: 403 })
  }
  const before = await inspectDirectory(dir)
  if (before.isGitRepo) return { ok: true, alreadyGitRepo: true, probe: before }

  try {
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir, encoding: 'utf8', timeout: 8000 })
  } catch {
    await execFileAsync('git', ['init'], { cwd: dir, encoding: 'utf8', timeout: 8000 })
  }
  if (initialCommit) {
    await execFileAsync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', timeout: 15_000 })
    await execFileAsync('git', ['-c', 'user.name=dsh-secretary', '-c', 'user.email=secretary@local', 'commit', '--allow-empty', '-m', 'chore: initial commit'], { cwd: dir, encoding: 'utf8', timeout: 15_000 })
  }
  return { ok: true, alreadyGitRepo: false, probe: await inspectDirectory(dir) }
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
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const p = url.pathname

    if (method === 'GET' && p === '/api/providers/presets') {
      sendJson(200, { items: PROVIDER_PRESETS })
      return true
    }
    if (method === 'POST' && p === '/api/workspaces/discover') {
      const body = await readJson<{ path?: string; maxDepth?: number }>()
      sendJson(200, await discoverNestedGitRepos(String(body.path ?? ''), body.maxDepth ?? 3))
      return true
    }
    if (method === 'POST' && p === '/api/workspaces/init-git') {
      const body = await readJson<{ path?: string; initialCommit?: boolean }>()
      sendJson(200, await initGitWorkspace(String(body.path ?? ''), Boolean(body.initialCommit)))
      return true
    }
    if (method === 'POST' && p === '/api/workspaces/detect-cow') {
      const body = await readJson<{ repository?: string; workspaceId?: string }>()
      let repo = typeof body.repository === 'string' ? body.repository.trim() : ''
      if (!repo && typeof body.workspaceId === 'string' && body.workspaceId.trim()) {
        const ws = host.getSettings().workspaces.find(w => w.id === body.workspaceId!.trim())
        if (!ws) { sendJson(404, { error: `找不到工作区：${body.workspaceId}` }); return true }
        repo = ws.repository
      }
      sendJson(200, { cowPaths: detectWorkspaceCowPaths(repo) })
      return true
    }
    if (method === 'POST' && p === '/api/workspaces/gc') {
      sendJson(200, await runWorkspacesGc(host, opts))
      return true
    }
    return false
  }
}
