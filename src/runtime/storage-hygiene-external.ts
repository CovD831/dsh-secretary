/** 外部 Harness 残留扫描与安全清理：~/.dsh/.env 红线、归属门禁、符号链接与 TOCTOU 防护。 */
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { ExternalHarnessHygieneTarget, HygieneCandidateItem } from './storage-hygiene-types.ts'

export const DAY_MS = 24 * 60 * 60 * 1000
export const TOCTOU_RECENT_MS = 10 * 60 * 1000
const ENV_SEG_RE = /^\.env(?:\..+|rc)?$/i
const UUID_TAIL_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const PROTECTED = [['.gemini', 'oauth_creds.json'], ['.gemini', 'settings.json'], ['.claude.json'], ['.claude', 'settings.json'], ['.codex', 'auth.json'], ['.codex', 'config.toml']] as const
const ANTIGRAVITY_RELS = [join('.system_generated', 'logs'), 'browser_sandbox'] as const
const SCAN_CONCURRENCY = 8
const YIELD_EVERY = 32
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const inside = (target: string, root: string): boolean => target === root || target.startsWith(`${root}${sep}`)
const safeReal = (p: string): string | undefined => { try { return realpathSync(p) } catch { return undefined } }
const safeRealAsync = async (p: string): Promise<string | undefined> => { try { return await realpath(p) } catch { return undefined } }
export const yieldEventLoop = (): Promise<void> => new Promise<void>(r => setImmediate(r))
const extRoots = (home: string) => [{ harness: 'claude' as const, root: join(home, '.claude', 'projects') }, { harness: 'codex' as const, root: join(home, '.codex', 'sessions') }]

function rejectForbidden(candidate: string, homeDir?: string): void {
  const abs = resolve(candidate), segs = abs.replace(/\\/g, '/').split('/').filter(Boolean)
  if (segs.includes('.dsh') || (homeDir && inside(abs, resolve(homeDir, '.dsh')))) throw httpErr(403, `安全拦截：严禁访问 ~/.dsh 目录 (${candidate})`)
  if (segs.some(s => ENV_SEG_RE.test(s))) throw httpErr(403, `安全拦截：严禁访问敏感 .env 文件 (${candidate})`)
}
export function assertNotDshOrEnvPath(targetPath: string, homeDir?: string): void {
  const abs = resolve(targetPath)
  rejectForbidden(abs, homeDir)
  const real = safeReal(abs); if (real && real !== abs) rejectForbidden(real, homeDir)
  const pReal = safeReal(dirname(abs)); if (pReal) rejectForbidden(join(pReal, basename(abs)), homeDir)
}
export function isProtectedConfig(targetPath: string, homeDir: string): boolean {
  const abs = resolve(targetPath)
  if (PROTECTED.some(parts => inside(abs, resolve(homeDir, ...parts)))) return true
  const segs = abs.replace(/\\/g, '/').split('/')
  return segs.includes('plugins') || segs.includes('skills')
}

export function measureDirNoFollow(rootPath: string, maxEntries = 20_000, maxDepth = 16): { bytes: number; maxMtimeMs: number; hasSymlink: boolean } {
  let bytes = 0, fileMax = 0, dirMax = 0, hasSymlink = false, seen = 0
  const stack = [{ path: rootPath, depth: 0 }]
  while (stack.length > 0 && seen < maxEntries) {
    const { path: cur, depth } = stack.pop()!
    let st; try { st = lstatSync(cur) } catch { continue }
    seen += 1; if (st.mtimeMs > dirMax) dirMax = st.mtimeMs
    if (st.isSymbolicLink()) { hasSymlink = true; continue }
    if (st.isFile()) { bytes += st.size; if (st.mtimeMs > fileMax) fileMax = st.mtimeMs; continue }
    if (!st.isDirectory() || depth >= maxDepth) continue
    let entries; try { entries = readdirSync(cur) } catch { continue }
    for (const name of entries) { if (seen + stack.length >= maxEntries) break; stack.push({ path: join(cur, name), depth: depth + 1 }) }
  }
  return { bytes, maxMtimeMs: fileMax || dirMax, hasSymlink }
}
export async function measureDirNoFollowAsync(rootPath: string, maxEntries = 20_000, maxDepth = 16): Promise<{ bytes: number; maxMtimeMs: number; hasSymlink: boolean }> {
  let bytes = 0, fileMax = 0, dirMax = 0, hasSymlink = false, seen = 0
  const stack = [{ path: rootPath, depth: 0 }]
  while (stack.length > 0 && seen < maxEntries) {
    const { path: cur, depth } = stack.pop()!
    let st; try { st = await lstat(cur) } catch { continue }
    if (++seen % YIELD_EVERY === 0) await yieldEventLoop()
    if (st.mtimeMs > dirMax) dirMax = st.mtimeMs
    if (st.isSymbolicLink()) { hasSymlink = true; continue }
    if (st.isFile()) { bytes += st.size; if (st.mtimeMs > fileMax) fileMax = st.mtimeMs; continue }
    if (!st.isDirectory() || depth >= maxDepth) continue
    let entries; try { entries = await readdir(cur) } catch { continue }
    for (const name of entries) { if (seen + stack.length >= maxEntries) break; stack.push({ path: join(cur, name), depth: depth + 1 }) }
  }
  return { bytes, maxMtimeMs: fileMax || dirMax, hasSymlink }
}

function parseSessionId(provider: 'claude' | 'codex', text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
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
  return undefined
}
function peekSessionId(provider: 'claude' | 'codex', filePath: string): string | undefined {
  let fd: number; try { fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW) } catch { return undefined }
  try {
    if (!fstatSync(fd).isFile()) return undefined
    const buf = Buffer.allocUnsafe(8192)
    return parseSessionId(provider, buf.toString('utf8', 0, readSync(fd, buf, 0, 8192, 0)))
  } catch { return undefined } finally { closeSync(fd) }
}
export async function peekSessionIdAsync(provider: 'claude' | 'codex', filePath: string): Promise<string | undefined> {
  let fh; try { fh = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW) } catch { return undefined }
  try {
    if (!(await fh.stat()).isFile()) return undefined
    const buf = Buffer.allocUnsafe(8192), { bytesRead } = await fh.read(buf, 0, 8192, 0)
    return parseSessionId(provider, buf.toString('utf8', 0, bytesRead))
  } catch { return undefined } finally { await fh.close() }
}

function walkJsonlNoFollow(rootDir: string, maxFiles = 2000): Array<{ path: string; size: number; mtimeMs: number }> {
  if (!existsSync(rootDir) || !safeReal(rootDir)) return []
  const out: Array<{ path: string; size: number; mtimeMs: number }> = [], stack = [{ dir: rootDir, depth: 0 }]
  while (stack.length > 0 && out.length < maxFiles) {
    const { dir, depth } = stack.pop()!
    let names; try { names = readdirSync(dir) } catch { continue }
    for (const name of names) {
      if (out.length >= maxFiles) break
      const full = join(dir, name); let st; try { st = lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory() && depth < 16) stack.push({ dir: full, depth: depth + 1 })
      else if (st.isFile() && name.endsWith('.jsonl')) out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  return out
}
export async function walkJsonlNoFollowAsync(rootDir: string, maxFiles = 2000): Promise<Array<{ path: string; size: number; mtimeMs: number }>> {
  if (!(await safeRealAsync(rootDir))) return []
  const out: Array<{ path: string; size: number; mtimeMs: number }> = [], stack = [{ dir: rootDir, depth: 0 }]
  let seen = 0
  while (stack.length > 0 && out.length < maxFiles) {
    const { dir, depth } = stack.pop()!
    let names; try { names = await readdir(dir) } catch { continue }
    for (const name of names) {
      if (out.length >= maxFiles) break
      if (++seen % YIELD_EVERY === 0) await yieldEventLoop()
      const full = join(dir, name); let st; try { st = await lstat(full) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory() && depth < 16) stack.push({ dir: full, depth: depth + 1 })
      else if (st.isFile() && name.endsWith('.jsonl')) out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  return out
}

export function assertRegularFileNoFollow(filePath: string, nowMs: number, minAgeMs = TOCTOU_RECENT_MS): { ok: true } | { ok: false; code: 'symlink' | 'not_file' | 'recent' | 'error'; message: string } {
  let fd: number
  try { fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW) } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ELOOP' ? { ok: false, code: 'symlink', message: '拒绝删除符号链接' } : { ok: false, code: 'error', message: (err as Error).message }
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return { ok: false, code: 'not_file', message: '目标不是普通文件' }
    if (nowMs - st.mtimeMs < minAgeMs) return { ok: false, code: 'recent', message: '文件近期有变更' }
    return { ok: true }
  } catch (err) { return { ok: false, code: 'error', message: (err as Error).message } } finally { closeSync(fd) }
}

type RawSession = { baseId: string; pathHash: string; item: HygieneCandidateItem }
interface ScanCtx { home: string; nowMs: number; managedMs: number; staleMs: number; owned: ReadonlySet<string>; active: ReadonlySet<string>; imported: ReadonlySet<string> }
const parseScanCtx = (opts: ExternalScanOptions): ScanCtx => ({
  home: resolve(opts.homeDir ?? homedir()), nowMs: (opts.now ?? new Date()).getTime(),
  managedMs: Math.max(0, opts.managedRetentionDays ?? 7) * DAY_MS, staleMs: Math.max(0, opts.externalStaleDays ?? 14) * DAY_MS,
  owned: opts.ownedSettledSessionIds ?? new Set<string>(), active: opts.activeSessionIds ?? new Set<string>(), imported: opts.importedSessionIds ?? new Set<string>(),
})
function toRawSession(harness: 'claude' | 'codex', f: { path: string; size: number; mtimeMs: number }, peeked: string | undefined, c: ScanCtx): RawSession | undefined {
  const stem = basename(f.path, '.jsonl'), uuid = UUID_TAIL_RE.exec(stem)?.[1]
  const all = [stem, ...(uuid ? [uuid] : []), ...(peeked ? [peeked] : [])], sid = peeked ?? uuid ?? stem
  if (all.some(id => c.active.has(id) || c.imported.has(id))) return undefined
  const isManaged = all.some(id => c.owned.has(id)), ageMs = c.nowMs - f.mtimeMs
  const pathHash = createHash('sha1').update(f.path).digest('hex').slice(0, 8)
  if (isManaged && ageMs >= c.managedMs) {
    const baseId = `ext:${harness}:managed:${sid}`
    return { baseId, pathHash, item: { id: baseId, category: 'external-harness', provenance: 'managed', target: `${harness}-session`, harness, sessionId: sid, path: f.path, sizeBytes: f.size, updatedAt: new Date(f.mtimeMs).toISOString(), safeAuto: true, reclaimability: 'safe', reason: `已结束的自有 ${harness} 会话，超过保留期` } }
  }
  if (!isManaged && ageMs >= c.staleMs) {
    const baseId = `ext:${harness}:external:${sid}`
    return { baseId, pathHash, item: { id: baseId, category: 'external-harness', provenance: 'external', target: `${harness}-session`, harness, sessionId: sid, path: f.path, sizeBytes: f.size, updatedAt: new Date(f.mtimeMs).toISOString(), safeAuto: false, reclaimability: 'confirm', reason: `外部原生 ${harness} 历史会话，需显式二次确认` } }
  }
  return undefined
}
function finalizeSessions(items: HygieneCandidateItem[], rawSessions: RawSession[]): void {
  const counts = new Map<string, number>()
  for (const r of rawSessions) counts.set(r.baseId, (counts.get(r.baseId) ?? 0) + 1)
  for (const r of rawSessions) items.push((counts.get(r.baseId) ?? 0) > 1 ? { ...r.item, id: `${r.baseId}:${r.pathHash}` } : r.item)
}
const makeAgItem = (convId: string, rel: string, sub: string, bytes: number, maxMtimeMs: number): HygieneCandidateItem => ({
  id: `ext:antigravity:${convId}:${rel.replace(/[\\/]/g, '_')}`, category: 'external-harness', provenance: 'external',
  target: `antigravity-${rel.includes('logs') ? 'logs' : 'browser-sandbox'}`, harness: 'antigravity', sessionId: convId,
  path: sub, sizeBytes: bytes, updatedAt: new Date(maxMtimeMs).toISOString(), safeAuto: false, reclaimability: 'confirm',
  reason: '陈旧 Antigravity 日志/浏览器沙箱目录，需显式二次确认',
})

export interface ExternalScanOptions {
  readonly homeDir?: string; readonly now?: Date; readonly managedRetentionDays?: number; readonly externalStaleDays?: number
  readonly ownedSettledSessionIds?: ReadonlySet<string>; readonly activeSessionIds?: ReadonlySet<string>; readonly importedSessionIds?: ReadonlySet<string>
}
export function scanExternalHarnessBloat(opts: ExternalScanOptions = {}): HygieneCandidateItem[] {
  const c = parseScanCtx(opts), items: HygieneCandidateItem[] = [], rawSessions: RawSession[] = []
  for (const { harness, root } of extRoots(c.home)) {
    assertNotDshOrEnvPath(root, c.home)
    for (const f of walkJsonlNoFollow(root)) {
      if (isProtectedConfig(f.path, c.home)) continue
      const r = toRawSession(harness, f, peekSessionId(harness, f.path), c); if (r) rawSessions.push(r)
    }
  }
  finalizeSessions(items, rawSessions)
  const brainRoot = join(c.home, '.gemini', 'antigravity', 'brain'); assertNotDshOrEnvPath(brainRoot, c.home)
  if (existsSync(brainRoot)) {
    let convs: string[] = []; try { convs = readdirSync(brainRoot) } catch { convs = [] }
    for (const convId of convs) {
      const convDir = join(brainRoot, convId); let cSt; try { cSt = lstatSync(convDir) } catch { continue }
      if (!cSt.isDirectory() || cSt.isSymbolicLink()) continue
      // Max mtime across files in <conv-id> protects active conversations from stale log cleanup.
      const convStats = measureDirNoFollow(convDir); if (c.nowMs - convStats.maxMtimeMs < c.staleMs) continue
      for (const rel of ANTIGRAVITY_RELS) {
        const sub = join(convDir, rel); let sSt; try { sSt = lstatSync(sub) } catch { continue }
        if (!sSt.isDirectory() || sSt.isSymbolicLink()) continue
        const subStats = measureDirNoFollow(sub); if (subStats.bytes > 0) items.push(makeAgItem(convId, rel, sub, subStats.bytes, convStats.maxMtimeMs))
      }
    }
  }
  return items
}
export async function scanExternalHarnessBloatAsync(opts: ExternalScanOptions = {}): Promise<HygieneCandidateItem[]> {
  const c = parseScanCtx(opts), items: HygieneCandidateItem[] = [], rawSessions: RawSession[] = []
  for (const { harness, root } of extRoots(c.home)) {
    assertNotDshOrEnvPath(root, c.home)
    const files = (await walkJsonlNoFollowAsync(root)).filter(f => !isProtectedConfig(f.path, c.home))
    const results: Array<RawSession | undefined> = new Array(files.length); let nextIdx = 0
    const worker = async () => {
      while (nextIdx < files.length) {
        const idx = nextIdx++, f = files[idx]!
        results[idx] = toRawSession(harness, f, await peekSessionIdAsync(harness, f.path), c)
        if ((idx + 1) % YIELD_EVERY === 0) await yieldEventLoop()
      }
    }
    await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, files.length) }, worker))
    for (const r of results) if (r) rawSessions.push(r)
  }
  finalizeSessions(items, rawSessions)
  const brainRoot = join(c.home, '.gemini', 'antigravity', 'brain'); assertNotDshOrEnvPath(brainRoot, c.home)
  let convs: string[] = []; try { convs = await readdir(brainRoot) } catch { convs = [] }
  let seen = 0
  for (const convId of convs) {
    if (++seen % YIELD_EVERY === 0) await yieldEventLoop()
    const convDir = join(brainRoot, convId); let cSt; try { cSt = await lstat(convDir) } catch { continue }
    if (!cSt.isDirectory() || cSt.isSymbolicLink()) continue
    const convStats = await measureDirNoFollowAsync(convDir); if (c.nowMs - convStats.maxMtimeMs < c.staleMs) continue
    for (const rel of ANTIGRAVITY_RELS) {
      const sub = join(convDir, rel); let sSt; try { sSt = await lstat(sub) } catch { continue }
      if (!sSt.isDirectory() || sSt.isSymbolicLink()) continue
      const subStats = await measureDirNoFollowAsync(sub); if (subStats.bytes > 0) items.push(makeAgItem(convId, rel, sub, subStats.bytes, convStats.maxMtimeMs))
    }
  }
  return items
}

export interface CleanExternalOptions {
  readonly items: readonly HygieneCandidateItem[]; readonly homeDir?: string; readonly dryRun: boolean
  readonly includeExternal?: boolean; readonly confirmExternal?: boolean; readonly now?: Date
}
export function cleanExternalHygieneItems(opts: CleanExternalOptions): { removedIds: string[]; skippedIds: string[]; reclaimedBytes: number; errors: string[] } {
  if (!opts.dryRun && opts.includeExternal && !opts.confirmExternal) {
    throw httpErr(400, '删除外部 Harness 数据必须同时传入 includeExternal=true 和 confirmExternal=true')
  }
  const home = resolve(opts.homeDir ?? homedir()), nowMs = (opts.now ?? new Date()).getTime()
  const rootMap: Record<ExternalHarnessHygieneTarget, string> = {
    claude: join(home, '.claude', 'projects'), codex: join(home, '.codex', 'sessions'), antigravity: join(home, '.gemini', 'antigravity', 'brain'),
  }
  const removedIds: string[] = [], skippedIds: string[] = [], errors: string[] = []; let reclaimedBytes = 0
  for (const item of opts.items) {
    if (item.category !== 'external-harness') continue
    if (item.provenance === 'external' && !opts.includeExternal) { skippedIds.push(item.id); continue }
    try {
      assertNotDshOrEnvPath(item.path, home)
      if (isProtectedConfig(item.path, home)) { skippedIds.push(item.id); continue }
      const allowedRoot = item.harness ? rootMap[item.harness] : undefined
      const rootReal = allowedRoot ? safeReal(allowedRoot) : undefined, parentReal = safeReal(dirname(resolve(item.path)))
      if (!allowedRoot || !rootReal || !parentReal || !inside(parentReal, rootReal)) {
        errors.push(`路径越界或父目录符号链接逃逸: ${item.id}`); skippedIds.push(item.id); continue
      }
      const st = lstatSync(item.path)
      if (st.isSymbolicLink()) { errors.push(`拒绝删除符号链接: ${item.id}`); skippedIds.push(item.id); continue }
      if (st.isDirectory()) {
        const freshMs = item.harness === 'antigravity' && item.sessionId
          ? Math.max(measureDirNoFollow(join(allowedRoot, item.sessionId)).maxMtimeMs, measureDirNoFollow(item.path).maxMtimeMs)
          : measureDirNoFollow(item.path).maxMtimeMs
        if (nowMs - freshMs < TOCTOU_RECENT_MS) { skippedIds.push(item.id); continue }
        if (!opts.dryRun) rmSync(item.path, { recursive: true, force: false })
      } else {
        const chk = assertRegularFileNoFollow(item.path, nowMs, TOCTOU_RECENT_MS)
        if (!chk.ok) { if (chk.code !== 'recent') errors.push(`${item.id}: ${chk.message}`); skippedIds.push(item.id); continue }
        if (item.harness === 'antigravity' && item.sessionId && nowMs - measureDirNoFollow(join(allowedRoot, item.sessionId)).maxMtimeMs < TOCTOU_RECENT_MS) { skippedIds.push(item.id); continue }
        if (!opts.dryRun) unlinkSync(item.path)
      }
      removedIds.push(item.id); reclaimedBytes += item.sizeBytes
    } catch (error) { errors.push(`${item.id}: ${(error as Error).message}`); skippedIds.push(item.id) }
  }
  return { removedIds, skippedIds, reclaimedBytes, errors }
}
