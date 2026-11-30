/** 本机系统文件夹选择弹窗（macOS 访达 / Linux / Windows）、目录只读嗅探与安全一键初始化 Git 仓库。 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface DirectoryProbeResult {
  readonly path: string
  readonly exists: boolean
  readonly isDirectory: boolean
  readonly suggestedId: string
  readonly isGitRepo: boolean
  readonly gitRoot?: string
  readonly hasCommits: boolean
  readonly baseBranch: string
  readonly suggestedVerifyCommands: readonly string[]
  readonly suggestedCowPaths: readonly string[]
  readonly canInitGit: boolean
  readonly initBlockReason?: string
}

export interface PickDirectoryResult {
  readonly cancelled: boolean
  readonly supported: boolean
  readonly busy?: boolean
  readonly reason?: string
  readonly probe?: DirectoryProbeResult
}

let pickerOpen = false

const MACOS_PICKER_SCRIPT = `
on run argv
  set promptText to item 1 of argv
  set startDir to item 2 of argv
  activate
  if startDir is not "" then
    try
      return POSIX path of (choose folder with prompt promptText default location (POSIX file startDir))
    end try
  end if
  return POSIX path of (choose folder with prompt promptText)
end run
`.trim()

function normalizeDirPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  const expanded = trimmed === '~' ? homedir() : trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(2)) : trimmed
  const abs = resolve(expanded)
  try { return realpathSync(abs) } catch {
    const parent = dirname(abs)
    return parent === abs ? abs : join(normalizeDirPath(parent), basename(abs))
  }
}

/** 检查路径是否允许执行原地 `git init`：硬拦截系统根目录、用户主目录及 `~/.dsh`。 */
export function isSafeGitInitTarget(rawTarget: string): { readonly ok: boolean; readonly reason?: string } {
  const absPath = normalizeDirPath(rawTarget)
  if (!absPath || !isAbsolute(absPath)) return { ok: false, reason: '必须为绝对路径' }
  const home = normalizeDirPath(homedir())
  const dshDir = normalizeDirPath(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
  const defaultDsh = normalizeDirPath(join(homedir(), '.dsh'))
  const forbiddenExact = new Set(['/', '/System', '/Library', '/usr', '/etc', '/var', '/bin', '/sbin', '/Applications', '/private', '/private/etc', home, dirname(home)])
  if (forbiddenExact.has(absPath)) return { ok: false, reason: '禁止在系统根目录或用户主目录初始化 Git 仓库' }
  if (absPath === dshDir || absPath.startsWith(`${dshDir}/`) || absPath === defaultDsh || absPath.startsWith(`${defaultDsh}/`)) {
    return { ok: false, reason: '禁止在 DSH 状态目录内初始化工作区仓库' }
  }
  for (const sysPrefix of ['/System/', '/Library/', '/usr/', '/bin/', '/sbin/', '/private/etc/']) {
    if (absPath.startsWith(sysPrefix)) return { ok: false, reason: '禁止在系统保护目录下初始化 Git 仓库' }
  }
  return { ok: true }
}

/** 将目录名规整为合法 workspace id (`/^[a-z][a-z0-9-]*$/`) 并去重。 */
export function slugifyWorkspaceId(dirPath: string, existingIds: readonly string[] = []): string {
  const rawBase = basename(dirPath || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  let base = /^[a-z]/.test(rawBase) ? rawBase : rawBase ? `ws-${rawBase}` : 'ws-1'
  base = base.slice(0, 32).replace(/-+$/g, '') || 'ws-1'
  const used = new Set(existingIds.map(s => s.toLowerCase()))
  if (!used.has(base)) return base
  for (let i = 2; i < 1000; i++) {
    const cand = `${base}-${i}`
    if (!used.has(cand)) return cand
  }
  return `${base}-${Date.now()}`
}

async function execQuiet(cmd: string, args: readonly string[], cwd?: string, timeout = 8000): Promise<string | undefined> {
  try {
    const res = await execFileAsync(cmd, [...args], { ...(cwd ? { cwd } : {}), timeout, encoding: 'utf8' })
    return res.stdout.trim()
  } catch {
    return undefined
  }
}

function detectProjectHints(dir: string): { verifyCommands: string[]; cowPaths: string[] } {
  const verifyCommands: string[] = []
  const cowPaths: string[] = []
  try {
    const pkgPath = join(dir, 'package.json')
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> }
      const pm = existsSync(join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(dir, 'yarn.lock')) ? 'yarn' : 'npm'
      if (pkg.scripts && typeof pkg.scripts['test'] === 'string' && pkg.scripts['test'].trim()) {
        verifyCommands.push(pm === 'npm' ? 'npm test' : `${pm} test`)
      }
      if (existsSync(join(dir, 'node_modules'))) cowPaths.push('node_modules')
    } else if (existsSync(join(dir, 'Cargo.toml'))) {
      verifyCommands.push('cargo test')
    } else if (existsSync(join(dir, 'go.mod'))) {
      verifyCommands.push('go test ./...')
    } else if (existsSync(join(dir, 'pyproject.toml'))) {
      verifyCommands.push('pytest')
    }
  } catch { /* ignore malformed metadata */ }
  return { verifyCommands, cowPaths }
}

/** 只读探测本地目录是否存在、是否为 Git 仓库、默认分支及可推断的验证/CoW 配置。 */
export async function probeWorkspaceDirectory(rawPath: string, existingIds: readonly string[] = []): Promise<DirectoryProbeResult> {
  const absPath = normalizeDirPath(rawPath)
  const suggestedId = slugifyWorkspaceId(absPath, existingIds)
  const exists = Boolean(absPath) && existsSync(absPath)
  const isDirectory = exists && (() => { try { return statSync(absPath).isDirectory() } catch { return false } })()
  const safeInit = isSafeGitInitTarget(absPath)
  if (!isDirectory) {
    return {
      path: absPath, exists, isDirectory: false, suggestedId, isGitRepo: false, hasCommits: false, baseBranch: 'main',
      suggestedVerifyCommands: [], suggestedCowPaths: [], canInitGit: false,
      initBlockReason: exists ? '所选路径不是文件夹' : '目录不存在',
    }
  }

  const gitRootRaw = await execQuiet('git', ['rev-parse', '--show-toplevel'], absPath)
  const gitRoot = gitRootRaw ? normalizeDirPath(gitRootRaw) : undefined
  const isGitRepo = Boolean(gitRoot)
  let baseBranch = 'main'
  let hasCommits = false

  if (isGitRepo) {
    const headBranch = await execQuiet('git', ['symbolic-ref', '--short', 'HEAD'], absPath)
    const revOk = await execQuiet('git', ['rev-parse', '--verify', 'HEAD'], absPath)
    hasCommits = Boolean(revOk)
    if (headBranch) {
      baseBranch = headBranch
    } else {
      const hasMaster = await execQuiet('git', ['rev-parse', '--verify', 'refs/heads/master'], absPath)
      const hasMain = await execQuiet('git', ['rev-parse', '--verify', 'refs/heads/main'], absPath)
      if (!hasMain && hasMaster) baseBranch = 'master'
    }
  }

  const hints = detectProjectHints(gitRoot ?? absPath)
  return {
    path: absPath,
    exists,
    isDirectory: true,
    suggestedId,
    isGitRepo,
    ...(gitRoot ? { gitRoot } : {}),
    hasCommits,
    baseBranch,
    suggestedVerifyCommands: hints.verifyCommands,
    suggestedCowPaths: hints.cowPaths,
    canInitGit: safeInit.ok,
    ...(safeInit.reason ? { initBlockReason: safeInit.reason } : {}),
  }
}

/** 唤起操作系统原生目录选择面板（macOS 访达 / Linux / Windows），取消时安静返回。 */
export async function pickLocalDirectory(options?: {
  readonly prompt?: string
  readonly defaultPath?: string
  readonly existingIds?: readonly string[]
}): Promise<PickDirectoryResult> {
  if (pickerOpen) {
    return { cancelled: false, supported: true, busy: true, reason: '已有系统目录选择窗口打开中，请先完成选择或取消' }
  }
  const promptText = options?.prompt?.trim() || '请选择项目工作区文件夹（支持左下角新建文件夹）'
  const startRaw = options?.defaultPath ? normalizeDirPath(options.defaultPath) : ''
  const safeDefaultDir = startRaw && existsSync(startRaw) ? startRaw : ''

  pickerOpen = true
  try {
    let chosenRaw = ''
    if (process.platform === 'darwin') {
      try {
        const res = await execFileAsync('osascript', ['-e', MACOS_PICKER_SCRIPT, '--', promptText, safeDefaultDir], {
          timeout: 120_000, encoding: 'utf8',
        })
        chosenRaw = res.stdout.trim()
      } catch (err) {
        const msg = `${(err as { stderr?: string })?.stderr ?? ''} ${(err as { message?: string })?.message ?? ''}`
        if (/-128|User canceled|cancelled/i.test(msg)) return { cancelled: true, supported: true }
        return { cancelled: false, supported: false, reason: `系统目录选择面板拉起失败：${msg.trim()}` }
      }
    } else if (process.platform === 'linux') {
      const zRes = await execQuiet('zenity', ['--file-selection', '--directory', `--title=${promptText}`], undefined, 120_000)
      const kRes = zRes ?? await execQuiet('kdialog', ['--getexistingdirectory', safeDefaultDir || homedir()], undefined, 120_000)
      if (!kRes) {
        const hasGuiTool = Boolean((await execQuiet('which', ['zenity'])) || (await execQuiet('which', ['kdialog'])))
        return hasGuiTool
          ? { cancelled: true, supported: true }
          : { cancelled: false, supported: false, reason: '当前 Linux 环境缺少 zenity/kdialog 弹窗工具，请直接填写目录路径' }
      }
      chosenRaw = kRes
    } else if (process.platform === 'win32') {
      const psScript = `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '${promptText.replace(/'/g, "''")}'; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }`
      const res = await execQuiet('powershell', ['-NoProfile', '-STA', '-Command', psScript], undefined, 120_000)
      if (!res) return { cancelled: true, supported: true }
      chosenRaw = res
    } else {
      return { cancelled: false, supported: false, reason: `暂不支持当前系统 (${process.platform}) 原生选文件夹` }
    }

    const cleaned = chosenRaw.length > 1 ? chosenRaw.replace(/\/+$/, '') : chosenRaw
    if (!cleaned) return { cancelled: true, supported: true }
    const probe = await probeWorkspaceDirectory(cleaned, options?.existingIds)
    return { cancelled: false, supported: true, probe }
  } finally {
    pickerOpen = false
  }
}

/** 在用户刚新建或未初始化 Git 的安全目录中原地初始化仓库（`--allow-empty` 首提交，绝不自动 `git add .` 泄露秘密文件）。 */
export async function initLocalGitRepo(rawPath: string, existingIds: readonly string[] = []): Promise<DirectoryProbeResult> {
  const probe = await probeWorkspaceDirectory(rawPath, existingIds)
  if (!probe.isDirectory) throw new Error(probe.initBlockReason || '目录不存在或不是有效文件夹')
  if (!probe.canInitGit) throw new Error(probe.initBlockReason || '该目录不允许原地初始化 Git 仓库')

  if (!probe.isGitRepo) {
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: probe.path, timeout: 10_000 })
  }
  const afterInit = await probeWorkspaceDirectory(probe.path, existingIds)
  if (!afterInit.hasCommits) {
    await execFileAsync('git', [
      '-c', 'user.name=DSH Secretary',
      '-c', 'user.email=secretary@local',
      'commit', '--allow-empty', '-m', 'chore: initialize workspace',
    ], { cwd: probe.path, timeout: 10_000 })
  }
  return probeWorkspaceDirectory(probe.path, existingIds)
}
