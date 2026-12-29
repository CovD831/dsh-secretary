import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Settings } from '../src/policy.ts'
import {
  DirectThreadManager, type DirectSessionDriver, type DirectTurnCallbacks, type DirectTurnInput,
  type DirectTurnResult, type ThreadRecord,
} from '../src/runtime/direct-threads/index.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { classifyToolRisk, createSandboxedBashOperations, isOsSandboxAvailable } from '../src/runtime/sandbox.ts'
import { buildCliSandboxProfile } from '../src/runtime/cli-adapters/sandbox-cli.ts'
import { createWorkerGuardExtension } from '../src/runtime/worker-guard.ts'
import {
  buildSwarmSecretaryTools, buildSwarmWorkerTools, SwarmOrchestrator, type SwarmFeedInput,
} from '../src/runtime/swarms/index.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { createBackendApp } from '../src/server/app.ts'
import { SecretaryHttpServer } from '../src/server/http-server.ts'
import { createV4SwarmRoutes } from '../src/server/v4-swarm-routes.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock, type SpineEnvelope } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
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
    private readonly handler: (idx: number, input: DirectTurnInput, cb: DirectTurnCallbacks, drv: ScriptedDriver) => Promise<DirectTurnResult> | DirectTurnResult,
  ) {}

  isBusy(): boolean { return this.busy }

  async sendTurn(input: DirectTurnInput, cb: DirectTurnCallbacks): Promise<DirectTurnResult> {
    this.busy = true
    this.turns.push(input)
    try {
      const res = await this.handler(this.turns.length - 1, input, cb, this)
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

  release(res: DirectTurnResult): void {
    const fn = this.pendingResolve
    this.pendingResolve = undefined
    fn?.(res)
  }

  async abort(): Promise<boolean> {
    if (!this.busy) return false
    this.release({ assistantText: '', aborted: true })
    return true
  }

  async dispose(): Promise<void> { await this.abort() }
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error('waitFor timed out')
}

async function createSwarmHarness(opts: {
  repo: string
  stallThresholdMs?: number
  handler: (rec: ThreadRecord, idx: number, input: DirectTurnInput, drv: ScriptedDriver, ctx: { swarms: SwarmOrchestrator }) => Promise<DirectTurnResult> | DirectTurnResult
}) {
  const stateDir = makeTempDir('swarm-state-')
  const store = new StateStore(join(stateDir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(stateDir, 'mem'), lock: new GitRepoLock() }))
  const appender = createSpineAppender(store, flusher)
  const bus = new RuntimeEventBus()
  let nowMs = Date.parse('2026-12-16T06:00:00.000Z')
  const now = () => new Date(nowMs)
  const settings: Settings = {
    approvalMode: 'smart-auto', briefingMode: 'auto', paused: false, models: {},
    workspaces: [{ id: 'ws-sw', repository: opts.repo, baseBranch: 'main', branchPrefix: 'dsh/', isolation: 'I2', editMode: 'worktree', cowPaths: [], verifyCommands: [] }],
  }
  const providers = await ProviderManager.create(stateDir)
  const rulings = new RulingManager(store, appender, bus, now)
  const attachments = new AttachmentStore(stateDir)
  const drivers = new Map<string, ScriptedDriver>()
  const feed: SwarmFeedInput[] = []
  let swarms!: SwarmOrchestrator
  const threads: DirectThreadManager = new DirectThreadManager({
    stateDir, sessionsDir: join(stateDir, 'sessions'), store, appender, bus, providers, rulings, attachments,
    getSettings: () => settings, now,
    getExtraWorkerTools: ctx => buildSwarmWorkerTools(() => swarms, ctx),
    createDriverOverride: rec => {
      const d = new ScriptedDriver(rec.harness, (idx, inp, _cb, drv) => opts.handler(threads.get(rec.id) ?? rec, idx, inp, drv, { swarms }))
      drivers.set(rec.id, d)
      return d
    },
    onPrepareTurn: (rec, text, origin) => swarms.prepareTurn(rec, text, origin),
    onTurnEnded: (rec, outcome) => { void swarms.onThreadTurnEnded(rec, outcome) },
  })
  swarms = new SwarmOrchestrator({
    store, appender, bus, getSettings: () => settings, threads,
    appendFeed: e => { feed.push(e); return e },
    stallThresholdMs: opts.stallThresholdMs ?? 5000, now,
  })
  const server = new SecretaryHttpServer({
    host: { store, appender, bus, getSettings: () => settings } as never,
    extraRoutes: [createV4SwarmRoutes(swarms)],
  })
  const port = await server.start(0)
  return {
    stateDir, store, bus, threads, swarms, drivers, feed,
    advanceMs: (ms: number) => { nowMs += ms },
    now,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => { swarms.close(); await threads.close(); await server.close(); store.close() },
  }
}

describe('Native Built-in Swarm Engine', () => {
  it('runs 3-role pipeline (author -> 0-token reviewer -> @coordinator [done]) with <dsh-board>, #seq expansion & roster branches', async () => {
    const repo = makeTempDir('sw-repo-')
    initGitRepo(repo)
    const events: string[] = []
    let holdAuthor = true
    const h = await createSwarmHarness({
      repo,
      handler: async (rec, _idx, _inp, drv) => {
        if (rec.swarm?.memberName === 'author') {
          if (holdAuthor) return drv.hold()
          return { assistantText: `已修改代码\n<dsh-board>@reviewer [ready] 请审查分支 ${rec.branch}，参考 #1 的目标需求</dsh-board>` }
        }
        if (rec.swarm?.memberName === 'reviewer') {
          return { assistantText: '@coordinator [done] 审查通过，可合并' }
        }
        return { assistantText: '' }
      },
    })
    h.bus.subscribe(ev => { if (ev.type.startsWith('swarm.')) events.push(ev.type) })

    try {
      const createRes = await fetch(`${h.baseUrl}/api/swarms`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: '实现登录模块',
          workspaceId: 'ws-sw',
          goal: '完成登录接口与单测',
          members: [
            { name: 'author', role: 'author', harness: 'claude', brief: '实现登录模块并提交到 worktree 分支' },
            { name: 'reviewer', role: 'reviewer', harness: 'codex', brief: '只读审查 author 分支并给结论' },
            { name: 'integrator', role: 'integrator', harness: 'pi', brief: '必要时执行集成合并' },
          ],
        }),
      })
      expect(createRes.status).toBe(201)
      const created = await createRes.json() as { swarm: { id: string; members: Array<{ name: string; threadId: string; editMode: string; state: string; branch?: string }> } }
      const rev = created.swarm.members.find(m => m.name === 'reviewer')!
      const intg = created.swarm.members.find(m => m.name === 'integrator')!
      const auth = created.swarm.members.find(m => m.name === 'author')!
      expect(auth.editMode).toBe('worktree')
      expect(auth.branch).toBeTruthy()
      expect(rev.editMode).toBe('in-place')
      expect(rev.state).toBe('waiting')
      await waitFor(() => Boolean(h.drivers.get(auth.threadId)?.isBusy()))
      expect(h.drivers.get(rev.threadId)).toBeUndefined()
      expect(h.drivers.get(intg.threadId)).toBeUndefined()

      holdAuthor = false
      h.drivers.get(auth.threadId)!.release({
        assistantText: `已修改代码\n<dsh-board>@reviewer [ready] 请审查分支 ${auth.branch}，参考 #1 的目标需求</dsh-board>`,
      })

      await waitFor(() => h.feed.some(f => f.text.includes('【蜂群进展】') && f.text.includes('@reviewer')))
      const revDriver = h.drivers.get(rev.threadId)!
      expect(revDriver.turns.length).toBe(1)
      expect(revDriver.turns[0]!.prompt).toContain('只读审查 author 分支并给结论')
      expect(revDriver.turns[0]!.prompt).toContain(`branch=${auth.branch}`)
      expect(revDriver.turns[0]!.prompt).toContain('被点名引用的历史看板帖')
      expect(revDriver.turns[0]!.prompt).toContain('#1 [@coordinator')
      expect(h.drivers.get(intg.threadId)).toBeUndefined()

      const detail = await (await fetch(`${h.baseUrl}/api/swarms/${created.swarm.id}`)).json() as { swarm: { status: string; headSeq: number }; posts: Array<{ seq: number; sender: string; isDone?: boolean }> }
      expect(detail.swarm.status).toBe('active')
      expect(detail.posts.at(-1)?.sender).toBe('reviewer')
      expect(detail.posts.at(-1)?.isDone).toBe(true)
      expect(events).toContain('swarm.updated')
      expect(events).toContain('swarm.posted')

      const revTimeline = h.threads.getTimeline(rev.threadId).rows.map(r => r.item)
      const revUserMsgs = revTimeline.filter(it => it.kind === 'user_message').map(it => (it as { text: string }).text)
      expect(revUserMsgs.some(t => t.includes('[蜂群看板唤醒]'))).toBe(true)
      expect(revUserMsgs.join('\n')).not.toContain('__SWARM_WAKE__')

      h.advanceMs(10_000)
      await h.swarms.tickStallMonitor()
      const afterStall = h.swarms.getSwarm(created.swarm.id)
      expect(afterStall.swarm.status).toBe('active')
      expect(afterStall.swarm.headSeq).toBe(detail.swarm.headSeq)
      expect(h.drivers.get(intg.threadId)).toBeUndefined()
    } finally {
      await h.close()
    }
  })

  it('supports Pi worker post_message/read_board tools without duplicate fallback post & Secretary swarm_* tools', async () => {
    const repo = makeTempDir('sw-tools-')
    initGitRepo(repo)
    const h = await createSwarmHarness({
      repo,
      handler: async (rec, _idx, _inp, _drv, ctx) => {
        if (rec.swarm?.memberName === 'coder') {
          const tools = buildSwarmWorkerTools(() => ctx.swarms, { taskId: rec.id, workspaceId: rec.workspaceId })
          expect(tools.map(t => t.name)).toEqual(['post_message', 'read_board'])
          const readRes = await tools[1]!.execute('c1', { since: 0, limit: 10 }, AbortSignal.timeout(1000), undefined, {} as never)
          expect((readRes.details as { ok: boolean; posts: unknown[] }).ok).toBe(true)
          await tools[0]!.execute('c2', { text: '@coordinator [done] 已通过 post_message 汇报' }, AbortSignal.timeout(1000), undefined, {} as never)
          return { assistantText: '@coordinator 我已在回复中再次提到，但不得重复发帖' }
        }
        return { assistantText: '' }
      },
    })

    try {
      const nonSwarm = await h.threads.create({ title: 'regular', workspaceId: 'ws-sw', harness: 'pi', editMode: 'in-place' })
      expect(buildSwarmWorkerTools(() => h.swarms, { taskId: nonSwarm.id })).toEqual([])

      const secTools = Object.fromEntries(buildSwarmSecretaryTools(() => h.swarms).map(t => [t.name, t]))
      const createRes = await secTools.swarm_manage!.execute('s1', {
        action: 'create', title: '工具测试群', workspaceId: 'ws-sw',
        members: [{ name: 'coder', role: 'author', harness: 'pi', brief: '使用工具汇报' }],
      }, AbortSignal.timeout(2000), undefined, {} as never)
      const swarmId = (createRes.details as { swarm: { id: string } }).swarm.id

      await waitFor(() => h.swarms.getSwarm(swarmId).posts.some(p => p.sender === 'coder'))
      await new Promise(r => setTimeout(r, 40))
      const postsAfter = h.swarms.getSwarm(swarmId).posts.filter(p => p.sender === 'coder')
      expect(postsAfter.length).toBe(1)
      expect(postsAfter[0]!.text).toContain('post_message')

      await secTools.swarm_manage!.execute('s2', {
        action: 'add', swarmId,
        member: { name: 'helper', role: 'worker', harness: 'pi', brief: '辅助成员', wakeOnStart: false },
      }, AbortSignal.timeout(2000), undefined, {} as never)
      await secTools.swarm_post!.execute('s3', { swarmId, text: '@helper 请确认' }, AbortSignal.timeout(2000), undefined, {} as never)
      const readSec = await secTools.swarm_read!.execute('s4', { swarmId, sinceSeq: 0 }, AbortSignal.timeout(2000), undefined, {} as never)
      expect((readSec.details as { posts: unknown[] }).posts.length).toBeGreaterThanOrEqual(4)
      await secTools.swarm_manage!.execute('s5', { action: 'complete', swarmId, summary: '完成', cleanupWorktrees: true }, AbortSignal.timeout(2000), undefined, {} as never)
      expect(h.swarms.getSwarm(swarmId).swarm.status).toBe('completed')
    } finally {
      await h.close()
    }
  })

  it('coalesces pendingWake when working member is mentioned mid-turn and lets Boss @all reset autoTurnsSinceHuman', async () => {
    const repo = makeTempDir('sw-wake-')
    initGitRepo(repo)
    let holdFirst = true
    const h = await createSwarmHarness({
      repo,
      handler: async (rec, idx, _inp, drv) => {
        if (rec.swarm?.memberName === 'author' && idx === 0 && holdFirst) return drv.hold()
        return { assistantText: `<dsh-board>@coordinator [done] ${rec.swarm?.memberName}#${idx}</dsh-board>` }
      },
    })

    try {
      const res = await h.swarms.createSwarm({
        title: '并发合并唤醒', workspaceId: 'ws-sw',
        members: [
          { name: 'author', role: 'author', harness: 'pi', brief: '编码' },
          { name: 'tester', role: 'worker', harness: 'pi', brief: '测试', wakeOnStart: false },
        ],
      })
      const auth = res.swarm.members.find(m => m.name === 'author')!
      const tester = res.swarm.members.find(m => m.name === 'tester')!
      await waitFor(() => Boolean(h.drivers.get(auth.threadId)?.isBusy()))

      await fetch(`${h.baseUrl}/api/swarms/${res.swarm.id}/posts`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '@author 补充需求 A' }),
      })
      await fetch(`${h.baseUrl}/api/swarms/${res.swarm.id}/posts`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '@author 补充需求 B' }),
      })
      const mid = h.swarms.getSwarm(res.swarm.id).swarm.members.find(m => m.name === 'author')!
      expect(mid.state).toBe('working')
      expect(mid.pendingWake).toBe(true)

      holdFirst = false
      h.drivers.get(auth.threadId)!.release({ assistantText: '第一轮完成' })
      await waitFor(() => (h.drivers.get(auth.threadId)?.turns.length ?? 0) === 2 && !h.drivers.get(auth.threadId)?.isBusy())
      const secondPrompt = h.drivers.get(auth.threadId)!.turns[1]!.prompt
      expect(secondPrompt).toContain('补充需求 A')
      expect(secondPrompt).toContain('补充需求 B')

      await h.swarms.postToBoard(res.swarm.id, { sender: 'author', text: '@tester 请跟进' })
      await waitFor(() => (h.drivers.get(tester.threadId)?.turns.length ?? 0) === 1 && !h.drivers.get(tester.threadId)?.isBusy())
      expect(h.swarms.getSwarm(res.swarm.id).swarm.autoTurnsSinceHuman).toBe(1)

      holdFirst = true
      await h.threads.sendMessage(tester.threadId, { text: '老板单聊插一句', origin: 'boss', delivery: 'auto' }).catch(() => undefined)
      const testerDriver = h.drivers.get(tester.threadId)!
      const bossPost = await fetch(`${h.baseUrl}/api/swarms/${res.swarm.id}/posts`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '@all 统一调整接口' }),
      })
      expect(bossPost.status).toBe(201)
      await waitFor(() => testerDriver.turns.length >= 2 && (h.drivers.get(auth.threadId)?.turns.length ?? 0) === 3)
      expect(h.swarms.getSwarm(res.swarm.id).swarm.autoTurnsSinceHuman).toBe(0)
    } finally {
      await h.close()
    }
  })

  it('trips maxAutoTurns circuit breaker, supports resume, and runs 0-token tickStallMonitor', async () => {
    const repo = makeTempDir('sw-breaker-')
    initGitRepo(repo)
    const h = await createSwarmHarness({
      repo, stallThresholdMs: 5000,
      handler: async (rec) => {
        if (rec.swarm?.memberName === 'ping') return { assistantText: '<dsh-board>@pong 球给你</dsh-board>' }
        if (rec.swarm?.memberName === 'pong') return { assistantText: '<dsh-board>@ping 球还你</dsh-board>' }
        return { assistantText: '' }
      },
    })

    try {
      const { swarm } = await h.swarms.createSwarm({
        title: '乒乓熔断', workspaceId: 'ws-sw', maxAutoTurns: 4,
        members: [
          { name: 'ping', role: 'worker', harness: 'pi', brief: '乒乓A' },
          { name: 'pong', role: 'worker', harness: 'pi', brief: '乒乓B', wakeOnStart: false },
        ],
      })
      await waitFor(() => h.swarms.getSwarm(swarm.id).swarm.status === 'paused')
      const paused = h.swarms.getSwarm(swarm.id)
      expect(paused.swarm.autoTurnsSinceHuman).toBe(4)
      expect(paused.posts.at(-1)?.text).toContain('[paused] 已达连续自动交接上限')
      expect(paused.swarm.members.some(m => m.pendingWake)).toBe(true)
      const turnsBeforeResume = paused.swarm.members.reduce((sum, m) => sum + (h.drivers.get(m.threadId)?.turns.length ?? 0), 0)

      const resumeRes = await fetch(`${h.baseUrl}/api/swarms/${swarm.id}/status`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'resume' }),
      })
      expect(resumeRes.status).toBe(200)
      await waitFor(() => {
        const curTurns = h.swarms.getSwarm(swarm.id).swarm.members.reduce((sum, m) => sum + (h.drivers.get(m.threadId)?.turns.length ?? 0), 0)
        return curTurns > turnsBeforeResume
      })
      await h.swarms.updateStatus(swarm.id, { action: 'complete', summary: 'breaker test done' })

      const stallSwarm = await h.swarms.createSwarm({
        title: '停滞巡检', workspaceId: 'ws-sw',
        members: [{ name: 'sleeper', role: 'reviewer', harness: 'codex', brief: '只读不回', wakeOnStart: false }],
      })
      await h.swarms.postToBoard(stallSwarm.swarm.id, { sender: 'boss', text: '@sleeper 请审阅' })
      await waitFor(() => (h.drivers.get(stallSwarm.swarm.members[0]!.threadId)?.turns.length ?? 0) === 1)
      await waitFor(() => h.swarms.getSwarm(stallSwarm.swarm.id).swarm.workingCount === 0)

      h.advanceMs(6000)
      await h.swarms.tickStallMonitor()
      await waitFor(() => h.swarms.getSwarm(stallSwarm.swarm.id).swarm.workingCount === 0)
      expect(h.swarms.getSwarm(stallSwarm.swarm.id).posts.filter(p => p.isStall).length).toBe(1)

      h.advanceMs(6000)
      await h.swarms.tickStallMonitor()
      await waitFor(() => h.swarms.getSwarm(stallSwarm.swarm.id).swarm.workingCount === 0)
      expect(h.swarms.getSwarm(stallSwarm.swarm.id).posts.filter(p => p.isStall).length).toBe(2)

      h.advanceMs(6000)
      await h.swarms.tickStallMonitor()
      expect(h.swarms.getSwarm(stallSwarm.swarm.id).swarm.status).toBe('paused')
      expect(h.feed.some(f => f.text.includes('【蜂群停滞】') && f.text.includes('@sleeper'))).toBe(true)

      const silentSwarm = await h.swarms.createSwarm({
        title: '漏点名停滞', workspaceId: 'ws-sw',
        members: [
          { name: 'forgetful', role: 'worker', harness: 'pi', brief: '不点名', wakeOnStart: false },
          { name: 'observer', role: 'reviewer', harness: 'codex', brief: '零开机', wakeOnStart: false },
        ],
      })
      await h.swarms.postToBoard(silentSwarm.swarm.id, { sender: 'forgetful', text: '我做完了但忘了点名也忘了写done' })
      h.advanceMs(6000)
      await h.swarms.tickStallMonitor()
      expect(h.swarms.getSwarm(silentSwarm.swarm.id).swarm.status).toBe('paused')
      expect(h.swarms.getSwarm(silentSwarm.swarm.id).posts.some(p => p.isStall)).toBe(false)
      expect(h.feed.some(f => f.text.includes('未点名交接且未标记 [done]'))).toBe(true)
    } finally {
      await h.close()
    }
  })

  it('validates names, cleans worktrees on member kill & complete, redacts M0 Spine, and wires BackendApp', async () => {
    const repo = makeTempDir('sw-clean-')
    initGitRepo(repo)
    const h = await createSwarmHarness({ repo, handler: async () => ({ assistantText: '' }) })

    try {
      for (const bad of ['Upper', 'all', 'coordinator', 'boss', 'monitor']) {
        const badRes = await fetch(`${h.baseUrl}/api/swarms`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'bad', workspaceId: 'ws-sw', members: [{ name: bad, harness: 'pi', brief: 'x' }] }),
        })
        expect(badRes.status).toBe(400)
      }

      const { swarm } = await h.swarms.createSwarm({
        title: '清理与脱敏', workspaceId: 'ws-sw',
        members: [
          { name: 'dev-1', role: 'author', harness: 'pi', brief: '开发1', wakeOnStart: false },
          { name: 'dev-2', role: 'author', harness: 'pi', brief: '开发2', wakeOnStart: false },
        ],
      })
      const th1 = h.threads.get(swarm.members[0]!.threadId)!
      const th2 = h.threads.get(swarm.members[1]!.threadId)!
      expect(existsSync(th1.workDir)).toBe(true)
      expect(existsSync(th2.workDir)).toBe(true)

      await h.swarms.postToBoard(swarm.id, { sender: 'boss', text: 'token sk-1234567890abcdef1234567890abcdef' })
      const delRes = await fetch(`${h.baseUrl}/api/swarms/${swarm.id}/members/dev-1?cleanupWorktree=1`, { method: 'DELETE' })
      expect(delRes.status).toBe(200)
      expect(existsSync(th1.workDir)).toBe(false)
      expect(h.swarms.getSwarm(swarm.id).swarm.members.find(m => m.name === 'dev-1')?.state).toBe('killed')

      const compRes = await fetch(`${h.baseUrl}/api/swarms/${swarm.id}/status`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'complete', summary: '全部清理', cleanupWorktrees: true }),
      })
      expect(compRes.status).toBe(200)
      expect(existsSync(th2.workDir)).toBe(false)
      for (const act of ['pause', 'resume']) {
        const errRes = await fetch(`${h.baseUrl}/api/swarms/${swarm.id}/status`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: act }),
        })
        expect(errRes.status).toBe(409)
      }

      const rows = h.store.db.prepare('SELECT value FROM event_spine').all() as Array<{ value: string }>
      const spineEvents = rows.map(r => JSON.parse(r.value) as SpineEnvelope).filter(e => e.stream === `swarm:${swarm.id}`)
      expect(spineEvents.some(e => e.type === 'swarm.created')).toBe(true)
      expect(spineEvents.some(e => e.type === 'swarm.posted')).toBe(true)
      expect(spineEvents.some(e => e.type === 'swarm.status_changed')).toBe(true)
      expect(JSON.stringify(spineEvents)).not.toContain('sk-1234567890abcdef1234567890abcdef')
    } finally {
      await h.close()
    }

    const appState = makeTempDir('sw-app-')
    const app = await createBackendApp({ stateDir: appState, includeBuiltinDeposits: false })
    try {
      const port = await app.start(0)
      const listRes = await fetch(`http://127.0.0.1:${port}/api/swarms`)
      expect(listRes.status).toBe(200)
      expect(await listRes.json()).toEqual({ swarms: [] })
      expect(app.swarms).toBeDefined()
    } finally {
      await app.close()
    }
  })

  it('allows post_message/read_board without approval while preserving unknown-tool baseline, and allows git commit in worktree Seatbelt', async () => {
    const repo = makeTempDir('sw-wt-sb-')
    initGitRepo(repo)
    const wt = join(makeTempDir('sw-wt-dir-'), 'wt1')
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'sec/th-wt1', wt, 'main'], { stdio: 'ignore' })

    expect(classifyToolRisk('read_board', {}, wt).rawScore).toBe(0.05)
    expect(classifyToolRisk('unknown_custom_tool', {}, wt)).toMatchObject({ risk: 'ask', rawScore: 0.75 })

    const store = new StateStore(':memory:')
    const bus = new RuntimeEventBus()
    const rulings = new RulingManager(store, { append: () => undefined } as never, bus)
    let toolHandler: ((ev: { toolName: string; toolCallId: string; input: unknown }) => Promise<unknown>) | undefined
    const ext = createWorkerGuardExtension({
      task: { id: 'th-wt1', title: 'wt', mode: 'coding', status: 'running', harness: 'pi', workspaceId: 'ws', workDir: wt, editMode: 'worktree', prompt: '', createdAt: new Date().toISOString() },
      approvalMode: 'smart-auto', verifyCommands: [], signal: AbortSignal.abort(), bus, rulings,
      setStatus: () => undefined, patches: [], verifyResults: [],
      getRiskOracle: () => ({
        async routeIntake() { return { choice: 'coding' as const, confidence: 0.8, rawScore: 0.8, source: 'rule' } },
        async scoreToolCall({ ruleScore }) { return { score: ruleScore, source: 'rule', decision: ruleScore >= 0.15 ? 'ask' as const : 'allow' as const } },
        async filterMemoryRecall({ candidates }: { readonly candidates: readonly { readonly id: string; readonly baseScore: number }[] }) {
          return candidates.map(c => ({ id: c.id, score: c.baseScore, keep: true }))
        },
      }),
    })
    const initExt = typeof ext === 'function' ? ext : ext.factory
    initExt({ on: (ev: string, fn: typeof toolHandler) => { if (ev === 'tool_call') toolHandler = fn } } as never)
    expect(await toolHandler!({ toolName: 'post_message', toolCallId: 'c1', input: { text: '@reviewer hi' } })).toBeUndefined()
    expect(await toolHandler!({ toolName: 'read_board', toolCallId: 'c2', input: {} })).toBeUndefined()
    expect(rulings.list({ status: 'pending' })).toHaveLength(0)
    store.close()

    if (isOsSandboxAvailable()) {
      const sb = createSandboxedBashOperations(wt, { tempDir: makeTempDir('sw-wt-tmp-') })
      expect(sb.mode).toBe('macos-seatbelt')
      writeFileSync(join(wt, 'README.md'), 'hello\nupdated\n')
      let out = ''
      const res = await sb.operations.exec(
        'git add README.md && git commit -m "wt commit" && git rev-parse --short HEAD',
        wt,
        { onData: d => { out += d.toString('utf8') } },
      )
      expect(res.exitCode).toBe(0)
      expect(out).toContain('wt commit')
      const escapeRes = await sb.operations.exec(`touch "${join(repo, 'escaped.txt')}"`, wt, { onData: () => undefined })
      expect(escapeRes.exitCode).not.toBe(0)
      expect(existsSync(join(repo, 'escaped.txt'))).toBe(false)
      expect(buildCliSandboxProfile('codex', wt)).toContain('/objects')
      expect(buildCliSandboxProfile('codex', wt, [], { readonly: true })).not.toContain('/objects')
    }
  })
})
