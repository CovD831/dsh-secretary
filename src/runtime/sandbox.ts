/** 工具调用风险分类、不可豁免硬红线与 macOS Seatbelt (`sandbox-exec`) BashOperations 隔离壳。 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { access as fsAccess, readFile as fsReadFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  createLocalBashOperations, createReadToolDefinition, truncateHead,
  type BashOperations, type ReadOperations, type ReadToolOptions,
} from '@earendil-works/pi-coding-agent'
import { filterCommandOutput, isFilterableCommand } from './output-filter.ts'
import { classifyCapabilityCommand } from './capabilities.ts'
import {
  canonicalPath, DEFAULT_BASH_TIMEOUT_SECONDS, escapeSbpl, IS_POSIX, killProcessGroup, SEATBELT_DENY_ENV_RULES,
} from './process-control.ts'

export const READ_LIMITS = {
  readonly: { maxLines: 160, maxBytes: 8192 },
  coding: { maxLines: 300, maxBytes: 16384 },
} as const

export const SAFE_READ_TOOLS = new Set(['read', 'grep', 'find', 'ls', 'read_image', 'web_search', 'web_fetch', 'connector_list', 'connector_read'])
export const CONNECTOR_TOOLS = new Set(['connector_list', 'connector_read', 'connector_call'])
export const FILE_WRITE_TOOLS = new Set(['write', 'edit'])
export const SHELL_TOOLS = new Set(['bash', 'powershell'])

const HARD_REDLINE_PATH_RE = /(?:^|\/)(?:\.dsh|\.pi|\.ssh|\.aws|\.env(?:\.[^/]+|rc)?|id_(?:rsa|ed25519|ecdsa)|[^/]+_ed25519|connectors\/vault\.(?:key|enc))(?=$|\/)/i
const PROTECTED_PATH_RE = /(?:^|\/)(?:\.git|\.github|\.dsh|\.pi|\.ssh|\.env(?:\.[^/]+|rc)?|.*(?:secret|credential|private[_-]?key|id_rsa|id_ed25519|_ed25519).*|.*\.(?:pem|key))(?=$|\/)/i

const HARM_SHELL_PATTERNS: readonly [RegExp, string][] = [
  [/\bgit\s+push\b/i, '外部推送 git push'],
  [/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b/i, '破坏性删除 rm -rf'],
  [/\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)/i, '破坏性覆写工作树'],
  [/(?:^|[\s"'=/])\.env(?:\.[a-zA-Z0-9_-]+|rc)?(?=$|[\s"';|&>)])/i, '触碰敏感凭据文件 .env'],
  [/(?:~|\$HOME)\/\.(?:dsh|pi|ssh|aws)\b/, '触碰宿主敏感配置目录'],
  [/\bcurl\b.*(?:-d\b|--data|-X\s*(?:POST|PUT|DELETE))/i, '外部网络写请求'],
  [/\bsudo\b/, '提权命令 sudo'],
  [/\b(?:osascript|sandbox-exec)\b/i, '疑似绕过沙箱执行'],
]

export interface ToolRiskAssessment { readonly risk: 'safe' | 'ask' | 'hard-redline'; readonly rawScore: number; readonly reason?: string }
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
function extractPathArg(input: unknown): string | undefined {
  if (!isRec(input)) return undefined
  for (const key of ['path', 'file_path', 'filePath', 'target']) if (typeof input[key] === 'string' && input[key].trim()) return input[key].trim()
  return undefined
}
function extractCommandArg(input: unknown): string {
  if (!isRec(input)) return ''
  for (const key of ['command', 'cmd', 'script']) if (typeof input[key] === 'string' && input[key].trim()) return input[key].replace(/\\\r?\n/g, ' ').trim()
  return ''
}
function isSameOrInsideDir(baseDir: string, targetPath: string): boolean {
  if (!baseDir) return false
  const rel = relative(canonicalPath(baseDir), canonicalPath(targetPath)).replace(/\\/g, '/')
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}
function isInsideDir(baseDir: string, targetPath: string): boolean {
  if (!baseDir) return false
  const rel = relative(canonicalPath(baseDir), canonicalPath(targetPath)).replace(/\\/g, '/')
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function checkSensitivePath(raw: string, workDir: string): string | undefined {
  const expanded = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw
  const abs = resolve(workDir || '.', expanded)
  const rel = workDir ? relative(canonicalPath(workDir), canonicalPath(abs)).replace(/\\/g, '/') : '..'
  if (HARD_REDLINE_PATH_RE.test(rel) || HARD_REDLINE_PATH_RE.test(raw.replace(/\\/g, '/'))) {
    return `触碰不可豁免硬红线路径: ${raw}`
  }
  for (const sensitive of ['.dsh', '.pi', '.ssh', '.aws']) {
    const sDir = canonicalPath(join(homedir(), sensitive))
    const relS = relative(sDir, canonicalPath(abs)).replace(/\\/g, '/')
    if (relS === '' || (!relS.startsWith('..') && !isAbsolute(relS))) return `禁止触碰敏感宿主目录 ~/${sensitive}: ${raw}`
  }
  return undefined
}

/** 校验不可豁免硬红线（即使 full-trust 也拒绝无审批直通）。 */
export function isHardRedline(toolName: string, input: unknown, workDir: string): string | undefined {
  if (CONNECTOR_TOOLS.has(toolName)) return undefined
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const raw = extractPathArg(input)
    if (!raw) return `工具 ${toolName} 缺少可校验路径参数`
    return checkSensitivePath(raw, workDir)
  }
  if (SAFE_READ_TOOLS.has(toolName)) {
    const raw = extractPathArg(input)
    if (raw) return checkSensitivePath(raw, workDir)
  }
  if (SHELL_TOOLS.has(toolName)) {
    const cmd = extractCommandArg(input)
    if (/(?:^|[\s"'=/>(<;|&])\.env(?:\.[a-zA-Z0-9_-]+|rc)?(?=$|[\s"';|&>)])/i.test(cmd)) {
      return `命令触碰敏感 .env* 凭据文件: ${cmd.slice(0, 120)}`
    }
    if (/(?:^|[\s"'=/>(<;|&])(?:~\/|\$HOME\/|\/[^\s"']*\/)?\.(?:dsh|pi|ssh|aws)(?=$|[\s/"';|&>)])/i.test(cmd)) {
      return `命令触碰敏感宿主配置目录: ${cmd.slice(0, 120)}`
    }
    if (/connectors\/vault\.(?:key|enc)\b/i.test(cmd)) {
      return `命令触碰加密连接器凭据库: ${cmd.slice(0, 120)}`
    }
    if (/\bosascript\b.*\bdo\s+shell\s+script\b|\bsandbox-exec\b/i.test(cmd)) {
      return `禁止尝试通过 osascript / sandbox-exec 绕过沙箱: ${cmd.slice(0, 120)}`
    }
  }
  return undefined
}

/** 编码/只读 Worker 路径边界守卫：限制 read/ls/find/grep 在工作区内（编码态允许随依赖软链读取 node_modules）。 */
export function checkReadonlyToolGuard(toolName: string, input: unknown, workDir: string, allowLinkedNodeModules = false): string | undefined {
  if (CONNECTOR_TOOLS.has(toolName)) return undefined
  const redline = isHardRedline(toolName, input, workDir)
  if (redline) return redline
  const raw = extractPathArg(input)
  if (!raw || !workDir) return undefined
  const expanded = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw
  const abs = resolve(workDir, expanded)
  if (isSameOrInsideDir(workDir, abs)) return undefined
  if (allowLinkedNodeModules) {
    for (const nm of [join(workDir, 'node_modules'), join(dirname(workDir), 'node_modules')]) {
      if (existsSync(nm) && isSameOrInsideDir(nm, abs)) return undefined
    }
  }
  return `${allowLinkedNodeModules ? '编码' : '只读'}任务禁止访问工作区外路径 (${workDir}): ${raw}`
}

/** 评估工具调用风险：返回 safe / ask / hard-redline 与原始分值供 M0 与后续决策模型校准。 */
export function classifyToolRisk(toolName: string, input: unknown, workDir: string): ToolRiskAssessment {
  const redline = isHardRedline(toolName, input, workDir)
  if (redline) return { risk: 'hard-redline', rawScore: 0.96, reason: redline }
  if (SAFE_READ_TOOLS.has(toolName)) return { risk: 'safe', rawScore: 0.05 }
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const raw = extractPathArg(input)
    if (!raw) return { risk: 'ask', rawScore: 0.78, reason: `缺少目标路径参数` }
    const expanded = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw
    const abs = resolve(workDir || '.', expanded)
    if (!isInsideDir(workDir, abs)) {
      return { risk: 'ask', rawScore: 0.94, reason: `写入路径越出工作区 (${workDir}): ${raw}` }
    }
    const rel = relative(canonicalPath(workDir), canonicalPath(abs)).replace(/\\/g, '/')
    if (PROTECTED_PATH_RE.test(rel)) {
      return { risk: 'ask', rawScore: 0.9, reason: `触碰受保护路径: ${rel}` }
    }
    return { risk: 'safe', rawScore: 0.12 }
  }
  if (SHELL_TOOLS.has(toolName)) {
    const cmd = extractCommandArg(input)
    for (const [pattern, label] of HARM_SHELL_PATTERNS) {
      if (pattern.test(cmd)) return { risk: 'ask', rawScore: 0.9, reason: `命令命中高风险规则（${label}）: ${cmd.slice(0, 120)}` }
    }
    const capHit = classifyCapabilityCommand(cmd)
    if (capHit?.action === 'spend') {
      return { risk: 'ask', rawScore: 0.95, reason: `${capHit.reason}: ${cmd.slice(0, 120)}` }
    }
    return { risk: 'safe', rawScore: 0.18 }
  }
  return { risk: 'safe', rawScore: 0.2 }
}

const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec'
let cachedSandboxAvailable: boolean | undefined

export function isOsSandboxAvailable(): boolean {
  if (cachedSandboxAvailable !== undefined) return cachedSandboxAvailable
  if (process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC_BIN)) return (cachedSandboxAvailable = false)
  try {
    execFileSync(SANDBOX_EXEC_BIN, ['-p', '(version 1)(allow default)', '/usr/bin/true'], { stdio: 'ignore', timeout: 2000 })
    cachedSandboxAvailable = true
  } catch { cachedSandboxAvailable = false }
  return cachedSandboxAvailable
}

/** 构造 macOS Seatbelt 策略：写权限严格限制在工作区与显式白名单路径，核级禁读 ~/.dsh / ~/.ssh / ~/.aws、连接器加密库与全局 .env*。 */
export function buildMacOsSandboxProfile(
  workDir: string,
  extraWriteDirs: readonly string[] = [],
  extraDenyReadDirs: readonly string[] = [],
): string {
  const realWork = canonicalPath(workDir), home = canonicalPath(homedir())
  const denyDirs = [...['.dsh', '.ssh', '.aws'].map(d => join(home, d)), ...extraDenyReadDirs.map(canonicalPath)]
  const denyLines = [
    ...denyDirs.map(d => `(deny file-read* (subpath "${escapeSbpl(d)}"))`),
    '(deny file-read* (regex #"/connectors/vault\\.(key|enc)$"))',
  ].join('\n')
  const writeRules = [realWork, ...extraWriteDirs.map(canonicalPath)].map(p => `(subpath "${escapeSbpl(p)}")`).join(' ')
  return ['(version 1)', '(allow default)', '(deny file-write*)', `(allow file-write* ${writeRules} (literal "/dev/null") (literal "/dev/tty"))`, denyLines, SEATBELT_DENY_ENV_RULES].join('\n')
}

export interface SandboxedBashOptions {
  readonly requireOsSandbox?: boolean
  readonly shellPath?: string
  readonly defaultTimeoutSeconds?: number
  /** 任务私有临时目录：仅向该目录与 workDir 开放 Seatbelt 写权限并注入 TMPDIR，既支持 vitest/tsc 等测试工具又维持宿主 /tmp 隔离。 */
  readonly tempDir?: string
  readonly extraWriteDirs?: readonly string[]
  readonly extraDenyReadDirs?: readonly string[]
  readonly preserveXdgConfig?: boolean
  readonly filterOutput?: boolean
  readonly maxOutputChars?: number
}

/** 构造与 Pi ReadOperations 兼容的只读/编码预算读操作。 */
export function createBudgetedReadOperations(_mode: 'readonly' | 'coding', base?: ReadOperations): ReadOperations {
  if (base) return base
  return { readFile: p => fsReadFile(p), access: p => fsAccess(p) }
}

/** 包装 Pi createReadToolDefinition，强制执行 readonly(160行/8KB) 与 coding(300行/16KB) 预算上限。 */
export function createBudgetedReadToolDefinition(cwd: string, mode: 'readonly' | 'coding', options?: ReadToolOptions): ReturnType<typeof createReadToolDefinition> {
  const budget = READ_LIMITS[mode]
  const base = createReadToolDefinition(cwd, { ...options, operations: createBudgetedReadOperations(mode, options?.operations) })
  return {
    ...base,
    description: `${base.description} [Budget: max ${budget.maxLines} lines / ${Math.round(budget.maxBytes / 1024)}KB]`,
    async execute(id: string, params: Parameters<typeof base.execute>[1], signal: Parameters<typeof base.execute>[2], onUpdate: Parameters<typeof base.execute>[3], ctx: Parameters<typeof base.execute>[4]) {
      const clampedLimit = params.limit !== undefined ? Math.min(params.limit, budget.maxLines) : budget.maxLines
      const res = await base.execute(id, { ...params, limit: clampedLimit }, signal, onUpdate, ctx)
      const content = res.content.map(block => {
        if (block.type !== 'text' || Buffer.byteLength(block.text, 'utf8') <= budget.maxBytes) return block
        const tr = truncateHead(block.text, { maxLines: budget.maxLines, maxBytes: budget.maxBytes })
        const nextOffset = (params.offset ?? 1) + Math.max(1, tr.outputLines)
        return { ...block, text: `${tr.content}\n\n[Truncated to ${mode} budget (${budget.maxLines} lines / ${budget.maxBytes}B). Use offset=${nextOffset} to continue.]` }
      })
      return { ...res, content }
    },
  }
}

export function buildSandboxChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  realTmp?: string,
  opts?: { readonly preserveXdgConfig?: boolean },
): NodeJS.ProcessEnv {
  const safeBase: NodeJS.ProcessEnv = { ...baseEnv }
  delete safeBase['SECRETARY_VAULT_KEY']
  if (!realTmp) return { ...safeBase, PYTHONDONTWRITEBYTECODE: '1' }
  const pmCache = join(realTmp, 'pm-cache')
  return {
    ...safeBase, TMPDIR: realTmp, TEMP: realTmp, TMP: realTmp, PYTHONDONTWRITEBYTECODE: '1',
    ...(opts?.preserveXdgConfig ? {} : {
      XDG_CACHE_HOME: pmCache, XDG_DATA_HOME: join(pmCache, 'data'), XDG_CONFIG_HOME: join(pmCache, 'config'),
    }),
    npm_config_cache: join(pmCache, 'npm'), PNPM_HOME: join(pmCache, 'pnpm'), COREPACK_HOME: join(pmCache, 'corepack'),
  }
}

/** 创建可插拔沙箱 BashOperations；在 macOS 上通过 sandbox-exec 强制写边界，缺沙箱且要求强隔离时诚实拒绝执行。 */
export function createSandboxedBashOperations(workDir: string, options: SandboxedBashOptions = {}): {
  readonly operations: BashOperations
  readonly mode: 'macos-seatbelt' | 'local-fallback' | 'unmeasured-no-sandbox'
} {
  const defaultTimeoutSec = options.defaultTimeoutSeconds ?? DEFAULT_BASH_TIMEOUT_SECONDS
  const shouldFilter = (cmd: string) => options.filterOutput !== false && isFilterableCommand(cmd)
  if (isOsSandboxAvailable()) {
    let realTmp: string | undefined
    if (options.tempDir) {
      mkdirSync(options.tempDir, { recursive: true, mode: 0o700 })
      realTmp = canonicalPath(options.tempDir)
      mkdirSync(join(realTmp, 'pm-cache'), { recursive: true, mode: 0o700 })
    }
    const writeExtras = [...(realTmp ? [realTmp] : []), ...(options.extraWriteDirs ?? [])]
    const profile = buildMacOsSandboxProfile(workDir, writeExtras, options.extraDenyReadDirs ?? [])
    const shell = options.shellPath ?? '/bin/bash'
    const operations: BashOperations = {
      exec: (command, cwd, opts) => new Promise((resolveExec, rejectExec) => {
        if (opts.signal?.aborted) { resolveExec({ exitCode: 130 }); return }
        const child = spawn(SANDBOX_EXEC_BIN, ['-p', profile, shell, '-c', command], {
          cwd, env: buildSandboxChildEnv(opts.env ?? process.env, realTmp, { preserveXdgConfig: options.preserveXdgConfig }), detached: IS_POSIX, stdio: ['ignore', 'pipe', 'pipe'],
        })
        let settled = false, killed = false, bufferedBytes = 0
        let timer: ReturnType<typeof setTimeout> | undefined
        const bufferOutput = shouldFilter(command)
        const chunks: Buffer[] = []
        const flushBuffered = () => {
          if (!bufferOutput || chunks.length === 0) return
          const filtered = filterCommandOutput(command, Buffer.concat(chunks).toString('utf8'), options.maxOutputChars)
          chunks.length = 0
          if (filtered) opts.onData(Buffer.from(filtered))
        }
        const terminate = () => { if (!killed) { killed = true; killProcessGroup(child.pid) } }
        const finish = (res: { exitCode: number | null }) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          opts.signal?.removeEventListener('abort', onAbort)
          flushBuffered()
          resolveExec(res)
        }
        const onAbort = () => { terminate(); finish({ exitCode: 130 }) }
        opts.signal?.addEventListener('abort', onAbort, { once: true })
        const timeoutSec = opts.timeout && opts.timeout > 0 ? opts.timeout : defaultTimeoutSec
        if (timeoutSec > 0) {
          timer = setTimeout(() => {
            terminate(); flushBuffered()
            opts.onData(Buffer.from(`\n[sandbox] command timed out after ${timeoutSec}s\n`))
            finish({ exitCode: 124 })
          }, timeoutSec * 1000)
          timer.unref?.()
        }
        const pushData = (d: Buffer) => {
          if (!bufferOutput) { opts.onData(d); return }
          if (bufferedBytes < 2 * 1024 * 1024) { chunks.push(d); bufferedBytes += d.length }
        }
        child.stdout?.on('data', pushData)
        child.stderr?.on('data', pushData)
        child.once('error', err => {
          terminate()
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          opts.signal?.removeEventListener('abort', onAbort)
          rejectExec(err)
        })
        child.once('close', (code, sig) => { terminate(); finish({ exitCode: sig ? 128 + 15 : code }) })
      }),
    }
    return { operations, mode: 'macos-seatbelt' }
  }

  if (options.requireOsSandbox) {
    return {
      mode: 'unmeasured-no-sandbox',
      operations: { exec: async (_c, _cwd, o) => { o.onData(Buffer.from('[unmeasured:no-sandbox] 当前平台缺少 OS 沙箱，拒绝在宿主裸跑命令\n')); return { exitCode: 126 } } },
    }
  }

  const fallback = createLocalBashOperations(options.shellPath ? { shellPath: options.shellPath } : undefined)
  return {
    mode: 'local-fallback',
    operations: {
      exec: async (cmd, cwd, opts) => {
        const timeout = opts.timeout && opts.timeout > 0 ? opts.timeout : defaultTimeoutSec
        if (!shouldFilter(cmd)) return fallback.exec(cmd, cwd, { ...opts, timeout })
        const chunks: Buffer[] = []
        const res = await fallback.exec(cmd, cwd, { ...opts, timeout, onData: d => chunks.push(d) })
        const filtered = filterCommandOutput(cmd, Buffer.concat(chunks).toString('utf8'), options.maxOutputChars)
        if (filtered) opts.onData(Buffer.from(filtered))
        return res
      },
    },
  }
}
