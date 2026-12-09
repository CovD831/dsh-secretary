import { describe, expect, it } from 'vitest'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import type { RulingRecord } from '../src/runtime/rulings.ts'
import { TaskBriefingScheduler } from '../src/runtime/task-briefing.ts'
import type { TaskRecord } from '../src/runtime/worker-guard.ts'
import { WorkItemManager } from '../src/runtime/work-items.ts'
import { StateStore } from '../src/storage/state-store.ts'

function makeTask(overrides: Partial<TaskRecord> & { id: string }): TaskRecord {
  return {
    mode: 'coding',
    title: `Task ${overrides.id}`,
    prompt: 'do work',
    workDir: '/tmp/repo',
    editMode: 'in-place',
    status: 'completed',
    createdAt: '2026-12-08T10:00:00.000Z',
    ...overrides,
  }
}

function makeRuling(overrides: Partial<RulingRecord> & { id: string }): RulingRecord {
  return {
    kind: 'secretary_ask',
    status: 'pending',
    question: 'Approve?',
    createdAt: '2026-12-08T10:00:00.000Z',
    ...overrides,
  }
}

describe('WorkItemManager', () => {
  it('支持建档自增序号、持久化与关联任务/裁决查询', () => {
    const store = new StateStore(':memory:')
    const bus = new RuntimeEventBus()
    const events: string[] = []
    bus.subscribe(ev => { events.push(ev.type) })
    const mgr = new WorkItemManager(store, bus, () => new Date('2026-12-08T10:00:00.000Z'))

    const w1 = mgr.create({ title: '接入事项模型', doneMeans: '单测全绿', workspaceId: 'ws-1', taskId: 't1' })
    const w2 = mgr.create({ title: '第二个事项' })
    expect(w1.number).toBe(1)
    expect(w2.number).toBe(2)
    expect(w1.status).toBe('working')
    expect(mgr.findByTask('t1')?.id).toBe(w1.id)

    mgr.linkTask(w1.id, 't2', true)
    mgr.linkTask(w1.id, 't2', true)
    mgr.linkRuling(w1.id, 'r1')
    mgr.linkRuling(w1.id, 'r1')

    const reloaded = new WorkItemManager(store, bus)
    const got = reloaded.get(w1.id)!
    expect(got.taskIds).toEqual(['t1', 't2'])
    expect(got.primaryWorktreeTaskId).toBe('t2')
    expect(got.rulingIds).toEqual(['r1'])
    expect(reloaded.findByRuling('r1')?.id).toBe(w1.id)
    expect(reloaded.list()).toHaveLength(2)
    expect(events.filter(t => t === 'workitem.updated').length).toBe(4)
    store.close()
  })

  it('syncFromState 正确推导三态且绝不覆盖 done/cancelled 终态', () => {
    const store = new StateStore(':memory:')
    const bus = new RuntimeEventBus()
    const mgr = new WorkItemManager(store, bus)

    const wActive = mgr.create({ title: '活跃事项', taskId: 't-run' })
    mgr.linkRuling(wActive.id, 'r-1')
    const wDone = mgr.create({ title: '已完结事项', taskId: 't-done' })
    mgr.close(wDone.id, { tasks: [makeTask({ id: 't-done', status: 'completed' })], rulings: [] })
    const wCancelled = mgr.create({ title: '已取消事项', taskId: 't-cancel-item' })
    mgr.close(wCancelled.id, { tasks: [makeTask({ id: 't-cancel-item', status: 'running' })], rulings: [], cancel: true })

    mgr.syncFromState(
      [makeTask({ id: 't-run', status: 'running' }), makeTask({ id: 't-done', status: 'running' }), makeTask({ id: 't-cancel-item', status: 'running' })],
      [makeRuling({ id: 'r-1', status: 'pending' })],
    )
    expect(mgr.get(wActive.id)?.status).toBe('needs_you')
    expect(mgr.get(wDone.id)?.status).toBe('done')
    expect(mgr.get(wCancelled.id)?.status).toBe('cancelled')

    mgr.syncFromState(
      [makeTask({ id: 't-run', status: 'running' })],
      [makeRuling({ id: 'r-1', status: 'resolved', decision: 'approve' })],
    )
    expect(mgr.get(wActive.id)?.status).toBe('working')

    mgr.syncFromState(
      [makeTask({ id: 't-run', status: 'completed', editMode: 'worktree', branch: 'feat/wi' })],
      [makeRuling({ id: 'r-1', status: 'resolved', decision: 'approve' })],
    )
    expect(mgr.get(wActive.id)?.status).toBe('ready_to_merge')
    store.close()
  })

  it('closeGuard 拦截活任务、待裁决与未合并 worktree，清理/合并或 cancel 后放行', () => {
    const store = new StateStore(':memory:')
    const bus = new RuntimeEventBus()
    const mgr = new WorkItemManager(store, bus)
    const item = mgr.create({ title: '交付重构', taskId: 't-wt' })
    mgr.linkRuling(item.id, 'r-pending')

    const blockedTasks = [makeTask({ id: 't-wt', status: 'running', editMode: 'worktree', branch: 'feat/x' })]
    const blockedRulings = [makeRuling({ id: 'r-pending', status: 'pending' })]

    let caught: unknown
    try {
      mgr.close(item.id, { tasks: blockedTasks, rulings: blockedRulings })
    } catch (err) {
      caught = err
    }
    expect((caught as { statusCode?: number }).statusCode).toBe(409)
    expect((caught as { blockers?: string[] }).blockers).toHaveLength(3)

    const unmergedOnly = [makeTask({ id: 't-wt', status: 'completed', editMode: 'worktree', branch: 'feat/x' })]
    const resolvedRulings = [makeRuling({ id: 'r-pending', status: 'resolved', decision: 'approve' })]
    expect(mgr.checkCloseGuard(mgr.get(item.id)!, unmergedOnly, resolvedRulings).ok).toBe(false)

    const mergedTasks = [makeTask({ id: 't-wt', status: 'completed', editMode: 'worktree', branch: 'feat/x', worktreeMergedAt: '2026-12-08T10:10:00.000Z' })]
    const closed = mgr.close(item.id, { tasks: mergedTasks, rulings: resolvedRulings, note: '已合并' })
    expect(closed.status).toBe('done')
    expect(closed.closeNote).toBe('已合并')

    const item2 = mgr.create({ title: '允许清理后关单', taskId: 't-wt2' })
    const cleanedTasks = [makeTask({ id: 't-wt2', status: 'completed', editMode: 'worktree', branch: 'feat/y', worktreeCleanedAt: '2026-12-08T10:12:00.000Z' })]
    expect(mgr.close(item2.id, { tasks: cleanedTasks, rulings: [] }).status).toBe('done')

    const item3 = mgr.create({ title: '强行取消无视阻塞', taskId: 't-alive' })
    const cancelled = mgr.close(item3.id, {
      tasks: [makeTask({ id: 't-alive', status: 'waiting_approval' })],
      rulings: [makeRuling({ id: 'r-alive', status: 'pending', taskId: 't-alive' })],
      cancel: true,
      note: '老板取消',
    })
    expect(cancelled.status).toBe('cancelled')
    store.close()
  })

  it('BUG-3: 失败 worktree 标 needs_you；已重试的零改动失败祖先与零改动完成任务不阻塞关单', () => {
    const store = new StateStore(':memory:')
    const bus = new RuntimeEventBus()
    const mgr = new WorkItemManager(store, bus)
    const zeroDelivery = { summary: 'ok', changedFiles: [] as string[], patches: [], verifyResults: [], durationMs: 5, tokens: { input: 1, output: 1, total: 2 }, costTotal: 0 }

    // 1) 未重试的失败 worktree 任务必须派生 needs_you（而非 misleading ready_to_merge）
    const wFail = mgr.create({ title: '失败 worktree 需人工处理', taskId: 't-fail-wt' })
    const failedWt = makeTask({ id: 't-fail-wt', status: 'failed', editMode: 'worktree', branch: 'sec/t-fail-wt', delivery: zeroDelivery })
    mgr.syncFromState([failedWt], [])
    expect(mgr.get(wFail.id)?.status).toBe('needs_you')

    // 2) 重试成功并合并后，零改动失败祖先不再阻塞 closeGuard（200 done）
    mgr.linkTask(wFail.id, 't-retry-ok', true)
    const retryMerged = makeTask({
      id: 't-retry-ok', retryOf: 't-fail-wt', status: 'completed', editMode: 'worktree', branch: 'sec/t-retry-ok',
      worktreeMergedAt: '2026-12-08T10:20:00.000Z',
      delivery: { ...zeroDelivery, changedFiles: ['src/math.mjs'] },
    })
    mgr.syncFromState([failedWt, retryMerged], [])
    expect(mgr.get(wFail.id)?.status).toBe('ready_to_merge')
    expect(mgr.close(wFail.id, { tasks: [failedWt, retryMerged], rulings: [] }).status).toBe('done')

    // 3) 失败祖先若已有文件改动（changedFiles 非空），仍需阻塞关单
    const wDirtyFail = mgr.create({ title: '脏失败祖先仍阻塞', taskId: 't-dirty-fail' })
    mgr.linkTask(wDirtyFail.id, 't-dirty-retry', true)
    const dirtyFail = makeTask({ id: 't-dirty-fail', status: 'failed', editMode: 'worktree', branch: 'sec/dirty', delivery: { ...zeroDelivery, changedFiles: ['src/a.ts'] } })
    const dirtyRetry = makeTask({ id: 't-dirty-retry', retryOf: 't-dirty-fail', status: 'completed', editMode: 'worktree', branch: 'sec/dirty-2', worktreeMergedAt: '2026-12-08T10:20:00.000Z' })
    expect(mgr.checkCloseGuard(mgr.get(wDirtyFail.id)!, [dirtyFail, dirtyRetry], []).ok).toBe(false)

    // 4) 零改动已完成 worktree 任务（如只跑 npm test）可直接关单不报 409
    const wZero = mgr.create({ title: '纯测试零改动任务', taskId: 't-zero-done' })
    const zeroDone = makeTask({ id: 't-zero-done', status: 'completed', editMode: 'worktree', branch: 'sec/t-zero', delivery: zeroDelivery })
    mgr.syncFromState([zeroDone], [])
    expect(mgr.get(wZero.id)?.status).toBe('ready_to_merge')
    expect(mgr.close(wZero.id, { tasks: [zeroDone], rulings: [] }).status).toBe('done')
    store.close()
  })
})

describe('TaskBriefingScheduler owedStore', () => {
  it('支持跨重启 restoreOwed 恢复、preempted 保活与 resetSessionEpoch 清空', async () => {
    let persisted: string[] = []
    const owedStore = {
      load: () => [...persisted],
      save: (ids: readonly string[]) => { persisted = [...ids] },
    }
    const tasks = new Map<string, TaskRecord>([
      ['t1', makeTask({ id: 't1', status: 'completed' })],
      ['t2', makeTask({ id: 't2', status: 'failed', error: 'boom' })],
    ])

    let mode: 'preempted' | 'done' | 'skipped' = 'preempted'
    let busy = false
    const delivered: string[][] = []

    const sched1 = new TaskBriefingScheduler({
      getTask: id => tasks.get(id),
      isBossChatBusy: () => busy,
      runBriefing: async recs => {
        delivered.push(recs.map(r => r.id))
        if (mode === 'preempted') busy = true
        return mode
      },
      debounceMs: 10,
      owedStore,
    })

    sched1.onTaskFinished(tasks.get('t1')!)
    expect(persisted).toEqual(['t1'])
    await new Promise(r => setTimeout(r, 40))
    expect(delivered).toEqual([['t1']])
    expect(persisted).toEqual(['t1'])
    sched1.dispose()

    persisted.push('t2', 't-missing')
    mode = 'done'
    busy = false
    const sched2 = new TaskBriefingScheduler({
      getTask: id => tasks.get(id),
      isBossChatBusy: () => busy,
      runBriefing: async recs => {
        delivered.push(recs.map(r => r.id))
        return mode
      },
      debounceMs: 10,
      owedStore,
    })
    expect(sched2.restoreOwed()).toBe(2)
    await new Promise(r => setTimeout(r, 40))
    expect(delivered[1]).toEqual(['t1', 't2'])
    expect(persisted).toEqual([])

    mode = 'skipped'
    sched2.onTaskFinished(tasks.get('t1')!)
    expect(persisted).toEqual(['t1'])
    await new Promise(r => setTimeout(r, 40))
    expect(persisted).toEqual([])

    mode = 'preempted'
    sched2.onTaskFinished(tasks.get('t1')!)
    expect(persisted).toEqual(['t1'])
    sched2.resetSessionEpoch()
    expect(persisted).toEqual([])
    sched2.dispose()
  })
})
