/** 规范化 SQLite threads 与 thread_items 投影存储（WAL 模式、O(1) 单行更新、游标分页与只读投影重建安全）。 */
import { randomUUID } from 'node:crypto'
import type { StoredTimelineRow, ThreadRecord, ThreadTimelineItem } from '../runtime/direct-threads/types.ts'
import { capturePgidIdentity } from '../runtime/long-run-control.ts'
import { killProcessGroup } from '../runtime/process-control.ts'
import type { StateStore } from './state-store.ts'

export interface ListThreadsOptions {
  readonly includeArchived?: boolean
  readonly workspaceId?: string
  readonly limit?: number
}

export interface ListTimelineOptions {
  readonly limit?: number
  readonly beforeSeq?: number
}

export class ThreadStore {
  private readonly now: () => Date
  private readonly bootInterruptedSecretary: ThreadRecord[] = []

  constructor(private readonly store: StateStore, now: () => Date = () => new Date()) {
    this.now = now
    this.initSchema()
  }

  consumeBootInterruptedSecretaryThreads(): ThreadRecord[] {
    return this.bootInterruptedSecretary.splice(0)
  }

  private initSchema(): void {
    this.store.atomic(() => {
      this.store.db.exec(`
        CREATE TABLE IF NOT EXISTS threads (
          id TEXT PRIMARY KEY,
          workspace_id TEXT,
          harness TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          archived_at TEXT,
          data_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_threads_updated ON threads(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_threads_ws ON threads(workspace_id);

        CREATE TABLE IF NOT EXISTS thread_items (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          thread_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          data_json TEXT NOT NULL,
          UNIQUE(thread_id, item_id)
        );
        CREATE INDEX IF NOT EXISTS idx_thread_items_tid_seq ON thread_items(thread_id, seq);
      `)
    })
  }

  upsertThread(rec: ThreadRecord): ThreadRecord {
    const updatedAt = rec.updatedAt || this.now().toISOString()
    const normalized: ThreadRecord = { ...rec, updatedAt }
    this.store.db.prepare(`
      INSERT INTO threads (
        id, workspace_id, harness, status, created_at, updated_at, archived_at, data_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        harness = excluded.harness,
        status = excluded.status,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        archived_at = excluded.archived_at,
        data_json = excluded.data_json
    `).run(
      normalized.id,
      normalized.workspaceId ?? null,
      normalized.harness,
      normalized.status,
      normalized.createdAt,
      normalized.updatedAt,
      normalized.archivedAt ?? null,
      JSON.stringify(normalized),
    )
    return normalized
  }

  getThread(id: string): ThreadRecord | undefined {
    const row = this.store.db.prepare('SELECT data_json FROM threads WHERE id = ?').get(id) as { data_json?: string } | undefined
    return row?.data_json ? JSON.parse(row.data_json) as ThreadRecord : undefined
  }

  listThreads(opts?: ListThreadsOptions): ThreadRecord[] {
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (!opts?.includeArchived) clauses.push('archived_at IS NULL')
    if (opts?.workspaceId) { clauses.push('workspace_id = ?'); params.push(opts.workspaceId) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rawLimit = opts?.limit ?? 200
    const limit = Math.max(1, Math.min(500, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 200))
    const rows = this.store.db.prepare(
      `SELECT data_json FROM threads ${where} ORDER BY updated_at DESC LIMIT ?`,
    ).all(...params, limit) as Array<{ data_json: string }>
    return rows.map(r => JSON.parse(r.data_json) as ThreadRecord)
  }

  deleteThread(id: string): boolean {
    return this.store.atomic(() => {
      this.store.db.prepare('DELETE FROM thread_items WHERE thread_id = ?').run(id)
      const res = this.store.db.prepare('DELETE FROM threads WHERE id = ?').run(id)
      return Number(res.changes ?? 0) > 0
    })
  }

  appendItem(threadId: string, item: ThreadTimelineItem): StoredTimelineRow {
    const updatedAt = this.now().toISOString()
    const res = this.store.db.prepare(`
      INSERT INTO thread_items (thread_id, item_id, kind, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id, item_id) DO UPDATE SET
        kind = excluded.kind,
        updated_at = excluded.updated_at,
        data_json = excluded.data_json
    `).run(threadId, item.id, item.kind, item.createdAt, updatedAt, JSON.stringify(item))
    const row = this.store.db.prepare(
      'SELECT seq FROM thread_items WHERE thread_id = ? AND item_id = ?',
    ).get(threadId, item.id) as { seq?: number } | undefined
    const seq = row?.seq ?? Number(res.lastInsertRowid ?? 0)
    return { seq, threadId, item }
  }

  updateItem(threadId: string, item: ThreadTimelineItem): StoredTimelineRow {
    return this.appendItem(threadId, item)
  }

  getItem(threadId: string, itemId: string): StoredTimelineRow | undefined {
    const row = this.store.db.prepare(
      'SELECT seq, thread_id, data_json FROM thread_items WHERE thread_id = ? AND item_id = ?',
    ).get(threadId, itemId) as { seq: number; thread_id: string; data_json: string } | undefined
    return row ? { seq: row.seq, threadId: row.thread_id, item: JSON.parse(row.data_json) as ThreadTimelineItem } : undefined
  }

  listItems(threadId: string, opts?: ListTimelineOptions): { readonly rows: readonly StoredTimelineRow[]; readonly hasMore: boolean; readonly nextBeforeSeq?: number } {
    const rawLimit = opts?.limit ?? 150
    const limit = Math.max(1, Math.min(500, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 150))
    const fetchLimit = limit + 1
    const rawRows = (opts?.beforeSeq && opts.beforeSeq > 0
      ? this.store.db.prepare(
          'SELECT seq, thread_id, data_json FROM thread_items WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
        ).all(threadId, opts.beforeSeq, fetchLimit)
      : this.store.db.prepare(
          'SELECT seq, thread_id, data_json FROM thread_items WHERE thread_id = ? ORDER BY seq DESC LIMIT ?',
        ).all(threadId, fetchLimit)) as Array<{ seq: number; thread_id: string; data_json: string }>

    const hasMore = rawRows.length > limit
    const slice = (hasMore ? rawRows.slice(0, limit) : rawRows).reverse()
    const rows: StoredTimelineRow[] = slice.map(r => ({
      seq: r.seq,
      threadId: r.thread_id,
      item: JSON.parse(r.data_json) as ThreadTimelineItem,
    }))
    const nextBeforeSeq = hasMore && rows[0] ? rows[0].seq : undefined
    return { rows, hasMore, ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}) }
  }

  reconcileRunningOnBoot(): number {
    const rows = this.store.db.prepare(
      `SELECT data_json FROM threads WHERE status IN ('running', 'waiting_approval')`,
    ).all() as Array<{ data_json: string }>
    const nowIso = this.now().toISOString()
    let count = 0
    for (const r of rows) {
      const rec = JSON.parse(r.data_json) as ThreadRecord
      const pgid = rec.activePgid
      if (typeof pgid === 'number' && Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid && pgid !== process.ppid) {
        const live = rec.activePgidIdentity ? capturePgidIdentity(pgid) : undefined
        if (rec.activePgidIdentity && live && live.lstart === rec.activePgidIdentity.lstart) {
          killProcessGroup(pgid)
        }
      }
      const dangling = this.store.db.prepare(
        `SELECT data_json FROM thread_items WHERE thread_id = ? AND kind IN ('tool_call', 'assistant_message', 'reasoning')`,
      ).all(rec.id) as Array<{ data_json: string }>
      for (const ir of dangling) {
        const item = JSON.parse(ir.data_json) as ThreadTimelineItem
        if (item.kind === 'tool_call' && item.status === 'running') {
          this.updateItem(rec.id, { ...item, status: 'canceled', updatedAt: nowIso })
        } else if (item.kind === 'assistant_message' && item.streaming) {
          this.updateItem(rec.id, { ...item, streaming: false, updatedAt: nowIso })
        } else if (item.kind === 'reasoning' && item.streaming) {
          this.updateItem(rec.id, { ...item, streaming: false })
        }
      }
      const userRows = this.store.db.prepare(
        `SELECT data_json FROM thread_items WHERE thread_id = ? AND kind = 'user_message'`,
      ).all(rec.id) as Array<{ data_json?: string }>
      let hasSecretaryOrigin = false
      for (const ur of userRows) {
        if (!ur.data_json) continue
        try {
          if ((JSON.parse(ur.data_json) as { origin?: unknown }).origin === 'secretary') { hasSecretaryOrigin = true; break }
        } catch { /* ignore */ }
      }
      if (rec.blockedPrereq) {
        this.upsertThread({
          ...rec,
          status: 'blocked_prereq',
          blockedPrereq: rec.blockedPrereq,
          activePgid: undefined,
          activePgidIdentity: undefined,
          updatedAt: nowIso,
        })
        count += 1
        continue
      }
      this.appendItem(rec.id, {
        id: `e-boot-${randomUUID().slice(0, 8)}`,
        kind: 'error',
        createdAt: nowIso,
        message: '服务重启，上轮执行已中断，工位已恢复为待命态（可直接发消息续聊）',
      })
      const updated = this.upsertThread({
        ...rec,
        status: 'idle',
        activePgid: undefined,
        activePgidIdentity: undefined,
        lastError: '服务重启，上轮执行已中断，已恢复待命（可直接继续对话）',
        updatedAt: nowIso,
      })
      if (hasSecretaryOrigin) this.bootInterruptedSecretary.push(updated)
      count += 1
    }
    return count
  }

  findByImportedSession(provider: 'claude' | 'codex', sessionId: string): ThreadRecord | undefined {
    const rows = this.store.db.prepare('SELECT data_json FROM threads ORDER BY updated_at DESC').all() as Array<{ data_json: string }>
    for (const r of rows) {
      const rec = JSON.parse(r.data_json) as ThreadRecord
      if (rec.importedFrom?.provider === provider && rec.importedFrom.sessionId === sessionId) return rec
      if (rec.harness === provider && rec.externalSessionId === sessionId) return rec
    }
    return undefined
  }
}
