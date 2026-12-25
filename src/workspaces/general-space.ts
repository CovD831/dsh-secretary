/** 受管非 Git 通用空间置备、StateDir 隐私封锁清单与祖先 Git 仓探测。 */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

export type SpaceKind = 'workspace' | 'general'
export const GENERAL_SPACE_ID = 'general'
export const SPACE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/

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
