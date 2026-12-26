import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { ThreadSupervisorBridge } from '../src/runtime/direct-threads/thread-briefing.ts'
import type { DirectTurnOutcome, ThreadRecord } from '../src/runtime/direct-threads/types.ts'
import { WatchManager } from '../src/runtime/watches.ts'
import { probeWatchItem } from '../src/runtime/watch-probes.ts'
import { buildCheckFailureDetail, executeWorkflowCheckStep, tryPrepareWorkflowRework } from '../src/runtime/workflows/check-rework.ts'
import { scrubVaultAndRedact } from '../src/runtime/vault-scrub.ts'
import { exportAgentPack } from '../src/runtime/interconnect/agent-pack.ts'
import { canCallerReadEntry, readMemoryPage, runDeepConsolidation } from '../src/memory/index.ts'
import { buildMemoryEntry } from '../src/memory/proposal-check.ts'
import { createMemoryRoutes } from '../src/server/memory-routes.ts'
import { createBackendApp } from '../src/server/app.ts'
import type { Settings } from '../src/policy.ts'

const SECRET = 'CustomCorpPass_W14_7788!'
const SECRET_HALF_A = SECRET.slice(0, 12)
const SECRET_HALF_B = SECRET.slice(12)
const temps: string[] = []

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), 'ok\n')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

function makeStraddlingText(totalBefore: number, secret: string, totalAfter = 1000): string {
  return `${'a'.repeat(totalBefore)}${secret}${'b'.repeat(totalAfter)}`
}

function makeThread(id: string, extra?: Partial<ThreadRecord>): ThreadRecord {
  const now = '2026-12-26T00:00:00.000Z'
  return {
    id, title: 'vault-check-thread', harness: 'pi', status: 'idle',
    workDir: '/tmp/demo', workspaceId: 'demo', createdAt: now, updatedAt: now,
    ...extra,
  } as ThreadRecord
}

function makeMemoryStore() {
  const store = new StateStore(':memory:')
  ensureSpineSchema(store.db)
  const appender = createSpineAppender(store)
  const readSpineJson = () => JSON.stringify(store.db.prepare('SELECT * FROM event_spine').all())
  return { store, appender, readSpineJson }
}
function makeSettings(repoDir: string): Settings {
  return {
    workspaces: [{ id: 'demo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
  } as Settings
}

afterEach(() => {
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('T2-A: unified pre-slice Vault scrubbing across all 3 output bridges', () => {
  it('scrubs >=4 char secrets longest-first (raw/url/b64) and fails closed on throw', () => {
    const out = scrubVaultAndRedact(
      `s1=ab12cd34 s2=ab12 s3=${encodeURIComponent(SECRET)} s4=${Buffer.from(SECRET, 'utf8').toString('base64')}`,
      () => ['ab12', 'ab12cd34', SECRET],
    )
    expect(out).not.toContain('ab12')
    expect(out).not.toContain('cd34')
    expect(out).not.toContain(encodeURIComponent(SECRET))
    expect(out).not.toContain(Buffer.from(SECRET, 'utf8').toString('base64'))

    const failClosed = scrubVaultAndRedact(
      `leak ${SECRET} sk-1234567890abcdefghij`,
      () => { throw new Error('vault locked') },
    )
    expect(failClosed).toBe('[REDACTED:VAULT_UNAVAILABLE]')
    expect(failClosed).not.toContain(SECRET)
    expect(failClosed).not.toContain('sk-1234567890')
  })

  it('ThreadSupervisorBridge scrubs boundary-straddling 9KB secret and fails closed on throw', async () => {
    const { store, appender, readSpineJson } = makeMemoryStore()
    const bus = new RuntimeEventBus()
    const feeds: unknown[] = []
    const patched: unknown[] = []
    const reported: unknown[] = []
    const llmPrompts: string[] = []
    const bridge = new ThreadSupervisorBridge({
      store, appender, bus, enableLlmDistill: true, getVaultSecrets: () => [SECRET],
      complete: async req => { llmPrompts.push(req.user); return { text: `summary ${SECRET}`, model: 'mock' } },
      patchReport: (_tid, rep) => { patched.push(rep); return undefined },
      appendFeed: e => { feeds.push(e) },
      onSecretaryReport: item => { reported.push(item) },
    })

    const rec = makeThread('th-1')
    const completedOutcome: DirectTurnOutcome = {
      turnId: 't1-ok', origin: 'secretary', prompt: makeStraddlingText(110, SECRET, 200),
      assistantText: makeStraddlingText(4490, SECRET, 4500),
      aborted: false, toolSummaries: [`read ${SECRET}`], endedAt: '2026-12-26T00:00:30.000Z',
    }
    await bridge.recordTurnEnded(rec, completedOutcome)
    expect(llmPrompts.length).toBeGreaterThan(0)
    const errOutcome: DirectTurnOutcome = {
      turnId: 't1-err', origin: 'secretary', prompt: makeStraddlingText(110, SECRET, 200),
      assistantText: makeStraddlingText(4490, SECRET, 4500),
      error: makeStraddlingText(270, SECRET, 200),
      aborted: false, toolSummaries: [`read ${SECRET}`], endedAt: '2026-12-26T00:01:00.000Z',
    }
    await bridge.recordTurnEnded(rec, errOutcome)

    const blob = JSON.stringify({
      pending: store.getRaw('v4-pending-thread-reports'),
      m0: readSpineJson(),
      feeds, patched, reported, llmPrompts,
    })
    expect(blob).not.toContain(SECRET)
    expect(blob).not.toContain(SECRET_HALF_A)
    expect(blob).not.toContain(SECRET_HALF_B)

    const failingBridge = new ThreadSupervisorBridge({
      store, appender, bus, enableLlmDistill: false,
      getVaultSecrets: () => { throw new Error('boom') },
      patchReport: () => undefined,
      appendFeed: e => { feeds.push(e) },
    })
    await failingBridge.recordTurnEnded(makeThread('th-2'), {
      turnId: 't2', origin: 'secretary', prompt: `p ${SECRET}`, assistantText: `a ${SECRET}`,
      aborted: false, toolSummaries: [], endedAt: '2026-12-26T00:02:00.000Z',
    })
    const pending2 = (store.getRaw<Array<{ threadId: string; promptPreview: string; report: { brief: string } }>>('v4-pending-thread-reports') ?? [])
      .find(x => x.threadId === 'th-2')
    expect(pending2?.promptPreview).toBe('[REDACTED:VAULT_UNAVAILABLE]')
    expect(pending2?.report.brief).toBe('[REDACTED:VAULT_UNAVAILABLE]')
    store.close()
  })

  it('executeWorkflowCheckStep + rework scrubs boundary-straddling 9KB secret before slice and fails closed', async () => {
    const dir = makeTmp('w16-wf-')
    const repo = join(dir, 'repo')
    initRepo(repo)
    const stateDir = join(dir, 'state')
    const { store, appender } = makeMemoryStore()
    const rulings = new RulingManager(store, appender, new RuntimeEventBus())
    const cmd = `node -e "process.stderr.write('a'.repeat(7990) + '${SECRET}' + 'b'.repeat(1000)); process.exit(2)"`
    const step = { kind: 'check' as const, id: 'chk', command: cmd, reworkToStep: 'impl', maxReworks: 1 }
    const run = { id: 'wf-1', recipeId: 'r', recipeName: 'r', input: 'x', status: 'running' as const, currentStepIndex: 1, steps: [{ id: 'impl', kind: 'agent' as const, label: 'impl', status: 'completed' as const }, { id: 'chk', kind: 'check' as const, label: 'chk', status: 'running' as const }], createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:00.000Z' }

    const res = await executeWorkflowCheckStep({
      run, step, workDir: repo, stateDir, rulings, spendGateApproved: true,
      signal: new AbortController().signal, getVaultSecrets: () => [SECRET],
    })
    expect(res.ok).toBe(false)
    expect(res.output).not.toContain(SECRET)
    expect(res.output).not.toContain(SECRET_HALF_A)
    expect(res.output).not.toContain(SECRET_HALF_B)
    expect(res.error ?? '').not.toContain(SECRET)

    const detail = buildCheckFailureDetail(step, res, () => [SECRET])
    const rework = tryPrepareWorkflowRework({
      run, recipe: { id: 'r', name: 'r', description: '', steps: [{ kind: 'agent', id: 'impl', profile: 'exec', mode: 'coding', prompt: 'x' }, step] },
      fromIndex: 1, targetStepId: 'impl', maxReworks: 1, reworkCounts: new Map(), stepOutputs: new Map(),
      sourceLabel: 'chk', detail, getVaultSecrets: () => [SECRET],
    })
    expect(rework?.feedback).not.toContain(SECRET)
    expect(rework?.feedback).not.toContain(SECRET_HALF_A)
    expect(rework?.feedback).not.toContain(SECRET_HALF_B)

    const closedRes = await executeWorkflowCheckStep({
      run, step, workDir: repo, stateDir, rulings, spendGateApproved: true,
      signal: new AbortController().signal, getVaultSecrets: () => { throw new Error('vault down') },
    })
    expect(closedRes.output).toBe('[REDACTED:VAULT_UNAVAILABLE]')
    expect(closedRes.error).not.toContain(SECRET)
    store.close()
  })

  it('WatchManager + probeWatchItem scrubs thread/url(9KB)/command/catch and preserves lastDigestHash on vault throw', async () => {
    const dir = makeTmp('w16-wt-')
    const repo = join(dir, 'repo')
    initRepo(repo)
    const stateDir = join(dir, 'state')
    const { store, appender, readSpineJson } = makeMemoryStore()
    const bus = new RuntimeEventBus()
    const feeds: unknown[] = []
    let throwVault = false
    const getVaultSecrets = () => {
      if (throwVault) throw new Error('vault unavailable')
      return [SECRET]
    }
    const threadObj = makeThread('th-w', { status: 'error', lastError: `err ${SECRET}`, lastReport: { turnId: 't1', at: '2026-12-26T00:00:00.000Z', origin: 'secretary', status: 'error', brief: `brief ${SECRET}` } })
    const wm = new WatchManager({
      store, appender, bus, getSettings: () => makeSettings(repo),
      getVaultSecrets,
      getThread: id => {
        if (id === 'th-w') return threadObj
        if (id === 'th-throw') throw new Error(`lookup crashed with ${SECRET}`)
        return undefined
      },
      runCheckCommand: async () => ({ exitCode: 1, stdout: makeStraddlingText(7990, SECRET, 1200), stderr: `stderr ${SECRET}` }),
      fetchImpl: async () => new Response(makeStraddlingText(7990, SECRET, 1200), { status: 200, headers: { 'content-type': 'text/plain' } }),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      appendFeed: e => { feeds.push(e) },
    })

    const wThread = wm.create({ title: 'wt-thread', kind: 'thread', threadId: 'th-w' })
    const wUrl = wm.create({ title: 'wt-url', kind: 'url', targetUrl: 'https://example.com/status', onlyWhen: 'changed' })
    const wCmd = wm.create({ title: 'wt-cmd', kind: 'command', workspaceId: 'demo', checkCommand: 'cat README.md', onlyWhen: 'changed' })

    const rThread = await wm.checkOne(wThread.id, true)
    const rUrl = await wm.checkOne(wUrl.id, true)
    const rCmd = await wm.checkOne(wCmd.id, true)
    expect(rThread.outcome).toBe('triggered')
    expect(rUrl.outcome).toBe('triggered')
    expect(rCmd.outcome).toBe('triggered')

    const urlObs = await probeWatchItem(wUrl, Date.now(), new AbortController().signal, {
      getSettings: () => makeSettings(repo), getVaultSecrets,
      fetchImpl: async () => new Response(makeStraddlingText(7990, SECRET, 1200), { status: 200, headers: { 'content-type': 'text/plain' } }),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    expect(urlObs.text).not.toContain(SECRET)
    expect(urlObs.text).not.toContain(SECRET_HALF_A)
    expect(urlObs.text).not.toContain(SECRET_HALF_B)

    const savedHashBeforeThrow = wm.get(wUrl.id)?.lastDigestHash
    expect(savedHashBeforeThrow).toBeTruthy()
    throwVault = true
    const rThrow = await wm.checkOne(wUrl.id, true)
    expect(rThrow.outcome).toBe('error')
    expect(wm.get(wUrl.id)?.lastError).toBe('[REDACTED:VAULT_UNAVAILABLE]')
    expect(wm.get(wUrl.id)?.lastDigestHash).toBe(savedHashBeforeThrow)

    throwVault = false
    const wCatch = wm.create({ title: 'wt-catch', kind: 'thread', threadId: 'th-throw' })
    const rCatch = await wm.checkOne(wCatch.id, true)
    expect(rCatch.outcome).toBe('error')
    expect(rCatch.detail).toContain('[REDACTED_SECRET]')
    expect(rCatch.detail).not.toContain(SECRET)

    const blob = JSON.stringify({
      items: store.getRaw('v4-watch-items'),
      alerts: store.getRaw('v4-pending-watch-alerts'),
      m0: readSpineJson(),
      feeds,
    })
    expect(blob).not.toContain(SECRET)
    expect(blob).not.toContain(SECRET_HALF_A)
    expect(blob).not.toContain(SECRET_HALF_B)
    store.close()
  })

  it('createBackendApp wires getVaultSecrets into watches, threadBridge, and workflows', async () => {
    const dir = makeTmp('w16-app-')
    const repo = join(dir, 'repo')
    initRepo(repo)
    const app = await createBackendApp({
      stateDir: join(dir, 'state'), includeBuiltinDeposits: false,
      initialSettings: { workspaces: [{ id: 'demo', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }] },
    })
    try {
      app.host.vault.set('corp-pass', SECRET)
      await app.threadBridge.recordTurnEnded(makeThread('th-app'), {
        turnId: 't-app', origin: 'secretary', prompt: `ask ${SECRET}`, assistantText: `done ${SECRET}`,
        aborted: false, toolSummaries: [], endedAt: '2026-12-26T00:05:00.000Z',
      })
      expect(JSON.stringify(app.threadBridge.peekPending())).not.toContain(SECRET)

      const w = app.watches.create({ title: 'app-watch', kind: 'thread', threadId: `missing-${SECRET}` })
      const out = await app.watches.checkOne(w.id, true)
      expect(out.outcome).toBe('error')
      expect(out.detail).not.toContain(SECRET)
    } finally {
      await app.close()
    }
  })
})

describe('T2-B: fail-closed workspace default clearance for M1/M4', () => {
  it('buildMemoryEntry, POST /api/memory/entries, and dreamer-deep default M1/M3/M4 to workspace and gate peer_envoy/AgentPack', async () => {
    const dir = makeTmp('w16-mem-')
    const { store, appender } = makeMemoryStore()
    const ref = appender.append({ id: 'ev:1', at: '2026-12-26T00:00:00.000Z', stream: 'mem:test', type: 'trigger.received', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {} })

    expect(buildMemoryEntry({ layer: 'm1', statement: 'a', scope: 'global', sourceType: 'user_direct', sourceRef: ref, author: 'u' }, 'm-1', '2026-12-26T00:00:00.000Z', false, true).clearance).toBe('workspace')
    expect(buildMemoryEntry({ layer: 'm4', statement: 'a', scope: 'global', sourceType: 'user_ruling', sourceRef: ref, author: 'u' }, 'm-2', '2026-12-26T00:00:00.000Z', false, true).clearance).toBe('workspace')
    expect(buildMemoryEntry({ layer: 'm2', statement: 'a', scope: 'global', sourceType: 'user_direct', sourceRef: ref, author: 'u' }, 'm-3', '2026-12-26T00:00:00.000Z', false, true).clearance).toBe('private')

    const app = await createBackendApp({ stateDir: join(dir, 'state'), includeBuiltinDeposits: false })
    try {
      const handler = createMemoryRoutes(app.host)
      const callPost = async (body: Record<string, unknown>) => {
        let status = 0
        let json: Record<string, unknown> = {}
        const req = { method: 'POST' } as unknown as Parameters<typeof handler>[0]
        const res = {} as unknown as Parameters<typeof handler>[1]
        const url = new URL('http://127.0.0.1/api/memory/entries')
        await handler(req, res, url, async <T>() => body as T, (s, d) => { status = s; json = d as Record<string, unknown> })
        return { status, json }
      }

      const m1Res = await callPost({ layer: 'm1', statement: '我的私人银行卡尾号是8899' })
      expect(m1Res.status).toBe(201)
      const m2Res = await callPost({ layer: 'm2', statement: '回复要简洁' })
      expect(m2Res.status).toBe(201)
      const pubRes = await callPost({ layer: 'm1', statement: '公开文档链接 https://example.com/docs', clearance: 'public' })
      expect(pubRes.status).toBe(201)
      const badRes = await callPost({ layer: 'm1', statement: '非法密级测试', clearance: 'top-secret' })
      expect(badRes.status).toBe(400)

      const m1Entry = (m1Res.json.result as { entry: { clearance: string; id: string } }).entry
      const m2Entry = (m2Res.json.result as { entry: { clearance: string } }).entry
      expect(m1Entry.clearance).toBe('workspace')
      expect(m2Entry.clearance).toBe('private')

      const m3Ref = app.host.appender.append({ id: 'ev:m3', at: '2026-12-26T00:00:00.000Z', stream: 'mem:test', type: 'trigger.received', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {} })
      await app.host.memory.propose({ layer: 'm3', workspaceKey: 'ws-a', slug: 'pat', scope: 'workspace:ws-a', statement: '跨仓部署统一走蓝绿发布', topicKey: 'public:deploy-style', sourceType: 'session', sourceRef: m3Ref, author: 'u' })
      await app.host.memory.propose({ layer: 'm3', workspaceKey: 'ws-b', slug: 'pat', scope: 'workspace:ws-b', statement: '跨仓部署统一走蓝绿发布', topicKey: 'public:deploy-style', sourceType: 'session', sourceRef: m3Ref, author: 'u' })
      const report = await runDeepConsolidation({ memoryDir: app.host.memoryDir, writer: app.host.memory, policy: { residentMaxChars: 4000 } as never, batchRef: m3Ref, now: () => new Date(Date.now() + 60_000) })
      expect(report.promotedM4).toBe(1)

      const m4Page = await readMemoryPage(app.host.memoryDir, 'm4/patterns.md')
      expect(m4Page?.layer).toBe('m4')
      const m4Entry = m4Page?.layer === 'm4' ? m4Page.entries[0]! : undefined
      expect(m4Entry?.clearance).toBe('workspace')

      const expPub = await app.host.memory.propose({ layer: 'm1', slug: 'pub-doc', scope: 'global', statement: '对外公开产品介绍', topicKey: 'public:intro', clearance: 'public', sourceType: 'user_direct', sourceRef: m3Ref, author: 'u' })
      expect(expPub.kind).toBe('accepted')
      const expPubEntry = expPub.kind === 'accepted' ? expPub.entry : undefined

      expect(canCallerReadEntry({ role: 'secretary', maxClearance: 'private' }, 'm1', m1Entry as never)).toBe(true)
      expect(canCallerReadEntry({ role: 'worker', workspaceId: 'ws-a', maxClearance: 'workspace' }, 'm1', m1Entry as never)).toBe(true)
      expect(canCallerReadEntry({ role: 'secretary', maxClearance: 'private' }, 'm4', m4Entry!)).toBe(true)
      expect(canCallerReadEntry({ role: 'worker', workspaceId: 'ws-a', maxClearance: 'workspace' }, 'm4', m4Entry!)).toBe(true)

      const peerCaller = { role: 'peer_envoy' as const, maxClearance: 'public' as const, allowedPublicTopics: ['public:*'] }
      expect(canCallerReadEntry(peerCaller, 'm1', m1Entry as never)).toBe(false)
      expect(canCallerReadEntry(peerCaller, 'm4', m4Entry!)).toBe(false)
      expect(canCallerReadEntry(peerCaller, 'm1', expPubEntry!)).toBe(true)

      const pack = await exportAgentPack({ name: 'test-pack', vaultValues: [], memoryDir: app.host.memoryDir, allowedPublicTopics: ['public:*'] })
      const statements = pack.publicMemories.map(m => m.statement)
      expect(statements).not.toContain('我的私人银行卡尾号是8899')
      expect(statements).not.toContain('跨仓部署统一走蓝绿发布')
      expect(statements).toContain('对外公开产品介绍')
    } finally {
      await app.close()
      store.close()
    }
  })
})
