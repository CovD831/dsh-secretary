/** 删除直连工位线程时安全回收临时目录、匿名空间、干净已合并 Worktree 与自建外部会话文件。 */
import { existsSync, lstatSync, openSync, readSync, closeSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { pruneStaleWorktrees } from '../../workspaces/gc.ts'
import type { WorkspaceDef } from '../../workspaces/types.ts'
import { findWorktreeObservation, isBranchMergedIntoBase, observeWorktrees } from '../../workspaces/worktree.ts'
import { threadAsTask } from '../swarms/helpers.ts'
import { cleanupWorktreeTask } from '../worktree-delivery.ts'
import type { ThreadRecord } from './types.ts'

const SAFE_ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_EXTERNAL_SESSION_RE = /^[A-Za-z0-9._-]{6,128}$/
const MAX_SESSION_SCAN_FILES = 500
const SESSION_META_READ_BYTES = 8 * 1024

function safeReal(p: string): string {
  try { return realpathSync(p) } catch {
    const parent = dirname(p)
    return parent === p ? resolve(p) : join(safeReal(parent), basename(p))
  }
}

function isStrictChild(candidateReal: string, parentReal: string): boolean {
  return candidateReal.startsWith(`${parentReal}${sep}`)
}

function isSafeArtifactId(id: string): boolean {
  return SAFE_ARTIFACT_ID_RE.test(id) && !id.includes('..')
}

function readCodexMetaSessionId(filePath: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(SESSION_META_READ_BYTES)
    const bytes = readSync(fd, buf, 0, SESSION_META_READ_BYTES, 0)
    const firstLine = buf.toString('utf8', 0, bytes).split(/\r?\n/, 1)[0]?.trim()
    if (!firstLine || !firstLine.startsWith('{')) return undefined
    const parsed = JSON.parse(firstLine) as { type?: unknown; payload?: { id?: unknown } }
    return parsed?.type === 'session_meta' && typeof parsed.payload?.id === 'string'
      ? parsed.payload.id.trim()
      : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* ignore */ }
  }
}

function removeOwnedExternalSessionFile(rootDir: string, sessionId: string, matchCodexMeta: boolean): boolean {
  if (!existsSync(rootDir)) return false
  const rootReal = safeReal(rootDir)
  const exactName = `${sessionId}.jsonl`
  const rolloutSuffix = `-${sessionId}.jsonl`
  const stack: string[] = [rootDir]
  let scanned = 0
  while (stack.length > 0 && scanned < MAX_SESSION_SCAN_FILES) {
    const dir = stack.pop()!
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      const full = join(dir, ent.name)
      let st
      try { st = lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        if (!ent.name.startsWith('.')) stack.push(full)
        continue
      }
      if (!st.isFile() || !ent.name.endsWith('.jsonl')) continue
      scanned += 1
      const nameMatched = ent.name === exactName || ent.name.endsWith(rolloutSuffix)
      const matched = nameMatched || (matchCodexMeta && readCodexMetaSessionId(full) === sessionId)
      if (!matched) continue
      const fileReal = safeReal(full)
      if (!isStrictChild(fileReal, rootReal)) continue
      try { rmSync(fileReal, { force: true }); return true } catch { return false }
    }
  }
  return false
}

export interface CleanupDeletedThreadOptions {
  readonly rec: ThreadRecord
  readonly stateDir: string
  readonly workspaces: readonly WorkspaceDef[]
  readonly homeDir?: string
  readonly discardUnmerged?: boolean
}

export async function cleanupDeletedThreadArtifacts(opts: CleanupDeletedThreadOptions): Promise<void> {
  const { rec, stateDir, workspaces, discardUnmerged = false } = opts
  const safeId = isSafeArtifactId(rec.id)
  if (safeId) {
    for (const bucket of ['task-tmp', 'claude-direct'] as const) {
      const rootReal = safeReal(join(stateDir, bucket))
      const targetReal = safeReal(join(stateDir, bucket, rec.id))
      if (isStrictChild(targetReal, rootReal)) {
        try { rmSync(targetReal, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
  }

  const repoReals = new Set(workspaces.map(w => safeReal(w.repository)))
  if (safeId && rec.spaceKind === 'general' && !rec.workspaceId && rec.workDir) {
    const spacesRootReal = safeReal(join(stateDir, 'spaces'))
    const workDirReal = safeReal(rec.workDir)
    const targetReal = safeReal(join(stateDir, 'spaces', rec.id))
    if (isStrictChild(workDirReal, spacesRootReal) && !repoReals.has(workDirReal)
      && isStrictChild(targetReal, spacesRootReal) && !repoReals.has(targetReal)) {
      try { rmSync(targetReal, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  if (rec.editMode === 'worktree' && rec.workDir) {
    const wtRootReal = safeReal(join(stateDir, 'worktrees'))
    const workDirReal = safeReal(rec.workDir)
    const ws = rec.workspaceId ? workspaces.find(w => w.id === rec.workspaceId) : undefined
    if (isStrictChild(workDirReal, wtRootReal) && ws && ws.kind !== 'space' && existsSync(ws.repository)) {
      if (!existsSync(rec.workDir)) {
        await pruneStaleWorktrees(ws.repository).catch(() => undefined)
      } else if (discardUnmerged) {
        await cleanupWorktreeTask(threadAsTask(rec), ws, true).catch(() => undefined)
      } else {
        const obs = await observeWorktrees(ws.repository).catch(() => [])
        const tree = findWorktreeObservation(obs, rec.workDir)
        const mergedIntoBase = rec.branch
          ? await isBranchMergedIntoBase(ws.repository, rec.branch, ws.baseBranch).catch(() => undefined)
          : undefined
        if (tree?.dirty === false && mergedIntoBase === true) {
          await cleanupWorktreeTask(threadAsTask(rec), ws, false).catch(() => undefined)
        }
      }
    }
  }

  const extId = rec.externalSessionId?.trim()
  if (extId && !rec.importedFrom && SAFE_EXTERNAL_SESSION_RE.test(extId) && !extId.includes('..')) {
    const home = opts.homeDir ?? homedir()
    const roots: Array<{ dir: string; matchMeta: boolean }> = [
      { dir: join(home, '.claude', 'projects'), matchMeta: false },
      { dir: join(home, '.codex', 'sessions'), matchMeta: true },
    ]
    for (const root of roots) {
      if (removeOwnedExternalSessionFile(root.dir, extId, root.matchMeta)) break
    }
  }
}
