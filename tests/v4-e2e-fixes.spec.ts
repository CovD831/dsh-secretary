import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { computeFocusBadge } from '../app/src/lib/focus-count.ts'
import { stripInlineMarkdown } from '../app/src/lib/summary-cleaner.ts'
import { summarizeRun } from '../app/src/lib/turn-collapse.ts'
import type { RulingItem, ThreadRecord, WatchItem } from '../app/src/types.ts'
import { SettingsSchema } from '../src/policy.ts'
import { runIsolatedDiffReview } from '../src/runtime/isolated-verifier.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { buildAcceptanceReport, type AcceptanceContract } from '../src/runtime/work-item-acceptance.ts'
import type { TaskRecord } from '../src/runtime/worker-types.ts'
import type { SpineAppender } from '../src/spine/types.ts'

const temps: string[] = []
const servers: Array<ReturnType<typeof createServer>> = []
const mkTmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d }

afterEach(async () => {
  while (servers.length) await new Promise<void>(r => servers.pop()!.close(() => r()))
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('v4 real-chain E2E bugfixes (red -> green)', () => {
  it('1. 健康仓库新增测试后测试通过数增长 → 具备增量区分力(pass)；空命令/无新增测试仍诚实判 non_discriminative', () => {
    const baseContract = (cmd: string, baseTail: string): AcceptanceContract => ({
      items: [{ id: 'a1', criterion: '单测全绿', command: cmd, required: true }],
      commands: [], protectedPaths: [], frozenHashes: {}, frozenHash: 'h', frozenAt: '2026-12-16T00:00:00Z', maxReworkRounds: 2,
      baselineProbes: [{ command: cmd, exitCode: 0, discriminative: false, outputTail: baseTail }],
    })

    // 真实场景：node --test 从 1 增至 4，且改了测试文件 → pass
    const nodeBase = '✔ trimSpaces\nℹ tests 1\nℹ pass 1\nℹ fail 0\n'
    const nodeAfter = '✔ trimSpaces\n✔ slugify 1\n✔ slugify 2\n✔ slugify 3\nℹ tests 4\nℹ pass 4\nℹ fail 0\n'
    const passRep = buildAcceptanceReport({
      contract: baseContract('npm test', nodeBase),
      round: 1,
      commandResults: [{ command: 'npm test', exitCode: 0, outputTail: nodeAfter }],
      changedFiles: ['src/text.mjs', 'test/text.test.mjs'],
      at: '2026-12-16T00:01:00Z',
    })
    expect(passRep.overall).toBe('pass')
    expect(passRep.deterministic).toMatchObject({ passed: 1, nonDiscriminative: 0, total: 1 })
    expect(passRep.items[0]!.evidence).toContain('1 → 4')

    // Vitest 输出格式同样识别
    const vitestRep = buildAcceptanceReport({
      contract: baseContract('npx vitest run', ' Tests  2 passed (2)\n'),
      round: 1,
      commandResults: [{ command: 'npx vitest run', exitCode: 0, outputTail: ' Tests  5 passed (5)\n' }],
      changedFiles: ['src/a.ts', 'tests/a.spec.ts'],
      at: '2026-12-16T00:01:00Z',
    })
    expect(vitestRep.overall).toBe('pass')

    // 反例 1：未修改测试文件 → 不洗白，仍 non_discriminative
    const noTestFileRep = buildAcceptanceReport({
      contract: baseContract('npm test', nodeBase),
      round: 1,
      commandResults: [{ command: 'npm test', exitCode: 0, outputTail: nodeAfter }],
      changedFiles: ['src/text.mjs'],
      at: '2026-12-16T00:01:00Z',
    })
    expect(noTestFileRep.overall).toBe('unmeasured')
    expect(noTestFileRep.items[0]!.status).toBe('non_discriminative')

    // 反例 2：测试数未增长 → 仍 non_discriminative
    const sameCountRep = buildAcceptanceReport({
      contract: baseContract('npm test', nodeBase),
      round: 1,
      commandResults: [{ command: 'npm test', exitCode: 0, outputTail: nodeBase }],
      changedFiles: ['src/text.mjs', 'test/text.test.mjs'],
      at: '2026-12-16T00:01:00Z',
    })
    expect(sameCountRep.overall).toBe('unmeasured')
    expect(sameCountRep.items[0]!.status).toBe('non_discriminative')

    // 反例 3：空洞命令（无测试计数）→ 仍 non_discriminative
    const vacuousRep = buildAcceptanceReport({
      contract: baseContract('node vacuous.js', 'ok\n'),
      round: 1,
      commandResults: [{ command: 'node vacuous.js', exitCode: 0, outputTail: 'ok\n' }],
      changedFiles: ['src/text.mjs', 'test/text.test.mjs'],
      at: '2026-12-16T00:01:00Z',
    })
    expect(vacuousRep.overall).toBe('unmeasured')
    expect(vacuousRep.items[0]!.status).toBe('non_discriminative')
  })

  it('2. computeFocusBadge 不混入后台失败任务幽灵计数，且对同工位审批与 waiting_approval 去重', () => {
    const empty = computeFocusBadge({ rulings: [], watches: [], threads: [], runs: [], attentionTasks: 3 })
    expect(empty).toBe(0)

    const ruling: RulingItem = {
      id: 'rl-1', status: 'pending', question: 'allow?', taskId: 'th-1', createdAt: 't',
    }
    const waitingThread = { id: 'th-1', title: 'T1', harness: 'pi', editMode: 'worktree', workDir: '/tmp', status: 'waiting_approval', canSteer: true, createdAt: 't', updatedAt: 't' } as ThreadRecord
    const errThread = { id: 'th-2', title: 'T2', harness: 'pi', editMode: 'worktree', workDir: '/tmp', status: 'error', canSteer: true, createdAt: 't', updatedAt: 't' } as ThreadRecord
    const triggeredWatch = { id: 'w-1', title: 'W1', kind: 'reminder', status: 'triggered', urgency: 'now', createdAt: 't' } as WatchItem

    expect(computeFocusBadge({ rulings: [ruling], watches: [], threads: [waitingThread], runs: [], attentionTasks: 3 })).toBe(1)
    expect(computeFocusBadge({ rulings: [ruling], watches: [triggeredWatch], threads: [waitingThread, errThread], runs: [], attentionTasks: 3 })).toBe(3)
  })

  it('3. runIsolatedDiffReview 裁判 LLM 消耗必须记入 M0 usage.recorded（消灭暗黑 Token）', async () => {
    const dir = mkTmp('e2e-judge-usage-')
    const repo = join(dir, 'repo'), stateDir = join(dir, 'state')
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo })
    writeFileSync(join(repo, 'a.ts'), 'export const a = 1\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
    writeFileSync(join(repo, 'a.ts'), 'export const a = 2\n')

    const srv = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const content = JSON.stringify({
          verdict: 'approve', summary: 'ok', findings: [],
          acceptanceVerdicts: [{ id: 'a1', status: 'pass', evidence: 'a=2' }],
        })
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'judge-m', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'judge-m', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 150, total_tokens: 1350 } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(srv)
    const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    const providers = await ProviderManager.create(stateDir)
    providers.upsertProvider({ id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test-key', models: [{ id: 'judge-m', name: 'judge-m' }] })
    const settings = SettingsSchema.parse({ models: { fastWorker: { provider: 'mock', model: 'judge-m' } } })

    type Appended = Parameters<SpineAppender['append']>[0] & { seq: number }
    const events: Appended[] = []
    const appender: SpineAppender = {
      append: (ev: Parameters<SpineAppender['append']>[0]) => {
        const full: Appended = { ...ev, seq: events.length + 1 }
        events.push(full)
        return { seq: full.seq, stream: full.stream }
      },
    } as never

    const outcome = await runIsolatedDiffReview({
      taskId: 'tk-judge-1',
      taskPrompt: 'change a to 2',
      workDir: repo,
      stateDir,
      providers,
      getSettings: () => settings,
      codeChangedPaths: ['a.ts'],
      changedPaths: ['a.ts'],
      changedCodeLines: 2,
      acceptanceItems: [{ id: 'a1', criterion: 'a 变为 2', required: true }],
      zeroTools: true,
      appender,
    })

    expect(outcome.status).toBe('ok')
    const usageEv = events.find(e => e.type === 'usage.recorded')
    expect(usageEv).toBeDefined()
    expect(usageEv!.payload).toMatchObject({ taskId: 'tk-judge-1', role: 'acceptance_judge', model: 'mock/judge-m' })
    expect((usageEv!.payload as { tokens: { total: number } }).tokens.total).toBeGreaterThan(0)
  })

  it('4. task_status 列表模式必须携带全量总数与按状态聚合计数，防止截断误报无失败任务', async () => {
    const mkTask = (i: number, status: TaskRecord['status']): TaskRecord => ({
      id: `tk-${i}`, title: `T${i}`, mode: 'coding', status, workDir: '/tmp', editMode: 'worktree', prompt: 'p', createdAt: `2026-12-16T00:${String(i).padStart(2, '0')}:00Z`,
    })
    const all: TaskRecord[] = [
      mkTask(1, 'failed'), mkTask(2, 'failed'), mkTask(3, 'failed'),
      ...Array.from({ length: 12 }, (_, idx) => mkTask(idx + 4, 'completed')),
    ]
    const tools = buildSecretaryTools({
      memoryDir: '/tmp',
      tasks: { list: () => all, get: (id: string) => all.find(t => t.id === id) } as never,
      rulings: {} as never, memory: {} as never, ftsIndex: {} as never, transcriptFts: {} as never,
      epochInjector: {} as never, appender: {} as never, now: () => new Date(),
      getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
    })
    const res = await tools.find(t => t.name === 'task_status')!.execute('c1', {}, undefined, undefined, undefined as never)
    const parsed = JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>
    expect(parsed.total).toBe(15)
    expect(parsed.truncated).toBe(true)
    expect(parsed.byStatus).toMatchObject({ failed: 3, completed: 12 })
    expect(Array.isArray(parsed.items)).toBe(true)
    expect((parsed.items as unknown[]).length).toBe(10)
  })

  it('5. summarizeRun 反映真实起止跨度耗时（不把 36s 压缩成 434ms），且 stripInlineMarkdown 清理多行摘要星号', () => {
    const stats = summarizeRun([
      { id: 'r1', kind: 'reasoning', createdAt: '2026-12-13T12:56:08.000Z', text: 'thinking' },
      { id: 't1', kind: 'tool_call', createdAt: '2026-12-13T12:56:20.000Z', updatedAt: '2026-12-13T12:56:44.000Z', name: 'bash', category: 'bash', status: 'completed', durationMs: 434 },
    ])
    expect(stats.durationLabel).toBe('36s')

    const clean = stripInlineMarkdown('已完成修复并验证通过。\n**修改文件**\n- `src/text.mjs` — `clampPercent`')
    expect(clean).not.toContain('**')
    expect(clean).not.toContain('`')
    expect(clean).toContain('修改文件')
  })
})
