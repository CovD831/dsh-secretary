import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DirectThreadManager, type DirectSessionDriver, type DirectTurnCallbacks,
  type DirectTurnInput, type DirectTurnResult, type ThreadRecord,
} from '../src/runtime/direct-threads/index.ts'
import { executeDirectTurn } from '../src/runtime/direct-threads/turn-executor.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { formatGitConflictError, mergeWorktreeTask } from '../src/runtime/worktree-delivery.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { ThreadStore } from '../src/storage/thread-store.ts'
import type { Settings } from '../src/policy.ts'
import type { WorkspaceDef } from '../src/workspaces/types.ts'

const tempDirs: string[] = []
const servers: Server[] = []

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function gitSync(args: readonly string[], cwd: string): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()
}

function initGitRepo(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const val = 1\n', 'utf8')
  gitSync(['init', '-b', 'main'], dir)
  gitSync(['config', 'user.email', 'test@local'], dir)
  gitSync(['config', 'user.name', 'Tester'], dir)
  gitSync(['add', '-A'], dir)
  gitSync(['commit', '-m', 'init'], dir)
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('v7.9 Packet 2: Steer Markdown Integrity, Boot Interruption Notice & Git Conflict Humanization', () => {
  it('1. mid-stream steer does not split **bold** markdown and onAssistantMessageEnd seals bubble in place before post-steer bubble', async () => {
    const dir = mkTmp('p2-steer-exec-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const providers = await ProviderManager.create(dir)
    const rulings = new RulingManager(store, appender, bus)
    const attachments = new AttachmentStore(dir)
    const settings: Settings = {
      approvalMode: 'smart-auto', briefingMode: 'auto', paused: false, models: {},
      workspaces: [{ id: 'ws1', repository: dir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I1', editMode: 'in-place', cowPaths: [], verifyCommands: [] }],
    }

    let firstChunkSent!: () => void
    const firstChunkP = new Promise<void>(r => { firstChunkSent = r })
    let releaseRest!: () => void
    const restGate = new Promise<void>(r => { releaseRest = r })

    let busy = false
    const fakeDriver: DirectSessionDriver = {
      harness: 'pi', canSteer: true,
      isBusy: () => busy,
      sendTurn: async (_inp, cb) => {
        busy = true
        try {
          cb.onAssistantDelta('第一段 **加粗')
          firstChunkSent()
          await restGate
          cb.onAssistantDelta('文本** 结束。')
          cb.onAssistantMessageEnd?.()
          cb.onAssistantDelta('纠偏后第二段回复。')
          cb.onAssistantMessageEnd?.()
          return { assistantText: '第一段 **加粗文本** 结束。\n\n纠偏后第二段回复。' }
        } finally {
          busy = false
        }
      },
      steer: async () => true,
      abort: async () => true,
      dispose: async () => undefined,
    }

    const mgr = new DirectThreadManager({
      stateDir: dir, sessionsDir: join(dir, 'sessions'), store, appender, bus, providers, rulings, attachments,
      getSettings: () => settings, createDriverOverride: () => fakeDriver,
    })

    const emittedItems: Array<{ seq: number; id: string; kind: string; streaming?: boolean; text?: string }> = []
    const unsub = bus.subscribe(ev => {
      if (ev.type === 'thread.item') {
        const d = ev.data as { seq: number; item: { id: string; kind: string; streaming?: boolean; text?: string } }
        emittedItems.push({ seq: d.seq, id: d.item.id, kind: d.item.kind, streaming: d.item.streaming, text: d.item.text })
      }
    })

    try {
      const th = await mgr.create({ workspaceId: 'ws1', harness: 'pi', editMode: 'in-place' })
      await mgr.sendMessage(th.id, { text: '开始执行' })
      await firstChunkP
      await new Promise(r => setTimeout(r, 60))

      const steerRes = await mgr.sendMessage(th.id, { text: '中间插队纠偏', delivery: 'steer' })
      expect(steerRes.appliedDelivery).toBe('steer')
      await new Promise(r => setTimeout(r, 60))

      releaseRest()
      await new Promise<void>(resolve => {
        const check = () => (mgr.get(th.id)?.status === 'idle' ? resolve() : setTimeout(check, 20))
        check()
      })

      const rows = mgr.getTimeline(th.id).rows.map(r => r.item)
      const assistants = rows.filter(i => i.kind === 'assistant_message')
      expect(assistants).toHaveLength(2)
      expect(assistants[0]?.kind === 'assistant_message' && assistants[0].text).toBe('第一段 **加粗文本** 结束。')
      expect(assistants[0]?.kind === 'assistant_message' && assistants[0].streaming).toBe(false)
      expect(assistants[1]?.kind === 'assistant_message' && assistants[1].text).toBe('纠偏后第二段回复。')
      expect(assistants[1]?.kind === 'assistant_message' && assistants[1].streaming).toBe(false)
      expect(rows.map(i => i.kind)).toEqual(['user_message', 'assistant_message', 'user_message', 'assistant_message'])

      const sealedEv = emittedItems.find(e => e.id === assistants[0]!.id && e.streaming === false)
      expect(sealedEv).toBeDefined()
      expect(sealedEv?.seq).toBe(0)
      expect(sealedEv?.text).toBe('第一段 **加粗文本** 结束。')
    } finally {
      unsub()
      await mgr.close()
      store.close()
    }
  })

  it('2. executeDirectTurn still seals unsealed assistantItem in cleanup even when driver throws without onAssistantMessageEnd', async () => {
    const dir = mkTmp('p2-cleanup-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const threadStore = new ThreadStore(store)
    const rec: ThreadRecord = {
      id: 'th-unsealed', title: 'cleanup', harness: 'claude', editMode: 'in-place',
      workDir: dir, status: 'running', canSteer: false, createdAt: '2026-12-19T00:00:00Z', updatedAt: '2026-12-19T00:00:00Z',
    }
    threadStore.upsertThread(rec)

    const driver: DirectSessionDriver = {
      harness: 'claude', canSteer: false, isBusy: () => false,
      sendTurn: async (_inp: DirectTurnInput, cb: DirectTurnCallbacks): Promise<DirectTurnResult> => {
        cb.onAssistantDelta('partial **text')
        throw new Error('unexpected crash')
      },
      abort: async () => false, dispose: async () => undefined,
    }

    await executeDirectTurn({
      rec, driver, input: { prompt: 'go' }, threadStore, bus, appender,
      now: () => new Date(), isClosed: () => false,
      getThread: id => threadStore.getThread(id),
      emitUpdated: r => threadStore.upsertThread(r),
      appendAndEmit: (tid, item) => { threadStore.appendItem(tid, item); return item },
      onDrainNext: () => undefined,
    })

    const items = threadStore.listItems('th-unsealed').rows.map(r => r.item)
    const assistant = items.find(i => i.kind === 'assistant_message')
    expect(assistant?.kind === 'assistant_message' && assistant.streaming).toBe(false)
    expect(assistant?.kind === 'assistant_message' && assistant.text).toBe('partial **text')
    store.close()
  })

  it('3. real PiDirectDriver handles mid-stream steer without splitting **bold** and separates assistant segments with \\n\\n', async () => {
    const dir = mkTmp('p2-pi-real-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })

    let sawFirstDelta!: () => void
    const firstDeltaP = new Promise<void>(r => { sawFirstDelta = r })
    let releaseEndOfTurn1!: () => void
    let turn1EndGate = new Promise<void>(r => { releaseEndOfTurn1 = r })

    let reqCount = 0
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        reqCount += 1
        const body = JSON.parse(raw || '{}') as { model?: string }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify({ id: `c${reqCount}`, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        const done = () => { if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end() } }

        if (reqCount === 1) {
          emit({ role: 'assistant', content: '前半段 **关键' })
          void turn1EndGate.then(() => {
            emit({ content: '结论** 已输出。' })
            emit({}, 'stop')
            done()
          })
          return
        }
        emit({ role: 'assistant', content: '已收到纠偏并继续完成。' })
        emit({}, 'stop')
        done()
      })
    })
    servers.push(srv)
    const mockPort = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    await app.start(0)
    const unsub = app.host.bus.subscribe(ev => {
      if (ev.type === 'thread.item' && (ev.data as { item?: { kind?: string; text?: string } })?.item?.kind === 'assistant_message') {
        sawFirstDelta()
      }
      if (ev.type === 'thread.delta' && String((ev.data as { delta?: string })?.delta ?? '').includes('关键')) {
        sawFirstDelta()
      }
    })

    let turnOutcomeText = ''
    try {
      app.host.providers.upsertProvider({
        id: 'local', name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-test-1234',
        models: [{ id: 'pi-m', name: 'Pi M' }],
      })
      app.host.updateSettings({
        models: { codingWorker: { provider: 'local', model: 'pi-m' }, secretary: { provider: 'local', model: 'pi-m' } },
        workspaces: [{ id: 'demo', repository: workDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I1', editMode: 'in-place', cowPaths: [], verifyCommands: [] }],
      })

      const unsubTurn = app.host.bus.subscribe(ev => {
        if (ev.type === 'thread.report_ready') {
          const rep = (ev.data as { report?: { brief?: string } })?.report
          if (rep?.brief) turnOutcomeText = rep.brief
        }
      })

      const th = await app.threads.create({ workspaceId: 'demo', harness: 'pi', editMode: 'in-place' })
      await app.threads.sendMessage(th.id, { text: '请开始分析', origin: 'boss' })
      await firstDeltaP
      await new Promise(r => setTimeout(r, 60))

      const steered = await app.threads.sendMessage(th.id, { text: '重点关注报错根因', delivery: 'steer', origin: 'boss' })
      expect(steered.appliedDelivery).toBe('steer')
      await new Promise(r => setTimeout(r, 60))

      releaseEndOfTurn1()
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 8000
        const check = () => {
          const cur = app.threads.get(th.id)
          if (cur?.status === 'idle' && reqCount >= 2) return resolve()
          if (Date.now() > deadline) return reject(new Error(`timeout waiting thread idle (status=${cur?.status}, reqCount=${reqCount})`))
          setTimeout(check, 25)
        }
        check()
      })
      unsubTurn()

      const rows = app.threads.getTimeline(th.id).rows.map(r => r.item)
      const assistants = rows.filter(i => i.kind === 'assistant_message')
      expect(rows.map(i => i.kind)).toEqual(['user_message', 'assistant_message', 'user_message', 'assistant_message'])
      expect(assistants).toHaveLength(2)
      expect(assistants[0]?.kind === 'assistant_message' && assistants[0].text).toBe('前半段 **关键结论** 已输出。')
      expect(assistants[0]?.kind === 'assistant_message' && assistants[0].streaming).toBe(false)
      expect(assistants[1]?.kind === 'assistant_message' && assistants[1].text).toBe('已收到纠偏并继续完成。')
      expect(assistants[1]?.kind === 'assistant_message' && assistants[1].streaming).toBe(false)
      expect(turnOutcomeText).toBe('前半段 **关键结论** 已输出。\n已收到纠偏并继续完成。')

      // Also verify raw DirectTurnOutcome.assistantText from real PiDirectDriver has exact '\n\n' gap
      let rawAssistantText = ''
      reqCount = 0
      let sawSecondDelta!: () => void
      const secondDeltaP = new Promise<void>(r => { sawSecondDelta = r })
      let releaseSecondTurn1!: () => void
      turn1EndGate = new Promise<void>(r => { releaseSecondTurn1 = r })
      const mgrDirect = new DirectThreadManager({
        stateDir, sessionsDir: join(stateDir, 'sessions-direct'), store: app.host.store, appender: app.host.appender,
        bus: app.host.bus, providers: app.host.providers, rulings: app.host.rulings, attachments: app.host.attachments,
        getSettings: () => app.host.getSettings(),
        onTurnEnded: (_rec, outcome) => { rawAssistantText = outcome.assistantText },
      })
      const unsub2 = app.host.bus.subscribe(ev => {
        if (ev.type === 'thread.delta' && String((ev.data as { delta?: string })?.delta ?? '').includes('关键')) sawSecondDelta()
        if (ev.type === 'thread.item' && (ev.data as { item?: { kind?: string; text?: string } })?.item?.text?.includes('关键')) sawSecondDelta()
      })
      try {
        const th2 = await mgrDirect.create({ workspaceId: 'demo', harness: 'pi', editMode: 'in-place' })
        await mgrDirect.sendMessage(th2.id, { text: '二轮验证', origin: 'boss' })
        await secondDeltaP
        await new Promise(r => setTimeout(r, 60))
        await mgrDirect.sendMessage(th2.id, { text: '补充纠偏', delivery: 'steer', origin: 'boss' })
        await new Promise(r => setTimeout(r, 60))
        releaseSecondTurn1()
        await new Promise<void>((resolve, reject) => {
          const deadline = Date.now() + 8000
          const check = () => {
            if (mgrDirect.get(th2.id)?.status === 'idle' && rawAssistantText) return resolve()
            if (Date.now() > deadline) return reject(new Error('timeout waiting mgrDirect idle'))
            setTimeout(check, 25)
          }
          check()
        })
        expect(rawAssistantText).toBe('前半段 **关键结论** 已输出。\n\n已收到纠偏并继续完成。')
      } finally {
        unsub2()
        await mgrDirect.close()
      }
    } finally {
      unsub()
      await app.close()
    }
  }, 15_000)

  it('4. boot recovery writes timeline error notice, updates lastError, notifies secretary feed only for secretary-origin threads, and preserves resting', async () => {
    const dir = mkTmp('p2-boot-notice-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })

    const app1 = await createBackendApp({
      stateDir, includeBuiltinDeposits: false,
      initialSettings: { workspaces: [{ id: 'demo', repository: workDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I1', editMode: 'in-place', cowPaths: [], verifyCommands: [] }] },
    })
    const thSec = await app1.threads.create({ workspaceId: 'demo', harness: 'pi', editMode: 'in-place', title: '总秘派发工位' })
    const thBoss = await app1.threads.create({ workspaceId: 'demo', harness: 'claude', editMode: 'in-place', title: '老板直聊工位' })
    const thRest = await app1.threads.create({ workspaceId: 'demo', harness: 'pi', editMode: 'in-place', title: '休眠中工位' })

    app1.threads.appendAndEmit(thSec.id, { id: 'u-s1', kind: 'user_message', createdAt: '2026-12-19T00:00:00Z', text: '排查问题', origin: 'secretary', delivery: 'direct' })
    app1.threads.appendAndEmit(thSec.id, { id: 'a-s1', kind: 'assistant_message', createdAt: '2026-12-19T00:00:01Z', text: '正在查看…', streaming: true })
    app1.threads.appendAndEmit(thSec.id, { id: 'tc-s1', kind: 'tool_call', createdAt: '2026-12-19T00:00:02Z', name: 'bash', category: 'bash', status: 'running' })
    app1.threads.emitUpdated({ ...app1.threads.get(thSec.id)!, status: 'running', lastError: 'stale transient error' })

    app1.threads.appendAndEmit(thBoss.id, { id: 'u-b1', kind: 'user_message', createdAt: '2026-12-19T00:00:00Z', text: '帮我改下', origin: 'boss', delivery: 'direct' })
    app1.threads.emitUpdated({ ...app1.threads.get(thBoss.id)!, status: 'waiting_approval' })

    app1.threads.emitUpdated({ ...app1.threads.get(thRest.id)!, status: 'resting' })
    await app1.close()

    const app2 = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    try {
      const recSec = app2.threads.get(thSec.id)!
      expect(recSec.status).toBe('idle')
      expect(recSec.lastError).toBe('服务重启，上轮执行已中断，已恢复待命（可直接继续对话）')
      const secItems = app2.threads.getTimeline(thSec.id).rows.map(r => r.item)
      expect(secItems.find(i => i.id === 'a-s1')?.kind === 'assistant_message' && (secItems.find(i => i.id === 'a-s1') as { streaming?: boolean }).streaming).toBe(false)
      expect(secItems.find(i => i.id === 'tc-s1')?.kind === 'tool_call' && (secItems.find(i => i.id === 'tc-s1') as { status?: string }).status).toBe('canceled')
      const bootErr = secItems.find(i => i.kind === 'error' && i.id.startsWith('e-boot-'))
      expect(bootErr).toBeDefined()
      expect(bootErr?.kind === 'error' && bootErr.message).toContain('服务重启，上轮执行已中断，工位已恢复为待命态')

      const recBoss = app2.threads.get(thBoss.id)!
      expect(recBoss.status).toBe('idle')
      expect(recBoss.lastError).toBe('服务重启，上轮执行已中断，已恢复待命（可直接继续对话）')
      expect(app2.threads.getTimeline(thBoss.id).rows.some(r => r.item.kind === 'error' && r.item.id.startsWith('e-boot-'))).toBe(true)

      expect(app2.threads.get(thRest.id)?.status).toBe('resting')

      const feed = app2.host.getFeed()
      const bootDeliveries = feed.filter(f => f.kind === 'delivery' && f.meta?.status === 'interrupted')
      expect(bootDeliveries).toHaveLength(1)
      expect(bootDeliveries[0]?.text).toContain('【中断】总秘派发工位：服务重启')
      expect(bootDeliveries[0]?.meta).toMatchObject({ threadId: thSec.id, threadTitle: '总秘派发工位', harness: 'pi', status: 'interrupted' })

      // Thread can continue chatting cleanly after reboot recovery
      const cont = await app2.threads.sendMessage(thSec.id, { text: '重启后继续聊', delivery: 'auto', origin: 'boss' })
      expect(cont.appliedDelivery).toBe('direct')
    } finally {
      await app2.close()
    }
  })

  it('5. formatGitConflictError & mergeWorktreeTask humanize rebase/merge conflicts without raw stderr clutter', async () => {
    const rawRebase = [
      'Rebasing (1/1)\rAuto-merging src/app.ts',
      'CONFLICT (content): Merge conflict in src/app.ts',
      'CONFLICT (modify/delete): src/legacy.ts deleted in HEAD and modified in abc123.',
      'CONFLICT (add/add): Merge conflict in src/a.ts',
      'CONFLICT (content): Merge conflict in src/b.ts',
      'CONFLICT (content): Merge conflict in src/c.ts',
      'error: could not apply abc123... feat',
      'hint: Resolve all conflicts manually, mark them as resolved with',
      'hint: "git add/rm <conflicted_files>", then run "git rebase --continue".',
      'Could not apply abc123... feat',
    ].join('\n')

    const msg = formatGitConflictError('主干已有新提交且与当前分支修改存在冲突', rawRebase, 2)
    expect(msg).toContain('主干已有新提交且与当前分支修改存在冲突（涉及 src/app.ts、src/legacy.ts、src/a.ts、src/b.ts 等 5 个文件）')
    expect(msg).toContain('已安全中止并保留原分支，请让总秘基于最新主干重新整理后再合入')
    expect(msg).not.toContain('Rebasing (1/1)')
    expect(msg).not.toContain('hint:')
    expect(msg).not.toContain('could not apply')

    const noFileMsg = formatGitConflictError('自动变基失败', 'Rebasing (1/1)\rhint: Resolve all conflicts', 3)
    expect(noFileMsg).toContain('主干已有新提交（领先 3 个）且自动变基失败；已安全中止并保留原分支')
    expect(noFileMsg).not.toContain('Rebasing')
    expect(noFileMsg).not.toContain('hint:')

    const root = mkTmp('p2-git-conflict-')
    const repo = join(root, 'repo')
    const wt = join(root, 'wt')
    initGitRepo(repo)
    gitSync(['worktree', 'add', '-b', 'sec/tk-confl', wt, 'main'], repo)
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const val = 2\n', 'utf8')
    gitSync(['add', 'src/app.ts'], wt)
    gitSync(['commit', '-m', 'wt change'], wt)

    writeFileSync(join(repo, 'src', 'app.ts'), 'export const val = 999\n', 'utf8')
    gitSync(['add', 'src/app.ts'], repo)
    gitSync(['commit', '-m', 'main conflict'], repo)

    const ws: WorkspaceDef = { id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }
    const task = {
      id: 'tk-confl', mode: 'coding' as const, title: 'confl', prompt: 'p', workDir: wt, editMode: 'worktree' as const,
      branch: 'sec/tk-confl', status: 'completed' as const, createdAt: new Date().toISOString(),
    }

    let caughtErr: (Error & { statusCode?: number }) | undefined
    try {
      await mergeWorktreeTask(task, ws)
    } catch (err) {
      caughtErr = err as Error & { statusCode?: number }
    }
    expect(caughtErr).toBeDefined()
    expect(caughtErr?.statusCode).toBe(409)
    expect(caughtErr?.message).toContain('主干已有新提交且与当前分支修改存在冲突（涉及 src/app.ts）')
    expect(caughtErr?.message).toContain('已安全中止并保留原分支')
    expect(caughtErr?.message).not.toContain('Rebasing')
    expect(caughtErr?.message).not.toContain('hint:')
    expect(gitSync(['symbolic-ref', '--short', 'HEAD'], wt)).toBe('sec/tk-confl')
    expect(existsSync(wt)).toBe(true)
  })
})
