/** 本机 macOS usernoted 增量读取器（免关 SIP、防 TCC 误写）与 NapCat OneBot 11 只读 WebSocket 采集器。 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { connectWebSocketClient, type WsConnection } from '../../server/ws-codec.ts'
import { parseOneBotEvent, parseUsernotedRow, summarizeUsernotedRowDiag, type ImPlatform, type ImRawMessage } from './parsers.ts'
import type { ImMonitorStore } from './store.ts'

export interface UsernotedProbeResult {
  readonly ok: boolean
  readonly dbPath: string
  readonly dbExists: boolean
  readonly needsFda: boolean
  readonly maxRecId?: number
  readonly totalRecords?: number
  readonly matchedImApps?: ReadonlyArray<{ readonly identifier: string; readonly count: number }>
  readonly recentDiagnostics?: ReadonlyArray<Record<string, unknown>>
  readonly error?: string
}

export function expandUserPath(raw: string): string {
  const s = raw.trim()
  if (s === '~') return homedir()
  if (s.startsWith('~/')) return join(homedir(), s.slice(2))
  return s
}

function isPermissionDenied(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (code === 'EACCES' || code === 'EPERM') return true
  return /permission|operation not permitted|eacces|eperm|authorization denied/i.test(err instanceof Error ? err.message : String(err))
}

function copySqliteSnapshot(expandedPath: string): { readonly tmpDir: string; readonly copiedDb: string } {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-un-'))
  const copiedDb = join(tmpDir, 'db')
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${expandedPath}${suffix}`
    if (existsSync(src)) copyFileSync(src, `${copiedDb}${suffix}`)
  }
  return { tmpDir, copiedDb }
}

export function probeUsernotedDb(rawDbPath: string): UsernotedProbeResult {
  const dbPath = expandUserPath(rawDbPath)
  if (!existsSync(dbPath)) {
    return { ok: false, dbPath, dbExists: false, needsFda: false, error: '未找到 macOS usernoted 通知数据库路径（仅 macOS 15+ 可用）。' }
  }
  let tmpDir: string | undefined
  let db: DatabaseSync | undefined
  try {
    const snap = copySqliteSnapshot(dbPath)
    tmpDir = snap.tmpDir
    db = new DatabaseSync(snap.copiedDb, { readOnly: true })
    const maxRecId = Number((db.prepare('SELECT COALESCE(MAX(rec_id), 0) AS m FROM record').get() as { m: number }).m)
    const totalRecords = Number((db.prepare('SELECT COUNT(*) AS c FROM record').get() as { c: number }).c)
    const matchedImApps = (db.prepare(`
      SELECT a.identifier AS identifier, COUNT(r.rec_id) AS count
      FROM record r LEFT JOIN app a ON r.app_id = a.app_id
      WHERE LOWER(a.identifier) LIKE '%wechat%' OR LOWER(a.identifier) LIKE '%tencent.qq%' OR LOWER(a.identifier) LIKE '%telegram%' OR LOWER(a.identifier) LIKE '%meta.muse%' OR LOWER(a.identifier) LIKE '%facebook.muse%'
      GROUP BY a.identifier ORDER BY count DESC
    `).all() as Array<{ identifier: string; count: number }>).map(r => ({ identifier: String(r.identifier ?? ''), count: Number(r.count ?? 0) }))
    const diagRows = db.prepare(`
      SELECT r.rec_id AS recId, a.identifier AS bid, r.delivered_date AS deliveredDate, r.data AS data
      FROM record r LEFT JOIN app a ON r.app_id = a.app_id
      WHERE LOWER(a.identifier) LIKE '%wechat%' OR LOWER(a.identifier) LIKE '%tencent.qq%' OR LOWER(a.identifier) LIKE '%telegram%' OR LOWER(a.identifier) LIKE '%meta.muse%' OR LOWER(a.identifier) LIKE '%facebook.muse%'
      ORDER BY r.rec_id DESC LIMIT 8
    `).all() as Array<{ recId: number; bid: string | null; deliveredDate: number | null; data: Uint8Array | null }>
    const recentDiagnostics = diagRows.map(r => summarizeUsernotedRowDiag(Number(r.recId), String(r.bid ?? ''), r.deliveredDate, r.data ?? Buffer.alloc(0)))
    return { ok: true, dbPath, dbExists: true, needsFda: false, maxRecId, totalRecords, matchedImApps, recentDiagnostics }
  } catch (err) {
    if (isPermissionDenied(err)) {
      return {
        ok: false, dbPath, dbExists: true, needsFda: true,
        error: '缺少 macOS「完全磁盘访问权限」，请在 系统设置 → 隐私与安全性 → 完全磁盘访问权限 中勾选运行本服务的终端或应用。',
      }
    }
    return { ok: false, dbPath, dbExists: true, needsFda: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    try { db?.close() } catch { /* ignore */ }
    if (tmpDir) try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

export class UsernotedCollector {
  private readonly opts: {
    readonly dbPath: string
    readonly platforms: readonly ImPlatform[]
    readonly groupsOnly: boolean
    readonly pollIntervalMs: number
    readonly store: ImMonitorStore
    readonly onMessage: (msg: ImRawMessage) => Promise<void> | void
  }
  private timer: ReturnType<typeof setInterval> | undefined
  private running = false
  private inflight: Promise<void> | undefined
  private lastError: string | undefined
  private needsFda = false
  private readonly cursorKey = 'usernoted:max_rec_id'

  constructor(opts: {
    readonly dbPath: string
    readonly platforms: readonly ImPlatform[]
    readonly groupsOnly: boolean
    readonly pollIntervalMs: number
    readonly store: ImMonitorStore
    readonly onMessage: (msg: ImRawMessage) => Promise<void> | void
  }) { this.opts = opts }

  status(): Record<string, unknown> {
    return {
      name: 'usernoted', running: this.running, platforms: this.opts.platforms,
      cursor: this.opts.store.getCursor(this.cursorKey) ?? null, needsFda: this.needsFda, lastError: this.lastError ?? null,
    }
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    await this.pollOnce().catch(() => undefined)
    if (!this.running) return
    const ms = Math.max(1500, this.opts.pollIntervalMs)
    this.timer = setInterval(() => { void this.pollOnce() }, ms)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.running = false
    if (this.timer) { clearInterval(this.timer); this.timer = undefined }
    if (this.inflight) await this.inflight.catch(() => undefined)
  }

  async pollOnce(): Promise<number> {
    if (this.inflight) { await this.inflight; return 0 }
    let processed = 0
    const run = (async () => {
      const expanded = expandUserPath(this.opts.dbPath)
      if (!existsSync(expanded)) { this.lastError = `usernoted DB 不存在: ${expanded}`; this.needsFda = false; return }
      let tmpDir: string | undefined, db: DatabaseSync | undefined
      try {
        const snap = copySqliteSnapshot(expanded)
        tmpDir = snap.tmpDir
        db = new DatabaseSync(snap.copiedDb, { readOnly: true })
        const maxId = Number((db.prepare('SELECT COALESCE(MAX(rec_id), 0) AS m FROM record').get() as { m: number }).m)
        const saved = this.opts.store.getCursor(this.cursorKey)
        const cursorId = saved && /^\d+$/.test(saved) ? Number(saved) : undefined
        this.lastError = undefined; this.needsFda = false
        if (cursorId === undefined) {
          this.opts.store.setCursor(this.cursorKey, String(maxId))
          return
        }
        const rows = db.prepare(`
          SELECT r.rec_id AS recId, a.identifier AS bid, r.delivered_date AS deliveredDate, r.data AS data
          FROM record r LEFT JOIN app a ON r.app_id = a.app_id WHERE r.rec_id > ? ORDER BY r.rec_id ASC
        `).all(cursorId) as Array<{ recId: number; bid: string | null; deliveredDate: number | null; data: Uint8Array | null }>
        db.close(); db = undefined
        const parsed = this.collectParsed(rows, this.opts.groupsOnly)
        for (const msg of parsed) { await this.opts.onMessage(msg); processed += 1 }
        if (maxId > cursorId) this.opts.store.setCursor(this.cursorKey, String(maxId))
      } catch (err) {
        this.needsFda = isPermissionDenied(err)
        this.lastError = this.needsFda ? '缺少 macOS 完全磁盘访问权限' : (err instanceof Error ? err.message : String(err))
      } finally {
        try { db?.close() } catch { /* ignore */ }
        if (tmpDir) try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    })()
    this.inflight = run
    try { await run } finally { this.inflight = undefined }
    return processed
  }

  private collectParsed(rows: Array<{ recId: number; bid: string | null; deliveredDate: number | null; data: Uint8Array | null }>, groupsOnly: boolean): ImRawMessage[] {
    const allowed = new Set(this.opts.platforms), parsed: ImRawMessage[] = []
    for (const r of rows) {
      if (!r.data) continue
      const msg = parseUsernotedRow(Number(r.recId), String(r.bid ?? ''), r.deliveredDate, r.data)
      if (!msg || !allowed.has(msg.platform) || (groupsOnly && !msg.isGroup)) continue
      parsed.push(msg)
    }
    return parsed.sort((a, b) => (a.timestamp - b.timestamp) || (Number(a.rawMeta.msgSeq ?? 0) - Number(b.rawMeta.msgSeq ?? 0)))
  }

  async backfillRecent(limit = 30, includeDirect = false): Promise<{ readonly scanned: number; readonly parsed: number; readonly ingested: number }> {
    const expanded = expandUserPath(this.opts.dbPath)
    if (!existsSync(expanded)) return { scanned: 0, parsed: 0, ingested: 0 }
    let tmpDir: string | undefined, db: DatabaseSync | undefined
    try {
      const snap = copySqliteSnapshot(expanded); tmpDir = snap.tmpDir
      db = new DatabaseSync(snap.copiedDb, { readOnly: true })
      const lim = Math.max(1, Math.min(100, Math.floor(limit)))
      const rows = (db.prepare(`
        SELECT r.rec_id AS recId, a.identifier AS bid, r.delivered_date AS deliveredDate, r.data AS data
        FROM record r LEFT JOIN app a ON r.app_id = a.app_id
        WHERE LOWER(a.identifier) LIKE '%wechat%' OR LOWER(a.identifier) LIKE '%tencent.qq%' OR LOWER(a.identifier) LIKE '%telegram%' OR LOWER(a.identifier) LIKE '%meta.muse%' OR LOWER(a.identifier) LIKE '%facebook.muse%'
        ORDER BY r.rec_id DESC LIMIT ?
      `).all(lim) as Array<{ recId: number; bid: string | null; deliveredDate: number | null; data: Uint8Array | null }>).reverse()
      db.close(); db = undefined
      const parsed = this.collectParsed(rows, includeDirect ? false : this.opts.groupsOnly)
      const before = Number(this.opts.store.stats().messages_total ?? 0)
      for (const msg of parsed) await this.opts.onMessage(msg)
      const after = Number(this.opts.store.stats().messages_total ?? 0)
      return { scanned: rows.length, parsed: parsed.length, ingested: Math.max(0, after - before) }
    } finally {
      try { db?.close() } catch { /* ignore */ }
      if (tmpDir) try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

export class OneBotCollector {
  private readonly opts: {
    readonly wsUrl: string
    readonly accessToken?: string
    readonly groupsOnly: boolean
    readonly reconnectMs?: number
    readonly onMessage: (msg: ImRawMessage) => Promise<void> | void
  }
  private running = false
  private connected = false
  private conn: WsConnection | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private lastError: string | undefined
  private readonly groupNames = new Map<string, string>()

  constructor(opts: {
    readonly wsUrl: string
    readonly accessToken?: string
    readonly groupsOnly: boolean
    readonly reconnectMs?: number
    readonly onMessage: (msg: ImRawMessage) => Promise<void> | void
  }) { this.opts = opts }

  status(): Record<string, unknown> {
    return {
      name: 'onebot11', running: this.running, connected: this.connected,
      wsUrl: this.opts.wsUrl, cachedGroups: this.groupNames.size, lastError: this.lastError ?? null,
    }
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    await this.connectOnce()
  }

  async stop(): Promise<void> {
    this.running = false
    this.connected = false
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
    const c = this.conn; this.conn = undefined
    c?.close()
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (this.running) void this.connectOnce()
    }, Math.max(1000, this.opts.reconnectMs ?? 5000))
    this.reconnectTimer.unref?.()
  }

  private async connectOnce(): Promise<void> {
    try {
      const headers = this.opts.accessToken ? { Authorization: `Bearer ${this.opts.accessToken}` } : undefined
      const ws = await connectWebSocketClient(this.opts.wsUrl, { ...(headers ? { headers } : {}), timeoutMs: 5000 })
      if (!this.running) { ws.close(); return }
      this.conn = ws; this.connected = true; this.lastError = undefined
      ws.on('message', (raw: string) => {
        try {
          const payload = JSON.parse(raw) as Record<string, unknown>
          if (payload.echo === 'init_groups' && Array.isArray(payload.data)) {
            for (const g of payload.data as Array<Record<string, unknown>>) {
              const gid = String(g.group_id ?? ''), gname = String(g.group_name ?? '')
              if (gid && gname) this.groupNames.set(gid, gname)
            }
            return
          }
          const msg = parseOneBotEvent(payload, this.groupNames)
          if (!msg || (this.opts.groupsOnly && !msg.isGroup)) return
          void Promise.resolve(this.opts.onMessage(msg)).catch(err => { this.lastError = err instanceof Error ? err.message : String(err) })
        } catch { /* ignore invalid frame */ }
      })
      ws.on('error', err => { this.lastError = err instanceof Error ? err.message : String(err) })
      ws.on('close', () => {
        if (this.conn === ws) this.conn = undefined
        this.connected = false
        this.scheduleReconnect()
      })
      ws.sendText(JSON.stringify({ action: 'get_group_list', params: {}, echo: 'init_groups' }))
    } catch (err) {
      this.connected = false
      this.lastError = err instanceof Error ? err.message : String(err)
      this.scheduleReconnect()
    }
  }
}
