/** 工具调用风险分类、不可豁免硬红线与 macOS Seatbelt (`sandbox-exec`) BashOperations 隔离壳。 */
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { access as fsAccess, readFile as fsReadFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalBashOperations, createReadToolDefinition, truncateHead, type BashOperations, type ReadOperations, type ReadToolOptions } from '@earendil-works/pi-coding-agent'
import { redactValue } from '../spine/redact.ts'
import { filterCommandOutput, isFilterableCommand } from './output-filter.ts'
import { buildMacOsSandboxProfile, buildSandboxChildEnv, canonicalPath, createProcLeaseId, DEFAULT_BASH_TIMEOUT_SECONDS, IS_POSIX, killProcessGroup, reapProcessTree } from './process-control.ts'
export { buildMacOsSandboxProfile, buildSandboxChildEnv } from './process-control.ts'
export { isSafeLoopbackGatewayCurl } from './curl-loopback-lexer.ts'
export {
  checkReadonlyToolGuard, classifyToolRisk, CONNECTOR_TOOLS, FILE_WRITE_TOOLS, isHardRedline, SAFE_READ_TOOLS, SHELL_TOOLS,
  type ToolRiskAssessment,
} from './sandbox-risk.ts'

export const READ_LIMITS = { readonly: { maxLines: 160, maxBytes: 8192 }, coding: { maxLines: 300, maxBytes: 16384 } } as const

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
  readonly extraEnv?: Readonly<Record<string, string>>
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
        const leaseId = createProcLeaseId()
        const baseEnv = options.extraEnv ? { ...(opts.env ?? process.env), ...options.extraEnv } : (opts.env ?? process.env)
        const child = spawn(SANDBOX_EXEC_BIN, ['-p', profile, shell, '-c', command], {
          cwd, env: buildSandboxChildEnv(baseEnv, realTmp, { preserveXdgConfig: options.preserveXdgConfig, leaseId }), detached: IS_POSIX, stdio: ['ignore', 'pipe', 'pipe'],
        })
        let settled = false, killed = false, timer: ReturnType<typeof setTimeout> | undefined
        const acc = bufferOutput ? createOutputAccumulator(command, maxOut, spillDir, opts.onData) : undefined
        const terminate = () => { if (!killed) { killed = true; killProcessGroup(child.pid, undefined, { leaseId }) } }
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
    const leaseId = createProcLeaseId()
    const baseEnv = options.extraEnv ? { ...(opts.env ?? process.env), ...options.extraEnv } : (opts.env ?? process.env)
    const env = buildSandboxChildEnv(baseEnv, undefined, { preserveXdgConfig: options.preserveXdgConfig, leaseId })
    const onAbort = () => { void reapProcessTree(undefined, { leaseId }) }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const acc = bufferOutput ? createOutputAccumulator(cmd, maxOut, fallbackSpillDir, opts.onData) : undefined
    try {
      const res = await fallback.exec(cmd, cwd, { ...opts, env, timeout, onData: acc ? acc.push : opts.onData })
      acc?.flush(); return res
    } finally {
      opts.signal?.removeEventListener('abort', onAbort)
      void reapProcessTree(undefined, { leaseId })
    }
  } } }
}
