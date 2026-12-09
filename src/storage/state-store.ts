/** 轻量 SQLite 状态与事件脊缓冲存储（WAL 模式、事务原子性、提交后回调）。 */
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Key } from '../kv.ts'
import type { SpineStore } from '../spine/store.ts'

export class StateStore implements SpineStore {
  readonly db: DatabaseSync
  private depth = 0
  private pendingHooks: Array<() => void> = []

  constructor(path: string, private readonly onError: (error: unknown) => void = () => {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    try {
      if (path !== ':memory:') chmodSync(path, 0o600)
      this.db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  atomic<T>(fn: () => T): T {
    if (this.depth > 0) {
      const sp = `sp_${this.depth}`
      this.depth += 1
      this.db.exec(`SAVEPOINT ${sp}`)
      try {
        const result = fn()
        this.db.exec(`RELEASE ${sp}`)
        return result
      } catch (error) {
        this.db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`)
        throw error
      } finally {
        this.depth -= 1
      }
    }
    this.depth = 1
    this.db.exec('BEGIN IMMEDIATE')
    let committed = false
    try {
      const result = fn()
      this.db.exec('COMMIT')
      committed = true
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    } finally {
      this.depth = 0
      const hooks = this.pendingHooks.splice(0)
      if (committed) {
        for (const hook of hooks) {
          try { hook() } catch (error) { this.onError(error) }
        }
      }
    }
  }

  afterCommit(fn: () => void): void {
    if (this.depth > 0) this.pendingHooks.push(fn)
    else {
      try { fn() } catch (error) { this.onError(error) }
    }
  }

  get<T>(key: Key<T>): T | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value === undefined ? undefined : JSON.parse(row.value) as T
  }

  set<T>(key: Key<T>, value: T): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value))
  }

  delete(name: string): void {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(name)
  }

  getRaw<T = unknown>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value === undefined ? undefined : JSON.parse(row.value) as T
  }

  setRaw(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value))
  }

  close(): void {
    this.db.close()
  }
}
