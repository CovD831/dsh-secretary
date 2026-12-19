/** 沙盒轨迹脱敏归档工具：在 collect 清理 /tmp 前保存脱敏后的 M0 分片、会话日志、服务日志与状态快照，并滚动清理旧波次。 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { redactValue } from '../src/spine/redact.ts'

export interface ArchiveSandboxOpts {
  readonly wave: number; readonly slot: number; readonly runDir: string
  readonly stateDir: string; readonly archiveRoot: string; readonly keepWaves?: number
}
export interface ArchiveSandboxResult {
  readonly archiveDir: string; readonly filesArchived: number
  readonly redactedCount: number; readonly prunedWaves: readonly number[]
}

const MAX_LOG_BYTES = 256 * 1024, MAX_LOG_LINES = 500
const SNAPSHOT_TABLES = ['tasks', 'threads', 'rulings', 'feed'] as const

function walkJsonlFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walkJsonlFiles(abs))
    else if (ent.isFile() && ent.name.endsWith('.jsonl')) out.push(abs)
  }
  return out.sort()
}

function redactJsonlFile(src: string, dst: string): number {
  let count = 0
  const out = readFileSync(src, 'utf8').split(/\r?\n/).map(ln => {
    if (!ln.trim()) return ''
    try {
      const r = redactValue(JSON.parse(ln)); count += r.redacted.length; return JSON.stringify(r.value)
    } catch {
      const r = redactValue(ln); count += r.redacted.length; return String(r.value)
    }
  }).join('\n')
  mkdirSync(join(dst, '..'), { recursive: true })
  writeFileSync(dst, out, 'utf8')
  return count
}

function redactServerLog(src: string, dst: string): { wrote: boolean; redactedCount: number } {
  if (!existsSync(src)) return { wrote: false, redactedCount: 0 }
  const tail = readFileSync(src, 'utf8').split(/\r?\n/).slice(-MAX_LOG_LINES).join('\n')
  const r = redactValue(tail.length > MAX_LOG_BYTES ? tail.slice(-MAX_LOG_BYTES) : tail)
  writeFileSync(dst, String(r.value), 'utf8')
  return { wrote: true, redactedCount: r.redacted.length }
}

function snapshotSqlite(dbPath: string, dst: string): { wrote: boolean; redactedCount: number } {
  if (!existsSync(dbPath)) return { wrote: false, redactedCount: 0 }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const existing = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>).map(r => r.name))
    const snap: Record<string, unknown[]> = {}
    let redactedCount = 0
    for (const table of SNAPSHOT_TABLES) {
      if (!existing.has(table)) continue
      const r = redactValue(db.prepare(`SELECT * FROM "${table}" LIMIT 200`).all())
      redactedCount += r.redacted.length
      snap[table] = r.value as unknown[]
    }
    writeFileSync(dst, `${JSON.stringify(snap, null, 2)}\n`, 'utf8')
    return { wrote: true, redactedCount }
  } finally {
    db.close()
  }
}

function pruneOldWaves(archiveRoot: string, keepWaves: number): number[] {
  if (!existsSync(archiveRoot)) return []
  const waveNums = new Set<number>()
  const parsed = readdirSync(archiveRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => {
    const m = /^w(\d+)-s\d+$/.exec(e.name)
    const wave = m ? Number(m[1]) : NaN
    if (Number.isFinite(wave)) waveNums.add(wave)
    return { name: e.name, wave }
  })
  const kept = new Set([...waveNums].sort((a, b) => b - a).slice(0, Math.max(1, keepWaves)))
  const pruned = new Set<number>()
  for (const item of parsed) {
    if (!Number.isFinite(item.wave) || kept.has(item.wave)) continue
    rmSync(join(archiveRoot, item.name), { recursive: true, force: true })
    pruned.add(item.wave)
  }
  return [...pruned].sort((a, b) => a - b)
}

export function archiveSandboxArtifacts(opts: ArchiveSandboxOpts): ArchiveSandboxResult {
  const archiveDir = join(opts.archiveRoot, `w${opts.wave}-s${opts.slot}`)
  mkdirSync(archiveDir, { recursive: true })
  let filesArchived = 0, redactedCount = 0

  const m0Root = join(opts.stateDir, 'memory', 'm0')
  for (const src of walkJsonlFiles(m0Root)) {
    redactedCount += redactJsonlFile(src, join(archiveDir, 'm0', relative(m0Root, src))); filesArchived += 1
  }
  const sessRoot = join(opts.stateDir, 'sessions')
  for (const src of walkJsonlFiles(sessRoot)) {
    redactedCount += redactJsonlFile(src, join(archiveDir, 'sessions', relative(sessRoot, src))); filesArchived += 1
  }
  const logRes = redactServerLog(join(opts.runDir, 'server.log'), join(archiveDir, 'server.log'))
  if (logRes.wrote) { filesArchived += 1; redactedCount += logRes.redactedCount }
  const sqlRes = snapshotSqlite(join(opts.stateDir, 'state.sqlite'), join(archiveDir, 'state-snapshot.json'))
  if (sqlRes.wrote) { filesArchived += 1; redactedCount += sqlRes.redactedCount }
  const findingsSrc = join(opts.runDir, 'findings.json')
  if (existsSync(findingsSrc)) { copyFileSync(findingsSrc, join(archiveDir, 'findings.json')); filesArchived += 1 }

  writeFileSync(join(archiveDir, 'manifest.json'), `${JSON.stringify({
    wave: opts.wave, slot: opts.slot, archivedAt: new Date().toISOString(), filesArchived, redactedCount,
  }, null, 2)}\n`, 'utf8')
  const prunedWaves = pruneOldWaves(opts.archiveRoot, opts.keepWaves ?? 10)
  return { archiveDir, filesArchived, redactedCount, prunedWaves }
}
