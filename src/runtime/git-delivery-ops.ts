/** Stage 6B Git 交付闭环：按文件结构化 Diff、merge-tree 预检、单文件回滚、返工检查点、变基与 PR。 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { WorkspaceDef } from '../workspaces/types.ts'
import { UNSAFE_REF_RE } from '../workspaces/worktree.ts'
import { clearGitDiffCache, resolveForkPoint } from './git-diff.ts'
import type { DiffLineComment, ReworkCheckpoint, TaskRecord } from './worker-guard.ts'

const execFileAsync = promisify(execFile)
const MAX_PATCH_BYTES = 65_536, MAX_UNTRACKED_BYTES = 2 * 1024 * 1024
const TRANSIENT_RE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$|(?:^|\/)\.DS_Store$/
const SENSITIVE_RE = /(?:^|\/)\.env(?:\..+|rc)?$/i
const CONFLICT_RE = /^(?:<{7}\s|={7}$|>{7}\s)/m

export type StructuredDiffStatus = 'A' | 'M' | 'D' | 'R'
export interface StructuredDiffFile { readonly path: string; readonly status: StructuredDiffStatus; readonly additions: number; readonly deletions: number; readonly patch: string; readonly truncated: boolean; readonly previousPath?: string }
export interface StructuredTaskDiff { readonly forkPoint: string | null; readonly baseBranch: string | null; readonly totalAdditions: number; readonly totalDeletions: number; readonly files: readonly StructuredDiffFile[] }
export interface MergePreflightResult { readonly ok: boolean; readonly canMerge: boolean; readonly curBranch: string; readonly baseBranch: string; readonly mainDirty: boolean; readonly ahead: number; readonly behind: number; readonly conflicts: readonly string[]; readonly blockers: readonly string[] }
export interface CreatePrOptions { readonly push?: boolean; readonly title?: string; readonly body?: string; readonly draft?: boolean; readonly baseBranch?: string; readonly ghCommand?: string }

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const norm = (raw: string): string => raw.trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/').replace(/^\.\//, '')
const ignored = (p: string): boolean => !p || TRANSIENT_RE.test(p) || SENSITIVE_RE.test(p)
const LITERAL_ENV = { GIT_LITERAL_PATHSPECS: '1' } as const
const runCmd = (bin: string, args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv, maxBuffer = 4 * 1024 * 1024) =>
  execFileAsync(bin, [...args], { cwd, encoding: 'utf8', timeout: 20_000, maxBuffer, ...(env ? { env: { ...process.env, ...env } } : {}) })
const git = async (args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv, maxBuffer?: number) =>
  (await runCmd('git', args, cwd, { ...LITERAL_ENV, ...env }, maxBuffer)).stdout
const safePrUrl = (raw?: string): string | undefined => raw?.trim().split(/\s+/).find(s => /^https?:\/\/\S+$/i.test(s))

function clipUtf8(text: string, maxBytes: number, suffix = '\n…(单文件 Diff 超过 64KB 已截断)'): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  const limit = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let end = Math.min(text.length, limit)
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > limit) end = Math.max(0, end - Math.max(1, Math.ceil((Buffer.byteLength(text.slice(0, end), 'utf8') - limit) / 3)))
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end -= 1
  return { text: limit > 0 ? `${text.slice(0, end)}${suffix}` : '', truncated: true }
}

export function validateWorktreeRelPath(raw: string, rejectSensitive = false): string {
  const clean = norm(raw), segs = clean.split('/')
  if (!clean || clean.startsWith('/') || clean.startsWith(':') || /^[A-Za-z]:/.test(clean) || /[\r\n\0]/.test(raw) || segs.some(s => s === '..' || s === '.' || s.toLowerCase() === '.git')) {
    throw httpErr(400, `非法工作区相对路径：${raw}`)
  }
  if (rejectSensitive && SENSITIVE_RE.test(clean)) throw httpErr(400, `禁止操作敏感凭据文件：${clean}`)
  return clean
}

function assertActiveWorktree(task: TaskRecord): void {
  if (task.editMode !== 'worktree' || !task.branch || task.worktreeMergedAt || task.worktreeCleanedAt) throw httpErr(400, '仅未合并且未清理的 worktree 任务支持该操作')
  if (!existsSync(task.workDir)) throw httpErr(400, `Worktree 目录不存在：${task.workDir}`)
}

async function resolveBaseBranch(cwd: string, baseBranch?: string): Promise<string | null> {
  if (baseBranch?.trim()) return baseBranch.trim()
  const branch = await git(['symbolic-ref', '--short', 'HEAD'], cwd).then(s => s.trim(), () => '')
  return branch ? await git(['config', '--get', `branch.${branch}.base`], cwd).then(s => s.trim() || null, () => null) : null
}

function parseNameStatusZ(raw: string) {
  const tok = raw.split('\0'), out: Array<{ path: string; previousPath?: string; status: StructuredDiffStatus }> = []
  for (let i = 0; i < tok.length; ) {
    const k = (tok[i++] ?? '')[0]; if (!k) break
    if (k === 'R' || k === 'C') { const o = norm(tok[i++] ?? ''), n = norm(tok[i++] ?? ''); if (!ignored(n) && !SENSITIVE_RE.test(o)) out.push({ path: n, previousPath: o, status: k === 'R' ? 'R' : 'A' }) }
    else { const p = norm(tok[i++] ?? ''); if (!ignored(p)) out.push({ path: p, status: k === 'A' ? 'A' : k === 'D' ? 'D' : 'M' }) }
  }
  return out
}

function parseNumstatZ(raw: string) {
  const tok = raw.split('\0'), map = new Map<string, { additions: number; deletions: number }>()
  for (let i = 0; i < tok.length; ) {
    const line = tok[i++]; if (!line) break
    const [a, d, rest] = line.split('\t'), p = rest === '' ? (i++, norm(tok[i++] ?? '')) : norm(rest ?? '')
    if (!ignored(p)) map.set(p, { additions: Number.isFinite(Number(a)) ? Number(a) : 0, deletions: Number.isFinite(Number(d)) ? Number(d) : 0 })
  }
  return map
}

function splitSections(raw: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const sec of raw.trim().split(/(?=^diff --git )/m).map(s => s.trim()).filter(Boolean)) {
    const plus = sec.match(/^\+\+\+ b\/(.+)$/m)?.[1], minus = sec.match(/^--- a\/(.+)$/m)?.[1]
    const rawPath = (plus && plus !== '/dev/null' ? plus : undefined) ?? (minus && minus !== '/dev/null' ? minus : undefined) ?? sec.match(/^rename to (.+)$/m)?.[1] ?? sec.match(/^diff --git a\/.+ b\/(.+)$/m)?.[1]
    const p = rawPath ? norm(rawPath) : ''
    if (!ignored(p)) map.set(p, sec)
  }
  return map
}

function readUntrackedStructured(cwd: string, rel: string): StructuredDiffFile | undefined {
  if (ignored(rel)) return undefined
  try {
    const full = join(cwd, rel), st = lstatSync(full)
    if (!st.isFile()) return undefined
    if (st.size > MAX_UNTRACKED_BYTES) return { path: rel, status: 'A', additions: 0, deletions: 0, patch: `Oversized untracked file (${st.size} bytes)`, truncated: true }
    const buf = readFileSync(full)
    if (buf.subarray(0, 8192).includes(0)) return { path: rel, status: 'A', additions: 0, deletions: 0, patch: 'Binary file (untracked)', truncated: false }
    const raw = buf.toString('utf8'), lines = raw === '' ? [] : (raw.endsWith('\n') ? raw.slice(0, -1) : raw).split(/\r?\n/)
    const clipped = clipUtf8(`diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map(l => `+${l}`).join('\n'), MAX_PATCH_BYTES)
    return { path: rel, status: 'A', additions: lines.length, deletions: 0, patch: clipped.text, truncated: clipped.truncated }
  } catch { return undefined }
}

/** 采集按文件拆分的完整结构化 Diff（单文件 64KB 上限，过滤 .env* 与瞬态垃圾）。 */
export async function collectStructuredTaskDiff(cwd: string, baseBranch?: string): Promise<StructuredTaskDiff> {
  const isWt = await git(['rev-parse', '--is-inside-work-tree'], cwd).then(s => s.trim() === 'true', () => false)
  const resolvedBase = isWt ? await resolveBaseBranch(cwd, baseBranch) : (baseBranch?.trim() || null)
  if (!isWt) return { forkPoint: null, baseBranch: resolvedBase, totalAdditions: 0, totalDeletions: 0, files: [] }
  const forkPoint = await resolveForkPoint(cwd, resolvedBase ?? undefined)
  const diffFork = (extra: readonly string[], maxBuf?: number) => git(['-c', 'core.quotepath=false', 'diff', ...extra, forkPoint, '--'], cwd, undefined, maxBuf)
    .catch(err => (forkPoint === 'HEAD' ? git(['-c', 'core.quotepath=false', 'diff', '--cached', ...extra, '--'], cwd, undefined, maxBuf).catch(() => '') : Promise.reject(err)))
  const [nsRaw, numRaw, untRaw, fullDiff] = await Promise.all([
    diffFork(['--name-status', '-M', '-z']).catch(() => ''), diffFork(['--numstat', '-M', '-z']).catch(() => ''),
    git(['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'], cwd).catch(() => ''),
    diffFork(['--no-color', '-M'], 32 * 1024 * 1024).catch(() => null),
  ])
  const entries = parseNameStatusZ(nsRaw), stats = parseNumstatZ(numRaw), sections = fullDiff !== null ? splitSections(fullDiff) : new Map<string, string>()
  const files: StructuredDiffFile[] = [], seen = new Set<string>()
  for (const ent of entries) {
    seen.add(ent.path)
    const rawPatch = sections.get(ent.path) ?? (fullDiff === null ? await git(['-c', 'core.quotepath=false', 'diff', '--no-color', '-M', forkPoint, '--', ...(ent.previousPath ? [ent.previousPath, ent.path] : [ent.path])], cwd, undefined, 4 * 1024 * 1024).catch(() => '') : '')
    const clipped = clipUtf8(rawPatch, MAX_PATCH_BYTES), st = stats.get(ent.path)
    files.push({ path: ent.path, status: ent.status, additions: st?.additions ?? 0, deletions: st?.deletions ?? 0, patch: clipped.text, truncated: clipped.truncated, ...(ent.previousPath ? { previousPath: ent.previousPath } : {}) })
  }
  for (const rel of untRaw.split('\0').map(norm).filter(p => p && !seen.has(p))) { const item = readUntrackedStructured(cwd, rel); if (item) files.push(item) }
  return { forkPoint, baseBranch: resolvedBase, totalAdditions: files.reduce((n, f) => n + f.additions, 0), totalDeletions: files.reduce((n, f) => n + f.deletions, 0), files }
}

async function probeMergeTreeConflicts(repoDir: string, baseBranch: string, branch: string): Promise<{ measured: boolean; conflicts: string[]; error?: string }> {
  try { await runCmd('git', ['merge-tree', '--write-tree', '--name-only', baseBranch, branch], repoDir); return { measured: true, conflicts: [] } } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string }, msg = `${e.stderr ?? ''} ${e.message ?? ''}`
    if (e.code === 1 && typeof e.stdout === 'string') {
      const lines = e.stdout.split(/\r?\n/), list: string[] = []; for (let i = 1; i < lines.length && lines[i]!.trim(); i++) list.push(norm(lines[i]!))
      return { measured: true, conflicts: [...new Set(list)] }
    }
    if (/unknown option|unrecognized|not a git command/i.test(msg)) {
      const mb = await git(['merge-base', baseBranch, branch], repoDir).then(s => s.trim(), () => '')
      if (!mb) return { measured: false, conflicts: [], error: '无法解析 merge-base 探测冲突' }
      const legacy = await git(['merge-tree', mb, baseBranch, branch], repoDir).catch(() => '')
      return { measured: true, conflicts: [...new Set([...legacy.matchAll(/^(?:changed|added) in both\b[\s\S]*?\n\s+(?:base|our|their)\s+\d+\s+[0-9a-f]+\s+(.+)$/gm)].map(m => norm(m[1]!)))] }
    }
    return { measured: false, conflicts: [], error: msg.trim().slice(0, 160) || 'merge-tree 冲突探测失败' }
  }
}

async function createTempSnapshotCommit(workDir: string, message: string): Promise<{ headSha: string; commitSha: string }> {
  const headSha = (await git(['rev-parse', 'HEAD'], workDir)).trim()
  const tmpIdx = join(tmpdir(), `dsh-cp-idx-${randomUUID()}`)
  try {
    await git(['read-tree', 'HEAD'], workDir, { GIT_INDEX_FILE: tmpIdx }).catch(() => undefined)
    await git(['add', '-A'], workDir, { GIT_INDEX_FILE: tmpIdx })
    const tree = (await git(['write-tree'], workDir, { GIT_INDEX_FILE: tmpIdx })).trim()
    const commitSha = (await git(['commit-tree', tree, '-p', headSha, '-m', message], workDir)).trim()
    return { headSha, commitSha }
  } finally { rmSync(tmpIdx, { force: true }) }
}

/** 合并前只读预检：检查主仓分支/干净度、ahead/behind 计数与 merge-tree 冲突文件（兼容未提交工作树）。 */
export async function checkMergePreflight(task: TaskRecord, workspace: WorkspaceDef): Promise<MergePreflightResult> {
  const baseBranch = workspace.baseBranch || 'main', repoDir = workspace.repository
  if (task.editMode !== 'worktree' || !task.branch || !existsSync(repoDir)) return { ok: false, canMerge: false, curBranch: '', baseBranch, mainDirty: false, ahead: 0, behind: 0, conflicts: [], blockers: ['仅 worktree 隔离模式的编码任务支持合并预检'] }
  const blockers: string[] = []
  if (task.worktreeMergedAt) blockers.push('该任务的 Worktree 分支已合并过')
  if (task.worktreeCleanedAt) blockers.push('该任务的 Worktree 已清理')
  const curBranch = (await git(['symbolic-ref', '--short', 'HEAD'], repoDir).catch(() => '')).trim()
  if (curBranch !== baseBranch) blockers.push(`主仓库当前在分支 "${curBranch || '(detached)'}"，并非基线分支 "${baseBranch}"`)
  const mainDirty = Boolean((await git(['status', '--porcelain'], repoDir).catch(() => 'ERR')).trim())
  if (mainDirty) blockers.push('主仓库存在未提交改动')
  let ahead = 0, behind = 0
  try {
    const [bStr, aStr] = (await git(['rev-list', '--left-right', '--count', `${baseBranch}...${task.branch}`], repoDir)).trim().split(/\s+/)
    behind = Number(bStr) || 0; ahead = Number(aStr) || 0
  } catch (err) { return { ok: false, canMerge: false, curBranch, baseBranch, mainDirty, ahead: 0, behind: 0, conflicts: [], blockers: [...blockers, `无法计算分支提交差：${err instanceof Error ? err.message : String(err)}`] } }
  const wtDirty = existsSync(task.workDir) ? Boolean((await git(['status', '--porcelain'], task.workDir).catch(() => '')).trim()) : false
  let mergeTarget = task.branch
  if (wtDirty) {
    mergeTarget = (await createTempSnapshotCommit(task.workDir, `dsh-preflight:${task.id}`)).commitSha
    ahead += 1
  }
  if (ahead === 0) blockers.push(`分支 ${task.branch} 相对 ${baseBranch} 无新改动可合并`)
  const mt = await probeMergeTreeConflicts(repoDir, baseBranch, mergeTarget)
  if (!mt.measured) return { ok: false, canMerge: false, curBranch, baseBranch, mainDirty, ahead, behind, conflicts: [], blockers: [...blockers, mt.error!] }
  if (mt.conflicts.length > 0) blockers.push(`存在 ${mt.conflicts.length} 个合并冲突文件：${mt.conflicts.join(', ')}`)
  return { ok: true, canMerge: blockers.length === 0 && mt.conflicts.length === 0, curBranch, baseBranch, mainDirty, ahead, behind, conflicts: mt.conflicts, blockers }
}

/** 在未合并 worktree 中安全回滚单文件到 fork-point（新增文件安全删除），严拒绝对路径/.. /.git/.env*。 */
export async function revertWorktreeFile(task: TaskRecord, relPath: string, baseBranch?: string) {
  assertActiveWorktree(task)
  const cleanRel = validateWorktreeRelPath(relPath, true), realWork = realpathSync(task.workDir), abs = resolve(realWork, cleanRel)
  let probe = dirname(abs); while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe)
  const parentRel = relative(realWork, realpathSync(probe))
  if (parentRel.startsWith('..') || isAbsolute(parentRel)) throw httpErr(400, `目标路径越出工作区：${cleanRel}`)
  const forkPoint = await resolveForkPoint(task.workDir, baseBranch)
  const existed = await git(['cat-file', '-e', `${forkPoint}:${cleanRel}`], task.workDir).then(() => true, () => false)
  if (existed) await git(['restore', `--source=${forkPoint}`, '--staged', '--worktree', '--', cleanRel], task.workDir)
  else {
    if (await git(['ls-files', '--error-unmatch', '--', cleanRel], task.workDir).then(() => true, () => false)) await git(['rm', '-f', '--ignore-unmatch', '--', cleanRel], task.workDir)
    const st = (() => { try { return lstatSync(abs) } catch { return undefined } })()
    if (st?.isDirectory()) throw httpErr(400, `仅支持回滚单个文件，不支持目录：${cleanRel}`)
    if (st) rmSync(abs, { force: true })
  }
  clearGitDiffCache(); return { ok: true as const, path: cleanRel, action: existed ? 'restored' as const : 'removed' as const, forkPoint }
}

/** 返工前创建轻量 Git Ref 检查点（有脏改动时用临时索引写树，绝不污染 HEAD 与真实索引）。 */
export async function createReworkCheckpoint(task: TaskRecord, label?: string): Promise<ReworkCheckpoint> {
  assertActiveWorktree(task)
  const prefix = `refs/dsh-checkpoints/${task.id}/`, refsRaw = await git(['for-each-ref', '--format=%(refname)', prefix], task.workDir).catch(() => '')
  const maxN = refsRaw.split(/\r?\n/).reduce((mx, r) => { const m = /\/r(\d+)$/.exec(r.trim()); return m ? Math.max(mx, Number(m[1])) : mx }, task.checkpoints?.length ?? 0)
  const n = maxN + 1, ref = `${prefix}r${n}`, headSha = (await git(['rev-parse', 'HEAD'], task.workDir)).trim()
  if (!(await git(['status', '--porcelain'], task.workDir)).trim()) await git(['update-ref', ref, headSha], task.workDir)
  else {
    const { commitSha } = await createTempSnapshotCommit(task.workDir, `dsh-checkpoint:${ref}`)
    await git(['update-ref', ref, commitSha], task.workDir)
  }
  return { ref, at: new Date().toISOString(), label: label || `r${n}` }
}

export const abortWorktreeRebase = (workDir: string): Promise<void> => git(['rebase', '--abort'], workDir).then(() => undefined, () => undefined)

/** 回退 worktree 到合法的 refs/dsh-checkpoints/<taskId>/... 检查点。 */
export async function rollbackToCheckpoint(task: TaskRecord, refName: string) {
  assertActiveWorktree(task)
  const prefix = `refs/dsh-checkpoints/${task.id}/`
  if (!refName.startsWith(prefix) || refName.length <= prefix.length || UNSAFE_REF_RE.test(refName)) throw httpErr(400, `非法检查点引用：${refName}`)
  await git(['show-ref', '--verify', '--', refName], task.workDir).catch(() => { throw httpErr(404, `未找到检查点：${refName}`) })
  await abortWorktreeRebase(task.workDir)
  const isSnap = (await git(['log', '-1', '--format=%s', refName], task.workDir)).trim().startsWith('dsh-checkpoint:')
  const targetHead = (await git(['rev-parse', isSnap ? `${refName}^` : refName], task.workDir)).trim()
  await git(['reset', '--hard', targetHead], task.workDir); await git(['clean', '-fd'], task.workDir)
  if (isSnap) { await git(['read-tree', '--reset', '-u', `${refName}^{tree}`], task.workDir); await git(['reset', '--mixed', 'HEAD'], task.workDir) }
  clearGitDiffCache(); return { ok: true as const, ref: refName, head: targetHead }
}

/** 仅由老板显式触发的 gh pr create 封装：严禁自动推送，先验 gh 可用/登录态与远端推送状态。 */
export async function createPullRequestForTask(task: TaskRecord, workspace: WorkspaceDef, opts: CreatePrOptions = {}) {
  if (task.editMode !== 'worktree' || !task.branch) throw httpErr(400, '仅 worktree 隔离模式的编码任务支持创建 PR')
  if (task.worktreeMergedAt) throw httpErr(400, '该任务分支已本地合并，无需创建 PR')
  const baseBranch = opts.baseBranch?.trim() || workspace.baseBranch || 'main'
  const existingPrUrl = safePrUrl(task.prUrl)
  if (existingPrUrl) return { ok: true as const, prUrl: existingPrUrl, branch: task.branch, baseBranch, pushed: false, existing: true }
  const cwd = existsSync(task.workDir) ? task.workDir : workspace.repository, gh = opts.ghCommand?.trim() || 'gh'
  await runCmd(gh, ['--version'], cwd).catch(() => { throw httpErr(400, '未安装 GitHub CLI (gh)，无法创建 Pull Request') })
  await runCmd(gh, ['auth', 'status'], cwd).catch(() => { throw httpErr(400, 'GitHub CLI (gh) 尚未登录，请先执行 gh auth login') })
  await git(['remote', 'get-url', 'origin'], cwd).catch(() => { throw httpErr(400, '未配置 origin 远程仓库，无法创建 PR') })
  if (opts.push === true) {
    if (Number((await git(['rev-list', '--count', `${baseBranch}..${task.branch}`], cwd).catch(() => '0')).trim() || '0') <= 0) throw httpErr(400, `分支 ${task.branch} 相对 ${baseBranch} 无新提交可推送`)
    await git(['push', '-u', 'origin', task.branch], cwd)
  } else {
    const localSha = (await git(['rev-parse', task.branch], cwd).catch(() => '')).trim()
    const remoteSha = ((await git(['ls-remote', '--heads', 'origin', task.branch], cwd).catch(() => '')).trim().split(/\s+/)[0]) || ''
    if (!localSha || remoteSha !== localSha) throw httpErr(400, '分支尚未推送到远端（或远端非最新）；请先推送或显式传 push: true 确认后再创建 PR')
  }
  const title = (opts.title?.trim() || task.title || task.branch).slice(0, 200), body = opts.body?.trim() || task.delivery?.brief?.trim() || task.delivery?.summary?.trim() || task.prompt.slice(0, 1000)
  const { stdout } = await runCmd(gh, ['pr', 'create', '--base', baseBranch, '--head', task.branch, '--title', title, '--body', body, ...(opts.draft ? ['--draft'] : [])], cwd)
  const prUrl = safePrUrl(stdout)
  return { ok: true as const, ...(prUrl ? { prUrl } : {}), branch: task.branch, baseBranch, pushed: opts.push === true }
}

export function normalizeBatchComments(comments: readonly { readonly path: string; readonly line: number; readonly side?: 'old' | 'new'; readonly comment: string }[], at: string): DiffLineComment[] {
  if (!Array.isArray(comments) || comments.length === 0) throw httpErr(400, '至少需要提供一条批注')
  return comments.map(raw => {
    const path = validateWorktreeRelPath(String(raw.path ?? '')), text = String(raw.comment ?? '').trim()
    if (!Number.isInteger(raw.line) || raw.line <= 0 || !text) throw httpErr(400, '批注行号必须为正整数且内容不能为空')
    if (raw.side !== undefined && raw.side !== 'old' && raw.side !== 'new') throw httpErr(400, '批注侧别 side 仅支持 old 或 new')
    return { id: `cmt-${randomUUID().slice(0, 8)}`, path, line: raw.line, ...(raw.side ? { side: raw.side } : {}), comment: text, at }
  })
}

export function buildBatchDiffCommentReworkPrompt(comments: readonly DiffLineComment[], originalPrompt: string): string {
  const unresolved = comments.filter(c => !c.resolved), list = unresolved.length > 0 ? unresolved : comments, orig = originalPrompt.trim().slice(0, 600)
  const items = list.length === 1 ? [`- 目标文件：${list[0]!.path}`, `- 批注行号：第 ${list[0]!.line} 行${list[0]!.side ? ` (${list[0]!.side})` : ''}`, `- 批注内容：${list[0]!.comment}`] : list.map((c, i) => `${i + 1}. [${c.path}:${c.line}${c.side ? ` (${c.side})` : ''}] ${c.comment}`)
  return ['老板对当前 worktree 分支的 Diff 提出了行内修改批注，请直接在当前工作目录原分支上一次性完成全部修改并运行验证：', ...items, orig ? `\n原始任务背景：${orig}` : ''].filter(Boolean).join('\n')
}

export async function prepareWorktreeRebase(task: TaskRecord, baseBranch: string): Promise<{ readonly rebasedCleanly: boolean; readonly conflicts: readonly string[] }> {
  if ((await git(['status', '--porcelain'], task.workDir)).trim()) { await git(['add', '-A'], task.workDir); await git(['commit', '-m', `wip(${task.id}): pre-rebase snapshot`], task.workDir) }
  try { await git(['rebase', baseBranch], task.workDir); return { rebasedCleanly: true, conflicts: [] } }
  catch (err) {
    const conflicts = (await git(['diff', '--name-only', '--diff-filter=U'], task.workDir).catch(() => '')).split(/\r?\n/).map(norm).filter(Boolean)
    if (conflicts.length > 0) return { rebasedCleanly: false, conflicts }
    await abortWorktreeRebase(task.workDir); throw httpErr(409, `变基启动失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

export async function finalizeWorktreeRebase(workDir: string, baseBranch?: string): Promise<{ readonly ok: true; readonly rebased: boolean; readonly changedFiles?: readonly string[]; readonly patches?: readonly { readonly path: string; readonly patch: string }[] } | { readonly ok: false; readonly error: string }> {
  const [rmPath, raPath] = await Promise.all([git(['rev-parse', '--git-path', 'rebase-merge'], workDir).catch(() => ''), git(['rev-parse', '--git-path', 'rebase-apply'], workDir).catch(() => '')])
  if (![rmPath, raPath].map(p => p.trim()).filter(Boolean).some(p => existsSync(isAbsolute(p) ? p : resolve(workDir, p)))) return { ok: true, rebased: false }
  const lists = await Promise.all([['diff', '--name-only'], ['diff', '--cached', '--name-only'], ['diff', '--name-only', '--diff-filter=U']].map(a => git(a, workDir).catch(() => '')))
  for (const rel of new Set(lists.join('\n').split(/\r?\n/).map(norm).filter(Boolean))) {
    const full = join(workDir, rel)
    if (existsSync(full) && lstatSync(full).isFile() && CONFLICT_RE.test(readFileSync(full, 'utf8'))) { await abortWorktreeRebase(workDir); return { ok: false, error: `文件 ${rel} 仍存在未解决的冲突标记` } }
  }
  try {
    await git(['add', '-A'], workDir); await git(['rebase', '--continue'], workDir, { GIT_EDITOR: 'true' }); clearGitDiffCache()
    const d = await collectStructuredTaskDiff(workDir, baseBranch)
    return { ok: true, rebased: true, changedFiles: d.files.map(f => f.path), patches: d.files.map(f => ({ path: f.path, patch: f.patch })) }
  } catch { await abortWorktreeRebase(workDir); return { ok: false, error: '变基续跑仍存在冲突，已安全中止变基并保留检查点' } }
}

export function buildRebaseConflictPrompt(task: TaskRecord, baseBranch: string, conflicts: readonly string[]): string {
  const detail = conflicts.length > 0 ? `请立即检查并解决以下冲突文件中的 \`<<<<<<<\` / \`=======\` / \`>>>>>>>\` 冲突标记：\n${conflicts.map(c => `- ${c}`).join('\n')}` : '变基已无文本冲突，请核对代码完整性。'
  return [`当前任务分支（${task.branch ?? 'worktree'}）正在向基线分支 \`${baseBranch}\` 变基以解决合并冲突。`, detail, '请仅在当前工作目录内编辑冲突文件并移除全部冲突标记、运行验证确保测试通过（若处于沙箱内无需强行执行 git rebase --continue，宿主机将在结单后自动完成提交收敛）。'].join('\n')
}
