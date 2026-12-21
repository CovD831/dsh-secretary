import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../src/policy.ts'
import {
  buildStructuredHandoffPack, DirectThreadManager, PersistentThreadController, stripProviderModelPrefix, ThreadRaceManager,
  type DirectSessionDriver, type DirectTurnCallbacks, type DirectTurnInput, type DirectTurnResult,
  type HandoffItem, type ThreadRecord,
} from '../src/runtime/direct-threads/index.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { createBackendApp } from '../src/server/app.ts'
import { SecretaryHttpServer } from '../src/server/http-server.ts'
import { createV4RaceRoutes } from '../src/server/v4-race-routes.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), 'init\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
}

class ScriptedDriver implements DirectSessionDriver {
  readonly canSteer = true
  busy = false
  turns: DirectTurnInput[] = []
  private pendingResolve?: (r: DirectTurnResult) => void

  constructor(
    readonly harness: ThreadRecord['harness'],
    private readonly handler: (idx: number, input: DirectTurnInput, cb: DirectTurnCallbacks) => Promise<DirectTurnResult> | DirectTurnResult,
  ) {}

  isBusy(): boolean { return this.busy }

  async sendTurn(input: DirectTurnInput, cb: DirectTurnCallbacks): Promise<DirectTurnResult> {
    this.busy = true
    this.turns.push(input)
    try {
      const res = await this.handler(this.turns.length - 1, input, cb)
      if (res.tokens) cb.onUsage(res.tokens, res.costTotal ?? 0)
      if (res.assistantText) cb.onAssistantDelta(res.assistantText)
      return res
    } finally {
      this.busy = false
    }
  }

  hold(): Promise<DirectTurnResult> {
    return new Promise<DirectTurnResult>(resolve => {
      this.pendingResolve = r => { this.busy = false; resolve(r) }
    })
  }

  async abort(): Promise<boolean> {
    if (!this.busy) return false
    this.pendingResolve?.({ assistantText: '', aborted: true })
    this.pendingResolve = undefined
    this.busy = false
    return true
  }

  async dispose(): Promise<void> { await this.abort() }
}

async function createRaceHarness(opts: {
  repo: string
  handler: (rec: ThreadRecord, idx: number, input: DirectTurnInput, cb: DirectTurnCallbacks, drv: ScriptedDriver) => Promise<DirectTurnResult> | DirectTurnResult
}) {
  const stateDir = makeTempDir('race-state-')
  const store = new StateStore(join(stateDir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(stateDir, 'mem'), lock: new GitRepoLock() }))
  const appender = createSpineAppender(store, flusher)
  const bus = new RuntimeEventBus()
  const settings: Settings = {
    approvalMode: 'smart-auto', briefingMode: 'auto', paused: false, models: {},
    workspaces: [{
      id: 'ws-race', repository: opts.repo, baseBranch: 'main', branchPrefix: 'dsh/',
      isolation: 'I2', editMode: 'worktree', cowPaths: [], verifyCommands: [],
    }],
  }
  const providers = await ProviderManager.create(stateDir)
  const rulings = new RulingManager(store, appender, bus)
  const attachments = new AttachmentStore(stateDir)
  const drivers = new Map<string, ScriptedDriver>()
  let persistent!: PersistentThreadController
  const threads: DirectThreadManager = new DirectThreadManager({
    stateDir, sessionsDir: join(stateDir, 'sessions'), store, appender, bus, providers, rulings, attachments,
    getSettings: () => settings,
    createDriverOverride: rec => {
      const d: ScriptedDriver = new ScriptedDriver(rec.harness, (idx, inp, cb) => opts.handler(threads.get(rec.id) ?? rec, idx, inp, cb, d))
      drivers.set(rec.id, d)
      return d
    },
    onPrepareTurn: (rec, text, origin) => persistent.prepareTurn(rec, text, origin),
    onAbortThread: rec => persistent.handleAbort(rec),
    onTurnEnded: (rec, outcome) => { void persistent.onTurnEnded(rec, outcome) },
  })
  persistent = new PersistentThreadController({
    stateDir, appender, bus, getSettings: () => settings, providers,
    getThread: id => threads.get(id), listThreads: () => threads.list({ includeArchived: true }),
    emitUpdated: r => threads.emitUpdated(r), appendAndEmit: (tid, it) => threads.appendAndEmit(tid, it),
    sendMessage: (tid, inp) => threads.sendMessage(tid, inp),
  })
  const races = new ThreadRaceManager({ appender, getSettings: () => settings, threads, persistent })
  const server = new SecretaryHttpServer({
    host: { store, appender, bus, getSettings: () => settings } as never,
    extraRoutes: [createV4RaceRoutes(races)],
  })
  const port = await server.start(0)
  return {
    stateDir, store, bus, threads, persistent, races, drivers,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => { persistent.close(); await threads.close(); await server.close(); store.close() },
  }
}

describe('Direction B: Multi-Agent Racing & Structured /handoff Context Pack', () => {
  it('creates 3-contender worktree race, compares live diffs/preflight/acceptance, merges winner and cleans losers', async () => {
    const repo = makeTempDir('race-repo-')
    initGitRepo(repo)
    let holdRunner = true
    const h = await createRaceHarness({
      repo,
      handler: async (rec, _idx, _inp, cb, drv) => {
        if (rec.race?.label === 'Runner-Hold' && holdRunner) return drv.hold()
        const file = rec.race?.label === 'Claude-Winner' ? 'winner.txt' : 'other.txt'
        writeFileSync(join(rec.workDir, file), `from ${rec.race?.label}\nline2\n`)
        cb.onToolStart({ callId: 't1', name: 'Write', category: 'edit', summary: file })
        cb.onToolEnd({ callId: 't1', name: 'Write', status: 'completed' })
        return { assistantText: `done ${file}`, tokens: { input: 20, output: 10, total: 30 }, costTotal: 0.001 }
      },
    })

    try {
      const badRes = await fetch(`${h.baseUrl}/api/races`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws-race', prompt: 'only one', contenders: [{ harness: 'pi' }] }),
      })
      expect(badRes.status).toBe(400)

      const startRes = await fetch(`${h.baseUrl}/api/races`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: 'ws-race',
          prompt: '实现字符串工具函数',
          persistent: { enabled: true, commands: ['test -f winner.txt'], maxRounds: 2 },
          contenders: [
            { harness: 'claude', label: 'Claude-Winner', model: 'sonnet' },
            { harness: 'codex', label: 'Codex-Other' },
            { harness: 'pi', label: 'Runner-Hold' },
          ],
        }),
      })
      expect(startRes.status).toBe(201)
      const started = await startRes.json() as { raceId: string; threads: ThreadRecord[] }
      expect(started.threads).toHaveLength(3)
      expect(new Set(started.threads.map(t => t.workDir)).size).toBe(3)
      for (const th of started.threads) {
        expect(th.editMode).toBe('worktree')
        expect(th.race?.raceId).toBe(started.raceId)
        expect(th.race?.peerThreadIds).toHaveLength(2)
        expect(th.race?.outcome).toBe('running')
        expect(th.persistent?.acceptance?.commands).toEqual(['test -f winner.txt'])
      }

      const winner = started.threads.find(t => t.race?.label === 'Claude-Winner')!
      const codexOther = started.threads.find(t => t.race?.label === 'Codex-Other')!
      const heldLoser = started.threads.find(t => t.race?.label === 'Runner-Hold')!

      expect(winner.title).toContain('Claude-Winner')
      expect(codexOther.title).toContain('Codex-Other')
      expect(heldLoser.title).toContain('Runner-Hold')

      await vi.waitFor(() => {
        expect(h.threads.get(winner.id)?.persistent?.latestAcceptanceReport?.overall).toBe('pass')
        expect(h.threads.get(codexOther.id)?.persistent?.latestAcceptanceReport?.overall).toBe('fail')
      }, { timeout: 5000 })

      // 409 when picking a still-running contender
      const runningPick = await fetch(`${h.baseUrl}/api/races/${started.raceId}/pick`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ winnerThreadId: heldLoser.id }),
      })
      expect(runningPick.status).toBe(409)

      // 409 when picking a contender whose persistent acceptance failed
      const failedPick = await fetch(`${h.baseUrl}/api/races/${started.raceId}/pick`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ winnerThreadId: codexOther.id }),
      })
      expect(failedPick.status).toBe(409)

      // Compare returns diff, preflight, and acceptanceReport
      const cmpRes = await fetch(`${h.baseUrl}/api/races/${started.raceId}/compare`)
      expect(cmpRes.status).toBe(200)
      const cmp = await cmpRes.json() as { raceId: string; prompt: string; contenders: Array<{ thread: ThreadRecord; diff: { totalAdditions: number; files: Array<{ path: string }> }; preflight: { canMerge: boolean } | null; acceptanceReport?: { overall: string } }> }
      expect(cmp.contenders).toHaveLength(3)
      const wCmp = cmp.contenders.find(c => c.thread.id === winner.id)!
      expect(wCmp.diff.files.map(f => f.path)).toContain('winner.txt')
      expect(wCmp.diff.totalAdditions).toBe(2)
      expect(wCmp.preflight?.canMerge).toBe(true)
      expect(wCmp.acceptanceReport?.overall).toBe('pass')

      // Pick winner: merges winner into main, aborts held loser, cleans up & archives losers
      holdRunner = false
      const pickRes = await fetch(`${h.baseUrl}/api/races/${started.raceId}/pick`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ winnerThreadId: winner.id, action: 'merge', cleanupLosers: true }),
      })
      expect(pickRes.status).toBe(200)
      const picked = await pickRes.json() as { ok: boolean; winnerThreadId: string; merged?: { mergedCommit: string }; discardedThreadIds: string[] }
      expect(picked.ok).toBe(true)
      expect(picked.merged?.mergedCommit).toBeTruthy()
      expect(picked.discardedThreadIds.sort()).toEqual([codexOther.id, heldLoser.id].sort())

      expect(readFileSync(join(repo, 'winner.txt'), 'utf8')).toContain('Claude-Winner')
      expect(h.threads.get(winner.id)?.race?.outcome).toBe('winner')
      expect(h.threads.get(winner.id)?.worktreeMergedAt).toBeTruthy()

      for (const lid of [codexOther.id, heldLoser.id]) {
        const l = h.threads.get(lid)!
        expect(l.race?.outcome).toBe('discarded')
        expect(l.archivedAt).toBeTruthy()
        expect(l.worktreeCleanedAt).toBeTruthy()
        expect(existsSync(l.workDir)).toBe(false)
      }

      const spineRows = (h.store.db.prepare('SELECT value FROM event_spine ORDER BY seq ASC').all() as Array<{ value: string }>)
        .map(r => JSON.parse(r.value) as { type: string; stream: string })
        .filter(e => e.stream === `race:${started.raceId}`)
      expect(spineRows.map(r => r.type)).toEqual(['race.started', 'race.picked'])
    } finally {
      await h.close()
    }
  })

  it('supports action=keep without merging and returns 404 for unknown raceId', async () => {
    const repo = makeTempDir('race-keep-')
    initGitRepo(repo)
    const h = await createRaceHarness({
      repo,
      handler: () => ({ assistantText: 'ok' }),
    })
    try {
      const miss = await fetch(`${h.baseUrl}/api/races/rc-nonexistent/compare`)
      expect(miss.status).toBe(404)

      const startRes = await fetch(`${h.baseUrl}/api/races`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: 'ws-race', prompt: '比较两种方案',
          contenders: [{ harness: 'pi', label: 'A' }, { harness: 'claude', label: 'B' }],
        }),
      })
      const { raceId, threads } = await startRes.json() as { raceId: string; threads: ThreadRecord[] }
      await vi.waitFor(() => {
        expect(threads.every(t => h.threads.get(t.id)?.status === 'idle')).toBe(true)
      })

      const pickRes = await fetch(`${h.baseUrl}/api/races/${raceId}/pick`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ winnerThreadId: threads[0]!.id, action: 'keep', cleanupLosers: true }),
      })
      expect(pickRes.status).toBe(200)
      const body = await pickRes.json() as { merged?: unknown; discardedThreadIds: string[] }
      expect(body.merged).toBeUndefined()
      expect(body.discardedThreadIds).toEqual([threads[1]!.id])
      expect(h.threads.get(threads[0]!.id)?.race?.outcome).toBe('winner')
      expect(existsSync(threads[0]!.workDir)).toBe(true)
      expect(existsSync(threads[1]!.workDir)).toBe(false)
    } finally {
      await h.close()
    }
  })

  it('builds redacted structured handoffPack (diff digest <= 2400, failures, acceptance) and forwards to target harness', async () => {
    const repo = makeTempDir('ho-repo-')
    initGitRepo(repo)
    const h = await createRaceHarness({
      repo,
      handler: (rec, _idx, _inp, cb) => {
        if (rec.harness === 'pi') {
          writeFileSync(join(rec.workDir, 'app.ts'), `export const cfg = "ok"\nexport const leaked = "sk-ant-api03-supersecretkey1234567890"\n` + 'export const pad = 1\n'.repeat(160))
          cb.onToolStart({ callId: 'c1', name: 'Bash', category: 'bash', summary: 'npm test' })
          cb.onToolEnd({ callId: 'c1', name: 'Bash', status: 'failed', outputPreview: 'AssertionError: expected 1 to be 2' })
          return { assistantText: '改动了 app.ts 但测试仍失败', error: 'unit check failed' }
        }
        return { assistantText: 'Codex 已接手' }
      },
    })

    try {
      const th = await h.threads.create({ workspaceId: 'ws-race', harness: 'pi', editMode: 'worktree' })
      await h.threads.sendMessage(th.id, { text: '修复 app.ts 导出并跑通单测' })
      await vi.waitFor(() => { expect(h.threads.get(th.id)?.status).toBe('error') })

      // Attach persistent failedHypotheses & latestAcceptanceReport to verify handoffPack includes them
      const cur = h.threads.get(th.id)!
      h.threads.emitUpdated({
        ...cur,
        lastError: 'exit code 1',
        persistent: {
          enabled: false, goal: '修复 app.ts', maxRounds: 3, round: 1,
          failedHypotheses: ['#1 修改导出名后测试仍报 AssertionError'],
          latestAcceptanceReport: {
            round: 1, maxRounds: 3, overall: 'fail',
            deterministic: { passed: 0, failed: 1, unmeasured: 0, nonDiscriminative: 0, total: 1 },
            rubric: { passed: 0, failed: 0, unmeasured: 0, nonDiscriminative: 0, total: 0 },
            items: [{ id: 'ac-1', criterion: 'npm test 通过', kind: 'deterministic', status: 'fail', evidence: 'exit 1' }],
            failureFingerprints: ['ac-1:exit1'], at: new Date().toISOString(),
          },
        },
      })

      const handed = await h.threads.handoff(th.id, 'codex', '请继续定位 AssertionError')
      expect(handed.harness).toBe('codex')
      await vi.waitFor(() => { expect(h.threads.get(th.id)?.status).toBe('idle') })

      const items = h.threads.getTimeline(th.id, { limit: 50 }).rows.map(r => r.item)
      const hoItem = items.find((i): i is HandoffItem => i.kind === 'handoff')!
      expect(hoItem.handoffPack).toBeTruthy()
      expect(hoItem.handoffPack!.changedFiles).toContain('app.ts')
      expect(hoItem.handoffPack!.additions).toBeGreaterThan(100)
      expect(hoItem.handoffPack!.failedItems?.[0]).toContain('ac-1')

      const codexDriver = h.drivers.get(th.id)!
      const handoffPrompt = codexDriver.turns[0]!.prompt
      expect(handoffPrompt).toContain('app.ts')
      expect(handoffPrompt).toContain('[REDACTED]')
      expect(handoffPrompt).not.toContain('sk-ant-api03-supersecretkey1234567890')
      expect(handoffPrompt).toContain('Bash')
      expect(handoffPrompt).toContain('AssertionError')
      expect(handoffPrompt).toContain('#1 修改导出名后测试仍报 AssertionError')
      expect(handoffPrompt).toContain('[fail] ac-1')
      expect(handoffPrompt).toContain('请继续定位 AssertionError')

      // Direct unit check on buildStructuredHandoffPack diff digest cap <= 2400 chars
      const directPack = await buildStructuredHandoffPack({ thread: h.threads.get(th.id)!, rows: h.threads.getTimeline(th.id, { limit: 50 }).rows })
      const diffSection = directPack.prompt.split('## 近期失败与报错')[0]!
      expect(diffSection.length).toBeLessThanOrEqual(2700)
    } finally {
      await h.close()
    }
  })

  it('rolls back created threads and worktrees when persistent.configure fails', async () => {
    const repo = makeTempDir('race-rb-')
    initGitRepo(repo)
    const h = await createRaceHarness({ repo, handler: () => ({ assistantText: 'ok' }) })
    try {
      const bad = await fetch(`${h.baseUrl}/api/races`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceId: 'ws-race', prompt: 'rollback test',
          persistent: { enabled: true, protectedPaths: ['../escape'] },
          contenders: [{ harness: 'pi', label: 'A' }, { harness: 'codex', label: 'B' }],
        }),
      })
      expect(bad.status).toBe(400)
      expect(h.threads.list({ includeArchived: true })).toHaveLength(0)
      const wtDir = join(h.stateDir, 'worktrees')
      expect(existsSync(wtDir) ? execFileSync('ls', [wtDir], { encoding: 'utf8' }).trim() : '').toBe('')
    } finally {
      await h.close()
    }
  })

  it('wires race routes into createBackendApp end-to-end', async () => {
    const stateDir = makeTempDir('race-app-state-')
    const repo = makeTempDir('race-app-repo-')
    initGitRepo(repo)
    const app = await createBackendApp({
      stateDir, includeBuiltinDeposits: false,
      initialSettings: { workspaces: [{ id: 'ws-e2e', repository: repo, baseBranch: 'main', branchPrefix: 'dsh/', isolation: 'I2', editMode: 'worktree', cowPaths: [], verifyCommands: [] }] },
    })
    const port = await app.start(0)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/races/rc-missing/compare`)
      expect(res.status).toBe(404)
      expect(stripProviderModelPrefix('pinhaozhan/deepseek-v4.1-flash', 'pinhaozhan')).toBe('deepseek-v4.1-flash')
      expect(stripProviderModelPrefix('workbuddy-ai/gemini-4', 'magpie')).toBe('workbuddy-ai/gemini-4')
    } finally {
      await app.close()
    }
  })

  it('clears stale provider/model/profileId when switching or handing off across harnesses while preserving explicit fields', async () => {
    const repo = makeTempDir('ho-cross-')
    initGitRepo(repo)
    const h = await createRaceHarness({ repo, handler: () => ({ assistantText: 'ok' }) })
    try {
      const th = await h.threads.create({
        workspaceId: 'ws-race', harness: 'codex', provider: 'pinhaozhan', model: 'gpt-6-astra', profileId: 'coder', editMode: 'in-place',
      })
      expect(th.provider).toBe('pinhaozhan')
      expect(th.model).toBe('gpt-6-astra')
      expect(th.profileId).toBe('coder')

      const handed = await h.threads.handoff(th.id, 'mcode', '切回 mcode')
      expect(handed.harness).toBe('mcode')
      expect(handed.provider).toBeUndefined()
      expect(handed.model).toBeUndefined()
      expect(handed.profileId).toBeUndefined()
      await vi.waitFor(() => { expect(h.threads.get(th.id)?.status).toBe('idle') })

      const explicit = h.threads.update(th.id, { harness: 'codex', provider: 'p2', model: 'm2' })
      expect(explicit.harness).toBe('codex')
      expect(explicit.provider).toBe('p2')
      expect(explicit.model).toBe('m2')

      const cleared = h.threads.update(th.id, { harness: 'pi' })
      expect(cleared.harness).toBe('pi')
      expect(cleared.provider).toBeUndefined()
      expect(cleared.model).toBeUndefined()
      expect(cleared.profileId).toBeUndefined()
    } finally {
      await h.close()
    }
  })
})
