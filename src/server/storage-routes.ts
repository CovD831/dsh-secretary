/** 存储卫生扫描/清理 HTTP 路由与巡检接入：严格区分受管安全回收与外部二步确认。 */
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { DirectThreadManager } from '../runtime/direct-threads/index.ts'
import type { SecretaryHost } from '../runtime/secretary-host.ts'
import { cleanStorageHygiene, scanStorageHygiene } from '../runtime/storage-hygiene.ts'
import type { HygieneCandidateItem, StorageCategory, StorageCleanResult, StorageScanReport, WorktreeHygieneResult } from '../runtime/storage-hygiene-types.ts'
import { inspectRepoWorktrees } from '../workspaces/gc.ts'
import type { ExtraRouteHandler } from './http-server.ts'
import { runWorkspacesGc } from './workspace-extras.ts'
import { formatHttpError } from './workspace-helper.ts'

const ACTIVE_TASK_STATUSES = new Set(['queued', 'running', 'waiting_approval', 'waiting_quota'])
const VALID_CATS = new Set<StorageCategory>(['memory-git', 'sqlite', 'sessions', 'orphan-state', 'worktrees', 'external-harness'])
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const safeReal = (p: string): string => {
  try { return realpathSync(p) } catch {
    const parent = dirname(p)
    return parent === p ? resolve(p) : join(safeReal(parent), basename(p))
  }
}
const parseDays = (raw: unknown): number | undefined => {
  if (raw === null || raw === undefined || raw === '') return undefined
  const n = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}
function wtReason(dirty: boolean | undefined, merged: boolean | undefined, prunable: boolean, active: boolean, locked: boolean, prov: 'managed' | 'external'): string {
  if (active) return '活跃任务或未归档工位正在使用，禁止回收'
  if (locked) return 'Worktree 已锁定，禁止回收'
  if (prunable) return '已失效的 Worktree 元数据，可安全修剪'
  if (prov === 'external') return '外部未托管 Worktree，需人工复核'
  if (dirty === true) return '存在未提交改动，禁止自动回收'
  if (merged === false) return '分支尚未合并进目标分支，需人工确认'
  return dirty === false && merged === true ? '已结束、干净且已合并分支，可安全回收' : '状态未完整测定，保守保留'
}

export function buildStorageHygieneDeps(host: SecretaryHost, threads: DirectThreadManager, opts?: { readonly homeDir?: string }) {
  const tasks = host.tasks.list()
  const activeWorkDirs = [...threads.list({ includeArchived: false }).map(t => t.workDir), ...tasks.filter(t => ACTIVE_TASK_STATUSES.has(t.status)).map(t => t.workDir)].filter(Boolean)
  const activeSecretarySessionFile = host.store.getRaw<{ sessionFile?: string }>('v3-secretary-session')?.sessionFile
  const ownedSettledSessionIds = new Set<string>()
  for (const t of tasks) if (!ACTIVE_TASK_STATUSES.has(t.status) && t.externalSessionId) ownedSettledSessionIds.add(t.externalSessionId)
  for (const t of threads.list({ includeArchived: true, limit: 500 })) {
    if (!t.importedFrom && Boolean(t.archivedAt) && t.status !== 'running' && t.status !== 'waiting_approval' && t.status !== 'resting' && t.externalSessionId) ownedSettledSessionIds.add(t.externalSessionId)
  }
  const workspaces = host.getSettings().workspaces
  const spaces = workspaces.filter(w => w.kind === 'space'), managedRootDir = join(host.stateDir, 'worktrees')

  const inspectWorktrees = async (): Promise<HygieneCandidateItem[]> => {
    const activeDirs = new Set(activeWorkDirs), nowIso = new Date().toISOString(), out: HygieneCandidateItem[] = []
    for (const w of workspaces) {
      if (w.kind === 'space' || !existsSync(w.repository)) continue
      let audited
      try { audited = await inspectRepoWorktrees({ repoDir: w.repository, workspaceId: w.id, baseBranch: w.baseBranch, managedRootDir, activeDirs }) } catch { continue }
      for (const item of audited) {
        const reclaimability = item.reclaimability === 'safe_auto' ? 'safe' : item.reclaimability === 'active_protected' ? 'blocked' : 'confirm'
        out.push({
          id: `wt:${w.id}:${item.path}`, category: 'worktrees', provenance: item.provenance,
          target: item.provenance === 'managed' ? 'managed-worktree' : 'external-worktree',
          path: item.path, sizeBytes: item.sizeBytes, updatedAt: nowIso, safeAuto: reclaimability === 'safe', reclaimability,
          ...(item.branch ? { branch: item.branch } : {}), ...(item.dirty !== undefined ? { dirty: item.dirty } : {}),
          ...(item.mergedIntoBase !== undefined ? { mergedIntoBase: item.mergedIntoBase } : {}),
          reason: wtReason(item.dirty, item.mergedIntoBase, item.prunable, item.active, item.locked, item.provenance),
        })
      }
    }
    return out
  }

  const cleanWorktrees = async (items: readonly HygieneCandidateItem[], dryRun: boolean): Promise<WorktreeHygieneResult> => {
    const safeManaged = items.filter(i => i.provenance === 'managed' && i.reclaimability === 'safe')
    const safeIds = new Set(safeManaged.map(i => i.id))
    const skippedIds = items.filter(i => !safeIds.has(i.id)).map(i => i.id)
    if (dryRun || safeManaged.length === 0) {
      return { removedIds: safeManaged.map(i => i.id), skippedIds, reclaimedBytes: safeManaged.reduce((s, i) => s + i.sizeBytes, 0), errors: [] }
    }
    const gc = await runWorkspacesGc(host, { activeWorkDirs: () => threads.list({ includeArchived: false }).map(t => t.workDir) })
    const removedPaths = new Set(gc.results.filter(r => r.removed).map(r => safeReal(r.path)))
    const reasonByPath = new Map(gc.results.filter(r => !r.removed && r.reason).map(r => [safeReal(r.path), r.reason!]))
    const removedIds: string[] = [], errors: string[] = []
    let reclaimedBytes = 0
    for (const item of safeManaged) {
      const key = safeReal(item.path)
      if (removedPaths.has(key) || !existsSync(item.path)) { removedIds.push(item.id); reclaimedBytes += item.sizeBytes }
      else { skippedIds.push(item.id); const r = reasonByPath.get(key); if (r) errors.push(`${item.id}: ${r}`) }
    }
    return { removedIds, skippedIds, reclaimedBytes, errors }
  }

  return {
    stateDir: host.stateDir, ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}), store: host.store,
    memoryGitLock: host.gitLock, appender: host.appender, ownedSettledSessionIds,
    ...(activeSecretarySessionFile ? { activeSecretarySessionFile } : {}),
    namedWorkspaceIds: new Set(spaces.map(w => w.id)), namedWorkspaceRepos: new Set(spaces.map(w => resolve(w.repository))),
    inspectWorktrees, cleanWorktrees,
  }
}

export async function runSafePatrolStorageHygiene(host: SecretaryHost, threads: DirectThreadManager): Promise<StorageCleanResult> {
  return cleanStorageHygiene({ ...buildStorageHygieneDeps(host, threads), dryRun: false, includeExternal: false, confirmExternal: false, actorKind: 'system', actorRef: 'patrol:storage-hygiene' })
}

export function createStorageRoutes(opts: { readonly host: SecretaryHost; readonly threads: DirectThreadManager; readonly homeDir?: string }): ExtraRouteHandler {
  const inFlightScans = new Map<string, Promise<StorageScanReport>>()
  return async (req, _res, url, readJson, sendJson) => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'POST') return false
    if (!((method === 'GET' && url.pathname === '/api/storage/scan') || (method === 'POST' && url.pathname === '/api/storage/clean'))) return false
    try {
      if (method === 'GET') {
        const days = parseDays(url.searchParams.get('days')), externalDays = parseDays(url.searchParams.get('externalDays'))
        const key = `${days ?? ''}:${externalDays ?? ''}`
        let pending = inFlightScans.get(key)
        if (!pending) {
          const deps = buildStorageHygieneDeps(opts.host, opts.threads, { homeDir: opts.homeDir })
          pending = scanStorageHygiene({ ...deps, ...(days !== undefined ? { retentionDays: days } : {}), ...(externalDays !== undefined ? { externalStaleDays: externalDays } : {}) })
            .finally(() => { inFlightScans.delete(key) })
          inFlightScans.set(key, pending)
        }
        sendJson(200, await pending)
      } else {
        const deps = buildStorageHygieneDeps(opts.host, opts.threads, { homeDir: opts.homeDir })
        const b = await readJson<Record<string, unknown>>(), dryRun = b.dryRun !== false
        const includeExternal = b.includeExternal === true, confirmExternal = b.confirmExternal === true
        if (!dryRun && includeExternal && !confirmExternal) throw httpErr(400, '删除外部 Harness 数据必须同时传入 includeExternal=true 和 confirmExternal=true')
        const categories = Array.isArray(b.categories) ? b.categories.filter((c): c is StorageCategory => typeof c === 'string' && VALID_CATS.has(c as StorageCategory)) : undefined
        const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === 'string' && x.length > 0) : undefined
        const retentionDays = parseDays(b.retentionDays), externalStaleDays = parseDays(b.externalStaleDays)
        sendJson(200, await cleanStorageHygiene({
          ...deps, dryRun, includeExternal, confirmExternal, ...(categories?.length ? { categories } : {}), ...(ids?.length ? { ids } : {}),
          ...(typeof b.packMemoryGit === 'boolean' ? { packMemoryGit: b.packMemoryGit } : {}),
          ...(typeof b.vacuumSqlite === 'boolean' ? { vacuumSqlite: b.vacuumSqlite } : {}),
          ...(retentionDays !== undefined ? { retentionDays } : {}), ...(externalStaleDays !== undefined ? { externalStaleDays } : {}),
          actorKind: 'human', actorRef: 'api:storage-clean',
        }))
      }
    } catch (err) { const { status, message } = formatHttpError(err); sendJson(status, { error: message }) }
    return true
  }
}
