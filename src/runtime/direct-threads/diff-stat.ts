/** 线程工作区轻量 Git Diff 统计聚合（numstat + 未跟踪纯文本行数，带 4s TTL 缓存）。 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ThreadRecord } from './types.ts'

const execFileAsync = promisify(execFile)
const TTL_MS = 4000
const MAX_CACHE = 128
const MAX_UNTRACKED_FILES = 40
const MAX_UNTRACKED_BYTES = 256 * 1024
const GIT_TIMEOUT_MS = 3000

export interface ThreadDiffStat { readonly additions: number; readonly deletions: number; readonly files: number }
interface CacheEntry { readonly value: ThreadDiffStat | undefined; readonly expiresAt: number }

const cache = new Map<string, CacheEntry>()

export function clearThreadDiffStatCache(): void {
  cache.clear()
}

async function gitOut(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 })
  return stdout
}

function countTextLines(absPath: string): number | undefined {
  try {
    const st = statSync(absPath)
    if (!st.isFile() || st.size > MAX_UNTRACKED_BYTES) return undefined
    const buf = readFileSync(absPath)
    if (buf.includes(0)) return undefined
    if (buf.length === 0) return 0
    const s = buf.toString('utf8')
    return s.endsWith('\n') ? s.slice(0, -1).split('\n').length : s.split('\n').length
  } catch {
    return undefined
  }
}

function setCache(key: string, value: ThreadDiffStat | undefined): ThreadDiffStat | undefined {
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { value, expiresAt: Date.now() + TTL_MS })
  return value
}

export async function collectThreadDiffStat(workDir: string, baseBranch?: string): Promise<ThreadDiffStat | undefined> {
  const key = `${workDir}\0${baseBranch ?? ''}`
  const hit = cache.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.value
  if (!workDir || !existsSync(workDir)) return setCache(key, undefined)

  try {
    let ref = 'HEAD'
    if (baseBranch?.trim()) {
      const mb = await gitOut(workDir, ['merge-base', 'HEAD', baseBranch.trim()]).then(s => s.trim(), () => '')
      if (mb) ref = mb
    }
    const numstat = await gitOut(workDir, ['diff', '--numstat', ref])
    let additions = 0, deletions = 0, files = 0
    for (const line of numstat.split(/\r?\n/)) {
      if (!line) continue
      const [addStr, delStr] = line.split('\t')
      if (!addStr || !delStr || addStr === '-' || delStr === '-') continue
      const add = Number(addStr), del = Number(delStr)
      if (Number.isNaN(add) || Number.isNaN(del)) continue
      additions += add; deletions += del; files += 1
    }
    const untracked = await gitOut(workDir, ['ls-files', '--others', '--exclude-standard'])
    const paths = untracked.split(/\r?\n/).filter(Boolean).slice(0, MAX_UNTRACKED_FILES)
    for (const rel of paths) {
      const n = countTextLines(join(workDir, rel))
      if (n !== undefined) { additions += n; files += 1 }
    }
    return setCache(key, { additions, deletions, files })
  } catch {
    return setCache(key, undefined)
  }
}

export async function attachThreadDiffStats(list: readonly ThreadRecord[]): Promise<Array<ThreadRecord & { readonly diffStat?: ThreadDiffStat }>> {
  const targets: number[] = []
  for (let i = 0; i < list.length && targets.length < 24; i++) {
    const th = list[i]!
    if (!th.worktreeMergedAt && !th.worktreeCleanedAt && th.workDir) targets.push(i)
  }
  const stats = await Promise.all(targets.map(i => collectThreadDiffStat(list[i]!.workDir, list[i]!.baseBranch)))
  const out: Array<ThreadRecord & { readonly diffStat?: ThreadDiffStat }> = [...list]
  targets.forEach((idx, pos) => {
    const diffStat = stats[pos]
    if (diffStat && diffStat.files > 0) out[idx] = { ...list[idx]!, diffStat }
  })
  return out
}
