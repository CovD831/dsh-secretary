/** 规范化 SQLite tasks 表存储：O(1) 单行读写、PGID 跟踪与旧 kv v3-tasks 幂等一次性迁移。 */
import { capturePgidIdentity } from '../runtime/long-run-control.ts'
import type { TaskRecord } from '../runtime/worker-guard.ts'
import type { StateStore } from './state-store.ts'

const KV_LEGACY_TASKS = 'v3-tasks'
const KV_MIGRATED_MARK = 'v3-tasks-migrated'

export interface ActivePgidMeta {
  readonly lstart?: string
  readonly comm?: string
}

export interface ActivePgidEntry {
  readonly id: string
  readonly pgid: number
  readonly lstart?: string
  readonly comm?: string
}

export class TaskStore {
  private readonly now: () => Date

  constructor(private readonly store: StateStore, now: () => Date = () => new Date()) {
    this.now = now
    this.initAndMigrate()
  }

  private initAndMigrate(): void {
    this.store.atomic(() => {
      this.store.db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          mode TEXT NOT NULL,
          workspace_id TEXT,
          work_item_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          ended_at TEXT,
          active_pgid INTEGER,
          active_pgid_meta TEXT,
          data_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
        CREATE INDEX IF NOT EXISTS idx_tasks_created_at ON tasks(created_at);
      `)
      const cols = this.store.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>
      if (!cols.some(c => c.name === 'active_pgid_meta')) {
        this.store.db.exec('ALTER TABLE tasks ADD COLUMN active_pgid_meta TEXT')
      }
      const legacy = this.store.getRaw<unknown>(KV_LEGACY_TASKS)
      if (!Array.isArray(legacy)) return

      const insertIgnore = this.store.db.prepare(`
        INSERT OR IGNORE INTO tasks (
          id, status, mode, workspace_id, work_item_id,
          created_at, updated_at, ended_at, active_pgid, data_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const fallbackNow = this.now().toISOString()
      for (const raw of legacy) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        const rec = raw as TaskRecord
        if (typeof rec.id !== 'string' || !rec.id) continue
        const createdAt = typeof rec.createdAt === 'string' && rec.createdAt ? rec.createdAt : fallbackNow
        const updatedAt = typeof rec.endedAt === 'string' && rec.endedAt ? rec.endedAt : createdAt
        const pgid = typeof rec.activePgid === 'number' && Number.isInteger(rec.activePgid) ? rec.activePgid : null
        insertIgnore.run(
          rec.id,
          rec.status ?? 'failed',
          rec.mode ?? 'readonly',
          rec.workspaceId ?? null,
          rec.workItemId ?? null,
          createdAt,
          updatedAt,
          rec.endedAt ?? null,
          pgid,
          JSON.stringify(rec),
        )
      }
      this.store.delete(KV_LEGACY_TASKS)
      this.store.setRaw(KV_MIGRATED_MARK, fallbackNow)
    })
  }

  upsert(rec: TaskRecord): TaskRecord {
    const updatedAt = this.now().toISOString()
    const pgid = typeof rec.activePgid === 'number' && Number.isInteger(rec.activePgid) ? rec.activePgid : null
    const existing = pgid !== null
      ? this.store.db.prepare('SELECT active_pgid, active_pgid_meta FROM tasks WHERE id = ?').get(rec.id) as { active_pgid: number | null; active_pgid_meta: string | null } | undefined
      : undefined
    const metaJson = pgid === null
      ? null
      : (existing?.active_pgid === pgid && existing.active_pgid_meta
        ? existing.active_pgid_meta
        : (() => {
            const m = capturePgidIdentity(pgid)
            return m ? JSON.stringify({ lstart: m.lstart, comm: m.comm }) : null
          })())
    this.store.db.prepare(`
      INSERT INTO tasks (
        id, status, mode, workspace_id, work_item_id,
        created_at, updated_at, ended_at, active_pgid, active_pgid_meta, data_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        mode = excluded.mode,
        workspace_id = excluded.workspace_id,
        work_item_id = excluded.work_item_id,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        ended_at = excluded.ended_at,
        active_pgid = excluded.active_pgid,
        active_pgid_meta = excluded.active_pgid_meta,
        data_json = excluded.data_json
    `).run(
      rec.id,
      rec.status,
      rec.mode,
      rec.workspaceId ?? null,
      rec.workItemId ?? null,
      rec.createdAt,
      updatedAt,
      rec.endedAt ?? null,
      pgid,
      metaJson,
      JSON.stringify(rec),
    )
    return rec
  }

  get(id: string): TaskRecord | undefined {
    const row = this.store.db.prepare('SELECT data_json FROM tasks WHERE id = ?').get(id) as { data_json?: string } | undefined
    return row?.data_json ? JSON.parse(row.data_json) as TaskRecord : undefined
  }

  list(limit = 200): TaskRecord[] {
    const safeLimit = Math.max(0, Math.floor(limit))
    if (safeLimit === 0) return []
    const rows = this.store.db.prepare(
      'SELECT data_json FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(safeLimit) as Array<{ data_json: string }>
    return rows.reverse().map(r => JSON.parse(r.data_json) as TaskRecord)
  }

  setActivePgid(id: string, pgid: number | null, meta?: ActivePgidMeta): boolean {
    return this.store.atomic(() => {
      const row = this.store.db.prepare('SELECT data_json FROM tasks WHERE id = ?').get(id) as { data_json?: string } | undefined
      if (!row?.data_json) return false
      const parsed = JSON.parse(row.data_json) as TaskRecord
      const next: TaskRecord = pgid === null
        ? { ...parsed, activePgid: undefined }
        : { ...parsed, activePgid: pgid }
      const resolvedMeta = pgid === null ? undefined : (meta !== undefined ? meta : capturePgidIdentity(pgid))
      const metaJson = resolvedMeta && (resolvedMeta.lstart || resolvedMeta.comm)
        ? JSON.stringify({ ...(resolvedMeta.lstart ? { lstart: resolvedMeta.lstart } : {}), ...(resolvedMeta.comm ? { comm: resolvedMeta.comm } : {}) })
        : null
      const res = this.store.db.prepare(
        'UPDATE tasks SET active_pgid = ?, active_pgid_meta = ?, updated_at = ?, data_json = ? WHERE id = ?',
      ).run(pgid, metaJson, this.now().toISOString(), JSON.stringify(next), id)
      return Number(res.changes) > 0
    })
  }

  listActivePgids(): ActivePgidEntry[] {
    const rows = this.store.db.prepare(
      'SELECT id, active_pgid FROM tasks WHERE active_pgid IS NOT NULL',
    ).all() as Array<{ id: string; active_pgid: number }>
    return rows.map(r => ({ id: r.id, pgid: r.active_pgid }))
  }

  listActivePgidEntries(): ActivePgidEntry[] {
    const rows = this.store.db.prepare(
      'SELECT id, active_pgid, active_pgid_meta FROM tasks WHERE active_pgid IS NOT NULL',
    ).all() as Array<{ id: string; active_pgid: number; active_pgid_meta: string | null }>
    return rows.map(r => {
      let parsed: ActivePgidMeta | undefined
      if (r.active_pgid_meta) {
        try { parsed = JSON.parse(r.active_pgid_meta) as ActivePgidMeta } catch { /* ignore */ }
      }
      return {
        id: r.id,
        pgid: r.active_pgid,
        ...(typeof parsed?.lstart === 'string' && parsed.lstart ? { lstart: parsed.lstart } : {}),
        ...(typeof parsed?.comm === 'string' && parsed.comm ? { comm: parsed.comm } : {}),
      }
    })
  }

  prune(maxRows = 200): number {
    const keep = Math.max(0, Math.floor(maxRows))
    const preserved = `(
      status IN ('running', 'queued', 'waiting_approval', 'waiting_quota')
      OR (
        json_extract(data_json, '$.editMode') = 'worktree'
        AND json_extract(data_json, '$.branch') IS NOT NULL
        AND json_extract(data_json, '$.worktreeMergedAt') IS NULL
        AND json_extract(data_json, '$.worktreeCleanedAt') IS NULL
      )
    )`
    if (keep === 0) {
      const res = this.store.db.prepare(`DELETE FROM tasks WHERE NOT ${preserved}`).run()
      return Number(res.changes)
    }
    const res = this.store.db.prepare(`
      DELETE FROM tasks WHERE NOT ${preserved} AND id NOT IN (
        SELECT id FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
    `).run(keep)
    return Number(res.changes)
  }
}
