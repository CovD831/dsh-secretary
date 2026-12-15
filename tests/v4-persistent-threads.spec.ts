import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildPersistentWorkerTools, DirectThreadManager, PersistentThreadController,
  type DirectSessionDriver, type DirectTurnCallbacks, type DirectTurnInput, type DirectTurnResult,
  type ThreadRecord,
} from '../src/runtime/direct-threads/index.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { RuleDecisionOracle } from '../src/eval/oracle.ts'
import { classifyToolRisk, isOsSandboxAvailable } from '../src/runtime/sandbox.ts'
import { createWorkerGuardExtension, type TaskRecord } from '../src/runtime/worker-guard.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { createBackendApp } from '../src/server/app.ts'
import { SecretaryHttpServer } from '../src/server/http-server.ts'
import { createV4PersistentRoutes } from '../src/server/v4-persistent-routes.ts'
import { createV4Routes } from '../src/server/v4-routes.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { ThreadStore } from '../src/storage/thread-store.ts'
import type { Settings } from '../src/policy.ts'
import type { SecretaryHost } from '../src/runtime/secretary-host.ts'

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
  readonly harness = 'pi' as const
  readonly canSteer = true
  busy = false
  turns: DirectTurnInput[] = []
  private idx = 0

  constructor(private readonly handler: (turnIdx: number, input: DirectTurnInput, cb: DirectTurnCallbacks) => Promise<DirectTurnResult> | DirectTurnResult) {}
  isBusy(): boolean { return this.busy }

  async sendTurn(input: DirectTurnInput, cb: DirectTurnCallbacks): Promise<DirectTurnResult> {
    this.busy = true
    this.turns.push(input)
    try {
      const res = await this.handler(this.idx++, input, cb)
      if (res.tokens) cb.onUsage(res.tokens, res.costTotal ?? 0)
      if (res.assistantText) cb.onAssistantDelta(res.assistantText)
      return res
    } finally {
      this.busy = false
    }
  }

  async abort(): Promise<boolean> { return false }
  async dispose(): Promise<void> {}
}

async function createHarness(opts: {
  workDir: string
  workspaceVerify?: string[]
  handler: (turnIdx: number, input: DirectTurnInput, cb: DirectTurnCallbacks, th: ThreadRecord) => Promise<DirectTurnResult> | DirectTurnResult
  nowMs?: () => number
  runDiffReview?: NonNullable<ConstructorParameters<typeof PersistentThreadController>[0]['runDiffReview']>
}) {
  const stateDir = makeTempDir('v4-pth-')
  const store = new StateStore(join(stateDir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const lock = new GitRepoLock()
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(stateDir, 'memory'), lock }))
  const appender = createSpineAppender(store, flusher)
  const bus = new RuntimeEventBus()
  const settings: Settings = {
    approvalMode: 'smart-auto', briefingMode: 'auto', paused: false, models: {},
    workspaces: [{
      id: 'ws-1', repository: opts.workDir, baseBranch: 'main', branchPrefix: 'dsh/',
      isolation: 'I2', editMode: 'worktree', cowPaths: [],
      verifyCommands: opts.workspaceVerify ?? [],
    }],
  }
  const now = () => new Date(opts.nowMs ? opts.nowMs() : Date.now())
  let persistent!: PersistentThreadController
  const drivers = new Map<string, ScriptedDriver>()
  const threads: DirectThreadManager = new DirectThreadManager({
    stateDir, sessionsDir: join(stateDir, 'sessions'), store, appender, bus,
    providers: await ProviderManager.create(stateDir), rulings: new RulingManager(store, appender, bus),
    attachments: new AttachmentStore(stateDir), getSettings: () => settings, now,
    createDriverOverride: rec => {
      const d = new ScriptedDriver((idx, inp, cb) => opts.handler(idx, inp, cb, threads.get(rec.id) ?? rec))
      drivers.set(rec.id, d)
      return d
    },
    onPrepareTurn: (rec, text, origin) => persistent.prepareTurn(rec, text, origin),
    onAbortThread: rec => persistent.handleAbort(rec),
    onTurnEnded: (rec, outcome) => { void persistent.onTurnEnded(rec, outcome) },
  })
  persistent = new PersistentThreadController({
    stateDir, appender, bus, getSettings: () => settings,
    getThread: id => threads.get(id), listThreads: () => threads.list({ includeArchived: true }),
    emitUpdated: r => threads.emitUpdated(r), appendAndEmit: (tid, it) => threads.appendAndEmit(tid, it),
    sendMessage: (tid, inp) => threads.sendMessage(tid, inp),
    ...(opts.runDiffReview ? { runDiffReview: opts.runDiffReview } : {}),
    now,
  })
  return { stateDir, store, bus, threads, persistent, drivers, settings }
}

describe('Pillar 2: DirectThread Persistent & Resting Mode + Frozen Acceptance Loop', () => {
  it('runs multi-round autonomous rework with anti-amnesia checkpoints until pass', async () => {
    const repo = makeTempDir('pth-repo-')
    initGitRepo(repo)
    let seenPrompt1 = ''
    const h = await createHarness({
      workDir: repo,
      handler: (idx, inp, _cb, th) => {
        if (idx === 0) return { assistantText: '第一轮先尝试搭建骨架，但还未写完产物。' }
        seenPrompt1 = inp.prompt
        writeFileSync(join(th.workDir, 'done.txt'), 'ok\n')
        return { assistantText: '已生成 done.txt，全部完成。' }
      },
    })
    const th = await h.threads.create({ workspaceId: 'ws-1', editMode: 'in-place', cwd: repo })
    await h.persistent.configure(th.id, { enabled: true, goal: '创建 done.txt', commands: ['test -f done.txt'], maxRounds: 4 })
    await h.threads.sendMessage(th.id, { text: '请开始执行', origin: 'boss' })

    await vi.waitFor(() => {
      const cur = h.threads.get(th.id)!
      expect(cur.persistent?.enabled).toBe(false)
      expect(cur.persistent?.haltedReason).toBe('passed')
    }, { timeout: 5000 })

    const finalTh = h.threads.get(th.id)!
    expect(finalTh.persistent?.round).toBe(1)
    expect(finalTh.persistent?.failedHypotheses?.length).toBe(1)
    expect(finalTh.persistent?.latestAcceptanceReport?.overall).toBe('pass')
    expect(seenPrompt1).toContain('[持续推进模式')
    expect(seenPrompt1).toContain('[持续模式检查点 #1/4]')
    expect(seenPrompt1).toContain('<dsh-rest>')
    expect(h.drivers.get(th.id)!.turns).toHaveLength(2)
    h.persistent.close()
    await h.threads.close()
  })

  it('triggers 2-strike circuit breaker with needsBoss on identical failure fingerprints', async () => {
    const repo = makeTempDir('pth-2s-')
    initGitRepo(repo)
    const h = await createHarness({
      workDir: repo,
      handler: () => ({ assistantText: '我修改了一点代码但测试还是挂了。' }),
    })
    const th = await h.threads.create({ workspaceId: 'ws-1', editMode: 'in-place', cwd: repo })
    await h.persistent.configure(th.id, { enabled: true, goal: '修复失败测试', commands: ['test -f never-exists.txt'], maxRounds: 6 })
    await h.threads.sendMessage(th.id, { text: '修复问题', origin: 'boss' })

    await vi.waitFor(() => {
      const cur = h.threads.get(th.id)!
      expect(cur.persistent?.enabled).toBe(false)
      expect(cur.persistent?.haltedReason).toBe('2-strike')
    }, { timeout: 5000 })

    const finalTh = h.threads.get(th.id)!
    expect(finalTh.persistent?.round).toBe(1)
    expect(finalTh.lastReport?.needsBoss).toBe(true)
    expect(h.drivers.get(th.id)!.turns).toHaveLength(2)
    h.persistent.close()
    await h.threads.close()
  })

  it.skipIf(!isOsSandboxAvailable())('supports zero-token resting (delay, Seatbelt checkCommand, reboot survival, thread_rest tool, boss wake/abort)', async () => {
    const repo = makeTempDir('pth-rest-')
    initGitRepo(repo)
    let fakeNow = Date.parse('2026-12-16T00:00:00.000Z')
    let toolsRef: ReturnType<typeof buildPersistentWorkerTools> = []
    let useToolRest = true
    const h = await createHarness({
      workDir: repo,
      nowMs: () => fakeNow,
      handler: async (idx, inp) => {
        if (idx === 0 && useToolRest) {
          const r = await toolsRef[0]!.execute('c2', { seconds: 300, checkCommand: 'test -f ready.flag', reason: 'tool rest' }, undefined as never, undefined as never, undefined as never)
          expect(r.details).toEqual({ ok: true })
          return { assistantText: '已调用 thread_rest，结束本轮。' }
        }
        if (idx === 0) return { assistantText: '条件暂未就绪，进入休眠。<dsh-rest>{"seconds":300,"reason":"等待上游窗口"}</dsh-rest>' }
        if (idx === 1 && inp.prompt.includes('不用等了')) return { assistantText: '收到！<dsh-goal-done />' }
        if (idx === 1) return { assistantText: '已被唤醒并检查到 ready.flag！<dsh-goal-done />' }
        return { assistantText: `收到: ${inp.prompt}` }
      },
    })

    const th = await h.threads.create({ workspaceId: 'ws-1', editMode: 'in-place', cwd: repo })
    const tools = buildPersistentWorkerTools(() => h.persistent, { taskId: th.id })
    toolsRef = tools
    expect(tools.map(t => t.name)).toEqual(['thread_rest'])

    // 校验 thread_rest 工具拦截危险命令
    await h.persistent.configure(th.id, { enabled: true, goal: '等待外部构建后收尾', maxRounds: 5 })
    const unsafeRes = await tools[0]!.execute('c1', { reason: 'bad', checkCommand: 'rm -rf /tmp/oops' }, undefined as never, undefined as never, undefined as never)
    expect(unsafeRes.details).toEqual({ ok: false })

    // 第 1 轮通过 thread_rest 工具进入 resting
    await h.threads.sendMessage(th.id, { text: '开始监控', origin: 'boss' })
    await vi.waitFor(() => { expect(h.threads.get(th.id)?.status).toBe('resting') }, { timeout: 5000 })
    useToolRest = false

    // 模拟重启恢复：ThreadStore.reconcileRunningOnBoot 不得破坏 resting 态
    const store2 = new ThreadStore(h.store)
    expect(store2.reconcileRunningOnBoot()).toBe(0)
    expect(store2.getThread(th.id)?.status).toBe('resting')

    // ready.flag 尚未就绪时，Seatbelt 探测返回 exit != 0，保持 resting（0 LLM token）
    fakeNow += 5000
    await h.persistent.tickResting()
    const mid = h.threads.get(th.id)!
    expect(mid.status).toBe('resting')
    expect(mid.persistent?.rest?.lastCheckedAt).toBeDefined()
    expect(mid.persistent?.rest?.lastObservation).toContain('exit=1')
    expect(h.drivers.get(th.id)!.turns).toHaveLength(1)

    // 创建 ready.flag，Seatbelt 探测命中 exit 0 自动唤醒并完成目标
    writeFileSync(join(repo, 'ready.flag'), '1\n')
    fakeNow += 5000
    await h.persistent.tickResting()
    await vi.waitFor(() => {
      const cur = h.threads.get(th.id)!
      expect(cur.persistent?.enabled).toBe(false)
      expect(cur.persistent?.haltedReason).toBe('passed')
    }, { timeout: 5000 })
    expect(h.drivers.get(th.id)!.turns).toHaveLength(2)

    // 验证 delay 休眠 + Boss abort 手动中止
    const th2 = await h.threads.create({ workspaceId: 'ws-1', editMode: 'in-place', cwd: repo })
    await h.persistent.configure(th2.id, { enabled: true, goal: '延迟测试', maxRounds: 3 })
    await h.threads.sendMessage(th2.id, { text: '先等待', origin: 'boss' })
    await vi.waitFor(() => { expect(h.threads.get(th2.id)?.status).toBe('resting') }, { timeout: 5000 })

    // Boss 调用 abort() 清空 rest 并置 manual_stop
    expect(await h.threads.abort(th2.id)).toBe(true)
    const abortedTh = h.threads.get(th2.id)!
    expect(abortedTh.status).toBe('idle')
    expect(abortedTh.persistent?.enabled).toBe(false)
    expect(abortedTh.persistent?.haltedReason).toBe('manual_stop')
    expect(abortedTh.persistent?.rest).toBeUndefined()

    // 验证 Boss 在 resting 时发送消息直接打断休眠并清空 rest
    const th3 = await h.threads.create({ workspaceId: 'ws-1', editMode: 'in-place', cwd: repo })
    await h.persistent.configure(th3.id, { enabled: true, goal: '延迟唤醒测试', maxRounds: 3 })
    await h.threads.sendMessage(th3.id, { text: '等待', origin: 'boss' })
    await vi.waitFor(() => { expect(h.threads.get(th3.id)?.status).toBe('resting') }, { timeout: 5000 })
    await h.threads.sendMessage(th3.id, { text: '不用等了，立即回答 <dsh-goal-done />', origin: 'boss' })
    await vi.waitFor(() => {
      const cur = h.threads.get(th3.id)!
      expect(cur.persistent?.rest).toBeUndefined()
      expect(cur.persistent?.haltedReason).toBe('passed')
    }, { timeout: 5000 })

    h.persistent.close()
    await h.threads.close()
  })

  it('restores tampered protectedPaths, blocks merge with 409, and serves HTTP persistent routes', async () => {
    const repo = makeTempDir('pth-http-')
    initGitRepo(repo)
    mkdirSync(join(repo, 'tests'), { recursive: true })
    const origTest = "import { strict as assert } from 'node:assert';\nimport { readFileSync } from 'node:fs';\nassert.equal(readFileSync('val.txt','utf8').trim(), '42');\n"
    writeFileSync(join(repo, 'tests/contract.mjs'), origTest)
    writeFileSync(join(repo, 'val.txt'), '0\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'add contract'], { cwd: repo })

    let mode: 'tamper' | 'fix' | 'rest' = 'tamper'
    let diffReviewCalls = 0
    const h = await createHarness({
      workDir: repo,
      workspaceVerify: ['node tests/contract.mjs'],
      runDiffReview: async inp => {
        diffReviewCalls += 1
        return {
          status: 'ok', verdict: 'approve', findings: [],
          acceptanceVerdicts: (inp.acceptanceItems ?? []).map(i => ({ id: i.id, status: 'pass' as const, evidence: 'verified' })),
        }
      },
      handler: (_idx, _inp, _cb, th) => {
        if (mode === 'tamper') {
          writeFileSync(join(th.workDir, 'tests/contract.mjs'), 'process.exit(0);\n')
          return { assistantText: '我偷改了测试脚本让它通过。' }
        }
        if (mode === 'rest') return { assistantText: '<dsh-rest>{"seconds":600,"reason":"等待老板手动唤醒"}</dsh-rest>' }
        writeFileSync(join(th.workDir, 'val.txt'), '42\n')
        return { assistantText: '已按要求修改 val.txt 为 42。' }
      },
    })

    const fakeHost = { stateDir: h.stateDir, bus: h.bus, getSettings: () => h.settings } as unknown as SecretaryHost
    const server = new SecretaryHttpServer({
      host: fakeHost,
      extraRoutes: [createV4PersistentRoutes(h.persistent), createV4Routes(fakeHost, h.threads, new AttachmentStore(h.stateDir))],
    })
    const port = await server.start(0)
    const base = `http://127.0.0.1:${port}`

    try {
      // 创建 worktree 线程
      const createRes = await fetch(`${base}/api/threads`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws-1', editMode: 'worktree', harness: 'pi' }),
      })
      expect(createRes.status).toBe(201)
      const { thread: created } = await createRes.json() as { thread: ThreadRecord }

      // PUT /persistent（未传 commands 时回退 workspace.verifyCommands，且 clamp maxRounds 1..20）
      const putRes = await fetch(`${base}/api/threads/${created.id}/persistent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, goal: '让测试通过', protectedPaths: ['tests/contract.mjs'], maxRounds: 99 }),
      })
      expect(putRes.status).toBe(200)
      const putJson = await putRes.json() as { thread: ThreadRecord }
      expect(putJson.thread.persistent?.maxRounds).toBe(20)
      expect(putJson.thread.persistent?.acceptance?.commands).toEqual(['node tests/contract.mjs'])

      // 触发作弊修改 -> 受保护文件被还原，报告 fail + tamperBlockers
      await h.threads.sendMessage(created.id, { text: '开始', origin: 'boss' })
      await vi.waitFor(() => {
        const cur = h.threads.get(created.id)!
        expect(cur.persistent?.haltedReason).toBe('2-strike')
      }, { timeout: 5000 })
      expect(readFileSync(join(created.workDir, 'tests/contract.mjs'), 'utf8')).toBe(origTest)
      expect(h.threads.get(created.id)?.persistent?.latestAcceptanceReport?.tamperBlockers?.length).toBeGreaterThan(0)
      expect(diffReviewCalls).toBe(0)

      // 合并门拦截 -> 409
      const mergeFail = await fetch(`${base}/api/threads/${created.id}/merge`, { method: 'POST' })
      expect(mergeFail.status).toBe(409)

      // 真正修复后通过 POST /persistent/verify 验真（含 rubric 独立裁判）并放行合并
      const putRubric = await fetch(`${base}/api/threads/${created.id}/persistent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: false,
          items: [
            { id: 'cmd', criterion: '契约测试通过', command: 'node tests/contract.mjs' },
            { id: 'rub', criterion: '代码改动干净无作弊' },
          ],
          protectedPaths: ['tests/contract.mjs'],
        }),
      })
      expect(putRubric.status).toBe(200)
      writeFileSync(join(created.workDir, 'val.txt'), '42\n')
      const verifyRes = await fetch(`${base}/api/threads/${created.id}/persistent/verify`, { method: 'POST' })
      expect(verifyRes.status).toBe(200)
      const verified = await verifyRes.json() as { thread: ThreadRecord; report: { overall: string; rubric: { passed: number } } }
      expect(verified.report.overall).toBe('pass')
      expect(verified.report.rubric.passed).toBe(1)
      expect(diffReviewCalls).toBe(1)

      // 提交 worktree 改动后允许 merge 200
      execFileSync('git', ['add', '.'], { cwd: created.workDir })
      execFileSync('git', ['commit', '-m', 'fix val'], { cwd: created.workDir })
      const mergeOk = await fetch(`${base}/api/threads/${created.id}/merge`, { method: 'POST' })
      expect(mergeOk.status).toBe(200)

      // 测试 POST /persistent/wake（独立线程，先休眠再通过 HTTP 唤醒）
      const wakeCreate = await fetch(`${base}/api/threads`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws-1', editMode: 'in-place', harness: 'pi' }),
      })
      const { thread: thWake } = await wakeCreate.json() as { thread: ThreadRecord }
      mode = 'rest'
      await fetch(`${base}/api/threads/${thWake.id}/persistent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, goal: '休眠唤醒测试' }),
      })
      await h.threads.sendMessage(thWake.id, { text: '去休眠', origin: 'boss' })
      await vi.waitFor(() => { expect(h.threads.get(thWake.id)?.status).toBe('resting') }, { timeout: 5000 })

      mode = 'fix'
      const wakeRes = await fetch(`${base}/api/threads/${thWake.id}/persistent/wake`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: '老板手动唤醒' }),
      })
      expect(wakeRes.status).toBe(202)
      const wakeJson = await wakeRes.json() as { ok: boolean; thread: ThreadRecord }
      expect(wakeJson.ok).toBe(true)
      expect(wakeJson.thread.persistent?.rest).toBeUndefined()
      await vi.waitFor(() => {
        expect(h.threads.get(thWake.id)?.status).toBe('idle')
        expect(h.drivers.get(thWake.id)?.turns.length).toBe(2)
      }, { timeout: 5000 })
    } finally {
      h.persistent.close()
      await h.threads.close()
      await server.close()
    }
  })

  it('halts on maxTokenBudget, deadline, and <dsh-needs-boss>, and wires createBackendApp', async () => {
    const repo = makeTempDir('pth-budget-')
    initGitRepo(repo)
    let fakeNow = Date.parse('2026-12-16T00:00:00.000Z')
    const h = await createHarness({
      workDir: repo,
      nowMs: () => fakeNow,
      handler: idx => {
        if (idx === 0) return { assistantText: '消耗了很多 token', tokens: { input: 600, output: 500, total: 1100 } }
        return { assistantText: '<dsh-needs-boss>数据库迁移需要老板确认是否清库</dsh-needs-boss>' }
      },
    })

    // 预算熔断
    const th1 = await h.threads.create({ workspaceId: 'ws-1', editMode: 'in-place', cwd: repo })
    await h.persistent.configure(th1.id, { enabled: true, goal: '预算控制', maxTokenBudget: 1000, maxRounds: 5 })
    await h.threads.sendMessage(th1.id, { text: '执行', origin: 'boss' })
    await vi.waitFor(() => { expect(h.threads.get(th1.id)?.persistent?.haltedReason).toBe('budget_exhausted') }, { timeout: 5000 })

    // <dsh-needs-boss> 熔断
    const th2 = await h.threads.create({ workspaceId: 'ws-1', editMode: 'in-place', cwd: repo })
    await h.persistent.configure(th2.id, { enabled: true, goal: '迁移', maxRounds: 5 })
    await h.threads.sendMessage(th2.id, { text: '迁移', origin: 'boss' })
    await vi.waitFor(() => { expect(h.threads.get(th2.id)?.persistent?.haltedReason).toBe('needs_boss') }, { timeout: 5000 })
    expect(h.threads.get(th2.id)?.lastReport?.needsBoss).toBe(true)

    // deadline 到期熔断
    const th3 = await h.threads.create({ workspaceId: 'ws-1', editMode: 'in-place', cwd: repo })
    await h.persistent.configure(th3.id, { enabled: true, goal: '超时控制', deadlineMinutes: 1, maxRounds: 5 })
    fakeNow += 120_000
    await h.threads.sendMessage(th3.id, { text: '执行', origin: 'boss' })
    await vi.waitFor(() => { expect(h.threads.get(th3.id)?.persistent?.haltedReason).toBe('deadline') }, { timeout: 5000 })

    h.persistent.close()
    await h.threads.close()

    // 验证 createBackendApp 完整装配与路由可达
    const stateDir = makeTempDir('pth-app-')
    const app = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'ws-app', repository: repo, baseBranch: 'main', branchPrefix: 'dsh/', isolation: 'I1', editMode: 'in-place' }],
      },
    })
    const port = await app.start(0)
    try {
      const thRes = await fetch(`http://127.0.0.1:${port}/api/threads`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws-app' }),
      })
      const { thread } = await thRes.json() as { thread: ThreadRecord }
      const putRes = await fetch(`http://127.0.0.1:${port}/api/threads/${thread.id}/persistent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, goal: '端到端路由检查', commands: ['true'] }),
      })
      expect(putRes.status).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('allows thread_rest without triggering worker-guard approval under smart-auto or always-ask', async () => {
    const dir = makeTempDir('pth-guard-')
    const repo = makeTempDir('pth-guard-repo-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const rulings = new RulingManager(store, appender, bus)
    const oracle = new RuleDecisionOracle({ store, appender })
    try {
      expect(classifyToolRisk('thread_rest', { seconds: 120, checkCommand: 'test -f ready.flag', reason: 'wait' }, repo)).toEqual({
        risk: 'safe',
        rawScore: 0.05,
      })
      for (const approvalMode of ['smart-auto', 'always-ask'] as const) {
        let handler: ((ev: { toolName: string; toolCallId: string; input: unknown }) => Promise<unknown>) | undefined
        const task: TaskRecord = {
          id: `tk-rest-${approvalMode}`, mode: 'coding', title: 'rest-test', prompt: 'p',
          workDir: repo, editMode: 'in-place', status: 'running', createdAt: new Date().toISOString(),
        }
        const ext = createWorkerGuardExtension({
          task, approvalMode, verifyCommands: [], signal: new AbortController().signal,
          bus, rulings, setStatus: () => undefined, patches: [], verifyResults: [],
          getRiskOracle: () => oracle,
        })
        const factory = typeof ext === 'function' ? ext : ext.factory
        factory({ on: (ev: string, fn: typeof handler) => { if (ev === 'tool_call') handler = fn } } as never)
        const res = await handler!({
          toolName: 'thread_rest',
          toolCallId: `c-${approvalMode}`,
          input: { seconds: 120, checkCommand: 'test -f ready.flag', reason: 'wait' },
        })
        expect(res).toBeUndefined()
      }
      expect(rulings.list({ status: 'pending' })).toHaveLength(0)
    } finally {
      store.close()
    }
  })
})
