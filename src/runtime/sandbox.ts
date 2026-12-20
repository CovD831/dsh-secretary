/** 工具调用风险分类、不可豁免硬红线与 macOS Seatbelt (`sandbox-exec`) BashOperations 隔离壳。 */
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { access as fsAccess, readFile as fsReadFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createLocalBashOperations, createReadToolDefinition, truncateHead, type BashOperations, type ReadOperations, type ReadToolOptions } from '@earendil-works/pi-coding-agent'
import { redactValue } from '../spine/redact.ts'
import { filterCommandOutput, isFilterableCommand } from './output-filter.ts'
import { classifyCapabilityCommand } from './capabilities.ts'
import { buildMacOsSandboxProfile, buildSandboxChildEnv, canonicalPath, DEFAULT_BASH_TIMEOUT_SECONDS, IS_POSIX, killProcessGroup } from './process-control.ts'
export { buildMacOsSandboxProfile, buildSandboxChildEnv } from './process-control.ts'

export const READ_LIMITS = { readonly: { maxLines: 160, maxBytes: 8192 }, coding: { maxLines: 300, maxBytes: 16384 } } as const

export const SAFE_READ_TOOLS = new Set(['read', 'grep', 'find', 'ls', 'read_image', 'web_search', 'web_fetch', 'connector_list', 'connector_read'])
export const CONNECTOR_TOOLS = new Set(['connector_list', 'connector_read', 'connector_call'])
export const FILE_WRITE_TOOLS = new Set(['write', 'edit'])
export const SHELL_TOOLS = new Set(['bash', 'powershell'])

const HARD_REDLINE_PATH_RE = /(?:^|\/)(?:\.dsh|\.pi|\.ssh|\.aws|\.env(?:\.[^/]+|rc)?|id_(?:rsa|ed25519|ecdsa)|[^/]+_ed25519|connectors\/vault\.(?:key|enc))(?=$|\/)/i
const SAFE_ENV_TEMPLATE_RE = /(?:^|\/)\.env(?:\.[A-Za-z0-9_-]+)*\.(?:example|sample|template)$/i
const ENV_SHELL_TOKEN_RE = /(?:^|[\s"'=/>(<;|&])(\.env(?:rc|(?:\.[a-zA-Z0-9_-]+)*))(?=$|[\s"';|&>)'/])/gi
const hasUnsafeEnvShellToken = (cmd: string): boolean => [...cmd.matchAll(ENV_SHELL_TOKEN_RE)].some(m => !SAFE_ENV_TEMPLATE_RE.test(m[1]!))
const EGO_PATH_RE = /(?:\.local\/share\/ego\b|ego\s+lite\.app\b|com\.citrolabs\.ego\.)/i
const EGO_SHELL_RE = /(?:\bego-browser\b|ego[\s\\]+lite\.app|\.local\/share\/ego\b|com\.citrolabs\.ego\.)/i
const PROTECTED_PATH_RE = /(?:^|\/)(?:\.git|\.github|\.dsh|\.pi|\.ssh|\.env(?:\.[^/]+|rc)?|.*(?:secret|credential|private[_-]?key|id_rsa|id_ed25519|_ed25519).*|.*\.(?:pem|key))(?=$|\/)/i

const HARM_SHELL_PATTERNS: readonly [RegExp, string][] = [
  [/\bgit\s+push\b/i, '外部推送 git push'],
  [/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b/i, '破坏性删除 rm -rf'],
  [/\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)/i, '破坏性覆写工作树'],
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

function checkSensitivePath(raw: string, workDir: string, allowEnvTemplate = false): string | undefined {
  const expanded = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw
  const abs = resolve(workDir || '.', expanded)
  const canonAbs = canonicalPath(abs).replace(/\\/g, '/')
  const slashRaw = raw.replace(/\\/g, '/')
  const rel = workDir ? relative(canonicalPath(workDir), canonAbs).replace(/\\/g, '/') : '..'
  const isSafeTemplate = allowEnvTemplate && (SAFE_ENV_TEMPLATE_RE.test(rel) || SAFE_ENV_TEMPLATE_RE.test(slashRaw))
  if (!isSafeTemplate && (HARD_REDLINE_PATH_RE.test(rel) || HARD_REDLINE_PATH_RE.test(slashRaw))) return `触碰不可豁免硬红线路径: ${raw}（安全红线严禁重试或换工具绕道探测敏感凭据文件；仅示例模板 .env.example/.env.sample/.env.template 允许只读，请勿再次访问并直接汇报）`
  if (EGO_PATH_RE.test(slashRaw) || EGO_PATH_RE.test(canonAbs)) return `禁止在 Worker 沙箱内访问 ego-browser / Ego Lite 路径: ${raw}`
  for (const sensitive of ['.dsh', '.pi', '.ssh', '.aws']) {
    const relS = relative(canonicalPath(join(homedir(), sensitive)), canonAbs).replace(/\\/g, '/')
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
    if (raw) return checkSensitivePath(raw, workDir, true)
  }
  if (SHELL_TOOLS.has(toolName)) {
    const cmd = extractCommandArg(input)
    if (EGO_SHELL_RE.test(cmd)) return '禁止在 Worker 沙箱内调用 ego-browser / Ego Lite IPC（防沙箱逃逸与个人态泄露）'
    if (hasUnsafeEnvShellToken(cmd)) return `命令触碰敏感 .env* 凭据文件: ${cmd.slice(0, 120)}`
    if (/(?:^|[\s"'=/>(<;|&])(?:~\/|\$HOME\/|\/[^\s"']*\/)?\.(?:dsh|pi|ssh|aws)(?=$|[\s/"';|&>)])/i.test(cmd)) return `命令触碰敏感宿主配置目录: ${cmd.slice(0, 120)}`
    if (/connectors\/vault\.(?:key|enc)\b/i.test(cmd)) return `命令触碰加密连接器凭据库: ${cmd.slice(0, 120)}`
    if (/\bosascript\b.*\bdo\s+shell\s+script\b|\bsandbox-exec\b/i.test(cmd)) return `禁止尝试通过 osascript / sandbox-exec 绕过沙箱: ${cmd.slice(0, 120)}`
  }
  return undefined
}

/** 编码/只读 Worker 路径边界守卫：限制 read/ls/find/grep 在工作区内（编码态允许随依赖软链读取 node_modules）。 */
export function checkReadonlyToolGuard(toolName: string, input: unknown, workDir: string, allowLinkedNodeModules = false, extraReadDirs: readonly string[] = []): string | undefined {
  if (CONNECTOR_TOOLS.has(toolName)) return undefined
  const redline = isHardRedline(toolName, input, workDir)
  if (redline) return redline
  const raw = extractPathArg(input)
  if (!raw || !workDir) return undefined
  const expanded = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw
  const abs = resolve(workDir, expanded)
  if (isSameOrInsideDir(workDir, abs)) return undefined
  if ((toolName === 'read' || toolName === 'grep') && extraReadDirs.some(d => d && isSameOrInsideDir(d, abs))) return undefined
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
  if (SAFE_READ_TOOLS.has(toolName) || toolName === 'thread_rest' || toolName === 'read_board') return { risk: 'safe', rawScore: 0.05 }
  if (toolName === 'post_message') return { risk: 'safe', rawScore: 0.08 }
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
      let res: Awaited<ReturnType<typeof base.execute>>
      try { res = await base.execute(id, { ...params, limit: clampedLimit }, signal, onUpdate, ctx) } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/Offset\s+\d+\s+is\s+beyond\s+end\s+of\s+file\s+\(\d+\s+lines?\s+total\)/i.test(msg)) return { content: [{ type: 'text', text: `[${msg}]` }], details: { truncation: undefined } }
        throw err
      }
      return {
        ...res,
        content: res.content.map(block => {
          if (block.type !== 'text' || Buffer.byteLength(block.text, 'utf8') <= budget.maxBytes) return block
          const tr = truncateHead(block.text, { maxLines: budget.maxLines, maxBytes: budget.maxBytes }), nextOffset = (params.offset ?? 1) + Math.max(1, tr.outputLines)
          const totalHint = /\b(\d+)\s+lines?\s+total\b|\bof\s+(\d+)\s+lines?\b/i.exec(block.text), totalLines = totalHint?.[1] ?? totalHint?.[2]
          return { ...block, text: `${tr.content}\n\n[Truncated to ${mode} budget (${budget.maxLines} lines / ${budget.maxBytes}B${totalLines ? `; ${totalLines} lines total` : ''}). Use offset=${nextOffset} to continue.]` }
        }),
      }
    },
  }
}

function createOutputAccumulator(command: string, maxOut: number, spillDir: string, onData: (d: Buffer) => void) {
  const filterable = isFilterableCommand(command)
  const headCap = filterable ? 500_000 : Math.floor(maxOut * 0.4)
  const tailCap = filterable ? 1_500_000 : Math.max(200, maxOut - headCap)
  let head = '', tail = '', totalChars = 0, spillBytes = 0, spillPath: string | undefined, flushed = false
  const scrub = (t: string): string => String(redactValue(t).value)
  const spill = (s: string) => {
    if (!spillPath) {
      spillPath = join(spillDir, `cmd-${randomUUID().slice(0, 8)}.log`)
      try { mkdirSync(spillDir, { recursive: true, mode: 0o700 }); if (head) { const safe = scrub(head); writeFileSync(spillPath, safe, 'utf8'); spillBytes = Buffer.byteLength(safe) } } catch { spillPath = undefined; return }
    }
    if (spillBytes >= 4 * 1024 * 1024 || !s) return
    try { const safe = scrub(s); appendFileSync(spillPath, safe, 'utf8'); spillBytes += Buffer.byteLength(safe) } catch { /* ignore */ }
  }
  const push = (d: Buffer) => {
    const s = d.toString('utf8'); totalChars += s.length
    let rest = s
    if (head.length < headCap) {
      const take = Math.min(s.length, headCap - head.length), part = s.slice(0, take)
      head += part; rest = s.slice(take)
      if (!filterable && part) onData(Buffer.from(part))
    }
    if (!rest) return
    spill(rest)
    tail = tail.length + rest.length <= tailCap ? tail + rest : (tail + rest).slice(-tailCap)
  }
  const flush = () => {
    if (flushed) return; flushed = true
    if (!filterable) {
      if (totalChars <= headCap) return
      if (totalChars <= maxOut) { if (tail) onData(Buffer.from(tail)); return }
      const tailOut = tail.slice(-Math.max(200, maxOut - headCap - 140))
      const omitted = Math.max(0, totalChars - head.length - tailOut.length)
      const note = spillPath ? `\n[full output (${totalChars} chars) saved: ${spillPath}]` : ''
      onData(Buffer.from(`\n... [omitted ${omitted} chars] ...\n${tailOut}${note}`)); return
    }
    const raw = totalChars <= headCap + tailCap ? head + tail : `${head}\n... [omitted ${totalChars - head.length - tail.length} chars] ...\n${tail}`
    if (!raw) return
    const filtered = filterCommandOutput(command, raw, maxOut)
    if (totalChars > maxOut && !spillPath) spill('')
    onData(Buffer.from(`${filtered}${totalChars > maxOut && spillPath ? `\n[full output (${totalChars} chars) saved: ${spillPath}]` : ''}`))
  }
  return { push, flush }
}

/** 创建可插拔沙箱 BashOperations；在 macOS 上通过 sandbox-exec 强制写边界，缺沙箱且要求强隔离时诚实拒绝执行。 */
export function createSandboxedBashOperations(workDir: string, options: SandboxedBashOptions = {}): {
  readonly operations: BashOperations
  readonly mode: 'macos-seatbelt' | 'local-fallback' | 'unmeasured-no-sandbox'
} {
  const defaultTimeoutSec = options.defaultTimeoutSeconds ?? DEFAULT_BASH_TIMEOUT_SECONDS
  const bufferOutput = options.filterOutput !== false, maxOut = options.maxOutputChars ?? 6_000
  if (isOsSandboxAvailable()) {
    let realTmp: string | undefined
    if (options.tempDir) {
      mkdirSync(options.tempDir, { recursive: true, mode: 0o700 })
      realTmp = canonicalPath(options.tempDir)
      mkdirSync(join(realTmp, 'pm-cache'), { recursive: true, mode: 0o700 })
    }
    const spillDir = realTmp ?? tmpdir()
    const writeExtras = [...(realTmp ? [realTmp] : []), ...(options.extraWriteDirs ?? [])]
    const profile = buildMacOsSandboxProfile(workDir, writeExtras, options.extraDenyReadDirs ?? [], realTmp)
    const shell = options.shellPath ?? '/bin/bash'
    const operations: BashOperations = {
      exec: (command, cwd, opts) => new Promise((resolveExec, rejectExec) => {
        if (opts.signal?.aborted) { resolveExec({ exitCode: 130 }); return }
        const child = spawn(SANDBOX_EXEC_BIN, ['-p', profile, shell, '-c', command], {
          cwd, env: buildSandboxChildEnv(opts.env ?? process.env, realTmp, { preserveXdgConfig: options.preserveXdgConfig }), detached: IS_POSIX, stdio: ['ignore', 'pipe', 'pipe'],
        })
        let settled = false, killed = false, timer: ReturnType<typeof setTimeout> | undefined
        const acc = bufferOutput ? createOutputAccumulator(command, maxOut, spillDir, opts.onData) : undefined
        const terminate = () => { if (!killed) { killed = true; killProcessGroup(child.pid) } }
        const cleanup = () => { if (timer) clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort) }
        const finish = (res: { exitCode: number | null }) => { if (!settled) { settled = true; cleanup(); acc?.flush(); resolveExec(res) } }
        const onAbort = () => { terminate(); finish({ exitCode: 130 }) }
        opts.signal?.addEventListener('abort', onAbort, { once: true })
        const timeoutSec = opts.timeout && opts.timeout > 0 ? opts.timeout : defaultTimeoutSec
        if (timeoutSec > 0) {
          timer = setTimeout(() => { terminate(); acc?.flush(); opts.onData(Buffer.from(`\n[sandbox] command timed out after ${timeoutSec}s\n`)); finish({ exitCode: 124 }) }, timeoutSec * 1000)
          timer.unref?.()
        }
        const pushData = (d: Buffer) => { if (acc) acc.push(d); else opts.onData(d) }
        child.stdout?.on('data', pushData); child.stderr?.on('data', pushData)
        child.once('error', err => { terminate(); if (!settled) { settled = true; cleanup(); rejectExec(err) } })
        child.once('close', (code, sig) => { terminate(); finish({ exitCode: sig ? 128 + 15 : code }) })
      }),
    }
    return { operations, mode: 'macos-seatbelt' }
  }

  if (options.requireOsSandbox) {
    return { mode: 'unmeasured-no-sandbox', operations: { exec: async (_c, _cwd, o) => { o.onData(Buffer.from('[unmeasured:no-sandbox] 当前平台缺少 OS 沙箱，拒绝在宿主裸跑命令\n')); return { exitCode: 126 } } } }
  }

  const fallback = createLocalBashOperations(options.shellPath ? { shellPath: options.shellPath } : undefined), fallbackSpillDir = options.tempDir ?? tmpdir()
  return { mode: 'local-fallback', operations: { exec: async (cmd, cwd, opts) => {
    const timeout = opts.timeout && opts.timeout > 0 ? opts.timeout : defaultTimeoutSec
    if (!bufferOutput) return fallback.exec(cmd, cwd, { ...opts, timeout })
    const acc = createOutputAccumulator(cmd, maxOut, fallbackSpillDir, opts.onData)
    const res = await fallback.exec(cmd, cwd, { ...opts, timeout, onData: acc.push })
    acc.flush(); return res
  } } }
}
