/** 受管非 Git 通用空间置备、命名空间校验、StateDir 隐私封锁清单与祖先 Git 仓探测。 */
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

export type SpaceKind = 'workspace' | 'general'
export const GENERAL_SPACE_ID = 'general'
export const SPACE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
export const NAMED_SPACE_ID_RE = /^[a-z][a-z0-9-]{0,62}$/
export const RESERVED_SPACE_PREFIX_RE = /^(?:tk|th)-/

const http400 = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 })

export function assertValidNamedSpaceId(id: string): string {
  const clean = id.trim()
  if (!clean || !NAMED_SPACE_ID_RE.test(clean)) {
    throw http400(`空间 ID "${id}" 非法：仅允许小写字母开头，后接小写字母、数字或连字符（最长 63 字符）`)
  }
  if (clean === GENERAL_SPACE_ID || RESERVED_SPACE_PREFIX_RE.test(clean)) {
    throw http400(`空间 ID "${clean}" 为保留名称（general / tk-* / th-*）`)
  }
  return clean
}

function safeRealOrResolve(p: string): string {
  const abs = resolve(p)
  try { return realpathSync(abs) } catch { return abs }
}

export function isPathInsideSensitiveState(dirPath: string, stateDir: string): boolean {
  const candidates = [resolve(dirPath), safeRealOrResolve(dirPath)]
  const stateForms = [resolve(stateDir), safeRealOrResolve(stateDir)]
  const spacesRootForms = [resolve(stateDir, 'spaces'), safeRealOrResolve(join(stateDir, 'spaces'))]
  for (const c of candidates) {
    for (const s of stateForms) {
      if (c === s || s.startsWith(`${c}${sep}`)) return true
    }
    for (const sr of spacesRootForms) {
      if (c === sr) return true
    }
    for (const deny of buildSensitiveStateDenyReadDirs(stateDir)) {
      const denyForms = [resolve(deny), safeRealOrResolve(deny)]
      for (const d of denyForms) {
        if (c === d || c.startsWith(`${d}${sep}`)) return true
      }
    }
  }
  return false
}

export function ensureSpaceArtifactsDir(workDir: string): string {
  mkdirSync(join(workDir, 'artifacts'), { recursive: true })
  return workDir
}

export function provisionNamedSpace(
  stateDir: string,
  id: string,
): { readonly id: string; readonly workDir: string; readonly artifactsDir: string } {
  const cleanId = assertValidNamedSpaceId(id)
  const { workDir, artifactsDir } = provisionGeneralSpace(stateDir, cleanId)
  return { id: cleanId, workDir, artifactsDir }
}

export const SENSITIVE_STATE_ENTRIES = [
  'connectors',
  'models',
  'memory',
  'sessions',
  'derived',
  'state.sqlite',
  'state.sqlite-wal',
  'state.sqlite-shm',
  'mcp.json',
  'interconnect',
] as const

export function buildSensitiveStateDenyReadDirs(stateDir: string): string[] {
  return SENSITIVE_STATE_ENTRIES.map(entry => join(stateDir, entry))
}

export function isGeneralSpaceRequested(opts: {
  readonly workspaceId?: string
  readonly cwd?: string
  readonly workspacesCount: number
}): boolean {
  const id = opts.workspaceId?.trim()
  if (id === GENERAL_SPACE_ID) return true
  return !id && !opts.cwd?.trim() && opts.workspacesCount === 0
}

export function provisionGeneralSpace(
  stateDir: string,
  id: string,
): { readonly workDir: string; readonly artifactsDir: string; readonly spaceKind: 'general' } {
  const cleanId = id.trim()
  if (!SPACE_ID_RE.test(cleanId)) {
    throw Object.assign(new Error(`非法通用空间 ID: ${id}`), { statusCode: 400 })
  }
  const spacesRoot = resolve(stateDir, 'spaces')
  const workDir = resolve(spacesRoot, cleanId)
  if (!workDir.startsWith(`${spacesRoot}${sep}`)) {
    throw Object.assign(new Error(`通用空间路径越界: ${id}`), { statusCode: 400 })
  }
  const artifactsDir = join(workDir, 'artifacts')
  mkdirSync(artifactsDir, { recursive: true })
  return { workDir, artifactsDir, spaceKind: 'general' }
}

export function hasAncestorGitRepo(dir: string): boolean {
  let cur = resolve(dir)
  while (true) {
    if (existsSync(join(cur, '.git'))) return true
    const parent = dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
}
