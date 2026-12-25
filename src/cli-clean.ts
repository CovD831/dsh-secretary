/** CLI `clean` 子命令实现：默认只读预览，支持受管安全瘦身与显式确认清理陈旧外部历史。 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { assertNotDshOrEnvPath } from './runtime/storage-hygiene-external.ts'
import { cleanStorageHygiene, scanStorageHygiene } from './runtime/storage-hygiene.ts'
import type { HygieneCandidateItem, StorageCleanResult, StorageScanOptions, StorageScanReport } from './runtime/storage-hygiene-types.ts'
import { StateStore } from './storage/state-store.ts'
import { inspectRepoWorktrees } from './workspaces/gc.ts'
import type { WorkspaceDef } from './workspaces/types.ts'

const ACTIVE_TASK_STATUSES = new Set(['queued', 'running', 'waiting_approval', 'waiting_quota'])

export interface CleanCliOptions {
  readonly stateDir: string; readonly homeDir?: string; readonly days?: number
  readonly apply?: boolean; readonly includeExternal?: boolean; readonly confirmExternal?: boolean; readonly vacuum?: boolean
}
export interface CleanCliOutput { readonly exitCode: number; readonly report?: StorageScanReport; readonly result?: StorageCleanResult; readonly error?: string }

function readStoreRefs(store: StateStore) {
  const activeSecretarySessionFile = store.getRaw<{ sessionFile?: string }>('v3-secretary-session')?.sessionFile
  const workspaces = store.getRaw<{ workspaces?: WorkspaceDef[] }>('v3-settings')?.workspaces ?? []
  const ownedSettledSessionIds = new Set<string>(), activeDirs = new Set<string>()
  const has = (name: string) => Boolean(store.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name))
  if (has('tasks')) {
    for (const r of store.db.prepare('SELECT status, data_json FROM tasks').all() as Array<{ status: string; data_json: string }>) {
      try {
        const rec = JSON.parse(r.data_json) as { workDir?: string; externalSessionId?: string }
        if (ACTIVE_TASK_STATUSES.has(r.status)) { if (rec.workDir) activeDirs.add(rec.workDir) }
        else if (rec.externalSessionId) ownedSettledSessionIds.add(rec.externalSessionId)
      } catch { /* ignore */ }
    }
  }
  if (has('threads')) {
    for (const r of store.db.prepare('SELECT status, archived_at, data_json FROM threads').all() as Array<{ status: string; archived_at: string | null; data_json: string }>) {
      try {
        const rec = JSON.parse(r.data_json) as { workDir?: string; externalSessionId?: string; importedFrom?: unknown }
        const live = !r.archived_at || r.status === 'running' || r.status === 'waiting_approval' || r.status === 'resting'
        if (live) { if (rec.workDir) activeDirs.add(rec.workDir) }
        else if (!rec.importedFrom && rec.externalSessionId) ownedSettledSessionIds.add(rec.externalSessionId)
      } catch { /* ignore */ }
    }
  }
  return { activeSecretarySessionFile, ownedSettledSessionIds, workspaces, activeDirs }
}

export async function runCleanCli(opts: CleanCliOptions): Promise<CleanCliOutput> {
  const stateDir = resolve(opts.stateDir), homeDir = opts.homeDir ? resolve(opts.homeDir) : undefined
  if (opts.apply && opts.includeExternal && !opts.confirmExternal) {
    const error = '删除外部 Harness 数据必须同时指定 --include-external 和 --confirm-external'
    console.error(error); return { exitCode: 1, error }
  }
  let store: StateStore | undefined
  try {
    assertNotDshOrEnvPath(stateDir, homeDir)
    const sqlitePath = join(stateDir, 'state.sqlite')
    if (existsSync(sqlitePath)) { assertNotDshOrEnvPath(sqlitePath, homeDir); store = new StateStore(sqlitePath) }
    const refs: ReturnType<typeof readStoreRefs> = store ? readStoreRefs(store) : { activeSecretarySessionFile: undefined, ownedSettledSessionIds: new Set<string>(), workspaces: [] as WorkspaceDef[], activeDirs: new Set<string>() }
    const spaces = refs.workspaces.filter(w => w.kind === 'space')
    const inspectWorktrees = async (): Promise<HygieneCandidateItem[]> => {
      const out: HygieneCandidateItem[] = [], nowIso = new Date().toISOString()
      for (const w of refs.workspaces) {
        if (w.kind === 'space' || !existsSync(w.repository)) continue
        try {
          for (const item of await inspectRepoWorktrees({ repoDir: w.repository, workspaceId: w.id, baseBranch: w.baseBranch, managedRootDir: join(stateDir, 'worktrees'), activeDirs: refs.activeDirs })) {
            const reclaimability = item.reclaimability === 'safe_auto' ? 'safe' : item.reclaimability === 'active_protected' ? 'blocked' : 'confirm'
            out.push({
              id: `wt:${w.id}:${item.path}`, category: 'worktrees', provenance: item.provenance,
              target: item.provenance === 'managed' ? 'managed-worktree' : 'external-worktree',
              path: item.path, sizeBytes: item.sizeBytes, updatedAt: nowIso, safeAuto: reclaimability === 'safe', reclaimability,
              ...(item.branch ? { branch: item.branch } : {}),
              reason: reclaimability === 'safe' ? '可安全回收的托管 Worktree' : '受保护或需人工确认的 Worktree',
            })
          }
        } catch { /* ignore */ }
      }
      return out
    }
    const scanOpts: StorageScanOptions = {
      stateDir, ...(homeDir ? { homeDir } : {}), ...(store ? { store } : {}),
      ...(refs.activeSecretarySessionFile ? { activeSecretarySessionFile: refs.activeSecretarySessionFile } : {}),
      ownedSettledSessionIds: refs.ownedSettledSessionIds,
      namedWorkspaceIds: new Set(spaces.map(w => w.id)), namedWorkspaceRepos: new Set(spaces.map(w => resolve(w.repository))),
      ...(opts.days !== undefined && Number.isFinite(opts.days) && opts.days >= 0 ? { retentionDays: opts.days, externalStaleDays: opts.days } : {}),
      inspectWorktrees,
    }
    if (!opts.apply) {
      const report = await scanStorageHygiene(scanOpts)
      console.log(JSON.stringify(report, null, 2)); return { exitCode: 0, report }
    }
    const result = await cleanStorageHygiene({
      ...scanOpts, dryRun: false, includeExternal: Boolean(opts.includeExternal), confirmExternal: Boolean(opts.confirmExternal),
      vacuumSqlite: Boolean(opts.vacuum), actorKind: 'human', actorRef: 'cli:clean',
    })
    console.log(JSON.stringify(result, null, 2)); return { exitCode: 0, result }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    console.error(error); return { exitCode: 1, error }
  } finally { store?.close() }
}
