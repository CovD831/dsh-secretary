import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { archiveSandboxArtifacts } from '../scripts/swarm-dogfood-archive.ts'
import {
  emptyClusterLedger, ingestRunClusters, loadClusterLedger, saveClusterLedger, type ProblemCluster,
} from '../src/rsi/index.ts'

const temps: string[] = []
const mkTmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

const mkCluster = (key = 'tool-error:dsh-secretary:bash'): ProblemCluster => ({
  key,
  rootKind: 'gate-contract',
  category: 'worker.tool_error',
  toolName: 'bash',
  attribution: 'wrong_rule',
  loci: [],
  sharedLoci: [],
  workspaces: ['dsh-secretary'],
  ticketIds: ['tk-1'],
  distinctDays: ['2026-12-20'],
  refs: [{ seq: 1, id: 'ev-1' }, { seq: 2, id: 'ev-2' }],
  explainedSymptoms: [],
  features: {
    entryPointCount: 1, oneHopFileCount: 1, sharedLocusCount: 0,
    deterministicOracle: true, safetyDirection: 'neutral',
    distinctWorkspaces: 1, distinctTickets: 1, distinctDays: 1, maxRetryCount: 1, explainedSymptomCount: 0,
  },
  qualifiesForRung1: true,
})

describe('v7.9.2 iteration discipline & RSI anti-recurrence infrastructure', () => {
  it('archives m0, sessions, server.log and sqlite with secret redaction and prunes older waves', () => {
    const root = mkTmp('v79-arch-')
    const runDir = join(root, 'run'), stateDir = join(runDir, 'state'), archiveRoot = join(root, 'archives')
    mkdirSync(join(stateDir, 'memory', 'm0'), { recursive: true })
    mkdirSync(join(stateDir, 'sessions'), { recursive: true })
    for (let w = 1; w <= 11; w += 1) mkdirSync(join(archiveRoot, `w${w}-s1`), { recursive: true })

    const rawSk = 'sk-proj-TestSecretKey9876543210abcd'
    const rawBearer = 'Bearer tok_live_SuperSecretToken999'
    const rawApiKey = 'secret_val_99887766'
    writeFileSync(join(stateDir, 'memory', 'm0', '2026-12-20.jsonl'), `${JSON.stringify({ seq: 1, payload: { token: rawApiKey, msg: rawBearer } })}\n`)
    writeFileSync(join(stateDir, 'sessions', 'sec.jsonl'), `${JSON.stringify({ type: 'message', apiKey: rawSk, text: 'hello' })}\n`)
    writeFileSync(join(runDir, 'server.log'), `boot ok\nAuthorization: ${rawBearer}\nkey=${rawSk}\n`)

    const db = new DatabaseSync(join(stateDir, 'state.sqlite'))
    try {
      db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, secret TEXT); CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT);')
      db.prepare('INSERT INTO tasks (id, secret) VALUES (?, ?)').run('tk-1', rawSk)
      db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('th-1', 'normal title')
    } finally {
      db.close()
    }

    const res = archiveSandboxArtifacts({ wave: 12, slot: 1, runDir, stateDir, archiveRoot, keepWaves: 10 })
    expect(res.filesArchived).toBe(4)
    expect(res.redactedCount).toBeGreaterThanOrEqual(4)
    expect(res.prunedWaves).toEqual([1, 2])
    expect(existsSync(join(archiveRoot, 'w1-s1'))).toBe(false)
    expect(existsSync(join(archiveRoot, 'w2-s1'))).toBe(false)
    expect(existsSync(join(archiveRoot, 'w3-s1'))).toBe(true)

    const archivedFiles = [
      readFileSync(join(res.archiveDir, 'm0', '2026-12-20.jsonl'), 'utf8'),
      readFileSync(join(res.archiveDir, 'sessions', 'sec.jsonl'), 'utf8'),
      readFileSync(join(res.archiveDir, 'server.log'), 'utf8'),
      readFileSync(join(res.archiveDir, 'state-snapshot.json'), 'utf8'),
    ]
    for (const content of archivedFiles) {
      expect(content).not.toContain(rawSk)
      expect(content).not.toContain(rawBearer)
      expect(content).not.toContain(rawApiKey)
    }
    expect(archivedFiles.join('\n')).toContain('[REDACTED]')
  })

  it('harness record-fix marks clustered bucket fixed and auto-reopens to T2_heavy_causal upon recurrence', () => {
    const dir = mkTmp('v79-recfix-')
    const ledgerPath = join(dir, 'ledger.json')
    let ledger = ingestRunClusters(emptyClusterLedger('2026-12-20T00:00:00Z'), { runId: 'w5-s1', clusters: [mkCluster()] })
    const bucketId = ledger.buckets[0]!.id
    expect(ledger.buckets[0]!.status).toBe('clustered')
    expect(ledger.buckets[0]!.tier).toBe('T1_light_single_pass')
    saveClusterLedger(ledgerPath, ledger)

    const bad = spawnSync(process.execPath, ['scripts/swarm-dogfood-harness.ts', 'record-fix', `--ledger=${ledgerPath}`], { encoding: 'utf8' })
    expect(bad.status).toBe(2)

    const out = execFileSync(process.execPath, [
      'scripts/swarm-dogfood-harness.ts', 'record-fix',
      `--ledger=${ledgerPath}`, `--buckets=${bucketId}`, '--commit=672134d', '--fix-id=fix-w5',
    ], { encoding: 'utf8' })
    expect(JSON.parse(out)).toMatchObject({ ok: true, resolvedCount: 1, activeBuckets: 0 })

    ledger = loadClusterLedger(ledgerPath)
    expect(ledger.buckets[0]!.status).toBe('fixed')
    expect(ledger.buckets[0]!.lastFixCommit).toBe('672134d')

    ledger = ingestRunClusters(ledger, { runId: 'w6-s1', clusters: [mkCluster()] })
    expect(ledger.buckets[0]!.status).toBe('reopened')
    expect(ledger.buckets[0]!.reopenedCount).toBe(1)
    expect(ledger.buckets[0]!.tier).toBe('T2_heavy_causal')
  })

  it('check-repo-guards.mjs enforces required mechanism fields and real falsification test paths (red -> green)', () => {
    const dir = mkTmp('v79-guards-')
    const missingField = join(dir, 'missing-cost.md')
    writeFileSync(missingField, `## [MECH-901] 缺代价项
- **状态**: active
- **动作**: Add
- **来源**: wave5
- **根因契约**: test contract
- **提升了什么**: speed
- **证伪单测**: \`tests/v7-cluster-ledger.spec.ts\`
- **淘汰条件**: obsolete
`)
    const r1 = spawnSync(process.execPath, ['scripts/check-repo-guards.mjs', `--ledger=${missingField}`], { encoding: 'utf8' })
    expect(r1.status).toBe(1)
    expect(r1.stderr).toContain('LEDGER_MISSING_FIELD(MECH-901): 损害与代价')

    const missingTest = join(dir, 'missing-test.md')
    writeFileSync(missingTest, `## [MECH-902] 假单测路径
- **状态**: active
- **动作**: Tighten
- **来源**: wave5
- **根因契约**: test contract
- **提升了什么**: speed
- **损害与代价**: none
- **证伪单测**: \`tests/definitely-missing-xyz.spec.ts\`
- **淘汰条件**: obsolete
`)
    const r2 = spawnSync(process.execPath, ['scripts/check-repo-guards.mjs', `--ledger=${missingTest}`], { encoding: 'utf8' })
    expect(r2.status).toBe(1)
    expect(r2.stderr).toContain('LEDGER_MISSING_TEST(MECH-902)')

    const validLedger = join(dir, 'valid.md')
    writeFileSync(validLedger, `## [MECH-903] 合法条目
- **状态**: active
- **动作**: Tighten
- **来源**: wave5
- **根因契约**: hub shell filter
- **提升了什么**: zero hub over-merging
- **损害与代价**: static shell list
- **证伪单测**: \`tests/v7-cluster-ledger.spec.ts\`
- **淘汰条件**: AST locus distance
`)
    const g1 = spawnSync(process.execPath, ['scripts/check-repo-guards.mjs', `--ledger=${validLedger}`], { encoding: 'utf8' })
    expect(g1.status).toBe(0)
    expect(g1.stdout).toContain('[check-repo-guards] OK')
  })
})
