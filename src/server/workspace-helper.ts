/** 工作区路径规范化、Git 分支探测、macOS 选目录弹窗与 HTTP/Zod 友好中文错误格式化。 */
import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { assertValidNamedSpaceId, ensureSpaceArtifactsDir, isPathInsideSensitiveState, provisionNamedSpace } from '../workspaces/general-space.ts'
import { WORKSPACE_ID_PATTERN } from '../workspaces/registry.ts'

const execFileAsync = promisify(execFile)
let pickerBusy = false

export interface DirectoryInspectResult {
  readonly path: string
  readonly exists: boolean
  readonly isDirectory: boolean
  readonly suggestedId: string
  readonly isGitRepo: boolean
  readonly hasCommits: boolean
  readonly currentBranch?: string
  readonly suggestedEditMode: 'worktree' | 'in-place'
  readonly error?: string
}

export interface PickDirectoryOutcome {
  readonly supported: boolean
  readonly cancelled: boolean
  readonly busy?: boolean
  readonly reason?: string
  readonly probe?: DirectoryInspectResult
}

function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 })
}

export function expandLocalPath(raw: string): string {
  let s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim()
  if (!s) return ''
  if (s === '~') return homedir()
  if (s.startsWith('~/')) s = join(homedir(), s.slice(2))
  return isAbsolute(s) ? resolve(s) : s
}

export function suggestWorkspaceId(dirPath: string): string {
  const base = basename(dirPath).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  if (!base) return 'ws-project'
  return /^[a-z]/.test(base) ? base : `ws-${base}`
}

async function runGitQuiet(args: readonly string[], cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf8', timeout: 4000 })
    return stdout.trim()
  } catch {
    return undefined
  }
}

export async function inspectDirectory(rawPath: string): Promise<DirectoryInspectResult> {
  const path = expandLocalPath(rawPath)
  if (!path || !isAbsolute(path)) {
    return {
      path, exists: false, isDirectory: false, suggestedId: '', isGitRepo: false, hasCommits: false,
      suggestedEditMode: 'in-place', error: '请填写本地绝对路径（如 /Users/you/repo 或 ~/repo）',
    }
  }
  const exists = existsSync(path)
  const isDirectory = exists && statSync(path).isDirectory()
  const suggestedId = suggestWorkspaceId(path)
  if (!isDirectory) {
    return {
      path, exists, isDirectory: false, suggestedId, isGitRepo: false, hasCommits: false,
      suggestedEditMode: 'in-place', error: exists ? `路径不是文件夹：${path}` : `文件夹不存在：${path}`,
    }
  }
  const inside = await runGitQuiet(['rev-parse', '--is-inside-work-tree'], path)
  const isGitRepo = inside === 'true'
  if (!isGitRepo) {
    return { path, exists: true, isDirectory: true, suggestedId, isGitRepo: false, hasCommits: false, suggestedEditMode: 'in-place' }
  }
  const head = await runGitQuiet(['rev-parse', '--verify', 'HEAD'], path)
  const hasCommits = Boolean(head)
  const currentBranch = await runGitQuiet(['symbolic-ref', '--short', 'HEAD'], path)
  return {
    path, exists: true, isDirectory: true, suggestedId, isGitRepo: true, hasCommits,
    ...(currentBranch ? { currentBranch } : {}),
    suggestedEditMode: hasCommits ? 'worktree' : 'in-place',
  }
}

const VALID_APPROVAL_MODES = new Set(['always-ask', 'smart-auto', 'full-trust'])

function validateCowPaths(raw: unknown, wsId: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw badRequest(`工作区 "${wsId}" 的 cowPaths 必须是数组`)
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') throw badRequest(`工作区 "${wsId}" 的 cowPaths 只能包含字符串`)
    if (/[\r\n\0]/.test(entry)) throw badRequest(`工作区 "${wsId}" 的 cowPaths 不能包含换行或空字节`)
    const trimmed = entry.trim()
    const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '')
    if (!normalized) throw badRequest(`工作区 "${wsId}" 的 cowPaths 不能包含空路径`)
    if (normalized.startsWith('/') || isAbsolute(trimmed) || /^[a-zA-Z]:/.test(normalized)) {
      throw badRequest(`工作区 "${wsId}" 的 cowPaths 必须是相对路径，禁止绝对路径：${entry}`)
    }
    const segs = normalized.split('/')
    if (segs.some(s => s === '..' || s === '.' || s === '')) {
      throw badRequest(`工作区 "${wsId}" 的 cowPaths 禁止路径越界或无效段：${entry}`)
    }
    if (segs.some(s => {
      const low = s.toLowerCase()
      return low === '.git' || low === '.env' || low.startsWith('.env.') || low === '.envrc'
    })) {
      throw badRequest(`工作区 "${wsId}" 的 cowPaths 禁止包含敏感或仓库元数据路径（.git / .env*）：${entry}`)
    }
    if (!seen.has(normalized)) { seen.add(normalized); out.push(normalized) }
  }
  return out.length > 0 ? out : undefined
}

function validateVerifyCommands(raw: unknown, wsId: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw badRequest(`工作区 "${wsId}" 的 verifyCommands 必须是数组`)
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') throw badRequest(`工作区 "${wsId}" 的 verifyCommands 只能包含字符串`)
    if (/[\r\n\0]/.test(entry)) throw badRequest(`工作区 "${wsId}" 的 verifyCommands 不能包含换行或空字节`)
    const trimmed = entry.trim()
    if (!trimmed) throw badRequest(`工作区 "${wsId}" 的 verifyCommands 不能为空字符串`)
    out.push(trimmed)
  }
  return out.length > 0 ? out : undefined
}

function validatePrepare(raw: unknown, wsId: string): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw badRequest(`工作区 "${wsId}" 的 prepare 必须是字符串`)
  if (raw.includes('\0')) throw badRequest(`工作区 "${wsId}" 的 prepare 不能包含空字节`)
  const trimmed = raw.trim()
  return trimmed || undefined
}

function validateApprovalMode(raw: unknown, wsId: string): 'always-ask' | 'smart-auto' | 'full-trust' | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || !VALID_APPROVAL_MODES.has(raw)) {
    throw badRequest(`工作区 "${wsId}" 的 approvalMode 非法：${String(raw)}`)
  }
  return raw as 'always-ask' | 'smart-auto' | 'full-trust'
}

export async function normalizeAndValidateWorkspaces(rawList: unknown, stateDir?: string): Promise<Record<string, unknown>[]> {
  if (!Array.isArray(rawList)) throw badRequest('workspaces 必须是数组')
  const usedIds = new Set<string>()
  const out: Record<string, unknown>[] = []

  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest(`第 ${i + 1} 个工作区配置格式无效`)
    const item = raw as Record<string, unknown>
    const kind = item['kind'] === 'space' ? 'space' : 'git'
    let id = String(item['id'] ?? '').trim()
    let repo = expandLocalPath(String(item['repository'] ?? ''))
    let editMode: 'worktree' | 'in-place' = 'in-place'
    let baseBranch = String(item['baseBranch'] ?? '').trim()

    if (kind === 'space') {
      id = assertValidNamedSpaceId(id)
      if (usedIds.has(id)) throw badRequest(`工作区 ID "${id}" 重复`)
      usedIds.add(id)
      if (!repo) {
        if (!stateDir) throw badRequest(`通用空间 "${id}" 缺少目录路径`)
        repo = provisionNamedSpace(stateDir, id).workDir
      } else {
        if (!isAbsolute(repo)) throw badRequest(`通用空间路径必须是绝对路径：${repo}`)
        if (!existsSync(repo) || !statSync(repo).isDirectory()) throw badRequest(`通用空间路径不存在或不是目录：${repo}`)
        if (stateDir && isPathInsideSensitiveState(repo, stateDir)) throw badRequest(`通用空间路径禁止指向敏感状态目录：${repo}`)
        repo = ensureSpaceArtifactsDir(repo)
      }
      baseBranch = 'main'
    } else {
      if (!repo) throw badRequest('工作区本地路径不能为空（请填写绝对路径，如 /Users/you/repo 或 ~/repo）')
      if (!isAbsolute(repo)) throw badRequest(`工作区路径必须是绝对路径：${repo}`)
      if (!existsSync(repo) || !statSync(repo).isDirectory()) throw badRequest(`工作区路径不存在或不是目录：${repo}`)
      if (!id) {
        const baseId = suggestWorkspaceId(repo)
        id = baseId
        for (let n = 2; usedIds.has(id); n++) id = `${baseId}-${n}`
      } else if (!WORKSPACE_ID_PATTERN.test(id)) {
        throw badRequest(`工作区 ID "${id}" 格式非法：仅允许小写字母开头，后接小写字母、数字或连字符（例如 demo-app）`)
      }
      if (id === 'general') throw badRequest('工作区 ID "general" 为系统保留名称')
      if (usedIds.has(id)) throw badRequest(`工作区 ID "${id}" 重复`)
      usedIds.add(id)

      const rawEdit = item['editMode']
      editMode = rawEdit === 'in-place' ? 'in-place' : 'worktree'
      let probed: DirectoryInspectResult | undefined
      if (rawEdit === 'auto') {
        probed = await inspectDirectory(repo)
        editMode = probed.suggestedEditMode
      }
      if (editMode === 'worktree') {
        const probe = probed ?? await inspectDirectory(repo)
        if (!probe.isGitRepo || !probe.hasCommits) {
          throw badRequest(`工作区 "${id}" 不是有效 Git 仓库（或尚无提交），无法开启 worktree 隔离；可改用 in-place 原地修改`)
        }
        if (!baseBranch) baseBranch = probe.currentBranch || 'main'
        else {
          const refOk = await runGitQuiet(['rev-parse', '--verify', `${baseBranch}^{commit}`], repo)
          if (!refOk) {
            if (baseBranch === 'main' && probe.currentBranch) baseBranch = probe.currentBranch
            else throw badRequest(`工作区 "${id}" 不存在基线分支 "${baseBranch}"${probe.currentBranch ? `（当前分支：${probe.currentBranch}）` : ''}`)
          }
        }
      } else if (!baseBranch) {
        baseBranch = (probed ?? (rawEdit === 'auto' ? await inspectDirectory(repo) : undefined))?.currentBranch || 'main'
      }
    }

    const cowPaths = validateCowPaths(item['cowPaths'], id)
    const verifyCommands = validateVerifyCommands(item['verifyCommands'], id)
    const prepare = validatePrepare(item['prepare'], id)
    const approvalMode = validateApprovalMode(item['approvalMode'], id)
    const desc = typeof item['description'] === 'string' ? item['description'].trim().slice(0, 200) : ''
    const next: Record<string, unknown> = { ...item, id, repository: repo, baseBranch, editMode }
    if (kind === 'space') next['kind'] = 'space'; else delete next['kind']
    if (desc) next['description'] = desc; else delete next['description']
    if (cowPaths) next['cowPaths'] = cowPaths; else delete next['cowPaths']
    if (verifyCommands) next['verifyCommands'] = verifyCommands; else delete next['verifyCommands']
    if (prepare !== undefined) next['prepare'] = prepare; else delete next['prepare']
    if (approvalMode !== undefined) next['approvalMode'] = approvalMode; else delete next['approvalMode']
    out.push(next)
  }
  return out
}

const MACOS_PICK_SCRIPT = 'on run argv\n  activate\n  return POSIX path of (choose folder with prompt (item 1 of argv))\nend run'

export async function pickDirectoryDialog(): Promise<PickDirectoryOutcome> {
  if (process.platform !== 'darwin') {
    return { supported: false, cancelled: false, reason: '当前系统不支持原生弹窗，请直接粘贴本地绝对路径' }
  }
  if (pickerBusy) return { supported: true, cancelled: false, busy: true, reason: '目录选择窗口已打开，请先完成选择' }
  pickerBusy = true
  try {
    const { stdout } = await execFileAsync('osascript', ['-e', MACOS_PICK_SCRIPT, '--', '选择工作区本地目录'], {
      encoding: 'utf8', timeout: 120_000,
    })
    const chosen = stdout.trim().replace(/\/+$/, '') || '/'
    return { supported: true, cancelled: false, probe: await inspectDirectory(chosen) }
  } catch (err) {
    const text = `${(err as { stderr?: string })?.stderr ?? ''} ${err instanceof Error ? err.message : String(err)}`
    if (/-128|user cancel/i.test(text)) return { supported: true, cancelled: true }
    return { supported: true, cancelled: false, reason: `打开系统选目录弹窗失败：${text.trim().slice(0, 140)}` }
  } finally {
    pickerBusy = false
  }
}

export function formatHttpError(err: unknown): { readonly status: number; readonly message: string } {
  if (err instanceof SyntaxError) return { status: 400, message: `JSON 请求体格式非法：${err.message}` }
  if (err instanceof Error) {
    const explicit = (err as { statusCode?: unknown }).statusCode
    if (typeof explicit === 'number' && explicit >= 400 && explicit < 600) {
      return { status: explicit, message: err.message }
    }
    if (err.name === 'ZodError' && Array.isArray((err as { issues?: unknown[] }).issues)) {
      const issues = (err as unknown as { issues: Array<{ path?: readonly unknown[]; message?: string }> }).issues
      const lines = new Set<string>()
      for (const iss of issues) {
        const path = (iss.path ?? []).map(String)
        const leaf = path.at(-1) ?? ''
        if (path[0] === 'workspaces' && leaf === 'id') lines.add('工作区 ID 格式非法（需小写字母开头，仅含小写字母、数字或连字符）')
        else if (path[0] === 'workspaces' && leaf === 'repository') lines.add('工作区路径不能为空且必须是本地绝对路径')
        else if (path[0] === 'workspaces' && leaf === 'baseBranch') lines.add('工作区基线分支不能为空')
        else if (iss.message?.startsWith('Duplicate workspace IDs:')) lines.add(`工作区 ID 重复：${iss.message.slice(22).trim()}`)
        else lines.add(path.length ? `${path.join('.')}: ${iss.message ?? '参数无效'}` : (iss.message ?? '参数无效'))
      }
      return { status: 400, message: [...lines].join('；') || '请求参数校验失败' }
    }
    return { status: 500, message: err.message }
  }
  return { status: 500, message: String(err) }
}
