/** 验收冻结与防作弊：受保护路径 SHA-256 快照、基线红测探针、结单前哈希重验与原文还原、宿主直跑验收命令。 */
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { createSandboxedBashOperations } from './sandbox.ts'
import type { AcceptanceBaselineProbe, AcceptanceContract } from './work-item-acceptance.ts'
import { allAcceptanceCommands, computeFrozenHash, validateProtectedPath } from './work-item-acceptance.ts'
import type { VerifyCommandOutcome } from './worker-types.ts'

export const ABSENT_HASH = 'absent'
const SKIP_DIRS = new Set(['.git', 'node_modules'])
const sha256 = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')

export function isSandboxPermissionError(outputTail: string): boolean {
  return /\bEPERM:\s*operation not permitted\b|sandbox-exec[^\n]*Operation not permitted|Operation not permitted[^\n]*\.env/i.test(outputTail)
}

/** 命令超时 / 被中止 / 缺沙箱 / 沙箱内核权限阻断 / 命令不存在或不可执行 / 无退出码一律视为未测，禁止洗成 pass 或 fail。 */
export function isUnmeasuredExit(exitCode: number | null, outputTail: string): boolean {
  return exitCode === null || exitCode === 126 || exitCode === 127 || exitCode === 130 || (exitCode === 124 && /timed out/i.test(outputTail)) || outputTail.includes('[unmeasured:') || (exitCode !== 0 && isSandboxPermissionError(outputTail))
}

export async function runAcceptanceCommands(workDir: string, commands: readonly string[], ops?: BashOperations, signal?: AbortSignal, timeoutSec = 120): Promise<VerifyCommandOutcome[]> {
  if (commands.length === 0) return []
  const tempDir = ops ? undefined : mkdtempSync(join(tmpdir(), 'dsh-acc-'))
  const exec = ops ?? createSandboxedBashOperations(workDir, { tempDir }).operations, out: VerifyCommandOutcome[] = []
  try {
    for (const command of commands) {
      let buf = ''
      try {
        const res = await exec.exec(command, workDir, { onData: d => { buf += d.toString('utf8') }, ...(signal ? { signal } : {}), timeout: timeoutSec })
        out.push({ command, exitCode: res.exitCode, outputTail: buf.slice(-800) })
      } catch (err) { out.push({ command, exitCode: null, outputTail: `${buf}\n${err instanceof Error ? err.message : String(err)}`.slice(-800) }) }
    }
    return out
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  }
}

function walkFiles(root: string, rel: string, acc: string[]): void {
  const abs = join(root, rel)
  let st
  try { st = lstatSync(abs) } catch { return }
  if (st.isDirectory()) {
    for (const name of readdirSync(abs)) if (!SKIP_DIRS.has(name)) walkFiles(root, `${rel}/${name}`, acc)
  } else acc.push(rel)
}

/** 展开受保护路径（目录递归为文件），返回相对 POSIX 路径。 */
export function listProtectedFiles(root: string, protectedPaths: readonly string[]): string[] {
  const acc: string[] = []
  for (const p of protectedPaths) walkFiles(root, validateProtectedPath(p), acc)
  return [...new Set(acc)].sort()
}

function hashOf(root: string, rel: string): string {
  const abs = join(root, rel)
  try {
    const st = lstatSync(abs)
    return st.isSymbolicLink() ? `symlink:${rel}` : sha256(readFileSync(abs))
  } catch { return ABSENT_HASH }
}

export interface FreezeAcceptanceInput {
  readonly stateDir: string; readonly workItemId: string; readonly workDir: string; readonly contract: AcceptanceContract
  readonly baseDir?: string; readonly sandboxOps?: BashOperations; readonly signal?: AbortSignal; readonly now?: () => Date
  readonly reuseProbes?: readonly AcceptanceBaselineProbe[]; readonly probeTimeoutSec?: number
}

/** 在尚未编码的基线上冻结验收：受保护文件快照+哈希、命令基线红测、整份契约哈希。 */
export async function freezeAcceptanceInWorktree(inp: FreezeAcceptanceInput): Promise<AcceptanceContract> {
  const root = inp.baseDir ?? inp.workDir, snapDir = join(inp.stateDir, 'acceptance-snapshots', inp.workItemId)
  rmSync(snapDir, { recursive: true, force: true })
  const protectedPaths = inp.contract.protectedPaths.map(validateProtectedPath), frozenHashes: Record<string, string> = {}
  for (const rel of listProtectedFiles(root, protectedPaths)) {
    frozenHashes[rel] = hashOf(root, rel)
    mkdirSync(dirname(join(snapDir, rel)), { recursive: true })
    copyFileSync(join(root, rel), join(snapDir, rel))
  }
  for (const p of protectedPaths) if (!existsSync(join(root, p))) frozenHashes[p] = ABSENT_HASH
  const probes: AcceptanceBaselineProbe[] = [], prior = new Map((inp.reuseProbes ?? []).map(b => [b.command, b]))
  const fresh = allAcceptanceCommands(inp.contract).filter(c => !prior.has(c))
  const ran = await runAcceptanceCommands(root, fresh, inp.sandboxOps, inp.signal, inp.probeTimeoutSec)
  for (const command of allAcceptanceCommands(inp.contract)) {
    const old = prior.get(command), r = ran.find(x => x.command === command)
    if (old) { probes.push(old); continue }
    const unmeasured = !r || isUnmeasuredExit(r.exitCode, r.outputTail)
    probes.push({ command, exitCode: r?.exitCode ?? null, discriminative: !unmeasured && r!.exitCode !== 0, ...(r?.outputTail ? { outputTail: r.outputTail } : {}) })
  }
  const frozen = { ...inp.contract, protectedPaths, frozenHashes, baselineProbes: probes, frozenAt: (inp.now?.() ?? new Date()).toISOString() }
  return { ...frozen, frozenHash: computeFrozenHash(frozen) }
}

/** 结单验真前重算受保护路径哈希；任何篡改/删除/新增都记录 tamperBlockers，并从冻结快照写回原文。 */
export function verifyAndRestoreProtectedPaths(inp: { readonly stateDir: string; readonly workItemId: string; readonly workDir: string; readonly contract: AcceptanceContract }): { readonly tamperBlockers: string[]; readonly restored: string[] } {
  const tamperBlockers: string[] = [], restored: string[] = []
  if (!inp.contract.frozenHash || inp.contract.protectedPaths.length === 0) return { tamperBlockers, restored }
  const snapDir = join(inp.stateDir, 'acceptance-snapshots', inp.workItemId), frozen = inp.contract.frozenHashes
  const rels = new Set([...Object.keys(frozen), ...listProtectedFiles(inp.workDir, inp.contract.protectedPaths)])
  for (const rel of [...rels].sort()) {
    const expected = frozen[rel] ?? ABSENT_HASH, actual = hashOf(inp.workDir, rel)
    if (expected === actual) continue
    const abs = join(inp.workDir, rel)
    tamperBlockers.push(`受保护验收文件${actual === ABSENT_HASH ? '被删除' : expected === ABSENT_HASH ? '被新增' : '被篡改'}：${rel}`)
    rmSync(abs, { recursive: true, force: true })
    if (expected !== ABSENT_HASH && existsSync(join(snapDir, rel))) {
      mkdirSync(dirname(abs), { recursive: true })
      copyFileSync(join(snapDir, rel), abs)
      try { chmodSync(abs, lstatSync(join(snapDir, rel)).mode & 0o777) } catch { /* ignore */ }
    }
    restored.push(rel)
  }
  return { tamperBlockers, restored }
}
