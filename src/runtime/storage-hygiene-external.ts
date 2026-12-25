/** 外部 Harness 残留扫描与安全清理：~/.dsh/.env 红线、归属门禁、符号链接与 TOCTOU 防护。 */
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { ExternalHarnessHygieneTarget, HygieneCandidateItem } from './storage-hygiene-types.ts'

export const DAY_MS = 24 * 60 * 60 * 1000
export const TOCTOU_RECENT_MS = 10 * 60 * 1000
const ENV_SEG_RE = /^\.env(?:\..+|rc)?$/i
const UUID_TAIL_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const PROTECTED = [
  ['.gemini', 'oauth_creds.json'], ['.gemini', 'settings.json'],
  ['.claude.json'], ['.claude', 'settings.json'],
  ['.codex', 'auth.json'], ['.codex', 'config.toml'],
] as const
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const inside = (target: string, root: string): boolean => target === root || target.startsWith(`${root}${sep}`)
const safeReal = (p: string): string | undefined => { try { return realpathSync(p) } catch { return undefined } }

function rejectForbidden(candidate: string, homeDir?: string): void {
  const abs = resolve(candidate)
  const segs = abs.replace(/\\/g, '/').split('/').filter(Boolean)
  if (segs.includes('.dsh') || (homeDir && inside(abs, resolve(homeDir, '.dsh')))) {
    throw httpErr(403, `安全拦截：严禁访问 ~/.dsh 目录 (${candidate})`)
  }
  if (segs.some(s => ENV_SEG_RE.test(s))) {
    throw httpErr(403, `安全拦截：严禁访问敏感 .env 文件 (${candidate})`)
  }
}

export function assertNotDshOrEnvPath(targetPath: string, homeDir?: string): void {
  const abs = resolve(targetPath)
  rejectForbidden(abs, homeDir)
  const real = safeReal(abs)
  if (real && real !== abs) rejectForbidden(real, homeDir)
  const pReal = safeReal(dirname(abs))
  if (pReal) rejectForbidden(join(pReal, basename(abs)), homeDir)
}

function isProtectedConfig(targetPath: string, homeDir: string): boolean {
  const abs = resolve(targetPath)
  if (PROTECTED.some(parts => inside(abs, resolve(homeDir, ...parts)))) return true
  const segs = abs.replace(/\\/g, '/').split('/')
  return segs.includes('plugins') || segs.includes('skills')
}

export function measureDirNoFollow(rootPath: string, maxEntries = 20_000, maxDepth = 16): { bytes: number; maxMtimeMs: number; hasSymlink: boolean } {
  let bytes = 0, fileMax = 0, dirMax = 0, hasSymlink = false, seen = 0
  const stack: Array<{ path: string; depth: number }> = [{ path: rootPath, depth: 0 }]
  while (stack.length > 0 && seen < maxEntries) {
    const { path: cur, depth } = stack.pop()!
    let st; try { st = lstatSync(cur) } catch { continue }
    seen += 1
    if (st.mtimeMs > dirMax) dirMax = st.mtimeMs
    if (st.isSymbolicLink()) { hasSymlink = true; continue }
    if (st.isFile()) { bytes += st.size; if (st.mtimeMs > fileMax) fileMax = st.mtimeMs; continue }
    if (!st.isDirectory() || depth >= maxDepth) continue
    let entries; try { entries = readdirSync(cur) } catch { continue }
    for (const name of entries) {
      if (seen + stack.length >= maxEntries) break
      stack.push({ path: join(cur, name), depth: depth + 1 })
    }
  }
  return { bytes, maxMtimeMs: fileMax || dirMax, hasSymlink }
}

function peekSessionId(provider: 'claude' | 'codex', filePath: string): string | undefined {
  let fd: number
  try { fd = openSync(filePath, 'r') } catch { return undefined }
  try {
    const buf = Buffer.allocUnsafe(8192)
    const n = readSync(fd, buf, 0, 8192, 0)
    for (const line of buf.toString('utf8', 0, n).split(/\r?\n/)) {
      if (!line.trim().startsWith('{')) continue
      try {
        const j = JSON.parse(line) as Record<string, unknown>
        if (provider === 'claude' && typeof j.sessionId === 'string' && j.sessionId.trim()) return j.sessionId.trim()
        if (provider === 'codex' && j.type === 'session_meta' && j.payload && typeof j.payload === 'object') {
          const id = (j.payload as Record<string, unknown>).id
          if (typeof id === 'string' && id.trim()) return id.trim()
        }
      } catch { /* truncated line */ }
    }
  } finally { closeSync(fd) }
  return undefined
}

function walkJsonlNoFollow(rootDir: string, maxFiles = 2000): Array<{ path: string; size: number; mtimeMs: number }> {
  if (!existsSync(rootDir) || !safeReal(rootDir)) return []
  const out: Array<{ path: string; size: number; mtimeMs: number }> = []
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
  while (stack.length > 0 && out.length < maxFiles) {
    const { dir, depth } = stack.pop()!
    let names; try { names = readdirSync(dir) } catch { continue }
    for (const name of names) {
      if (out.length >= maxFiles) break
      const full = join(dir, name)
      let st; try { st = lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory() && depth < 16) stack.push({ dir: full, depth: depth + 1 })
      else if (st.isFile() && name.endsWith('.jsonl')) out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  return out
}

export interface ExternalScanOptions {
  readonly homeDir?: string
  readonly now?: Date
  readonly managedRetentionDays?: number
  readonly externalStaleDays?: number
  readonly ownedSettledSessionIds?: ReadonlySet<string>
  readonly activeSessionIds?: ReadonlySet<string>
  readonly importedSessionIds?: ReadonlySet<string>
}

export function scanExternalHarnessBloat(opts: ExternalScanOptions = {}): HygieneCandidateItem[] {
  const home = resolve(opts.homeDir ?? homedir())
  const nowMs = (opts.now ?? new Date()).getTime()
  const managedMs = Math.max(0, opts.managedRetentionDays ?? 7) * DAY_MS
  const staleMs = Math.max(0, opts.externalStaleDays ?? 14) * DAY_MS
  const owned = opts.ownedSettledSessionIds ?? new Set<string>()
  const active = opts.activeSessionIds ?? new Set<string>()
  const imported = opts.importedSessionIds ?? new Set<string>()
  const items: HygieneCandidateItem[] = []

  const roots: ReadonlyArray<{ harness: 'claude' | 'codex'; root: string }> = [
    { harness: 'claude', root: join(home, '.claude', 'projects') },
    { harness: 'codex', root: join(home, '.codex', 'sessions') },
  ]
  for (const { harness, root } of roots) {
    assertNotDshOrEnvPath(root, home)
    for (const f of walkJsonlNoFollow(root)) {
      if (isProtectedConfig(f.path, home)) continue
      const stem = basename(f.path, '.jsonl')
      const uuid = UUID_TAIL_RE.exec(stem)?.[1]
      const peeked = peekSessionId(harness, f.path)
      const all = [stem, ...(uuid ? [uuid] : []), ...(peeked ? [peeked] : [])]
      const sid = peeked ?? uuid ?? stem
      if (all.some(id => active.has(id) || imported.has(id))) continue
      const isManaged = all.some(id => owned.has(id))
      const ageMs = nowMs - f.mtimeMs
      if (isManaged && ageMs >= managedMs) {
        items.push({
          id: `ext:${harness}:managed:${sid}`, category: 'external-harness', provenance: 'managed',
          target: `${harness}-session`, harness, sessionId: sid, path: f.path, sizeBytes: f.size,
          updatedAt: new Date(f.mtimeMs).toISOString(), safeAuto: true, reclaimability: 'safe',
          reason: `已结束的自有 ${harness} 会话，超过保留期`,
        })
      } else if (!isManaged && ageMs >= staleMs) {
        items.push({
          id: `ext:${harness}:external:${sid}`, category: 'external-harness', provenance: 'external',
          target: `${harness}-session`, harness, sessionId: sid, path: f.path, sizeBytes: f.size,
          updatedAt: new Date(f.mtimeMs).toISOString(), safeAuto: false, reclaimability: 'confirm',
          reason: `外部原生 ${harness} 历史会话，需显式二次确认`,
        })
      }
    }
  }

  const brainRoot = join(home, '.gemini', 'antigravity', 'brain')
  assertNotDshOrEnvPath(brainRoot, home)
  if (existsSync(brainRoot)) {
    let convs: string[] = []
    try { convs = readdirSync(brainRoot) } catch { convs = [] }
    for (const convId of convs) {
      const convDir = join(brainRoot, convId)
      let cSt; try { cSt = lstatSync(convDir) } catch { continue }
      if (!cSt.isDirectory() || cSt.isSymbolicLink()) continue
      // Max mtime across files in <conv-id> protects active conversations from stale log cleanup.
      const convStats = measureDirNoFollow(convDir)
      if (nowMs - convStats.maxMtimeMs < staleMs) continue
      for (const rel of [join('.system_generated', 'logs'), 'browser_sandbox']) {
        const sub = join(convDir, rel)
        let sSt; try { sSt = lstatSync(sub) } catch { continue }
        if (!sSt.isDirectory() || sSt.isSymbolicLink()) continue
        const subStats = measureDirNoFollow(sub)
        if (subStats.bytes === 0) continue
        items.push({
          id: `ext:antigravity:${convId}:${rel.replace(/[\\/]/g, '_')}`, category: 'external-harness',
          provenance: 'external', target: `antigravity-${rel.includes('logs') ? 'logs' : 'browser-sandbox'}`,
          harness: 'antigravity', sessionId: convId, path: sub, sizeBytes: subStats.bytes,
          updatedAt: new Date(convStats.maxMtimeMs).toISOString(), safeAuto: false, reclaimability: 'confirm',
          reason: '陈旧 Antigravity 日志/浏览器沙箱目录，需显式二次确认',
        })
      }
    }
  }
  return items
}

export interface CleanExternalOptions {
  readonly items: readonly HygieneCandidateItem[]
  readonly homeDir?: string
  readonly dryRun: boolean
  readonly includeExternal?: boolean
  readonly confirmExternal?: boolean
  readonly now?: Date
}

export function cleanExternalHygieneItems(opts: CleanExternalOptions): {
  removedIds: string[]; skippedIds: string[]; reclaimedBytes: number; errors: string[]
} {
  if (!opts.dryRun && opts.includeExternal && !opts.confirmExternal) {
    throw httpErr(400, '删除外部 Harness 数据必须同时传入 includeExternal=true 和 confirmExternal=true')
  }
  const home = resolve(opts.homeDir ?? homedir())
  const nowMs = (opts.now ?? new Date()).getTime()
  const rootMap: Record<ExternalHarnessHygieneTarget, string> = {
    claude: join(home, '.claude', 'projects'),
    codex: join(home, '.codex', 'sessions'),
    antigravity: join(home, '.gemini', 'antigravity', 'brain'),
  }
  const removedIds: string[] = [], skippedIds: string[] = [], errors: string[] = []
  let reclaimedBytes = 0

  for (const item of opts.items) {
    if (item.category !== 'external-harness') continue
    if (item.provenance === 'external' && !opts.includeExternal) { skippedIds.push(item.id); continue }
    try {
      assertNotDshOrEnvPath(item.path, home)
      if (isProtectedConfig(item.path, home)) { skippedIds.push(item.id); continue }
      const allowedRoot = item.harness ? rootMap[item.harness] : undefined
      const rootReal = allowedRoot ? safeReal(allowedRoot) : undefined
      const parentReal = safeReal(dirname(resolve(item.path)))
      if (!allowedRoot || !rootReal || !parentReal || !inside(parentReal, rootReal)) {
        errors.push(`路径越界或父目录符号链接逃逸: ${item.id}`); skippedIds.push(item.id); continue
      }
      const st = lstatSync(item.path)
      if (st.isSymbolicLink()) { errors.push(`拒绝删除符号链接: ${item.id}`); skippedIds.push(item.id); continue }
      const isDir = st.isDirectory()
      const freshMs = item.harness === 'antigravity' && item.sessionId
        ? Math.max(measureDirNoFollow(join(allowedRoot, item.sessionId)).maxMtimeMs, isDir ? measureDirNoFollow(item.path).maxMtimeMs : st.mtimeMs)
        : (isDir ? measureDirNoFollow(item.path).maxMtimeMs : st.mtimeMs)
      if (nowMs - freshMs < TOCTOU_RECENT_MS) { skippedIds.push(item.id); continue }
      if (!opts.dryRun) { if (isDir) rmSync(item.path, { recursive: true, force: false }); else unlinkSync(item.path) }
      removedIds.push(item.id); reclaimedBytes += item.sizeBytes
    } catch (error) {
      errors.push(`${item.id}: ${(error as Error).message}`); skippedIds.push(item.id)
    }
  }
  return { removedIds, skippedIds, reclaimedBytes, errors }
}
