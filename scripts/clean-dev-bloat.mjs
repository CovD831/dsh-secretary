#!/usr/bin/env node
/** Audits and optionally prunes disposable local dev caches, swarm archives, and stale git state. */
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const EPHEMERAL_LOCAL_RE = /^(?:home|default-home(?:-[^.]+)?)-(\d{7,})-\d+$/
const PROTECTED_LOCAL_PREFIXES = ['.local/home', '.local/default-home', '.local/dsh-live', '.local/v1-art-archive']

function parseArgs(argv) {
  let root = '.'
  let keepWaves = 10
  for (const arg of argv) {
    if (arg.startsWith('--root=')) root = arg.slice(7)
    else if (arg.startsWith('--keep-waves=')) {
      const parsed = Number(arg.slice(13))
      if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`Invalid --keep-waves value: ${arg.slice(13)}`)
      keepWaves = parsed
    }
  }
  return { rootDir: resolve(root), keepWaves, dryRun: argv.includes('--dry-run') || !argv.includes('--apply') }
}

const toPosix = p => p.split(sep).join('/')

function isProtectedRel(rel) {
  const posix = toPosix(rel)
  if (posix.split('/').some(seg => seg.startsWith('.env'))) return true
  return PROTECTED_LOCAL_PREFIXES.some(prefix => posix === prefix || posix.startsWith(`${prefix}/`))
}

function isInsideRoot(absPath, rootDir, rootReal) {
  const norm = resolve(absPath)
  const rel = relative(rootDir, norm)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  try {
    if (lstatSync(norm).isSymbolicLink()) return false
    const realRel = relative(rootReal, realpathSync(norm))
    return Boolean(realRel && realRel !== '..' && !realRel.startsWith(`..${sep}`) && !isAbsolute(realRel))
  } catch {
    return false
  }
}

function dirSizeBytes(target) {
  let stat
  try { stat = lstatSync(target) } catch { return 0 }
  if (stat.isSymbolicLink()) return 0
  if (!stat.isDirectory()) return stat.size
  return readdirSync(target).reduce((sum, name) => sum + dirSizeBytes(join(target, name)), 0)
}

const gitRun = (rootDir, args) => spawnSync('git', ['-C', rootDir, ...args], { encoding: 'utf8' })

function inspectWorktrees(rootDir) {
  const res = gitRun(rootDir, ['worktree', 'list', '--porcelain'])
  if (res.status !== 0) return { prunable: [], activeBranches: new Set(), isRepo: false }
  const prunable = []
  const activeBranches = new Set()
  for (const block of res.stdout.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter(Boolean)
    const wtLine = lines.find(l => l.startsWith('worktree '))
    const brLine = lines.find(l => l.startsWith('branch refs/heads/'))
    if (lines.some(l => l.startsWith('prunable'))) {
      if (wtLine) prunable.push(wtLine.slice(9))
    } else if (brLine) activeBranches.add(brLine.slice(18))
  }
  const head = gitRun(rootDir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (head.status === 0 && head.stdout.trim()) activeBranches.add(head.stdout.trim())
  return { prunable, activeBranches, isRepo: true }
}

function findMergedQaBranches(rootDir, activeBranches) {
  const res = gitRun(rootDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/qa/th-*'])
  if (res.status !== 0) return []
  return res.stdout.split(/\r?\n/).map(s => s.trim()).filter(b => b && !activeBranches.has(b))
    .filter(b => gitRun(rootDir, ['merge-base', '--is-ancestor', b, 'HEAD']).status === 0)
}

function collectDirCandidates(rootDir, rootReal, subDir, kind, selectFn) {
  const base = join(rootDir, ...subDir)
  if (!existsSync(base) || !isInsideRoot(base, rootDir, rootReal)) return []
  const entries = readdirSync(base, { withFileTypes: true })
    .filter(ent => ent.isDirectory())
    .map(ent => {
      const abs = join(base, ent.name)
      const rel = toPosix(relative(rootDir, abs))
      return { name: ent.name, abs, rel }
    })
    .filter(d => !isProtectedRel(d.rel) && isInsideRoot(d.abs, rootDir, rootReal))
  return selectFn(entries).map(d => ({ kind, path: d.rel, bytes: dirSizeBytes(d.abs), abs: d.abs }))
}

function main() {
  const { rootDir, keepWaves, dryRun } = parseArgs(process.argv.slice(2))
  const rootReal = existsSync(rootDir) ? realpathSync(rootDir) : rootDir
  const items = [
    ...collectDirCandidates(rootDir, rootReal, ['.local'], 'ephemeral-local', ds => ds.filter(d => EPHEMERAL_LOCAL_RE.test(d.name))),
    ...collectDirCandidates(rootDir, rootReal, ['.artifacts', 'swarm', 'archives'], 'swarm-archive', ds =>
      ds.map(d => ({ ...d, mtimeMs: lstatSync(d.abs).mtimeMs })).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(keepWaves)),
  ]
  const wt = inspectWorktrees(rootDir)
  let prunedWorktrees = wt.prunable
  let deletedBranches = []
  let freedBytes = 0
  const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0)
  if (!dryRun && wt.isRepo && wt.prunable.length > 0 && gitRun(rootDir, ['worktree', 'prune']).status === 0) {
    const remaining = new Set(inspectWorktrees(rootDir).prunable)
    prunedWorktrees = wt.prunable.filter(p => !remaining.has(p))
  }
  const merged = wt.isRepo ? findMergedQaBranches(rootDir, inspectWorktrees(rootDir).activeBranches) : []
  if (dryRun) {
    deletedBranches = merged
  } else {
    deletedBranches = merged.filter(b => gitRun(rootDir, ['branch', '-d', '--', b]).status === 0)
    for (const item of items) {
      if (!isProtectedRel(item.path) && isInsideRoot(item.abs, rootDir, rootReal)) {
        rmSync(item.abs, { recursive: true, force: false })
        freedBytes += item.bytes
      }
    }
  }
  const out = {
    dryRun, rootDir, keepWaves, totalBytes, freedBytes, prunedWorktrees, deletedBranches,
    candidatesCount: items.length + prunedWorktrees.length + deletedBranches.length,
    items: items.map(({ kind, path, bytes }) => ({ kind, path, bytes })),
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
}

main()
