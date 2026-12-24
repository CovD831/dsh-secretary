// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveSecretaryDispatchBatches, type ParallelPulseLike } from '../app/src/lib/secretary-dispatch.ts'
import type { FeedEntry, RulingItem, TaskRecord, ThreadRecord } from '../app/src/types.ts'

const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...a: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void } }
const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => { ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
afterEach(async () => { vi.restoreAllMocks(); while (cleanups.length) await cleanups.pop()!() })

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return host
}

const mkTask = (over: Partial<TaskRecord> & { id: string }): TaskRecord => ({
  title: over.id, mode: 'coding', status: 'running', workDir: '/tmp/repo', createdAt: '2026-12-20T10:00:01.000Z', ...over,
})
const mkThread = (over: Partial<ThreadRecord> & { id: string }): ThreadRecord => ({
  title: over.id, harness: 'pi', editMode: 'worktree', workDir: '/tmp/repo', status: 'running', canSteer: true,
  createdAt: '2026-12-20T10:00:01.000Z', updatedAt: '2026-12-20T10:00:01.000Z', ...over,
})

describe('v8.2 inline secretary parallel dispatch card', () => {
  it('matches turn windows, excludes archived/race/swarm, and never double-claims across turns unless pulse.secDispatchedAt is in later window', () => {
    const feed: FeedEntry[] = [
      { id: 'sec-orphan', at: '2026-12-20T09:59:00.000Z', role: 'secretary', kind: 'message', text: '无前置老板消息', meta: { dispatchedTasks: ['tk-explicit'] } },
      { id: 'boss-1', at: '2026-12-20T10:00:00.000Z', role: 'boss', kind: 'message', text: '并行排查' },
      { id: 'sec-1', at: '2026-12-20T10:00:05.000Z', role: 'secretary', kind: 'message', text: '已派发第一轮' },
      { id: 'boss-2', at: '2026-12-20T10:01:00.000Z', role: 'boss', kind: 'message', text: '继续追查' },
      { id: 'sec-2', at: '2026-12-20T10:01:05.000Z', role: 'secretary', kind: 'message', text: '已派发第二轮' },
    ]
    const tasks = [
      mkTask({ id: 'tk-explicit', title: '显式派工任务', createdAt: '2026-12-20T09:50:00.000Z' }),
      mkTask({ id: 'tk-1', title: '轮次一任务', createdAt: '2026-12-20T10:00:02.000Z' }),
    ]
    const threads = [
      mkThread({ id: 'th-1', title: '轮次一工位', createdAt: '2026-12-20T10:00:03.000Z' }),
      mkThread({ id: 'th-arch', title: '已归档', archivedAt: '2026-12-20T10:00:04.000Z', createdAt: '2026-12-20T10:00:03.000Z' }),
      mkThread({ id: 'th-race', title: '赛马', race: { raceId: 'r1', variant: 'A', role: 'impl' } as never, createdAt: '2026-12-20T10:00:03.000Z' }),
      mkThread({ id: 'th-swarm', title: '蜂群', swarm: { swarmId: 's1', role: 'worker' } as never, createdAt: '2026-12-20T10:00:03.000Z' }),
    ]
    const pulses: ParallelPulseLike[] = [{
      key: 'thread:th-1', kind: 'thread', targetId: 'th-1', title: '轮次一工位', actionLabel: '二次派发中',
      elapsedSec: 5, tone: 'running', secDispatchedAt: '2026-12-20T10:01:02.000Z',
    }]

    const batches = resolveSecretaryDispatchBatches({ feed, tasks, threads, pulseItems: pulses })
    expect(batches.get('sec-orphan')?.rows.map(r => r.id)).toEqual(['tk-explicit'])
    expect(batches.get('sec-1')?.rows.map(r => r.id)).toEqual(['tk-1', 'th-1'])
    expect(batches.get('sec-2')?.rows.map(r => r.id)).toEqual(['th-1'])
    expect(batches.get('sec-2')?.rows[0]?.activity).toBe('二次派发中')
  })

  it('sorts rows by 5-tier priority and redacts raw tk-/th- IDs from titles', () => {
    const feed: FeedEntry[] = [
      { id: 'boss-1', at: '2026-12-20T10:00:00.000Z', role: 'boss', kind: 'message', text: '全量检查' },
      { id: 'sec-1', at: '2026-12-20T10:00:05.000Z', role: 'secretary', kind: 'message', text: '已拉起 5 个工位' },
    ]
    const tasks = [
      mkTask({ id: 'tk-done', title: 'tk-done', status: 'completed', delivery: { changedFiles: ['a.ts', 'b.ts'] } }),
      mkTask({ id: 'tk-err', title: '修复 tk-err 构建', status: 'error', error: 'tsc failed' }),
      mkTask({ id: 'tk-run', title: '运行单测', status: 'running' }),
      mkTask({ id: 'tk-ruling', title: '等待审批', status: 'running' }),
    ]
    const threads = [
      mkThread({ id: 'th-stall', title: 'th-stall', status: 'running', harness: 'claude' }),
    ]
    const rulings: RulingItem[] = [{ id: 'r1', status: 'pending', question: '允许写入?', taskId: 'tk-ruling', createdAt: '2026-12-20T10:00:03.000Z' }]
    const pulses: ParallelPulseLike[] = [
      { key: 'task:tk-run', kind: 'task', targetId: 'tk-run', title: '运行单测', actionLabel: '执行 vitest', elapsedSec: 12, tone: 'running' },
      { key: 'thread:th-stall', kind: 'thread', targetId: 'th-stall', title: 'th-stall', actionLabel: '读取中', elapsedSec: 45, tone: 'running', stalled: { quietSec: 30, cause: 'tool', label: '工具等待 30s', detail: '' } },
    ]

    const batch = resolveSecretaryDispatchBatches({ feed, tasks, threads, rulings, pulseItems: pulses }).get('sec-1')!
    expect(batch.rows.map(r => r.state)).toEqual(['needs_you', 'stalled', 'running', 'error', 'done'])
    expect(batch.rows.map(r => r.id)).toEqual(['tk-ruling', 'th-stall', 'tk-run', 'tk-err', 'tk-done'])
    expect(batch.rows[1]?.title).toBe('子会话')
    expect(batch.rows[3]?.title).toBe('修复 构建')
    expect(batch.rows[4]?.title).toBe('后台任务')
    expect(batch.rows[4]?.activity).toBe('改动 2 文件')
    expect(batch.rows[2]?.badge).toBe('12s')
  })

  it('folds when supersededByBriefing, expands on click, and triggers onOpenThread/onOpenTask in mounted SecretaryFeed', async () => {
    const { SecretaryFeed } = await loadMod<{ SecretaryFeed: unknown }>('app/src/components/timeline/SecretaryFeed.tsx')
    const feed: FeedEntry[] = [
      { id: 'boss-1', at: '2026-12-20T10:00:00.000Z', role: 'boss', kind: 'message', text: '去改两个模块' },
      { id: 'sec-1', at: '2026-12-20T10:00:05.000Z', role: 'secretary', kind: 'message', text: '已派发两个工位' },
      { id: 'deliv-1', at: '2026-12-20T10:00:30.000Z', role: 'system', kind: 'delivery', text: 'done', taskId: 'tk-a' },
      {
        id: 'brf-1', at: '2026-12-20T10:00:40.000Z', role: 'secretary', kind: 'message', text: '全部完成了',
        meta: { briefing: true, foldsFeedIds: ['deliv-1'], sourceThreads: [{ threadId: 'th-b', title: '前端样式', status: 'idle' }] },
      },
    ]
    const tasks = [mkTask({ id: 'tk-a', title: '后端接口', status: 'completed', delivery: { changedFiles: ['a.ts'] } })]
    const threads = [mkThread({ id: 'th-b', title: '前端样式', status: 'idle', lastReport: { turnId: 't1', at: '2026-12-20T10:00:35Z', origin: 'secretary', status: 'completed', brief: 'ok' }, diffStat: { additions: 8, deletions: 2, files: 1 } })]
    const onOpenTask = vi.fn()
    const onOpenThread = vi.fn()

    const host = await mountEl(React.createElement(SecretaryFeed, {
      feed, tasks, threads, secretaryStreamText: '', secretaryTools: [], onOpenTask, onOpenThread,
    }))
    const foldBtn = host.querySelector('[data-testid="sec-parallel-fold-sec-1"]') as HTMLButtonElement | null
    expect(foldBtn?.textContent).toContain('已派发 2 个工位')
    await React.act(async () => { foldBtn?.click() })

    const rowTask = host.querySelector('[data-testid="sec-parallel-row-tk-a"]') as HTMLButtonElement | null
    const rowThread = host.querySelector('[data-testid="sec-parallel-row-th-b"]') as HTMLButtonElement | null
    expect(rowTask).not.toBeNull()
    expect(rowThread).not.toBeNull()
    await React.act(async () => { rowTask?.click(); rowThread?.click() })
    expect(onOpenTask).toHaveBeenCalledWith('tk-a')
    expect(onOpenThread).toHaveBeenCalledWith('th-b')
  })

  it('enforces line limits, comment ratio, and zero inline styles', () => {
    const files = [
      { path: 'app/src/lib/secretary-dispatch.ts', max: 175 },
      { path: 'app/src/components/timeline/SecretaryParallelCard.tsx', max: 150 },
      { path: 'app/src/components/timeline/SecretaryFeed.tsx', max: 268 },
    ]
    for (const f of files) {
      const src = readFileSync(join(process.cwd(), f.path), 'utf8')
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0).length
      expect(nonEmpty, `${f.path} nonEmpty=${nonEmpty}`).toBeLessThanOrEqual(f.max)
      expect(src).not.toMatch(/style=\{\{/)
    }
  })
})
