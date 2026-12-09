/** 基于 fork-point（merge-base）的 git diff 采集与按阶段记忆化快照内核。 */
import { execFile } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const GIT_OPTS = { encoding: 'utf8' as const, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }
const DEFAULT_MAX_PATCH_BYTES = 24_000, DEFAULT_MAX_SUMMARY_DIFF_BYTES = 16_000, MAX_CACHE_ENTRIES = 64
const MAX_UNTRACKED_PATCHES = 12, MAX_UNTRACKED_FILE_BYTES = 64_000, MAX_UNTRACKED_SCAN_BYTES = 512_000, MAX_UNTRACKED_LINES = 80
const TRANSIENT_JUNK_RE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$|(?:^|\/)\.DS_Store$/
const SENSITIVE_FILE_RE = /(?:^|\/)\.env(?:\..+|rc)?$/i
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:spec|test)\.[a-z0-9]+$/i
const DOC_PATH_RE = /\.(?:md|mdx|txt|rst)$/i

export interface GitPatchEntry { readonly path: string; readonly patch: string }
export interface ForkPointDiffSummaryOptions { readonly baseBranch?: string; readonly cacheKey?: string; readonly maxDiffBytes?: number }
export interface ForkPointDiffSummary {
  readonly forkPoint: string | null
  readonly gitDirty: readonly string[] | null
  readonly untracked: readonly string[] | null
  readonly changedFiles: readonly string[]
  readonly codePaths: readonly string[]
  readonly testPaths: readonly string[]
  readonly addedLines: number
  readonly deletedLines: number
  readonly changedCodeLines: number
  readonly diffText: string
}

const EMPTY_LIST: readonly string[] = Object.freeze([])
const UNAVAILABLE_SUMMARY: ForkPointDiffSummary = Object.freeze({
  forkPoint: null, gitDirty: null, untracked: null, changedFiles: EMPTY_LIST,
  codePaths: EMPTY_LIST, testPaths: EMPTY_LIST, addedLines: 0, deletedLines: 0, changedCodeLines: 0, diffText: '',
})
const summaryCache = new Map<string, Promise<ForkPointDiffSummary>>()

export function clearGitDiffCache(): void { summaryCache.clear() }

const git = async (args: readonly string[], cwd: string): Promise<string> =>
  (await execFileAsync('git', [...args], { ...GIT_OPTS, cwd })).stdout
const isGitWorkTree = async (cwd: string): Promise<boolean> =>
  git(['rev-parse', '--is-inside-work-tree'], cwd).then(out => out.trim() === 'true', () => false)
const lsUntracked = (cwd: string): Promise<string> =>
  git(['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard'], cwd)
const normPath = (raw: string): string => raw.trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/').replace(/^\.\//, '')
const isCodePath = (p: string): boolean => !TEST_PATH_RE.test(p) && !DOC_PATH_RE.test(p)

const filterPaths = (raw: string): string[] =>
  [...new Set(raw.split(/\r?\n/).map(normPath).filter(p => Boolean(p) && !TRANSIENT_JUNK_RE.test(p)))]

function clipUtf8(text: string, maxBytes: number, suffix = '\n…(Diff 已截断)'): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const limit = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let end = Math.min(text.length, limit)
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > limit) {
    end = Math.max(0, end - Math.max(1, Math.ceil((Buffer.byteLength(text.slice(0, end), 'utf8') - limit) / 3)))
  }
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end -= 1
  return limit > 0 ? `${text.slice(0, end)}${suffix}` : ''
}

function splitUnifiedDiff(raw: string, fallbackPath: string): GitPatchEntry[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const out: GitPatchEntry[] = []
  for (const section of trimmed.split(/(?=^diff --git )/m).map(s => s.trim()).filter(Boolean)) {
    const rawPath = section.match(/^\+\+\+ b\/(.+)$/m)?.[1] ?? section.match(/^--- a\/(.+)$/m)?.[1]
      ?? section.match(/^rename to (.+)$/m)?.[1] ?? section.match(/^diff --git a\/.+ b\/(.+)$/m)?.[1]
    const p = rawPath ? normPath(rawPath) : fallbackPath
    if (!TRANSIENT_JUNK_RE.test(p)) out.push({ path: p, patch: section })
  }
  return out
}

function formatUntrackedPatch(rel: string, raw: string): string {
  const lines = raw.split(/\r?\n/).slice(0, MAX_UNTRACKED_LINES)
  return `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}`
}

function readSafeUntracked(cwd: string, rel: string, maxBytes: number): { raw: string; size: number } | undefined {
  if (TRANSIENT_JUNK_RE.test(rel) || SENSITIVE_FILE_RE.test(rel)) return undefined
  try {
    const full = join(cwd, rel), st = statSync(full)
    if (!st.isFile() || st.size > maxBytes) return undefined
    const raw = readFileSync(full, 'utf8')
    return raw.includes('\0') ? undefined : { raw, size: st.size }
  } catch { return undefined }
}

async function gitDiff(cwd: string, forkPoint: string, extraArgs: readonly string[]): Promise<string> {
  try { return await git(['-c', 'core.quotepath=false', 'diff', ...extraArgs, forkPoint, '--'], cwd) }
  catch {
    if (forkPoint !== 'HEAD') throw new Error(`git diff against ${forkPoint} failed`)
    return git(['-c', 'core.quotepath=false', 'diff', '--cached', ...extraArgs, '--'], cwd).catch(() => '')
  }
}

/** 解析工作树相对基线分支的 merge-base；非分支工作树或无提交仓库回退为 HEAD。 */
export async function resolveForkPoint(cwd: string, baseBranch?: string): Promise<string> {
  let base = baseBranch?.trim()
  if (!base) {
    try {
      const branch = (await git(['symbolic-ref', '--short', 'HEAD'], cwd)).trim()
      if (branch) base = (await git(['config', '--get', `branch.${branch}.base`], cwd)).trim()
    } catch { /* detached HEAD 或未登记 branch.<name>.base */ }
  }
  if (base && !base.startsWith('-')) {
    const mb = await git(['merge-base', base, 'HEAD'], cwd).then(s => s.trim(), () => '')
    if (mb) return mb
  }
  return 'HEAD'
}

export async function collectForkPointChangedFiles(cwd: string, baseBranch?: string): Promise<string[]> {
  if (!(await isGitWorkTree(cwd))) return []
  const forkPoint = await resolveForkPoint(cwd, baseBranch)
  const [trackedRaw, untrackedRaw] = await Promise.all([
    gitDiff(cwd, forkPoint, ['--name-only']).catch(() => ''),
    lsUntracked(cwd).catch(() => ''),
  ])
  return [...new Set([...filterPaths(trackedRaw), ...filterPaths(untrackedRaw)])]
}

export async function collectForkPointPatches(
  cwd: string, baseBranch?: string, maxTotalBytes = DEFAULT_MAX_PATCH_BYTES,
): Promise<GitPatchEntry[]> {
  if (maxTotalBytes <= 0 || !(await isGitWorkTree(cwd))) return []
  const forkPoint = await resolveForkPoint(cwd, baseBranch)
  const [trackedRaw, untrackedRaw] = await Promise.all([
    gitDiff(cwd, forkPoint, ['--no-color']).catch(() => ''),
    lsUntracked(cwd).catch(() => ''),
  ])
  const out: GitPatchEntry[] = []
  let budget = maxTotalBytes
  const push = (path: string, text: string, suffix?: string) => {
    const clipped = clipUtf8(text, budget, suffix)
    if (!clipped) return false
    out.push({ path, patch: clipped })
    budget -= Buffer.byteLength(clipped, 'utf8')
    return true
  }
  const fallbackLabel = forkPoint === 'HEAD' ? 'git diff HEAD' : `git diff ${forkPoint.slice(0, 8)}`
  for (const entry of splitUnifiedDiff(trackedRaw, fallbackLabel)) {
    if (budget <= 0 || !push(entry.path, entry.patch)) break
  }
  const minBudget = out.length > 0 ? 256 : 0
  for (const rel of filterPaths(untrackedRaw).slice(0, MAX_UNTRACKED_PATCHES)) {
    if (budget <= minBudget) break
    const file = readSafeUntracked(cwd, rel, MAX_UNTRACKED_FILE_BYTES)
    if (file && !push(rel, formatUntrackedPatch(rel, file.raw), '\n…')) break
  }
  return out
}

async function computeForkPointDiffSummary(
  cwd: string, baseBranch?: string, maxDiffBytes = DEFAULT_MAX_SUMMARY_DIFF_BYTES,
): Promise<ForkPointDiffSummary> {
  if (!(await isGitWorkTree(cwd))) return UNAVAILABLE_SUMMARY
  try {
    const forkPoint = await resolveForkPoint(cwd, baseBranch)
    const [nameOnlyRaw, numstatRaw, untrackedRaw, trackedDiffRaw] = await Promise.all([
      gitDiff(cwd, forkPoint, ['--name-only']),
      gitDiff(cwd, forkPoint, ['--no-renames', '--numstat']).catch(() => ''),
      lsUntracked(cwd),
      gitDiff(cwd, forkPoint, ['--no-color']).catch(() => ''),
    ])
    const gitDirty = filterPaths(nameOnlyRaw), untracked = filterPaths(untrackedRaw)
    const changedFiles = [...new Set([...gitDirty, ...untracked])]
    const testPaths = changedFiles.filter(p => TEST_PATH_RE.test(p))
    const codePaths = changedFiles.filter(isCodePath)
    let addedLines = 0, deletedLines = 0, changedCodeLines = 0
    for (const line of numstatRaw.split(/\r?\n/)) {
      const [addStr, delStr, rawFile] = line.split('\t')
      const file = rawFile ? normPath(rawFile) : ''
      if (!file || TRANSIENT_JUNK_RE.test(file)) continue
      const add = Number.isFinite(Number(addStr)) ? Number(addStr) : 0
      const del = Number.isFinite(Number(delStr)) ? Number(delStr) : 0
      addedLines += add; deletedLines += del
      if (isCodePath(file)) changedCodeLines += add + del
    }
    const untrackedPatches: string[] = []
    for (const rel of untracked) {
      const file = readSafeUntracked(cwd, rel, MAX_UNTRACKED_SCAN_BYTES)
      if (!file) continue
      const lines = file.raw.split(/\r?\n/).length
      addedLines += lines
      if (isCodePath(rel)) changedCodeLines += lines
      if (untrackedPatches.length < MAX_UNTRACKED_PATCHES && file.size <= MAX_UNTRACKED_FILE_BYTES) {
        untrackedPatches.push(formatUntrackedPatch(rel, file.raw))
      }
    }
    const combined = [...splitUnifiedDiff(trackedDiffRaw, '').map(e => e.patch), ...untrackedPatches].filter(Boolean).join('\n')
    return {
      forkPoint, gitDirty, untracked, changedFiles, codePaths, testPaths,
      addedLines, deletedLines, changedCodeLines, diffText: combined ? clipUtf8(combined, maxDiffBytes) : '',
    }
  } catch { return UNAVAILABLE_SUMMARY }
}

export function collectForkPointDiffSummary(cwd: string, opts: ForkPointDiffSummaryOptions = {}): Promise<ForkPointDiffSummary> {
  const maxDiffBytes = opts.maxDiffBytes ?? DEFAULT_MAX_SUMMARY_DIFF_BYTES
  if (!opts.cacheKey) return computeForkPointDiffSummary(cwd, opts.baseBranch, maxDiffBytes)
  const key = `${resolve(cwd)}\0${opts.baseBranch ?? ''}\0${opts.cacheKey}\0${maxDiffBytes}`
  const cached = summaryCache.get(key)
  if (cached) { summaryCache.delete(key); summaryCache.set(key, cached); return cached }
  const pending = computeForkPointDiffSummary(cwd, opts.baseBranch, maxDiffBytes)
  summaryCache.set(key, pending)
  while (summaryCache.size > MAX_CACHE_ENTRIES) summaryCache.delete(summaryCache.keys().next().value!)
  return pending
}
