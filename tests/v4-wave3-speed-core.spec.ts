import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { sliceWorkspaceContext } from '../src/context/slicer.ts'
import { MemoryFtsIndex } from '../src/memory/fts-index.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { WorkItemManager } from '../src/runtime/work-items.ts'
import { TaskRunner } from '../src/runtime/workers.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { PiSessionTraceStore } from '../src/trace/pi-adapter.ts'
import { copyCowDependencies } from '../src/workspaces/worktree.ts'

const temps: string[] = []
const runners: TaskRunner[] = []
const stores: StateStore[] = []

afterEach(async () => {
  while (runners.length) await runners.pop()!.shutdown()
  while (stores.length) stores.pop()!.close()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

const mkTmp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

const git = (args: string[], cwd: string): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

describe('Wave 3 core execution latency & safety wins', () => {
  it('(a) coding WorkItem with acceptance command runs that command ONCE on settle (not twice)', async () => {
    const root = mkTmp('w3-acc-once-')
    const repo = join(root, 'repo')
    const bin = join(root, 'bin')
    const stateDir = join(root, 'state')
    mkdirSync(join(repo, 'src'), { recursive: true })
    mkdirSync(bin, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const ok = 1\n')
    writeFileSync(
      join(repo, 'check-once.js'),
      "const fs = require('fs'); fs.appendFileSync('.acc-runs.log', 'run\\n'); process.exit(fs.existsSync('src/feature.js') ? 0 : 1)\n",
    )
    git(['init', '-b', 'main'], repo)
    git(['config', 'user.email', 't@l'], repo)
    git(['config', 'user.name', 'T'], repo)
    git(['add', '-A'], repo)
    git(['commit', '-m', 'init'], repo)

    const cli = join(bin, 'claude-once')
    writeFileSync(cli, `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync('src/feature.js', 'exports.ok = true;\\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-once' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-once', result: 'done' }));
`)
    chmodSync(cli, 0o755)

    const store = new StateStore(join(stateDir, 'state.sqlite'))
    stores.push(store)
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const appender = createSpineAppender(store, { kick: () => {} })
    const providers = await ProviderManager.create(stateDir)
    const settings: Partial<Settings> = {
      workspaces: [{
        id: 'ws1',
        repository: repo,
        baseBranch: 'main',
        branchPrefix: 'sec/',
        isolation: 'I2',
        editMode: 'worktree',
        verifyCommands: ['node check-once.js'],
      }],
      harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: cli } } },
    }
    const workItems = new WorkItemManager(store, bus)
    const runner = new TaskRunner({
      stateDir,
      sessionsDir: join(stateDir, 'sessions'),
      memoryDir: join(stateDir, 'memory'),
      store,
      appender,
      bus,
      providers,
      rulings: new RulingManager(store, appender, bus),
      getSettings: () => SettingsSchema.parse(settings),
      getDiffReviewStage: () => 'disabled',
      workItems,
    })
    runners.push(runner)

    const wi = workItems.create({
      title: 'once',
      acceptance: { items: [{ id: 'c1', criterion: 'once', command: 'node check-once.js' }] },
    })
    const task = await runner.start({ mode: 'coding', title: 'once', prompt: 'add feature', workspaceId: 'ws1', workItemId: wi.id })
    const final = (await runner.waitFor(task.id))!
    expect(final.status).toBe('completed')
    // 1 run during freeze baseline probe (pre-edit) + 1 run in acceptanceGate (post-edit) = 2 total, NOT 3 (no duplicate in worker-guard)
    const runs = readFileSync(join(final.workDir, '.acc-runs.log'), 'utf8').trim().split('\n')
    expect(runs).toHaveLength(2)
  }, 60_000)

  it('(b) slicer.ts uses git grep fast path when rgBin is invalid', async () => {
    const repo = mkTmp('w3-slicer-git-')
    mkdirSync(join(repo, 'src'), { recursive: true })
    mkdirSync(join(repo, 'tests'), { recursive: true })
    writeFileSync(join(repo, 'src', 'alpha.ts'), 'export function magicTarget(x: number): number { return x + 1 }\n')
    writeFileSync(join(repo, 'src', 'beta.ts'), "import { magicTarget } from './alpha.ts'\nexport const v = magicTarget(2)\n")
    writeFileSync(join(repo, 'tests', 'alpha.spec.ts'), "import { magicTarget } from '../src/alpha.ts'\ntest('m', () => magicTarget(1))\n")
    git(['init', '-b', 'main'], repo)
    git(['config', 'user.email', 't@l'], repo)
    git(['config', 'user.name', 'T'], repo)
    git(['add', '-A'], repo)
    git(['commit', '-m', 'init'], repo)

    const slice = await sliceWorkspaceContext({
      workspaceRoot: repo,
      entryFiles: ['src/alpha.ts'],
      rgBin: 'nonexistent-rg-binary',
    })
    expect(slice.usedFallback).toBe(false)
    expect(slice.fallbackReason).toBeUndefined()
    expect(slice.callSites.some(c => c.file === 'src/beta.ts' && c.text.includes('magicTarget'))).toBe(true)
    expect(slice.relatedTests).toContain('tests/alpha.spec.ts')
  })

  it('(c) copyCowDependencies scrubs nested .env* and escaped symlinks via find fast path', async () => {
    const root = mkTmp('w3-cow-scrub-')
    const repo = join(root, 'repo')
    const target = join(root, 'wt')
    const outside = join(root, 'outside')
    mkdirSync(join(repo, 'node_modules', 'pkg', 'sub'), { recursive: true })
    mkdirSync(target, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    writeFileSync(join(repo, 'node_modules', 'pkg', 'sub', '.env.local'), 'SECRET=1\n')
    writeFileSync(join(outside, 'secret.txt'), 'nope')
    symlinkSync(join(outside, 'secret.txt'), join(repo, 'node_modules', 'pkg', 'escaped-link'))
    symlinkSync(join(repo, 'node_modules', 'pkg', 'index.js'), join(repo, 'node_modules', 'pkg', 'ok-link'))

    const copied = await copyCowDependencies(repo, target, ['node_modules'])
    expect(copied).toEqual(['node_modules'])
    expect(existsSync(join(target, 'node_modules', 'pkg', 'index.js'))).toBe(true)
    expect(existsSync(join(target, 'node_modules', 'pkg', 'ok-link'))).toBe(true)
    expect(existsSync(join(target, 'node_modules', 'pkg', 'sub', '.env.local'))).toBe(false)
    expect(existsSync(join(target, 'node_modules', 'pkg', 'escaped-link'))).toBe(false)
  })

  it('(d) PiSessionTraceStore evicts LRU entries past cap and listSessions reads header only', async () => {
    const dir = mkTmp('w3-trace-lru-')
    for (let i = 0; i < 20; i++) {
      const id = `sess-${String(i).padStart(2, '0')}`
      const lines = [
        JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-12-13T00:00:00Z', cwd: '/tmp/ws' }),
        JSON.stringify({ type: 'message', id: `m-${i}`, timestamp: '2026-12-13T00:00:01Z', message: { role: 'user', content: `hello ${i}` } }),
      ]
      writeFileSync(join(dir, `${id}.jsonl`), lines.join('\n') + '\n')
    }
    const store = new PiSessionTraceStore(dir)
    const listed = store.listSessions()
    expect(listed).toHaveLength(20)
    expect(listed[0]?.sessionId).toBe('sess-00')
    expect((store as unknown as { cache: Map<string, unknown> }).cache.size).toBe(0)

    for (let i = 0; i < 20; i++) {
      const evs = await store.readAll(`sess-${String(i).padStart(2, '0')}`)
      expect(evs?.length).toBeGreaterThan(0)
    }
    expect((store as unknown as { cache: Map<string, unknown> }).cache.size).toBe(16)
  })

  it('(e) MemoryFtsIndex opens with WAL mode and survives concurrent search + rebuild', async () => {
    const root = mkTmp('w3-fts-wal-')
    const memoryDir = join(root, 'memory')
    const dbPath = join(root, 'fts.sqlite')
    mkdirSync(join(memoryDir, 'm1'), { recursive: true })
    writeFileSync(
      join(memoryDir, 'm1', 'prefs.md'),
      `---\nlayer: m1\ntopic: prefs\n---\n\n- id: fact-1\n  statement: User prefers concise TypeScript solutions\n  clearance: public\n  status: active\n  confidence: 0.9\n  createdAt: 2026-12-13T00:00:00Z\n  sourceRef:\n    seq: 1\n    id: ev-1\n`,
    )
    const idx = new MemoryFtsIndex({ memoryDir, dbPath })
    await idx.open()
    const checkDb = new DatabaseSync(dbPath)
    const mode = checkDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
    checkDb.close()
    expect(mode.journal_mode.toLowerCase()).toBe('wal')

    const caller = { role: 'secretary' as const, maxClearance: 'private' as const }
    const results = await Promise.all([
      idx.rebuild(),
      idx.search('TypeScript', caller),
      idx.rebuild(),
      idx.search('concise', caller),
      idx.search('solutions', caller),
    ])
    expect(results[1].usedFallback).toBe(false)
    expect(results[3].usedFallback).toBe(false)
    idx.close()
  })
})
