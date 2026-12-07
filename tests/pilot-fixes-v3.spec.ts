import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { packageRoot } from '../src/infra/paths.ts'
import { buildTaskBriefingPrompt, promptSessionStreaming, SECRETARY_SYSTEM } from '../src/runtime/briefing-prompts.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { inferModelReasoning } from '../src/runtime/providers.ts'
import type { RulingRecord } from '../src/runtime/rulings.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { TaskBriefingScheduler } from '../src/runtime/task-briefing.ts'
import { computeBillableTaskTokens, type TaskRecord } from '../src/runtime/workers.ts'

describe('Pilot dogfood waist fixes (v3)', () => {
  it('computeBillableTaskTokens 排除 cacheRead 重复累加并在无分项时回退 total', () => {
    expect(computeBillableTaskTokens({ input: 12_000, output: 1_500, cacheWrite: 500, total: 194_000 })).toBe(14_000)
    expect(computeBillableTaskTokens({ input: 0, output: 0, cacheWrite: 0, total: 950 })).toBe(950)
  })

  it('run_task 工具不向秘书暴露 editMode 且提示词强制透传只读侦察结论', async () => {
    const startSpy = vi.fn(async input => ({
      id: 'tk-1', mode: 'coding', title: input.title, prompt: input.prompt,
      workDir: '/tmp/wt', editMode: 'worktree', branch: 'sec/tk-1', status: 'running', createdAt: new Date().toISOString(),
    }))
    const tools = buildSecretaryTools({
      memoryDir: '/tmp/m',
      tasks: { start: startSpy, get: () => undefined, list: () => [] } as never,
      rulings: {} as never, memory: {} as never, ftsIndex: {} as never, transcriptFts: {} as never,
      epochInjector: {} as never, appender: {} as never, now: () => new Date(),
      getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
    })
    const runTask = tools.find(t => t.name === 'run_task')!
    expect(runTask).toBeTruthy()
    const props = (runTask.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect('editMode' in props).toBe(false)
    expect(runTask.description).toContain('run_readonly')
    expect(SECRETARY_SYSTEM).toContain('run_readonly')

    await runTask.execute('call-1', { title: '修 Bug', prompt: '改 a.ts', workspace: 'ws-a', editMode: 'in-place' } as never, undefined as never, undefined as never, undefined as never)
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect((startSpy.mock.calls[0]![0] as Record<string, unknown>)['editMode']).toBeUndefined()
  })

  it('TaskBriefingScheduler.resetSessionEpoch 彻底隔离旧会话简报与裁决追问且不 requeue 被抢占旧任务', async () => {
    const briefed: string[] = []
    const followed: string[] = []
    let releaseInFlight!: () => void
    let firstBriefingStarted!: () => void
    const inFlightGate = new Promise<void>(r => { releaseInFlight = r })
    const startedGate = new Promise<void>(r => { firstBriefingStarted = r })

    const makeTask = (id: string): TaskRecord => ({
      id, mode: 'coding', title: id, prompt: id, workDir: '/tmp', editMode: 'worktree', status: 'failed', createdAt: new Date().toISOString(),
    })
    const makeRuling = (id: string): RulingRecord => ({
      id, kind: 'secretary_ask', status: 'resolved', question: id, decision: 'approve', createdAt: new Date().toISOString(),
    })

    const sched = new TaskBriefingScheduler({
      getTask: () => undefined,
      isBossChatBusy: () => false,
      debounceMs: 5,
      runBriefing: async recs => {
        if (recs.some(r => r.id === 'tk-inflight')) {
          firstBriefingStarted()
          await inFlightGate
          return 'preempted'
        }
        briefed.push(...recs.map(r => r.id))
        return 'done'
      },
      runRulingFollowup: async r => { followed.push(r.id); return 'done' },
    })

    sched.trackTask('tk-inflight')
    sched.trackTask('tk-old-late')
    sched.trackRuling('rl-old')
    sched.onTaskFinished(makeTask('tk-inflight'))
    await startedGate

    // 重置会话纪元并释放被抢占的旧简报，旧任务不应 requeue，晚到的旧任务和旧裁决也不应串入新会话
    sched.resetSessionEpoch()
    releaseInFlight()
    sched.onTaskFinished(makeTask('tk-old-late'))
    sched.onRulingDecided(makeRuling('rl-old'))

    // 新纪元的任务和裁决必须正常触发
    sched.trackTask('tk-new')
    sched.trackRuling('rl-new')
    sched.onTaskFinished(makeTask('tk-new'))
    sched.onRulingDecided(makeRuling('rl-new'))

    await new Promise(r => setTimeout(r, 80))
    sched.dispose()
    expect(briefed).toEqual(['tk-new'])
    expect(followed).toEqual(['rl-new'])
  })

  it('promptSessionStreaming 在上游 stopReason=error 且空正文时抛出 502 错误而非静默返回空串', async () => {
    const bus = new RuntimeEventBus()
    const makeFakeSession = (events: unknown[]) => {
      let listener: ((ev: unknown) => void) | undefined
      return {
        subscribe: (fn: (ev: unknown) => void) => { listener = fn; return () => { listener = undefined } },
        prompt: async () => { for (const ev of events) listener?.(ev) },
      } as never
    }

    const errSession = makeFakeSession([
      { type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Connection error: ECONNRESET' } },
    ])
    await expect(promptSessionStreaming(errSession, 'hi', bus, 'att-1', 'boss', () => false))
      .rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining('ECONNRESET') })

    const recoveredSession = makeFakeSession([
      { type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'transient ECONNRESET' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '恢复成功' } },
      { type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } },
    ])
    await expect(promptSessionStreaming(recoveredSession, 'hi', bus, 'att-2', 'boss', () => false))
      .resolves.toBe('恢复成功')
  })

  it('packageRoot 正确解析当前 dsh-secretary 仓库根目录', () => {
    const root = packageRoot()
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: string }
    expect(pkg.name).toBe('dsh-secretary')
  })

  it('inferModelReasoning 为常见推理模型启用 reasoning.effort 控制并尊重显式覆盖，简报允许只读接力编码', () => {
    expect(inferModelReasoning('glm-5.3-flash')).toBe(true)
    expect(inferModelReasoning('deepseek-v4.1-flash')).toBe(true)
    expect(inferModelReasoning('gpt-image-2.0-X')).toBe(false)
    expect(inferModelReasoning('glm-5.3-flash', false)).toBe(false)
    expect(inferModelReasoning('custom-plain-model', true)).toBe(true)
    const prompt = buildTaskBriefingPrompt([{
      id: 'tk-ro', mode: 'readonly', title: '定位', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'completed', createdAt: new Date().toISOString(),
    }])
    expect(prompt).toContain('可直接调 run_task 接力')
  })
})
