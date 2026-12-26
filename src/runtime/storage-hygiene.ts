/** 状态目录卫生扫描与受控清理：保护 M0/M1-M6 真源、活跃会话、附件与命名空间。 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, rmSync, unlinkSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { GitRepoLock } from '../spine/git-sink.ts'
import type { StateStore } from '../storage/state-store.ts'
import { assertNotDshOrEnvPath, assertRegularFileNoFollow, cleanExternalHygieneItems, DAY_MS, isProtectedConfig, measureDirNoFollowAsync, scanExternalHarnessBloatAsync, TOCTOU_RECENT_MS, yieldEventLoop } from './storage-hygiene-external.ts'
import type { HygieneCandidateItem, StorageCategory, StorageCategorySummary, StorageCleanInput, StorageCleanResult, StorageScanOptions, StorageScanReport } from './storage-hygiene-types.ts'

const execFileAsync = promisify(execFile)
const LOOSE_DIR_RE = /^[0-9a-f]{2}$/
const ANON_SPACE_RE = /^(?:th|tk)-/
const ATT_ID_RE = /\batt-[a-z0-9-]+\b/gi
const ACTIVE_TASK_STATUSES = new Set(['queued', 'running', 'waiting_approval', 'waiting_quota'])
const ALL_CATEGORIES: readonly StorageCategory[] = ['memory-git', 'sqlite', 'sessions', 'orphan-state', 'worktrees', 'external-harness']
const ISOLATED_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL'] as const
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ISOLATED_ENV_KEYS) delete env[key]
  env.GIT_TERMINAL_PROMPT = '0'; env.GIT_ASKPASS = ''; env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
  return env
}

async function countLooseObjectsAsync(repoDir: string): Promise<number> {
  const objectsDir = join(repoDir, '.git', 'objects')
  let count = 0, seen = 0, dirs: string[] = []
  try { dirs = await readdir(objectsDir) } catch { return 0 }
  for (const d of dirs) {
    if (++seen % 32 === 0) await yieldEventLoop()
    if (LOOSE_DIR_RE.test(d)) { try { count += (await readdir(join(objectsDir, d))).length } catch { /* ignore */ } }
  }
  return count
}

function measureSqlite(stateDir: string): { main: number; wal: number; shm: number; total: number } {
  const sz = (n: string) => { try { const st = lstatSync(join(stateDir, n)); return st.isFile() ? st.size : 0 } catch { return 0 } }
  const main = sz('state.sqlite'), wal = sz('state.sqlite-wal'), shm = sz('state.sqlite-shm')
  return { main, wal, shm, total: main + wal + shm }
}

interface Refs {
  existingThreads: Set<string>; activeThreads: Set<string>; existingTasks: Set<string>; activeTasks: Set<string>
  sessionFiles: Set<string>; attachments: Set<string>; activeSessions: Set<string>; importedSessions: Set<string>
}

function collectRefs(opts: StorageScanOptions): Refs {
  const existingThreads = new Set(opts.existingThreadIds ?? []), activeThreads = new Set(opts.activeThreadIds ?? [])
  const existingTasks = new Set(opts.existingTaskIds ?? []), activeTasks = new Set(opts.activeTaskIds ?? [])
  const attachments = new Set(opts.referencedAttachmentIds ?? []), activeSessions = new Set(opts.activeSessionIds ?? [])
  const importedSessions = new Set(opts.importedSessionIds ?? []), sessionFiles = new Set<string>()
  if (opts.activeSecretarySessionFile) sessionFiles.add(resolve(opts.activeSecretarySessionFile))
  const addAttRefs = (raw: string) => {
    if (!raw.includes('att-')) return
    for (const m of raw.matchAll(ATT_ID_RE)) attachments.add(m[0])
  }
  if (opts.store) {
    const db = opts.store.db
    const has = (name: string) => Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name))
    if (has('threads')) {
      for (const r of db.prepare('SELECT id,status,archived_at,data_json FROM threads').all() as Array<{ id: string; status: string; archived_at: string | null; data_json: string }>) {
        existingThreads.add(r.id)
        const live = !r.archived_at || r.status === 'running' || r.status === 'waiting_approval' || r.status === 'resting'
        if (live) activeThreads.add(r.id)
        addAttRefs(r.data_json)
        try {
          const rec = JSON.parse(r.data_json) as { sessionFile?: string; sessionId?: string; externalSessionId?: string; importedFrom?: { sessionId?: string } }
          if (live && rec.sessionFile) sessionFiles.add(resolve(rec.sessionFile))
          if (live && rec.sessionId) activeSessions.add(rec.sessionId)
          if (live && rec.externalSessionId) activeSessions.add(rec.externalSessionId)
          if (rec.importedFrom?.sessionId) importedSessions.add(rec.importedFrom.sessionId)
        } catch { /* ignore */ }
      }
    }
    if (has('thread_items')) {
      for (const r of db.prepare(`SELECT data_json FROM thread_items WHERE data_json LIKE '%att-%'`).all() as Array<{ data_json: string }>) addAttRefs(r.data_json)
    }
    if (has('tasks')) {
      for (const r of db.prepare('SELECT id,status FROM tasks').all() as Array<{ id: string; status: string }>) {
        existingTasks.add(r.id)
        if (ACTIVE_TASK_STATUSES.has(r.status)) activeTasks.add(r.id)
      }
    }
  }
  return { existingThreads, activeThreads, existingTasks, activeTasks, sessionFiles, attachments, activeSessions, importedSessions }
}

async function scanManagedDirAsync(
  dir: string, nowMs: number, minAgeMs: number, category: StorageCategory, target: string, idPrefix: string, reason: string,
  filterName: (name: string) => boolean, isProtected: (name: string, full: string) => boolean,
): Promise<{ total: number; items: HygieneCandidateItem[] }> {
  let names: string[] = [], total = 0, seen = 0
  const items: HygieneCandidateItem[] = []
  try { names = await readdir(dir) } catch { return { total: 0, items: [] } }
  for (const name of names) {
    if (++seen % 32 === 0) await yieldEventLoop()
    if (!filterName(name)) continue
    const full = join(dir, name)
    let st; try { st = await lstat(full) } catch { continue }
    if (st.isSymbolicLink()) continue
    const stats = st.isDirectory() ? await measureDirNoFollowAsync(full) : { bytes: st.size, maxMtimeMs: st.mtimeMs }
    total += stats.bytes
    if (isProtected(name, full) || nowMs - stats.maxMtimeMs < minAgeMs) continue
    items.push({
      id: `${idPrefix}${name}`, category, provenance: 'managed', target, path: full, sizeBytes: stats.bytes,
      updatedAt: new Date(stats.maxMtimeMs).toISOString(), safeAuto: true, reclaimability: 'safe', reason,
    })
  }
  return { total, items }
}

export async function scanStorageHygiene(opts: StorageScanOptions): Promise<StorageScanReport> {
  const stateDir = resolve(opts.stateDir)
  const homeDir = opts.homeDir ? resolve(opts.homeDir) : homedir()
  assertNotDshOrEnvPath(stateDir, homeDir)
  const now = opts.now ?? new Date()
  const nowMs = now.getTime()
  const refs = collectRefs(opts)
  const namedIds = opts.namedWorkspaceIds ?? new Set<string>()
  const namedRepos = new Set([...(opts.namedWorkspaceRepos ?? [])].map(p => resolve(p)))

  const memDir = join(stateDir, 'memory')
  const memBytes = (await measureDirNoFollowAsync(memDir)).bytes
  const looseObjects = await countLooseObjectsAsync(memDir)
  const sql = measureSqlite(stateDir)
  const sessions = await scanManagedDirAsync(
    join(stateDir, 'sessions'), nowMs, Math.max(0, opts.retentionDays ?? 14) * DAY_MS,
    'sessions', 'session-trace', 'session:', '已结束或归档会话轨迹，超过保留期',
    n => n.endsWith('.jsonl'),
    (n, f) => refs.sessionFiles.has(resolve(f)) || refs.activeTasks.has(basename(n, '.jsonl')) || refs.activeThreads.has(basename(n, '.jsonl')),
  )
  const taskTmp = await scanManagedDirAsync(join(stateDir, 'task-tmp'), nowMs, TOCTOU_RECENT_MS, 'orphan-state', 'task-tmp', 'orphan:task-tmp:', '孤立 task-tmp 残留', () => true, n => refs.activeTasks.has(n) || refs.activeThreads.has(n))
  const claudeDir = await scanManagedDirAsync(join(stateDir, 'claude-direct'), nowMs, TOCTOU_RECENT_MS, 'orphan-state', 'claude-direct', 'orphan:claude-direct:', '孤立 claude-direct 残留', () => true, n => refs.activeThreads.has(n) || refs.activeTasks.has(n))
  const spaces = await scanManagedDirAsync(join(stateDir, 'spaces'), nowMs, TOCTOU_RECENT_MS, 'orphan-state', 'anon-space', 'orphan:spaces:', '孤立匿名空间残留', () => true, (n, f) => {
    if (!ANON_SPACE_RE.test(n) || namedIds.has(n) || namedRepos.has(resolve(f))) return true
    return n.startsWith('th-') ? refs.existingThreads.has(n) || refs.activeThreads.has(n) : refs.existingTasks.has(n) || refs.activeTasks.has(n)
  })
  const atts = await scanManagedDirAsync(join(stateDir, 'attachments'), nowMs, DAY_MS, 'orphan-state', 'attachment', 'orphan:attachments:', '孤立未引用附件', () => true, n => refs.attachments.has(basename(n, extname(n))))
  const orphanTotal = taskTmp.total + claudeDir.total + spaces.total + atts.total
  const worktrees = opts.inspectWorktrees ? [...await opts.inspectWorktrees()] : []
  const externalItems = await scanExternalHarnessBloatAsync({
    homeDir, now, managedRetentionDays: opts.managedExternalRetentionDays ?? 7,
    externalStaleDays: opts.externalStaleDays ?? 14, ownedSettledSessionIds: opts.ownedSettledSessionIds,
    activeSessionIds: refs.activeSessions, importedSessionIds: refs.importedSessions,
  })

  const items: HygieneCandidateItem[] = []
  if (sql.wal > 0) {
    items.push({
      id: 'sqlite:wal', category: 'sqlite', provenance: 'managed', target: 'sqlite-wal',
      path: join(stateDir, 'state.sqlite-wal'), sizeBytes: sql.wal, updatedAt: now.toISOString(),
      safeAuto: true, reclaimability: 'safe', reason: 'SQLite WAL 可通过 checkpoint(TRUNCATE) 收缩',
    })
  }
  items.push(...sessions.items, ...taskTmp.items, ...claudeDir.items, ...spaces.items, ...atts.items, ...worktrees, ...externalItems)

  const totals = new Map<StorageCategory, number>([
    ['memory-git', memBytes], ['sqlite', sql.total], ['sessions', sessions.total], ['orphan-state', orphanTotal],
    ['worktrees', worktrees.reduce((s, i) => s + i.sizeBytes, 0)],
    ['external-harness', externalItems.reduce((s, i) => s + i.sizeBytes, 0)],
  ])
  const categories: StorageCategorySummary[] = ALL_CATEGORIES.map(category => {
    const catItems = items.filter(i => i.category === category)
    return {
      category, totalBytes: totals.get(category) ?? 0,
      reclaimableBytes: catItems.filter(i => i.provenance === 'managed' && i.safeAuto).reduce((s, i) => s + i.sizeBytes, 0),
      externalBytes: catItems.filter(i => i.provenance === 'external').reduce((s, i) => s + i.sizeBytes, 0),
      itemCount: catItems.length, ...(category === 'memory-git' ? { looseObjects } : {}),
    }
  })
  return {
    generatedAt: now.toISOString(), stateDir,
    totalBytes: categories.reduce((s, c) => s + c.totalBytes, 0),
    reclaimableBytes: categories.reduce((s, c) => s + c.reclaimableBytes, 0),
    externalBytes: categories.reduce((s, c) => s + c.externalBytes, 0),
    memoryLooseObjects: looseObjects, sqliteBytes: sql.main, sqliteWalBytes: sql.wal, categories, items,
  }
}

async function packMemoryGit(memDir: string, homeDir: string, lock: GitRepoLock, looseBefore: number) {
  assertNotDshOrEnvPath(memDir, homeDir)
  if (!existsSync(join(memDir, '.git'))) return { packed: false, looseAfter: looseBefore, reclaimed: 0 }
  return lock.run(async () => {
    const before = (await measureDirNoFollowAsync(memDir)).bytes
    const env = isolatedGitEnv()
    const runGit = (args: string[]) => execFileAsync('git', args, { cwd: memDir, env, maxBuffer: 8 * 1024 * 1024 })
    if (looseBefore > 32) { await runGit(['repack', '-ad']); await runGit(['prune-packed']) }
    else await runGit(['gc', '--auto'])
    const after = (await measureDirNoFollowAsync(memDir)).bytes
    return { packed: true, looseAfter: await countLooseObjectsAsync(memDir), reclaimed: Math.max(0, before - after) }
  })
}

function compactSqlite(stateDir: string, store: StateStore, vacuum: boolean) {
  const before = measureSqlite(stateDir).total
  try {
    const ck = store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number } | undefined
    const busy = Number(ck?.busy ?? 0) !== 0
    let vacuumed = false
    // Run VACUUM before final checkpoint so the WAL file ends truncated at 0 bytes.
    if (vacuum && !busy) { store.db.exec('VACUUM'); vacuumed = true; store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() }
    return { checkpointed: true, vacuumed, reclaimed: Math.max(0, before - measureSqlite(stateDir).total) }
  } catch (error) {
    return { checkpointed: false, vacuumed: false, reclaimed: 0, error: (error as Error).message }
  }
}

export async function cleanStorageHygiene(input: StorageCleanInput): Promise<StorageCleanResult> {
  const dryRun = input.dryRun !== false
  if (!dryRun && input.includeExternal && !input.confirmExternal) {
    throw httpErr(400, '删除外部 Harness 数据必须同时传入 includeExternal=true 和 confirmExternal=true')
  }
  const stateDir = resolve(input.stateDir), homeDir = input.homeDir ? resolve(input.homeDir) : homedir()
  assertNotDshOrEnvPath(stateDir, homeDir)
  const now = input.now ?? new Date(), nowMs = now.getTime()
  const reportBefore = await scanStorageHygiene({ ...input, stateDir, homeDir, now })
  const cats = new Set<StorageCategory>(input.categories?.length ? input.categories : ALL_CATEGORIES)
  const idFilter = input.ids?.length ? new Set(input.ids) : undefined
  const selected = reportBefore.items.filter(i => cats.has(i.category) && (!idFilter || idFilter.has(i.id)))
  const removedIds: string[] = [], skippedIds: string[] = [], errors: string[] = []
  let reclaimedBytes = 0, memoryGitPacked = false, memoryLooseObjectsAfter = reportBefore.memoryLooseObjects
  let sqliteCheckpointed = false, sqliteVacuumed = false

  if (!dryRun && cats.has('memory-git') && input.packMemoryGit !== false) {
    try {
      const r = await packMemoryGit(join(stateDir, 'memory'), homeDir, input.memoryGitLock ?? new GitRepoLock(), reportBefore.memoryLooseObjects)
      memoryGitPacked = r.packed; memoryLooseObjectsAfter = r.looseAfter; reclaimedBytes += r.reclaimed
    } catch (error) { errors.push(`memory-git: ${(error as Error).message}`) }
  }
  if (!dryRun && cats.has('sqlite') && input.store) {
    const r = compactSqlite(stateDir, input.store, Boolean(input.vacuumSqlite))
    sqliteCheckpointed = r.checkpointed; sqliteVacuumed = r.vacuumed; reclaimedBytes += r.reclaimed
    if (r.error) errors.push(`sqlite: ${r.error}`)
  }
  for (const item of selected) {
    if (item.category !== 'sessions' && item.category !== 'orphan-state') continue
    try {
      assertNotDshOrEnvPath(item.path, homeDir)
      if (isProtectedConfig(item.path, homeDir)) { skippedIds.push(item.id); continue }
      const st = lstatSync(item.path)
      if (st.isSymbolicLink()) { errors.push(`拒绝删除符号链接: ${item.id}`); skippedIds.push(item.id); continue }
      if (st.isDirectory()) {
        if (nowMs - (await measureDirNoFollowAsync(item.path)).maxMtimeMs < TOCTOU_RECENT_MS) { skippedIds.push(item.id); continue }
        if (!dryRun) rmSync(item.path, { recursive: true, force: false })
      } else {
        const chk = assertRegularFileNoFollow(item.path, nowMs, TOCTOU_RECENT_MS)
        if (!chk.ok) { if (chk.code !== 'recent') errors.push(`${item.id}: ${chk.message}`); skippedIds.push(item.id); continue }
        if (!dryRun) unlinkSync(item.path)
      }
      removedIds.push(item.id); reclaimedBytes += item.sizeBytes
    } catch (error) { errors.push(`${item.id}: ${(error as Error).message}`); skippedIds.push(item.id) }
  }
  const wtItems = selected.filter(i => i.category === 'worktrees')
  if (wtItems.length > 0 && input.cleanWorktrees) {
    try {
      const r = await input.cleanWorktrees(wtItems, dryRun)
      removedIds.push(...r.removedIds); skippedIds.push(...r.skippedIds); errors.push(...r.errors); reclaimedBytes += r.reclaimedBytes
    } catch (error) { errors.push(`worktrees: ${(error as Error).message}`) }
  } else skippedIds.push(...wtItems.map(i => i.id))

  const extRes = cleanExternalHygieneItems({
    items: selected.filter(i => i.category === 'external-harness'),
    homeDir, dryRun, includeExternal: input.includeExternal, confirmExternal: input.confirmExternal, now,
  })
  removedIds.push(...extRes.removedIds); skippedIds.push(...extRes.skippedIds); errors.push(...extRes.errors); reclaimedBytes += extRes.reclaimedBytes

  const changed = removedIds.length > 0 || memoryGitPacked || sqliteCheckpointed || sqliteVacuumed
  if (!dryRun && input.appender && changed) {
    input.appender.append({
      id: `storage-cleaned-${randomUUID().slice(0, 8)}`, stream: 'system:storage', type: 'storage.cleaned',
      source: { kind: input.actorKind ?? 'system', ref: input.actorRef ?? 'storage-hygiene' }, evidence: [], taint: 'trusted',
      payload: { reclaimedBytes, removedCount: removedIds.length, skippedCount: skippedIds.length, memoryGitPacked, sqliteCheckpointed, sqliteVacuumed, includeExternal: Boolean(input.includeExternal) },
    })
  }
  return {
    dryRun, executedAt: now.toISOString(), reclaimedBytes, removedIds, skippedIds, memoryGitPacked,
    memoryLooseObjectsBefore: reportBefore.memoryLooseObjects, memoryLooseObjectsAfter, sqliteCheckpointed, sqliteVacuumed, errors, reportBefore,
  }
}
