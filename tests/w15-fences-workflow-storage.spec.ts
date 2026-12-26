import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { isUnmeasuredExit } from '../src/runtime/acceptance-freeze.ts'
import { ConnectorVault } from '../src/runtime/connectors/vault.ts'
import { buildEgoBrowserWorkerTools, EgoBrowserRunner } from '../src/runtime/ego-browser/index.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { buildInterconnectSecretaryTools, PeerEnvoyStore } from '../src/runtime/interconnect/index.ts'
import { RulingManager, type RulingRecord } from '../src/runtime/rulings.ts'
import { classifyToolRisk } from '../src/runtime/sandbox.ts'
import { DAY_MS, scanExternalHarnessBloat } from '../src/runtime/storage-hygiene-external.ts'
import { probeWatchItem } from '../src/runtime/watch-probes.ts'
import { WatchManager } from '../src/runtime/watches.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function writeAged(filePath: string, content: string, ageMs: number, nowMs: number): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content)
  const ts = new Date(nowMs - ageMs)
  utimesSync(filePath, ts, ts)
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# demo\n')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

function writeMockClaude(dir: string): string {
  const fp = join(dir, 'mock-claude-w15.mjs')
  writeFileSync(fp, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('mock-claude 1.0.0'); process.exit(0) }
appendFileSync(join(process.cwd(), 'runs.log'), 'run\\n')
console.log(JSON.stringify({ type: 'result', result: 'ok' }))
`, { mode: 0o755 })
  chmodSync(fp, 0o755)
  return fp
}

afterEach(() => {
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('w15-fix-2: fences, workflow exit 127, watch dedup, storage IDs, ego/interconnect', () => {
  it('blocks falsy and ambiguous --dry-run variants on publish commands while allowing truthy dry-run', () => {
    const dir = '/tmp/ws'
    const askCmds = [
      'pnpm publish --dry-run=false',
      'npm publish --dry-run false',
      'pnpm publish --dry-run=0',
      'pnpm publish --dry-run 0',
      'pnpm publish --dry-run=no',
      'pnpm publish --dry-run=off',
      'pnpm publish --dry-run no',
      'pnpm publish --dry-run off',
      'pnpm publish --dry-run="false"',
      'pnpm publish --dry-run ""',
      'pnpm publish --dry-run=',
      'pnpm publish --dry-run --dry-run=false',
      'pnpm publish --dry-run=maybe',
      'pnpm publish --dry-run-extra',
      'pnpm publish --dry-run --no-dry-run',
      'npm_config_dry_run=false pnpm publish --dry-run',
      'npm_config_dry_run=0 npm publish --dry-run',
      'npm_config_dry_run="" pnpm publish --dry-run',
      'pnpm publish -- --dry-run',
    ]
    for (const cmd of askCmds) {
      expect(classifyToolRisk('bash', { command: cmd }, dir).risk, cmd).toBe('ask')
    }

    const safeCmds = [
      'pnpm publish --dry-run',
      'pnpm publish --dry-run=true',
      'pnpm publish --dry-run=1',
      'pnpm publish --dry-run=yes',
      'pnpm publish --dry-run=on',
      'pnpm publish --dry-run true',
      'npm_config_dry_run=true pnpm publish --dry-run',
      'pnpm publish --dry-run -- --tag beta',
      'npm pack --dry-run',
    ]
    for (const cmd of safeCmds) {
      expect(classifyToolRisk('bash', { command: cmd }, dir).risk, cmd).toBe('safe')
    }
  })

  it('treats exit 126 and 127 as unmeasured and prevents missing-binary check steps from wasting LLM rework', async () => {
    expect(isUnmeasuredExit(127, 'sh: missing_bin: command not found')).toBe(true)
    expect(isUnmeasuredExit(126, 'sh: ./script: Permission denied')).toBe(true)
    expect(isUnmeasuredExit(1, 'AssertionError: expected 1 to be 2')).toBe(false)

    const dir = makeTmp('w15-wf-127-')
    const repoDir = join(dir, 'repo')
    initGitRepo(repoDir)
    const mockCli = writeMockClaude(dir)
    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { overrides: { claude: { command: mockCli } } },
        profiles: { executor: { label: '执行位', harness: 'claude', model: 'm-exec' } },
      },
    })
    await app.start(0)
    try {
      app.workflows.saveRecipe({
        id: 'missing-bin-check', name: '缺失命令校验门', description: '',
        steps: [
          { kind: 'agent', id: 'impl', profile: 'executor', mode: 'coding', editMode: 'worktree', prompt: 'do work' },
          { kind: 'check', id: 'verify', cwdFromStep: 'impl', reworkToStep: 'impl', maxReworks: 2, command: 'definitely_missing_w15_bin_xyz --version' },
        ],
      })
      const run = await app.workflows.start({ recipeId: 'missing-bin-check', input: 'test 127', workspaceId: 'demo' })
      const done = await app.workflows.waitFor(run.id)
      expect(done?.status).toBe('failed')
      expect(done?.steps[1]?.exitCode).toBe(127)
      expect(done?.steps[0]?.reworkCount).toBeUndefined()
      const task = app.host.tasks.get(done!.steps[0]!.taskId!)!
      expect(readFileSync(join(task.workDir, 'runs.log'), 'utf8').trim().split('\n')).toEqual(['run'])
    } finally {
      await app.close()
    }
  }, 30_000)

  it('deduplicates due reminder watches by lastDigestHash across repeated checks', async () => {
    let nowMs = Date.parse('2026-12-25T10:00:00.000Z')
    const dueAt = '2026-12-25T10:01:00.000Z'
    const baseWatch = {
      id: 'w-rem-1', title: '交周报', kind: 'reminder' as const, dueAt,
      status: 'active' as const, urgency: 'now' as const, intervalMs: 60_000, triggerCount: 0,
      createdAt: '2026-12-25T10:00:00.000Z', updatedAt: '2026-12-25T10:00:00.000Z',
    }
    const deps = { getSettings: () => SettingsSchema.parse({}) }
    const sig = new AbortController().signal

    const first = await probeWatchItem(baseWatch, nowMs + 120_000, sig, deps)
    expect(first.changed).toBe(true)
    expect(first.hash).toBeTruthy()

    const dup = await probeWatchItem({ ...baseWatch, lastDigestHash: first.hash }, nowMs + 180_000, sig, deps)
    expect(dup.changed).toBe(false)
    expect(dup.hash).toBe(first.hash)

    const rescheduled = await probeWatchItem(
      { ...baseWatch, dueAt: '2026-12-25T10:05:00.000Z', lastDigestHash: first.hash },
      nowMs + 400_000, sig, deps,
    )
    expect(rescheduled.changed).toBe(true)
    expect(rescheduled.hash).not.toBe(first.hash)

    const store = new StateStore(':memory:')
    const bus = new RuntimeEventBus()
    const appender = createSpineAppender(store)
    ensureSpineSchema(store.db)
    const mgr = new WatchManager({ store, appender, bus, getSettings: () => SettingsSchema.parse({}), appendFeed: () => undefined, now: () => new Date(nowMs) })
    try {
      const created = mgr.create({ title: '喝水提醒', kind: 'reminder', dueAt })
      nowMs += 120_000
      const r1 = await mgr.checkOne(created.id, true)
      expect(r1.outcome).toBe('triggered')
      const r2 = await mgr.checkOne(created.id, true)
      expect(r2.outcome).toBe('idle')
      expect(mgr.get(created.id)?.triggerCount).toBe(1)
    } finally {
      store.close()
    }
  })

  it('produces globally unique deterministic IDs for colliding external harness session files', () => {
    const homeDir = makeTmp('w15-hyg-home-')
    const now = new Date('2026-12-25T12:00:00Z')
    const nowMs = now.getTime()
    const sharedSid = '4e63f1ec-46ee-4d57-9d6c-a11459fba8da'
    const dupFiles = [
      join(homeDir, '.claude', 'projects', 'proj-a', 'sub1', 'a.jsonl'),
      join(homeDir, '.claude', 'projects', 'proj-a', 'sub2', 'a.jsonl'),
      join(homeDir, '.claude', 'projects', 'proj-b', 'sub3', 'a.jsonl'),
    ]
    for (const fp of dupFiles) writeAged(fp, `{"sessionId":"${sharedSid}"}\n`, 20 * DAY_MS, nowMs)

    const journalFiles = [
      join(homeDir, '.claude', 'projects', 'proj-a', 'journal.jsonl'),
      join(homeDir, '.claude', 'projects', 'proj-b', 'journal.jsonl'),
    ]
    for (const fp of journalFiles) writeAged(fp, '{"type":"entry"}\n', 20 * DAY_MS, nowMs)

    const uniqueFile = join(homeDir, '.claude', 'projects', 'proj-a', 'unique-1.jsonl')
    writeAged(uniqueFile, '{"sessionId":"unique-1"}\n', 20 * DAY_MS, nowMs)

    const scan1 = scanExternalHarnessBloat({ homeDir, now })
    const scan2 = scanExternalHarnessBloat({ homeDir, now })
    const ids1 = scan1.map(i => i.id)
    expect(ids1).toHaveLength(6)
    expect(new Set(ids1).size).toBe(6)
    expect(new Set(scan2.map(i => i.id))).toEqual(new Set(ids1))

    for (const fp of dupFiles) {
      const h = createHash('sha1').update(fp).digest('hex').slice(0, 8)
      expect(ids1).toContain(`ext:claude:external:${sharedSid}:${h}`)
    }
    for (const fp of journalFiles) {
      const h = createHash('sha1').update(fp).digest('hex').slice(0, 8)
      expect(ids1).toContain(`ext:claude:external:journal:${h}`)
    }
    expect(ids1).toContain('ext:claude:external:unique-1')
  })

  it('sets isError=true on blocked ego-browser tool results and clarifies envoy_grant_manage description', async () => {
    const workDir = makeTmp('w15-ego-ws-')
    const stateDir = makeTmp('w15-ego-state-')
    const store = new StateStore(join(stateDir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const appender = createSpineAppender(store)
    const rulings = new RulingManager(store, appender, bus)
    bus.subscribe(ev => {
      if (ev.type !== 'ruling.queued') return
      const rec = ev.data as RulingRecord
      queueMicrotask(() => rulings.resolve(rec.id, { decision: 'reject', note: 'blocked' }))
    })
    const runner = new EgoBrowserRunner({
      workDir,
      allowLocalhost: false,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      runScriptImpl: async () => ({
        stdout: `__EGO_RESULT__${JSON.stringify({ ok: true, spaceName: 'dsh:t1:default', url: 'https://example.com', tab: 'p1', data: { meta: { known: true, tagName: 'button', innerText: 'Pay now', inForm: true } } })}\n`,
        stderr: '', exitCode: 0,
      }),
    })
    const tools = buildEgoBrowserWorkerTools({
      taskId: 't1', taskTitle: 'err-flag', workDir, mode: 'coding', runner, rulings,
      allowLocalhost: false, lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    const openRes = await tools.find(t => t.name === 'ego_open')!.execute('c1', { url: 'http://127.0.0.1:4321/' }, undefined, undefined, undefined as never)
    expect(openRes.details).toMatchObject({ ok: false })
    expect((openRes as { isError?: boolean }).isError).toBe(true)

    const actRes = await tools.find(t => t.name === 'ego_act')!.execute('c2', { action: 'click', target: 'button.pay' }, undefined, undefined, undefined as never)
    expect(actRes.details).toMatchObject({ ok: false })
    expect((actRes as { isError?: boolean }).isError).toBe(true)

    const envoyStore = new PeerEnvoyStore(store)
    const vault = new ConnectorVault(stateDir)
    const secTools = buildInterconnectSecretaryTools({ store: envoyStore, vault, getSelfNodeId: () => 'self' })
    const grantTool = secTools.find(t => t.name === 'envoy_grant_manage')!
    expect(grantTool.description).toContain('set_enabled')
    expect(grantTool.description).toContain('A2A 互联总开关')
    expect(grantTool.description).toContain('吊销')
    store.close()
  })
})
