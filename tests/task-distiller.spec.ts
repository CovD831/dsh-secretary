/** 后台任务单次无状态提炼器与降级简报单测。 */
import { describe, expect, it } from 'vitest'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { buildDistillUserPrompt, buildFallbackBrief, needsDistillation, TaskBriefDistiller } from '../src/runtime/task-distiller.ts'
import type { TaskRecord } from '../src/runtime/worker-guard.ts'

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'tk-distill-1',
    mode: 'readonly',
    title: '调度系统优化评审',
    prompt: '请评估调度系统的锁粒度与 O(k) 采样路径是否存在性能瓶颈。',
    workDir: '/tmp/demo',
    editMode: 'readonly',
    status: 'completed',
    createdAt: '2026-12-08T10:00:00.000Z',
    endedAt: '2026-12-08T10:01:00.000Z',
    delivery: {
      summary: '一切正常。',
      changedFiles: [],
      patches: [],
      verifyResults: [],
      durationMs: 1200,
      tokens: { input: 100, output: 50, total: 150 },
      costTotal: 0,
    },
    ...overrides,
  }
}

const LONG_TABLE_RAW = [
  '侦察结论（基于实际读取，行号精确）',
  '',
  '| # | 问题 | 证据（文件:行号） | 影响 | 修复方向 |',
  '| --- | --- | --- | --- | --- |',
  '| 1 | O(k) 只在降级路径成立 | lib.rs:1560 | 健康路径为 O(N) 全池扫描 | 拆锁并先采样 |',
  '| 2 | 每槽三把锁混用 | lib.rs:95-106 | 高并发竞争 | 合并状态机 |',
  '',
  '```rust',
  'fn pick_slot() { /* demo */ }',
  '```',
  '',
  '最终建议：优先拆分 arena 读锁，再治理 per-slot 锁竞争。',
].join('\n')

describe('TaskBriefDistiller', () => {
  it('短且干净的原始输出跳过模型调用，含表格/代码块或超长输出必走提炼', () => {
    expect(needsDistillation('只读结论：DISCOVERY_FACT_42 一切正常。')).toBe(false)
    expect(needsDistillation(LONG_TABLE_RAW)).toBe(true)
    expect(needsDistillation('a'.repeat(230))).toBe(true)
    expect(needsDistillation('1\n2\n3\n4\n5\n6')).toBe(true)
  })

  it('buildFallbackBrief 彻底剥离 Markdown 表格分隔符与围栏代码块，并保留改动/验证事实', () => {
    const t = makeTask({
      mode: 'coding',
      delivery: {
        ...makeTask().delivery!,
        summary: LONG_TABLE_RAW,
        changedFiles: ['src/lib.rs', 'src/policy.rs'],
        verifyResults: [{ command: 'cargo test', exitCode: 0, outputTail: 'ok' }],
      },
    })
    const fb = buildFallbackBrief(t)
    expect(fb).not.toContain('| ---')
    expect(fb).not.toContain('```')
    expect(fb).toContain('改动文件（2）')
    expect(fb).toContain('验证命令：1/1 通过')
    expect(fb).toContain('O(k) 只在降级路径成立')
  })

  it('短输出直接标 ready 且零模型调用；长表格带原始任务目标提炼一次并保持原始 summary 无损', async () => {
    const store = new Map<string, TaskRecord>()
    let calls = 0
    const capturedUsers: string[] = []
    const distiller = new TaskBriefDistiller({
      complete: async ({ user }) => {
        calls += 1
        capturedUsers.push(user)
        return { text: '核心结论：健康路径退化为 O(N) 全池扫描。\n- `lib.rs:1560` 全程持有 arena 读锁\n- `lib.rs:95-106` per-slot 三把锁高并发竞争', model: 'fast' }
      },
      getTask: id => store.get(id),
      patchTask: (id, patch) => {
        const next = { ...store.get(id)!, ...patch }
        store.set(id, next)
        return next
      },
    })

    const shortTask = makeTask({ id: 'tk-short' })
    store.set(shortTask.id, shortTask)
    await distiller.distill(shortTask)
    expect(calls).toBe(0)
    expect(store.get('tk-short')?.delivery?.briefStatus).toBe('ready')
    expect(store.get('tk-short')?.delivery?.brief).toBe('一切正常。')

    const longTask = makeTask({
      id: 'tk-long',
      delivery: { ...makeTask().delivery!, summary: LONG_TABLE_RAW },
    })
    store.set(longTask.id, longTask)
    await distiller.distill(longTask)
    expect(calls).toBe(1)
    expect(capturedUsers[0]).toContain('请评估调度系统的锁粒度')
    expect(buildDistillUserPrompt(longTask)).toContain('最终建议：优先拆分 arena 读锁')
    const after = store.get('tk-long')!
    expect(after.delivery?.briefStatus).toBe('ready')
    expect(after.delivery?.brief).toContain('健康路径退化为 O(N)')
    expect(after.delivery?.summary).toBe(LONG_TABLE_RAW)
  })

  it('提炼模型异常或空响应时诚实降级为 fallback，且 waitForPending 不超过上限阻塞', async () => {
    const store = new Map<string, TaskRecord>()
    const longTask = makeTask({
      id: 'tk-err',
      delivery: { ...makeTask().delivery!, summary: LONG_TABLE_RAW },
    })
    store.set(longTask.id, longTask)

    const failing = new TaskBriefDistiller({
      complete: async () => { throw new Error('502 upstream down') },
      getTask: id => store.get(id),
      patchTask: (id, patch) => { const n = { ...store.get(id)!, ...patch }; store.set(id, n); return n },
    })
    await failing.distill(longTask)
    const after = store.get('tk-err')!
    expect(after.delivery?.briefStatus).toBe('fallback')
    expect(after.delivery?.briefError).toContain('502 upstream down')
    expect(after.delivery?.brief).not.toContain('| ---')

    const slowTask = makeTask({
      id: 'tk-slow',
      delivery: { ...makeTask().delivery!, summary: LONG_TABLE_RAW },
    })
    store.set(slowTask.id, slowTask)
    const slow = new TaskBriefDistiller({
      complete: async () => new Promise(resolve => setTimeout(() => resolve({ text: '慢提炼完成', model: 'fast' }), 800)),
      getTask: id => store.get(id),
      patchTask: (id, patch) => { const n = { ...store.get(id)!, ...patch }; store.set(id, n); return n },
    })
    void slow.distill(slowTask)
    const t0 = Date.now()
    await slow.waitForPending(['tk-slow'], 80)
    expect(Date.now() - t0).toBeLessThan(350)
    slow.dispose()
  })

  it('task_status 列表模式只返回精简元信息与 brief（不倒灌原文和 patch），传 taskId 才返回完整底稿', async () => {
    const fullRec = makeTask({
      id: 'tk-compact-1',
      mode: 'coding',
      delivery: {
        ...makeTask().delivery!,
        summary: LONG_TABLE_RAW,
        brief: '核心结论：已拆锁并补齐单测。',
        briefStatus: 'ready',
        changedFiles: ['src/lib.rs'],
        patches: [{ path: 'src/lib.rs', patch: '@@ -1 +1 @@\n-old\n+new\nHUGE_PATCH_BODY' }],
      },
    })
    const tools = buildSecretaryTools({
      memoryDir: '/tmp',
      tasks: { list: () => [fullRec], get: (id: string) => (id === fullRec.id ? fullRec : undefined) } as never,
      rulings: {} as never,
      memory: {} as never,
      ftsIndex: {} as never,
      transcriptFts: {} as never,
      epochInjector: {} as never,
      appender: {} as never,
      now: () => new Date(),
      getSessionFile: () => undefined,
      getLastBossText: () => '',
      appendFeed: () => undefined,
    })
    const statusTool = tools.find(t => t.name === 'task_status')!

    const listRes = await statusTool.execute('c1', {}, undefined, undefined, undefined as never)
    const listText = (listRes.content[0] as { text: string }).text
    expect(listText).toContain('核心结论：已拆锁并补齐单测')
    expect(listText).not.toContain('HUGE_PATCH_BODY')
    expect(listText).not.toContain('O(k) 只在降级路径成立')

    const detailRes = await statusTool.execute('c2', { taskId: 'tk-compact-1' }, undefined, undefined, undefined as never)
    const detailText = (detailRes.content[0] as { text: string }).text
    expect(detailText).toContain('HUGE_PATCH_BODY')
    expect(detailText).toContain('O(k) 只在降级路径成立')
  })
})
