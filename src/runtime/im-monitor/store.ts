/** 群聊衍生检索库（node:sqlite + trigram FTS5 索引），严格可重建只读投影并预先脱敏 Vault。 */
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { scrubVaultAndRedact } from '../vault-scrub.ts'
import type { ImRawMessage } from './parsers.ts'
import type { ImRuleEvaluation } from './rule-engine.ts'

export interface ImProcessedSignal {
  readonly signal_id: string; readonly priority: 'P0' | 'P1' | 'P2'; readonly platform: string
  readonly chat_id: string; readonly chat_name: string; readonly sender: string
  readonly title: string; readonly summary: string; readonly action_needed: boolean
  readonly suggested_action: string; readonly matched_rules: readonly string[]
  readonly source_event_ids: readonly string[]; readonly raw_excerpt: string; readonly created_at: number
  readonly updated_at?: number; readonly read_at?: number | null; readonly message_count?: number
  readonly truncated?: boolean; readonly media_types?: readonly string[]
  readonly has_ddl?: boolean; readonly is_mention?: boolean
}

export interface ImDigestItem {
  readonly platform: string; readonly chat_id: string; readonly chat_name: string; readonly message_count: number
  readonly summary: string; readonly key_points: readonly string[]; readonly action_items: readonly string[]
  readonly urls: readonly string[]; readonly priority: 'P0' | 'P1' | 'P2'
}

export interface ImDigestReport {
  readonly digest_id: string; readonly window_start: number; readonly window_end: number
  readonly message_count: number; readonly chat_count: number; readonly headline: string
  readonly markdown: string; readonly items: readonly ImDigestItem[]; readonly created_at: number
  readonly read_at?: number | null
}

const MAX_MESSAGES = 20_000
const PRUNE_HIGH_WATER = 20_200

export class ImMonitorStore {
  readonly db: DatabaseSync
  private readonly getVaultSecrets?: () => readonly string[]

  constructor(
    dbPath: string,
    getVaultSecrets?: () => readonly string[],
  ) {
    this.getVaultSecrets = getVaultSecrets
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') chmodSync(dbPath, 0o600)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL, platform TEXT NOT NULL,
        source TEXT NOT NULL, chat_id TEXT NOT NULL, chat_name TEXT NOT NULL, is_group INTEGER NOT NULL,
        sender TEXT NOT NULL, text TEXT NOT NULL, timestamp REAL NOT NULL, truncated INTEGER NOT NULL DEFAULT 0,
        media_types TEXT NOT NULL DEFAULT '[]', urls TEXT NOT NULL DEFAULT '[]', raw_meta TEXT NOT NULL DEFAULT '{}',
        priority TEXT NOT NULL DEFAULT 'P2', matched_rules TEXT NOT NULL DEFAULT '[]',
        is_noise INTEGER NOT NULL DEFAULT 0, digested INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_im_msg_ts ON messages(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_im_msg_chat_ts ON messages(platform, chat_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_im_msg_digested ON messages(digested, is_noise, timestamp);
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(chat_name, sender, text, content='messages', content_rowid='id', tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, chat_name, sender, text) VALUES (new.id, new.chat_name, new.sender, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, chat_name, sender, text) VALUES('delete', old.id, old.chat_name, old.sender, old.text);
      END;
      CREATE TABLE IF NOT EXISTS signals (
        signal_id TEXT PRIMARY KEY, priority TEXT NOT NULL, platform TEXT NOT NULL, chat_id TEXT NOT NULL,
        chat_name TEXT NOT NULL, sender TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
        action_needed INTEGER NOT NULL DEFAULT 0, suggested_action TEXT NOT NULL DEFAULT '',
        matched_rules TEXT NOT NULL DEFAULT '[]', source_event_ids TEXT NOT NULL DEFAULT '[]',
        raw_excerpt TEXT NOT NULL DEFAULT '', created_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_im_sig_created ON signals(created_at DESC);
      CREATE TABLE IF NOT EXISTS digests (
        digest_id TEXT PRIMARY KEY, window_start REAL NOT NULL, window_end REAL NOT NULL,
        message_count INTEGER NOT NULL, chat_count INTEGER NOT NULL, headline TEXT NOT NULL,
        markdown TEXT NOT NULL, items_json TEXT NOT NULL, created_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_im_dig_created ON digests(created_at DESC);
      CREATE TABLE IF NOT EXISTS source_cursors (source_key TEXT PRIMARY KEY, cursor_value TEXT NOT NULL, updated_at REAL NOT NULL);
    `)
    this.ensureColumn('signals', 'updated_at', 'REAL NOT NULL DEFAULT 0')
    this.ensureColumn('signals', 'read_at', 'REAL DEFAULT NULL')
    this.ensureColumn('signals', 'message_count', 'INTEGER NOT NULL DEFAULT 1')
    this.ensureColumn('signals', 'truncated', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('signals', 'media_types', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('signals', 'has_ddl', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('signals', 'is_mention', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('digests', 'read_at', 'REAL DEFAULT NULL')
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_im_sig_unread ON signals(read_at, created_at DESC)')
  }

  private ensureColumn(table: string, col: string, ddl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    if (!cols.some(c => c.name === col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`)
  }

  private scrub(s: string): string { return s ? scrubVaultAndRedact(s, this.getVaultSecrets) : '' }

  close(): void { this.db.close() }

  getCursor(key: string): string | undefined {
    const row = this.db.prepare('SELECT cursor_value FROM source_cursors WHERE source_key = ?').get(key) as { cursor_value?: string } | undefined
    return row?.cursor_value
  }

  setCursor(key: string, value: string): void {
    this.db.prepare('INSERT INTO source_cursors(source_key, cursor_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(source_key) DO UPDATE SET cursor_value = excluded.cursor_value, updated_at = excluded.updated_at')
      .run(key, value, Date.now() / 1000)
  }

  saveMessage(msg: ImRawMessage, evalRes: ImRuleEvaluation): boolean {
    const res = this.db.prepare(`
      INSERT OR IGNORE INTO messages(
        event_id, platform, source, chat_id, chat_name, is_group, sender, text, timestamp,
        truncated, media_types, urls, raw_meta, priority, matched_rules, is_noise
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      msg.eventId, msg.platform, msg.source, msg.chatId, this.scrub(msg.chatName), msg.isGroup ? 1 : 0,
      this.scrub(msg.sender), this.scrub(msg.text), msg.timestamp, msg.truncated ? 1 : 0,
      JSON.stringify(msg.mediaTypes), JSON.stringify(msg.urls.map(u => this.scrub(u))),
      JSON.stringify(msg.rawMeta), evalRes.priority, JSON.stringify(evalRes.matchedRules), evalRes.isNoise ? 1 : 0,
    )
    if (Number(res.changes) === 0) return false
    const cnt = (this.db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }).cnt
    if (cnt > PRUNE_HIGH_WATER) {
      this.db.prepare('DELETE FROM messages WHERE id IN (SELECT id FROM messages ORDER BY timestamp ASC, id ASC LIMIT ?)').run(cnt - MAX_MESSAGES)
    }
    return true
  }

  saveSignal(sig: ImProcessedSignal): void {
    const updatedAt = sig.updated_at ?? sig.created_at
    const media = JSON.stringify(sig.media_types ?? [])
    this.db.prepare(`
      INSERT INTO signals(
        signal_id, priority, platform, chat_id, chat_name, sender, title, summary,
        action_needed, suggested_action, matched_rules, source_event_ids, raw_excerpt, created_at,
        updated_at, read_at, message_count, truncated, media_types, has_ddl, is_mention
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(signal_id) DO UPDATE SET
        priority = excluded.priority, sender = excluded.sender, title = excluded.title, summary = excluded.summary,
        action_needed = excluded.action_needed, suggested_action = excluded.suggested_action,
        matched_rules = excluded.matched_rules, source_event_ids = excluded.source_event_ids,
        raw_excerpt = excluded.raw_excerpt, updated_at = excluded.updated_at, read_at = excluded.read_at,
        message_count = excluded.message_count, truncated = excluded.truncated, media_types = excluded.media_types,
        has_ddl = excluded.has_ddl, is_mention = excluded.is_mention
    `).run(
      sig.signal_id, sig.priority, sig.platform, sig.chat_id, this.scrub(sig.chat_name), this.scrub(sig.sender),
      this.scrub(sig.title), this.scrub(sig.summary), sig.action_needed ? 1 : 0, this.scrub(sig.suggested_action),
      JSON.stringify(sig.matched_rules), JSON.stringify(sig.source_event_ids), this.scrub(sig.raw_excerpt), sig.created_at,
      updatedAt, sig.read_at ?? null, Math.max(1, sig.message_count ?? 1), sig.truncated ? 1 : 0, media,
      sig.has_ddl ? 1 : 0, sig.is_mention ? 1 : 0,
    )
  }

  saveDigest(d: ImDigestReport): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO digests(digest_id, window_start, window_end, message_count, chat_count, headline, markdown, items_json, created_at, read_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(d.digest_id, d.window_start, d.window_end, d.message_count, d.chat_count, this.scrub(d.headline), this.scrub(d.markdown), JSON.stringify(d.items), d.created_at, d.read_at ?? null)
  }

  getUndigestedMessages(limit = 150): Array<Record<string, unknown>> {
    const rows = this.db.prepare('SELECT * FROM messages WHERE digested = 0 AND is_noise = 0 ORDER BY timestamp ASC LIMIT ?').all(limit) as Array<Record<string, unknown>>
    return rows.map(rowToMsg)
  }

  markMessagesDigested(eventIds: readonly string[]): void {
    if (!eventIds.length) return
    const ph = eventIds.map(() => '?').join(',')
    this.db.prepare(`UPDATE messages SET digested = 1 WHERE event_id IN (${ph})`).run(...eventIds)
  }

  getRecentChatContext(platform: string, chatId: string, limit = 12): Array<Record<string, unknown>> {
    const rows = this.db.prepare('SELECT * FROM messages WHERE platform = ? AND chat_id = ? ORDER BY timestamp DESC LIMIT ?').all(platform, chatId, limit) as Array<Record<string, unknown>>
    return rows.reverse().map(rowToMsg)
  }

  searchMessages(opts: { readonly query?: string; readonly platform?: string; readonly chatName?: string; readonly sinceHours?: number; readonly includeNoise?: boolean; readonly limit?: number }): Array<Record<string, unknown>> {
    const where: string[] = [], params: Array<string | number> = []
    if (!opts.includeNoise) where.push('m.is_noise = 0')
    if (opts.platform?.trim()) { where.push('m.platform = ?'); params.push(opts.platform.trim().toLowerCase()) }
    if (opts.chatName?.trim()) { const lk = `%${opts.chatName.trim()}%`; where.push('(m.chat_name LIKE ? OR m.chat_id LIKE ?)'); params.push(lk, lk) }
    if (typeof opts.sinceHours === 'number' && Number.isFinite(opts.sinceHours)) { where.push('m.timestamp >= ?'); params.push(Date.now() / 1000 - opts.sinceHours * 3600) }
    const q = (opts.query ?? '').trim()
    if (q) {
      if (q.length >= 3) {
        where.push('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)')
        params.push(`"${q.replace(/"/g, '""')}"`)
      } else {
        const lk = `%${q}%`; where.push('(m.text LIKE ? OR m.chat_name LIKE ? OR m.sender LIKE ?)'); params.push(lk, lk, lk)
      }
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 30)))
    const rows = this.db.prepare(`SELECT m.* FROM messages m ${whereSql} ORDER BY m.timestamp DESC LIMIT ?`).all(...params, limit) as Array<Record<string, unknown>>
    return rows.map(rowToMsg)
  }

  listSignals(opts?: { readonly limit?: number; readonly priority?: string; readonly sinceHours?: number; readonly unreadOnly?: boolean }): ImProcessedSignal[] {
    const where: string[] = [], params: Array<string | number> = []
    if (opts?.unreadOnly) where.push('read_at IS NULL')
    if (opts?.priority?.trim()) { where.push('priority = ?'); params.push(opts.priority.trim().toUpperCase()) }
    if (typeof opts?.sinceHours === 'number' && Number.isFinite(opts.sinceHours)) { where.push('created_at >= ?'); params.push(Date.now() / 1000 - opts.sinceHours * 3600) }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '', limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 20)))
    const orderSql = opts?.unreadOnly
      ? "CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END ASC, COALESCE(NULLIF(updated_at, 0), created_at) DESC"
      : 'COALESCE(NULLIF(updated_at, 0), created_at) DESC'
    return (this.db.prepare(`SELECT * FROM signals ${whereSql} ORDER BY ${orderSql} LIMIT ?`).all(...params, limit) as Array<Record<string, unknown>>).map(rowToSignal)
  }

  getSignal(signalId: string): ImProcessedSignal | undefined {
    const row = this.db.prepare('SELECT * FROM signals WHERE signal_id = ?').get(signalId) as Record<string, unknown> | undefined
    return row ? rowToSignal(row) : undefined
  }

  countUnreadSignals(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM signals WHERE read_at IS NULL').get() as { c: number }).c
  }

  getLatestUnreadDigest(): Record<string, unknown> | null {
    const r = this.db.prepare('SELECT * FROM digests WHERE read_at IS NULL ORDER BY created_at DESC LIMIT 1').get() as Record<string, unknown> | undefined
    if (!r) return null
    const { items_json, ...rest } = r
    return { ...rest, items: JSON.parse(String(items_json ?? '[]')) }
  }

  ackInbox(input: { readonly signalId?: string; readonly digestId?: string; readonly all?: boolean; readonly readAt?: number }): number {
    const ts = input.readAt ?? Date.now() / 1000
    if (input.all) {
      const c1 = Number(this.db.prepare('UPDATE signals SET read_at = ? WHERE read_at IS NULL').run(ts).changes)
      const c2 = Number(this.db.prepare('UPDATE digests SET read_at = ? WHERE read_at IS NULL').run(ts).changes)
      return c1 + c2
    }
    let total = 0
    if (input.signalId?.trim()) total += Number(this.db.prepare('UPDATE signals SET read_at = ? WHERE signal_id = ? AND read_at IS NULL').run(ts, input.signalId.trim()).changes)
    if (input.digestId?.trim()) total += Number(this.db.prepare('UPDATE digests SET read_at = ? WHERE digest_id = ? AND read_at IS NULL').run(ts, input.digestId.trim()).changes)
    return total
  }

  listDigests(limit = 10): Array<Record<string, unknown>> {
    const lim = Math.max(1, Math.min(50, Math.floor(limit)))
    return (this.db.prepare('SELECT * FROM digests ORDER BY created_at DESC LIMIT ?').all(lim) as Array<Record<string, unknown>>).map(r => {
      const { items_json, ...rest } = r
      return { ...rest, items: JSON.parse(String(items_json ?? '[]')) }
    })
  }

  listActiveChats(sinceHours = 24, limit = 30): Array<Record<string, unknown>> {
    const cutoff = Date.now() / 1000 - sinceHours * 3600, lim = Math.max(1, Math.min(100, Math.floor(limit)))
    return this.db.prepare(`
      SELECT platform, chat_id, MAX(chat_name) AS chat_name, COUNT(*) AS total_messages,
             SUM(CASE WHEN is_noise = 0 THEN 1 ELSE 0 END) AS signal_messages, MAX(timestamp) AS last_timestamp
      FROM messages WHERE timestamp >= ? GROUP BY platform, chat_id ORDER BY last_timestamp DESC LIMIT ?
    `).all(cutoff, lim) as Array<Record<string, unknown>>
  }

  stats(): Record<string, unknown> {
    const msgTotal = (this.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c
    const msg24h = (this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE timestamp >= ?').get(Date.now() / 1000 - 86400) as { c: number }).c
    const undigested = (this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE digested = 0 AND is_noise = 0').get() as { c: number }).c
    const sigTotal = (this.db.prepare('SELECT COUNT(*) AS c FROM signals').get() as { c: number }).c
    const unreadSignals = this.countUnreadSignals()
    const digTotal = (this.db.prepare('SELECT COUNT(*) AS c FROM digests').get() as { c: number }).c
    const rows = this.db.prepare('SELECT platform, COUNT(*) AS cnt FROM messages GROUP BY platform').all() as Array<{ platform: string; cnt: number }>
    return {
      messages_total: msgTotal, messages_24h: msg24h, undigested_signal_messages: undigested,
      signals_total: sigTotal, unread_signals: unreadSignals, digests_total: digTotal,
      by_platform: Object.fromEntries(rows.map(r => [r.platform, r.cnt])),
    }
  }
}

function rowToSignal(r: Record<string, unknown>): ImProcessedSignal {
  return {
    signal_id: String(r.signal_id),
    priority: (String(r.priority || 'P1') as 'P0' | 'P1' | 'P2'),
    platform: String(r.platform),
    chat_id: String(r.chat_id),
    chat_name: String(r.chat_name),
    sender: String(r.sender),
    title: String(r.title),
    summary: String(r.summary),
    action_needed: Boolean(r.action_needed),
    suggested_action: String(r.suggested_action ?? ''),
    matched_rules: JSON.parse(String(r.matched_rules ?? '[]')) as string[],
    source_event_ids: JSON.parse(String(r.source_event_ids ?? '[]')) as string[],
    raw_excerpt: String(r.raw_excerpt ?? ''),
    created_at: Number(r.created_at ?? 0),
    updated_at: Number(r.updated_at || r.created_at || 0),
    read_at: typeof r.read_at === 'number' ? r.read_at : null,
    message_count: Number(r.message_count || 1),
    truncated: Boolean(r.truncated),
    media_types: JSON.parse(String(r.media_types ?? '[]')) as string[],
    has_ddl: Boolean(r.has_ddl),
    is_mention: Boolean(r.is_mention),
  }
}

function rowToMsg(r: Record<string, unknown>): Record<string, unknown> {
  return {
    ...r, is_group: Boolean(r.is_group), truncated: Boolean(r.truncated), is_noise: Boolean(r.is_noise), digested: Boolean(r.digested),
    media_types: JSON.parse(String(r.media_types ?? '[]')), urls: JSON.parse(String(r.urls ?? '[]')),
    raw_meta: JSON.parse(String(r.raw_meta ?? '{}')), matched_rules: JSON.parse(String(r.matched_rules ?? '[]')),
  }
}
