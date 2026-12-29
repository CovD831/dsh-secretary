/** 共享进程组控制、不活跃看门狗与 macOS Seatbelt `.env*` 核级阻断原语。 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { PROC_LEASE_ENV_KEY, reapProcessTree, type ReapProcessTreeOptions } from './process-reaper.ts'
export {
  collectEscapedProcessTargets, createProcLeaseId, parsePsSnapshot, PROC_LEASE_ENV_KEY, readProcessTable, reapProcessTree,
  type CollectEscapedTargetsOptions, type EscapedProcessTargets, type ProcessSnapshotInput, type ProcessSnapshotProvider,
  type ProcessTableEntry, type ReapProcessTreeOptions, type ReapProcessTreeResult,
} from './process-reaper.ts'

export const IS_POSIX = process.platform !== 'win32'
export const DEFAULT_BASH_TIMEOUT_SECONDS = 180
export const DEFAULT_IDLE_TIMEOUT_MS = { readonly: 90_000, coding: 180_000 } as const

export const SEATBELT_DENY_ENV_RULES = [
  '(deny file-read* (require-all (regex #"(^|/)\\.env(\\.[^/]+|rc)?$") (require-not (regex #"(^|/)\\.env(\\.[-A-Za-z0-9_]+)*\\.(example|sample|template)$"))))',
  '(deny file-write* (regex #"(^|/)\\.env(\\.[^/]+|rc)?$"))',
].join('\n')

function isSafeIsolatedTempDir(isolatedTempDir: string, workDir?: string): string | undefined {
  const canonTmp = canonicalPath(isolatedTempDir).replace(/\\/g, '/')
  const canonSysTmp = canonicalPath(tmpdir()).replace(/\\/g, '/')
  const canonHome = canonicalPath(homedir()).replace(/\\/g, '/')
  if (!canonTmp || canonTmp === '/' || canonTmp === canonHome || canonTmp === canonSysTmp) return undefined
  if (/(?:^|\/)(?:connectors|models|\.git)(?:\/|$)/i.test(canonTmp)) return undefined
  for (const dir of ['.dsh', '.ssh', '.aws', '.pi']) {
    const sens = `${canonHome}/${dir}`
    if (canonTmp === sens || canonTmp.startsWith(`${sens}/`)) return undefined
  }
  if (workDir) {
    const canonWork = canonicalPath(workDir).replace(/\\/g, '/')
    if (canonTmp === canonWork || canonTmp.startsWith(`${canonWork}/`) || canonWork.startsWith(`${canonTmp}/`)) return undefined
  }
  if (!canonTmp.startsWith(`${canonSysTmp}/`) && !/\/task-tmp\/[A-Za-z0-9][A-Za-z0-9._-]*$/i.test(canonTmp)) return undefined
  return canonTmp
}

export function buildSeatbeltDenyEnvRules(isolatedTempDir?: string, workDir?: string): string {
  const safeTmp = isolatedTempDir ? isSafeIsolatedTempDir(isolatedTempDir, workDir) : undefined
  if (!safeTmp) return SEATBELT_DENY_ENV_RULES
  const escTmp = escapeSbpl(safeTmp)
  return [
    `(deny file-read* (require-all (regex #"(^|/)\\.env(\\.[^/]+|rc)?$") (require-not (regex #"(^|/)\\.env(\\.[-A-Za-z0-9_]+)*\\.(example|sample|template)$")) (require-not (subpath "${escTmp}"))))`,
    `(deny file-write* (require-all (regex #"(^|/)\\.env(\\.[^/]+|rc)?$") (require-not (subpath "${escTmp}"))))`,
  ].join('\n')
}

export function canonicalPath(p: string): string {
  const abs = resolve(p)
  try { return realpathSync(abs) } catch { /* fall through */ }
  const tail: string[] = []
  let cur = abs
  while (true) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    tail.unshift(basename(cur))
    cur = parent
    try { return join(realpathSync(cur), ...tail) } catch { /* walk up */ }
  }
}

export function escapeSbpl(p: string): string {
  if (/[\r\n\0]/.test(p)) throw new Error('SBPL path contains forbidden control characters')
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** 向独立进程组 (-pid) 及同租约逃逸子树先发 SIGTERM，宽限期后若仍存活补发 SIGKILL；定时器 unref 避免阻塞退出。 */
export function killProcessGroup(
  pid: number | undefined,
  graceMsOrOpts: number | ReapProcessTreeOptions = 1500,
  maybeOpts?: ReapProcessTreeOptions,
): void {
  const opts = typeof graceMsOrOpts === 'number'
    ? { ...maybeOpts, graceMs: graceMsOrOpts }
    : { ...graceMsOrOpts, ...maybeOpts }
  if ((!pid || !Number.isInteger(pid) || pid <= 0) && !opts.leaseId) return
  void reapProcessTree(pid, opts)
}

export interface InactivityWatchdog {
  readonly touch: () => void
  readonly pause: () => void
  readonly stop: () => void
}

/** 创建不活跃看门狗：每次 touch() 重置计时，pause() 挂起计时直至下次 touch()，持续静默达到 idleMs 时单次触发 onTimeout。 */
export function createInactivityWatchdog(opts: {
  readonly idleMs: number
  readonly onTimeout: () => void
}): InactivityWatchdog {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let fired = false

  const clear = () => {
    if (timer) { clearTimeout(timer); timer = undefined }
  }

  const arm = () => {
    clear()
    if (stopped || fired || !Number.isFinite(opts.idleMs) || opts.idleMs <= 0) return
    timer = setTimeout(() => {
      timer = undefined
      if (stopped || fired) return
      fired = true
      opts.onTimeout()
    }, opts.idleMs)
    timer.unref?.()
  }

  arm()
  return {
    touch: () => { if (!stopped && !fired) arm() },
    pause: () => { if (!stopped) clear() },
    stop: () => { stopped = true; clear() },
  }
}

export function buildSeatbeltDenyEgoRules(home: string): string {
  const escHome = escapeSbpl(home)
  return [
    '(deny process-exec (regex #"(^|/)ego-browser$"))',
    '(deny process-exec (subpath "/Applications/ego lite.app"))',
    '(deny process-exec (subpath "/Applications/Ego Lite.app"))',
    `(deny process-exec (subpath "${escHome}/.local/share/ego"))`,
    `(deny file-read* (subpath "${escHome}/.local/share/ego"))`,
    `(deny file-read* (subpath "${escHome}/Library/Application Support/ego"))`,
    `(deny file-read* (subpath "${escHome}/Library/Application Support/ego lite"))`,
    '(deny file-read* (regex #"/com\\.citrolabs\\.ego\\."))',
    '(deny network-outbound (remote unix-socket (path-regex #"/com\\.citrolabs\\.ego\\.")))',
  ].join('\n')
}

export function resolveWorktreeGitWriteRules(workDir: string): { readonly subpaths: readonly string[]; readonly literals: readonly string[] } {
  try {
    const realWork = canonicalPath(workDir), dotGit = join(realWork, '.git')
    if (!statSync(dotGit).isFile()) return { subpaths: [], literals: [] }
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))
    if (!m?.[1]) return { subpaths: [], literals: [] }
    const gitDir = canonicalPath(resolve(realWork, m[1].trim()))
    const subpaths: string[] = [gitDir], literals: string[] = []
    try {
      const commonDir = canonicalPath(resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()))
      subpaths.push(join(commonDir, 'objects'))
      literals.push(join(commonDir, 'packed-refs'), join(commonDir, 'packed-refs.lock'))
      try {
        const hm = /^ref:\s*(refs\/heads\/.+)$/m.exec(readFileSync(join(gitDir, 'HEAD'), 'utf8'))
        const ref = hm?.[1]?.trim()
        if (ref) {
          const rest = ref.slice('refs/heads/'.length)
          if (rest.includes('/')) {
            subpaths.push(dirname(join(commonDir, ref)), dirname(join(commonDir, 'logs', ref)))
          } else {
            literals.push(join(commonDir, ref), `${join(commonDir, ref)}.lock`, join(commonDir, 'logs', ref), `${join(commonDir, 'logs', ref)}.lock`)
          }
        }
      } catch { /* HEAD missing */ }
    } catch { /* commondir missing */ }
    return { subpaths, literals }
  } catch { return { subpaths: [], literals: [] } }
}

export function buildMacOsSandboxProfile(
  workDir: string,
  extraWriteDirs: readonly string[] = [],
  extraDenyReadDirs: readonly string[] = [],
  isolatedTempDir?: string,
): string {
  const realWork = canonicalPath(workDir), home = canonicalPath(homedir())
  const gitRules = resolveWorktreeGitWriteRules(workDir)
  const denyDirs = [...['.dsh', '.ssh', '.aws'].map(d => join(home, d)), ...extraDenyReadDirs.map(canonicalPath)]
  const denyLines = [
    ...denyDirs.map(d => `(deny file-read* (subpath "${escapeSbpl(d)}"))`),
    '(deny file-read* (regex #"/connectors/vault\\.(key|enc)$"))',
  ].join('\n')
  const writeRules = [realWork, ...gitRules.subpaths, ...extraWriteDirs.map(canonicalPath)].map(p => `(subpath "${escapeSbpl(p)}")`).join(' ')
  const litRules = gitRules.literals.map(p => ` (literal "${escapeSbpl(p)}")`).join('')
  return ['(version 1)', '(allow default)', '(deny file-write*)', `(allow file-write* ${writeRules}${litRules} (literal "/dev/null") (literal "/dev/tty"))`, denyLines, buildSeatbeltDenyEgoRules(home), buildSeatbeltDenyEnvRules(isolatedTempDir, realWork)].join('\n')
}

export function buildSandboxChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  realTmp?: string,
  opts?: { readonly preserveXdgConfig?: boolean; readonly leaseId?: string },
): NodeJS.ProcessEnv {
  const safeBase: NodeJS.ProcessEnv = {
    ...baseEnv,
    PYTHONDONTWRITEBYTECODE: '1',
    UV_NO_SYNC: '1',
    UV_FROZEN: '1',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    pnpm_config_verify_deps_before_run: 'false',
    pnpm_config_manage_package_manager_versions: 'false',
    ...(opts?.leaseId ? { [PROC_LEASE_ENV_KEY]: opts.leaseId } : {}),
  }
  delete safeBase['SECRETARY_VAULT_KEY']
  delete safeBase['DSH_PNPM_SHIM_GUARD']
  if (!realTmp) return safeBase
  const pmCache = join(realTmp, 'pm-cache')
  return {
    ...safeBase, TMPDIR: realTmp, TEMP: realTmp, TMP: realTmp,
    XDG_CACHE_HOME: pmCache,
    ...(opts?.preserveXdgConfig !== false ? {} : {
      XDG_DATA_HOME: join(pmCache, 'data'), XDG_CONFIG_HOME: join(pmCache, 'config'),
    }),
    npm_config_cache: join(pmCache, 'npm'), PNPM_HOME: join(pmCache, 'pnpm'), COREPACK_HOME: join(pmCache, 'corepack'),
  }
}

export function createHostGlobalSkillsFilter<T extends { readonly filePath: string }, D>(
  extraSkillPaths: readonly string[],
): (base: { skills: T[]; diagnostics: D[] }) => { skills: T[]; diagnostics: D[] } {
  const hostGlobal = canonicalPath(join(homedir(), '.agents', 'skills')).replace(/\\/g, '/')
  const allowed = extraSkillPaths.map(p => canonicalPath(p).replace(/\\/g, '/'))
  return base => ({
    ...base,
    skills: base.skills.filter(s => {
      const p = canonicalPath(s.filePath).replace(/\\/g, '/')
      return (p !== hostGlobal && !p.startsWith(`${hostGlobal}/`)) || allowed.some(a => p === a || p.startsWith(`${a}/`))
    }),
  })
}
