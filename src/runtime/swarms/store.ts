/** 蜂群 SQLite 投影存储：规范化 swarms / swarm_members / swarm_posts 表与每群单调 #seq 原子递增。 */
import type { StateStore } from '../../storage/state-store.ts'
import type { SwarmMember, SwarmPost, SwarmRecord, SwarmSummaryView } from './types.ts'

export class SwarmStore {
  private readonly now: () => Date

  constructor(private readonly store: StateStore, now: () => Date = () => new Date()) {
    this.now = now
    this.initSchema()
  }

  private initSchema(): void {
    this.store.atomic(() => {
      this.store.db.exec(`
        CREATE TABLE IF NOT EXISTS swarms (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          data_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_swarms_updated ON swarms(updated_at DESC);

        CREATE TABLE IF NOT EXISTS swarm_members (
          swarm_id TEXT NOT NULL,
          name TEXT NOT NULL,
          thread_id TEXT NOT NULL UNIQUE,
          state TEXT NOT NULL,
          created_at TEXT NOT NULL,
          data_json TEXT NOT NULL,
          PRIMARY KEY (swarm_id, name)
        );
        CREATE INDEX IF NOT EXISTS idx_swarm_members_tid ON swarm_members(thread_id);

        CREATE TABLE IF NOT EXISTS swarm_posts (
          swarm_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          channel TEXT NOT NULL,
          sender TEXT NOT NULL,
          created_at TEXT NOT NULL,
          data_json TEXT NOT NULL,
          PRIMARY KEY (swarm_id, seq)
        );
      `)
    })
  }

  reconcileWorkingOnBoot(): void {
    const rows = this.store.db.prepare("SELECT data_json FROM swarm_members WHERE state = 'working'")
      .all() as Array<{ data_json: string }>
    if (!rows.length) return
    const nowIso = this.now().toISOString()
    this.store.atomic(() => {
      for (const r of rows) {
        const m = JSON.parse(r.data_json) as SwarmMember
        this.upsertMember({ ...m, state: 'waiting', pendingWake: false, updatedAt: nowIso })
      }
    })
  }

  upsertSwarm(rec: SwarmRecord): SwarmRecord {
    const normalized: SwarmRecord = { ...rec, updatedAt: rec.updatedAt || this.now().toISOString() }
    this.store.db.prepare(`
      INSERT INTO swarms (id, workspace_id, status, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        status = excluded.status,
        updated_at = excluded.updated_at,
        data_json = excluded.data_json
    `).run(normalized.id, normalized.workspaceId, normalized.status, normalized.createdAt, normalized.updatedAt, JSON.stringify(normalized))
    return normalized
  }

  getSwarm(id: string): SwarmRecord | undefined {
    const row = this.store.db.prepare('SELECT data_json FROM swarms WHERE id = ?').get(id) as { data_json?: string } | undefined
    return row?.data_json ? (JSON.parse(row.data_json) as SwarmRecord) : undefined
  }

  listSwarms(limit = 100): SwarmRecord[] {
    const cap = Math.max(1, Math.min(300, limit))
    const rows = this.store.db.prepare('SELECT data_json FROM swarms ORDER BY updated_at DESC LIMIT ?')
      .all(cap) as Array<{ data_json: string }>
    return rows.map(r => JSON.parse(r.data_json) as SwarmRecord)
  }

  upsertMember(m: SwarmMember): SwarmMember {
    const normalized: SwarmMember = { ...m, updatedAt: m.updatedAt || this.now().toISOString() }
    this.store.db.prepare(`
      INSERT INTO swarm_members (swarm_id, name, thread_id, state, created_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(swarm_id, name) DO UPDATE SET
        thread_id = excluded.thread_id,
        state = excluded.state,
        data_json = excluded.data_json
    `).run(normalized.swarmId, normalized.name, normalized.threadId, normalized.state, normalized.createdAt, JSON.stringify(normalized))
    return normalized
  }

  getMember(swarmId: string, name: string): SwarmMember | undefined {
    const row = this.store.db.prepare('SELECT data_json FROM swarm_members WHERE swarm_id = ? AND name = ?')
      .get(swarmId, name) as { data_json?: string } | undefined
    return row?.data_json ? (JSON.parse(row.data_json) as SwarmMember) : undefined
  }

  getMemberByThreadId(threadId: string): SwarmMember | undefined {
    const row = this.store.db.prepare('SELECT data_json FROM swarm_members WHERE thread_id = ?')
      .get(threadId) as { data_json?: string } | undefined
    return row?.data_json ? (JSON.parse(row.data_json) as SwarmMember) : undefined
  }

  listMembers(swarmId: string): SwarmMember[] {
    const rows = this.store.db.prepare('SELECT data_json FROM swarm_members WHERE swarm_id = ? ORDER BY created_at ASC, name ASC')
      .all(swarmId) as Array<{ data_json: string }>
    return rows.map(r => JSON.parse(r.data_json) as SwarmMember)
  }

  appendPost(swarmId: string, input: Omit<SwarmPost, 'seq' | 'swarmId'>): { readonly post: SwarmPost; readonly swarm: SwarmRecord } {
    return this.store.atomic(() => {
      const cur = this.getSwarm(swarmId)
      if (!cur) throw Object.assign(new Error(`未找到蜂群: ${swarmId}`), { statusCode: 404 })
      const seq = cur.headSeq + 1
      const post: SwarmPost = { seq, swarmId, ...input }
      this.store.db.prepare(`
        INSERT INTO swarm_posts (swarm_id, seq, channel, sender, created_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(swarmId, seq, post.channel, post.sender, post.createdAt, JSON.stringify(post))
      const swarm = this.upsertSwarm({ ...cur, headSeq: seq, updatedAt: post.createdAt })
      return { post, swarm }
    })
  }

  listPosts(swarmId: string, opts?: { readonly sinceSeq?: number; readonly limit?: number }): SwarmPost[] {
    const since = Number.isFinite(opts?.sinceSeq) && (opts?.sinceSeq ?? 0) > 0 ? Math.floor(opts!.sinceSeq!) : 0
    const limit = Math.max(1, Math.min(500, opts?.limit ?? 100))
    const rows = this.store.db.prepare(
      'SELECT data_json FROM swarm_posts WHERE swarm_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
    ).all(swarmId, since, limit) as Array<{ data_json: string }>
    return rows.map(r => JSON.parse(r.data_json) as SwarmPost)
  }

  getPostsBySeqs(swarmId: string, seqs: readonly number[]): SwarmPost[] {
    const clean = [...new Set(seqs.filter(n => Number.isInteger(n) && n > 0))].slice(0, 20)
    if (!clean.length) return []
    const marks = clean.map(() => '?').join(',')
    const rows = this.store.db.prepare(
      `SELECT data_json FROM swarm_posts WHERE swarm_id = ? AND seq IN (${marks}) ORDER BY seq ASC`,
    ).all(swarmId, ...clean) as Array<{ data_json: string }>
    return rows.map(r => JSON.parse(r.data_json) as SwarmPost)
  }

  getLatestPost(swarmId: string): SwarmPost | undefined {
    const row = this.store.db.prepare('SELECT data_json FROM swarm_posts WHERE swarm_id = ? ORDER BY seq DESC LIMIT 1')
      .get(swarmId) as { data_json?: string } | undefined
    return row?.data_json ? (JSON.parse(row.data_json) as SwarmPost) : undefined
  }

  getSummaryView(swarmId: string): SwarmSummaryView | undefined {
    const swarm = this.getSwarm(swarmId)
    if (!swarm) return undefined
    const members = this.listMembers(swarmId)
    let workingCount = 0
    let waitingCount = 0
    for (const m of members) {
      if (m.state === 'working') workingCount += 1
      else if (m.state === 'waiting') waitingCount += 1
    }
    return { ...swarm, members, workingCount, waitingCount }
  }

  listSummaryViews(limit = 100): SwarmSummaryView[] {
    return this.listSwarms(limit).flatMap(s => {
      const view = this.getSummaryView(s.id)
      return view ? [view] : []
    })
  }
}
