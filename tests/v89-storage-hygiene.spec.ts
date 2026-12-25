import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertNotDshOrEnvPath, cleanExternalHygieneItems, DAY_MS } from '../src/runtime/storage-hygiene-external.ts'
import { cleanStorageHygiene, scanStorageHygiene } from '../src/runtime/storage-hygiene.ts'
import type { SpineDraft } from '../src/spine/types.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { ThreadStore } from '../src/storage/thread-store.ts'

const temps: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
function writeAged(filePath: string, content: string | Buffer, ageMs: number, nowMs: number): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content)
  const ts = new Date(nowMs - ageMs)
  utimesSync(filePath, ts, ts)
}
const sha = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('storage hygiene engine', () => {
  it('rejects ~/.dsh and .env paths immediately', async () => {
    const fakeHome = makeTemp('dsh-hyg-home-')
    expect(() => assertNotDshOrEnvPath(join(fakeHome, '.dsh', 'config.json'), fakeHome)).toThrow(/\.dsh/)
    expect(() => assertNotDshOrEnvPath(join(fakeHome, '.dsh'), fakeHome)).toThrow(/\.dsh/)
    expect(() => assertNotDshOrEnvPath(join(fakeHome, 'proj', '.env'), fakeHome)).toThrow(/\.env/)
    expect(() => assertNotDshOrEnvPath(join(fakeHome, 'proj', '.env.local'), fakeHome)).toThrow(/\.env/)
    expect(() => assertNotDshOrEnvPath(join(fakeHome, 'proj', '.envrc'), fakeHome)).toThrow(/\.env/)
    await expect(scanStorageHygiene({ stateDir: join(fakeHome, '.dsh'), homeDir: fakeHome })).rejects.toThrow(/\.dsh/)
    await expect(cleanStorageHygiene({ stateDir: join(fakeHome, '.dsh'), homeDir: fakeHome, dryRun: false })).rejects.toThrow(/\.dsh/)
    const safeFile = join(fakeHome, 'proj', 'notes.md')
    mkdirSync(join(fakeHome, 'proj'), { recursive: true })
    writeFileSync(safeFile, 'ok')
    expect(() => assertNotDshOrEnvPath(safeFile, fakeHome)).not.toThrow()
  })

  it('packs memory git loose objects without mutating M0/M1 truth files', async () => {
    const stateDir = makeTemp('dsh-hyg-mem-')
    const homeDir = makeTemp('dsh-hyg-h-')
    const memDir = join(stateDir, 'memory')
    mkdirSync(join(memDir, 'm0'), { recursive: true })
    mkdirSync(join(memDir, 'm1'), { recursive: true })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: memDir, stdio: 'pipe' })
    git('init')
    git('config', 'user.name', 'test')
    git('config', 'user.email', 'test@local')
    const m0Path = join(memDir, 'm0', '2026-01-01.jsonl')
    const m1Path = join(memDir, 'm1', 'profile.md')
    writeFileSync(m0Path, '{"seq":1,"id":"e1"}\n')
    writeFileSync(m1Path, '# Profile\nImmutable fact.\n')
    for (let i = 0; i < 18; i++) {
      writeFileSync(join(memDir, 'm1', `note-${i}.md`), `note-${i}-${'x'.repeat(300)}\n`)
      git('add', '.')
      git('commit', '-m', `c-${i}`)
    }
    const m0HashBefore = sha(readFileSync(m0Path))
    const m1HashBefore = sha(readFileSync(m1Path))

    const report = await scanStorageHygiene({ stateDir, homeDir })
    expect(report.memoryLooseObjects).toBeGreaterThan(32)

    const drafts: SpineDraft[] = []
    const res = await cleanStorageHygiene({
      stateDir, homeDir, dryRun: false, categories: ['memory-git'],
      appender: { append: d => { drafts.push(d); return { seq: drafts.length, id: d.id } } },
    })
    expect(res.memoryGitPacked).toBe(true)
    expect(res.memoryLooseObjectsAfter).toBeLessThan(res.memoryLooseObjectsBefore)
    expect(sha(readFileSync(m0Path))).toBe(m0HashBefore)
    expect(sha(readFileSync(m1Path))).toBe(m1HashBefore)
    expect(drafts.some(d => d.type === 'storage.cleaned' && d.stream === 'system:storage')).toBe(true)
  })

  it('checkpoints SQLite WAL and optionally runs VACUUM', async () => {
    const stateDir = makeTemp('dsh-hyg-sql-')
    const homeDir = makeTemp('dsh-hyg-h-')
    const store = new StateStore(join(stateDir, 'state.sqlite'))
    try {
      for (let i = 0; i < 120; i++) store.setRaw(`k-${i}`, 'v'.repeat(4096))
      for (let i = 0; i < 120; i++) store.delete(`k-${i}`)
      const before = await scanStorageHygiene({ stateDir, homeDir, store })
      expect(before.sqliteBytes).toBeGreaterThan(0)
      const res = await cleanStorageHygiene({
        stateDir, homeDir, store, dryRun: false, categories: ['sqlite'], vacuumSqlite: true,
      })
      expect(res.sqliteCheckpointed).toBe(true)
      expect(res.sqliteVacuumed).toBe(true)
      expect(res.errors).toEqual([])
      const after = await scanStorageHygiene({ stateDir, homeDir, store })
      expect(after.sqliteWalBytes).toBe(0)
      expect(after.sqliteBytes).toBeLessThan(before.sqliteBytes)
    } finally { store.close() }
  })

  it('protects active sessions, referenced attachments, named spaces, and imported sessions', async () => {
    const stateDir = makeTemp('dsh-hyg-prot-')
    const homeDir = makeTemp('dsh-hyg-h-')
    const now = new Date('2026-12-25T12:00:00Z')
    const nowMs = now.getTime()
    const store = new StateStore(join(stateDir, 'state.sqlite'))
    try {
      const threads = new ThreadStore(store)
      const activeSess = join(stateDir, 'sessions', 'th-live.jsonl')
      const oldSess = join(stateDir, 'sessions', 'old-ended.jsonl')
      writeAged(activeSess, '{"t":1}\n', 30 * DAY_MS, nowMs)
      writeAged(oldSess, '{"t":2}\n', 30 * DAY_MS, nowMs)
      threads.upsertThread({
        id: 'th-live', title: 'Live', harness: 'claude', editMode: 'in-place',
        workDir: stateDir, status: 'idle', canSteer: false, sessionFile: activeSess,
        importedFrom: { provider: 'claude', sessionId: 'imp-sess-1', importedAt: now.toISOString() },
        createdAt: now.toISOString(), updatedAt: now.toISOString(),
      })
      threads.appendItem('th-live', {
        id: 'm1', kind: 'user_message', createdAt: now.toISOString(), text: 'hi',
        attachments: [{ id: 'att-keep1234', name: 'a.png', mimeType: 'image/png', size: 4, url: '/api/attachments/att-keep1234' }],
      })

      writeAged(join(stateDir, 'attachments', 'att-keep1234.png'), 'keep', 3 * DAY_MS, nowMs)
      writeAged(join(stateDir, 'attachments', 'att-keep1234.json'), '{}', 3 * DAY_MS, nowMs)
      writeAged(join(stateDir, 'attachments', 'att-drop9999.png'), 'drop', 3 * DAY_MS, nowMs)
      writeAged(join(stateDir, 'spaces', 'my-named', 'a.txt'), 'named', 30 * DAY_MS, nowMs)
      writeAged(join(stateDir, 'spaces', 'th-live', 'a.txt'), 'live', 30 * DAY_MS, nowMs)
      writeAged(join(stateDir, 'spaces', 'th-orphan', 'a.txt'), 'dead', 30 * DAY_MS, nowMs)
      writeAged(join(homeDir, '.claude', 'projects', 'p', 'imp-sess-1.jsonl'), '{"sessionId":"imp-sess-1"}\n', 30 * DAY_MS, nowMs)

      const res = await cleanStorageHygiene({
        stateDir, homeDir, store, now, dryRun: false,
        ownedSettledSessionIds: new Set(['imp-sess-1']),
        namedWorkspaceIds: new Set(['my-named']),
      })
      expect(existsSync(activeSess)).toBe(true)
      expect(existsSync(oldSess)).toBe(false)
      expect(existsSync(join(stateDir, 'attachments', 'att-keep1234.png'))).toBe(true)
      expect(existsSync(join(stateDir, 'attachments', 'att-drop9999.png'))).toBe(false)
      expect(existsSync(join(stateDir, 'spaces', 'my-named'))).toBe(true)
      expect(existsSync(join(stateDir, 'spaces', 'th-live'))).toBe(true)
      expect(existsSync(join(stateDir, 'spaces', 'th-orphan'))).toBe(false)
      expect(existsSync(join(homeDir, '.claude', 'projects', 'p', 'imp-sess-1.jsonl'))).toBe(true)
      expect(res.removedIds).toContain('session:old-ended.jsonl')
      expect(res.removedIds).toContain('orphan:spaces:th-orphan')
    } finally { store.close() }
  })

  it('enforces managed vs external provenance, confirmExternal gate, symlink safety, and TOCTOU guard', async () => {
    const stateDir = makeTemp('dsh-hyg-ext-s-')
    const homeDir = makeTemp('dsh-hyg-ext-h-')
    const now = new Date('2026-12-25T12:00:00Z')
    const nowMs = now.getTime()

    const managedClaude = join(homeDir, '.claude', 'projects', 'proj', 'owned-1.jsonl')
    const extClaude = join(homeDir, '.claude', 'projects', 'proj', 'native-1.jsonl')
    const extCodex = join(homeDir, '.codex', 'sessions', '2026', 'rollout-codex-1.jsonl')
    const agLogs = join(homeDir, '.gemini', 'antigravity', 'brain', 'conv-old', '.system_generated', 'logs', 'a.log')
    const agActiveLogs = join(homeDir, '.gemini', 'antigravity', 'brain', 'conv-active', '.system_generated', 'logs', 'old.log')
    const agActiveArtifact = join(homeDir, '.gemini', 'antigravity', 'brain', 'conv-active', 'fresh.md')
    const credFile = join(homeDir, '.gemini', 'oauth_creds.json')

    writeAged(managedClaude, '{"sessionId":"owned-1"}\n', 10 * DAY_MS, nowMs)
    writeAged(extClaude, '{"sessionId":"native-1"}\n', 20 * DAY_MS, nowMs)
    writeAged(extCodex, '{"type":"session_meta","payload":{"id":"codex-1"}}\n', 20 * DAY_MS, nowMs)
    writeAged(agLogs, 'old log', 20 * DAY_MS, nowMs)
    writeAged(agActiveLogs, 'old log', 20 * DAY_MS, nowMs)
    writeAged(agActiveArtifact, 'fresh', 2 * DAY_MS, nowMs)
    writeAged(credFile, '{}', 90 * DAY_MS, nowMs)

    const outside = makeTemp('dsh-hyg-out-')
    const outsideTarget = join(outside, 'secret.jsonl')
    writeAged(outsideTarget, 'keep', 30 * DAY_MS, nowMs)
    symlinkSync(outsideTarget, join(homeDir, '.claude', 'projects', 'proj', 'sym.jsonl'))

    const scan = await scanStorageHygiene({
      stateDir, homeDir, now, ownedSettledSessionIds: new Set(['owned-1']),
    })
    const mItem = scan.items.find(i => i.sessionId === 'owned-1')
    const eItem = scan.items.find(i => i.sessionId === 'native-1')
    const agItem = scan.items.find(i => i.sessionId === 'conv-old')
    expect(mItem?.provenance).toBe('managed')
    expect(mItem?.safeAuto).toBe(true)
    expect(eItem?.provenance).toBe('external')
    expect(eItem?.safeAuto).toBe(false)
    expect(agItem?.provenance).toBe('external')
    expect(scan.items.some(i => i.sessionId === 'conv-active')).toBe(false)
    expect(scan.items.some(i => i.path.endsWith('sym.jsonl'))).toBe(false)

    await expect(cleanStorageHygiene({
      stateDir, homeDir, now, dryRun: false, includeExternal: true, confirmExternal: false,
    })).rejects.toMatchObject({ statusCode: 400 })

    const managedRes = await cleanStorageHygiene({
      stateDir, homeDir, now, dryRun: false, ownedSettledSessionIds: new Set(['owned-1']),
    })
    expect(managedRes.removedIds).toContain('ext:claude:managed:owned-1')
    expect(existsSync(managedClaude)).toBe(false)
    expect(existsSync(extClaude)).toBe(true)
    expect(existsSync(extCodex)).toBe(true)
    expect(existsSync(agLogs)).toBe(true)
    expect(existsSync(credFile)).toBe(true)

    const codexItem = scan.items.find(i => i.sessionId === 'codex-1')!
    expect(codexItem?.provenance).toBe('external')
    const recentTs = new Date(nowMs - 2 * 60 * 1000)
    utimesSync(extCodex, recentTs, recentTs)
    const toctouRes = cleanExternalHygieneItems({
      items: [codexItem], homeDir, dryRun: false, includeExternal: true, confirmExternal: true, now,
    })
    expect(toctouRes.skippedIds).toContain(codexItem.id)
    expect(existsSync(extCodex)).toBe(true)

    const symSwapPath = join(homeDir, '.claude', 'projects', 'proj', 'sym-swap.jsonl')
    symlinkSync(outsideTarget, symSwapPath)
    const symRes = cleanExternalHygieneItems({
      items: [{ ...eItem!, id: 'ext:claude:external:sym-swap', path: symSwapPath }],
      homeDir, dryRun: false, includeExternal: true, confirmExternal: true, now,
    })
    expect(symRes.skippedIds).toContain('ext:claude:external:sym-swap')
    expect(symRes.errors.length).toBeGreaterThan(0)
    expect(existsSync(outsideTarget)).toBe(true)

    const extRes = await cleanStorageHygiene({
      stateDir, homeDir, now, dryRun: false, includeExternal: true, confirmExternal: true,
    })
    expect(extRes.removedIds).toContain('ext:claude:external:native-1')
    expect(existsSync(extClaude)).toBe(false)
    expect(existsSync(agLogs)).toBe(false)
    expect(existsSync(extCodex)).toBe(true)
    expect(existsSync(outsideTarget)).toBe(true)
    expect(existsSync(credFile)).toBe(true)
  })
})
