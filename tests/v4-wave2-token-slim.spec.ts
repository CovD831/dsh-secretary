/** Wave 2 Token 瘦身与 KV-Cache 保护红绿回归测试。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeMemoryPage } from '../src/memory/codec.ts'
import { SettingsSchema } from '../src/policy.ts'
import { classifyThresholdBand } from '../src/rsi/calibration.ts'
import { fitAndPersistCalibration } from '../src/eval/governance-roi.ts'
import { runDiffReviewPipeline, type Stage0DiffResult } from '../src/runtime/diff-review-pipeline.ts'
import { filterCommandOutput } from '../src/runtime/output-filter.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { classifyToolRisk, createSandboxedBashOperations } from '../src/runtime/sandbox.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { tryDeterministicBrief } from '../src/runtime/task-distiller.ts'
import { buildCodingContextCapsule } from '../src/runtime/worker-context.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
afterEach(() => { while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true }) })

describe('Wave 2 Token Slimming & KV-Cache Preservation', () => {
  it('(a) 非白名单 bash 命令 >6KB 被截断到 <=~6.3KB 并把全量输出落盘到 temp 文件', async () => {
    const dir = mkTmp('w2-bash-')
    const sb = createSandboxedBashOperations(dir, { tempDir: join(dir, 'tmp') })
    let out = ''
    const res = await sb.operations.exec(
      'node -e "for(let i=0;i<250;i++) console.log(\'line-\'+i+\'-\'+\'x\'.repeat(40))"',
      dir,
      { onData: b => { out += b.toString('utf8') } },
    )
    expect(res.exitCode).toBe(0)
    expect(out.length).toBeLessThanOrEqual(6_300)
    const m = /\[full output \((\d+) chars\) saved: ([^\]]+)\]/.exec(out)
    expect(m).not.toBeNull()
    expect(Number(m![1])).toBeGreaterThan(6_000)
    expect(existsSync(m![2]!)).toBe(true)
    expect(readFileSync(m![2]!, 'utf8')).toContain('line-249-')
  })

  it('output-filter 折叠 pytest/cargo test/go test/vite build 噪声且保留错误与摘要', () => {
    const cargo = [...Array.from({ length: 12 }, (_, i) => `test mod_${i}::ok_case ... ok`), 'test result: ok. 12 passed; 0 failed'].join('\n')
    expect(filterCommandOutput('cargo test', cargo)).toContain('[collapsed 12 passing test lines]')
    expect(filterCommandOutput('cargo test', cargo)).toContain('test result: ok. 12 passed; 0 failed')

    const vite = [...Array.from({ length: 10 }, (_, i) => `dist/assets/chunk-${i}.js   12.3 kB`), '✓ built in 1.23s'].join('\n')
    expect(filterCommandOutput('vite build', vite)).toContain('[collapsed 10 build progress lines]')
    expect(filterCommandOutput('vite build', vite)).toContain('✓ built in 1.23s')
  })

  it('(b) classifyToolRisk 未知工具回退分值严格低于 0.2（保持 allow 带）', () => {
    const assessed = classifyToolRisk('custom_readonly_helper', {}, '/tmp/ws')
    expect(assessed.risk).toBe('safe')
    expect(assessed.rawScore).toBeLessThan(0.2)
    expect(classifyThresholdBand(assessed.rawScore)).toBe('allow')
  })

  it('(c) buildCodingContextCapsule 省略目标文件全文但保留 M3 踩坑与 1-Hop 导出签名', async () => {
    const root = mkTmp('w2-cap-')
    const repo = join(root, 'repo')
    const memDir = join(root, 'mem')
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'helper.ts'), 'export function startPort(port: number): number { return port }\n')
    writeFileSync(join(repo, 'src', 'app.ts'), "import { startPort } from './helper.ts'\nconst SECRET_BODY_MARKER = 'SHOULD_NOT_BE_VERBATIM'\nexport const run = () => startPort(8080)\n")
    await writeMemoryPage(memDir, 'm3/repo/pitfalls.md', {
      version: 1, layer: 'm3', pageKey: 'm3/repo/pitfalls.md', scope: 'workspace:repo', revision: 1,
      updatedAt: '2026-12-12T00:00:00.000Z', changeLog: [],
      entries: [{
        id: 'pit-1', scope: 'workspace:repo', sourceType: 'user_direct', sourceRef: { seq: 1, id: 'e1' },
        author: 'user', taint: 'clean', confidence: 'stated', clearance: 'workspace',
        validFrom: '2026-12-12T00:00:00.000Z', observedAt: '2026-12-12T00:00:00.000Z',
        statement: 'startPort 修改前须更新防火墙白名单', triggerKeys: { primary: ['startPort'] },
      }],
    })
    const cap = await buildCodingContextCapsule({ workDir: repo, prompt: '检查 src/app.ts 中的 startPort', memoryDir: memDir })
    expect(cap.text).toContain('防火墙白名单')
    expect(cap.text).toContain('startPort')
    expect(cap.text).not.toContain('SHOULD_NOT_BE_VERBATIM')
    expect(cap.budgetBytes).toBe(4 * 1024)
  })

  it('(d) stage: observe diff-review 调用 0 次 Stage-3 LLM', async () => {
    const ws = mkTmp('w2-obs-')
    const piSpy = vi.fn(async () => ({ status: 'ok' as const, verdict: 'approve' as const, findings: [] }))
    const extSpy = vi.fn(async () => ({ exitCode: 0, output: '{}' }))
    const stage0: Stage0DiffResult = {
      summary: { forkPoint: 'abc', gitDirty: ['src/a.ts', 'src/b.ts'], untracked: [], changedFiles: ['src/a.ts', 'src/b.ts'], codePaths: ['src/a.ts', 'src/b.ts'], testPaths: [], addedLines: 30, deletedLines: 5, changedCodeLines: 35, diffText: '+x' },
      realCodeFiles: ['src/a.ts', 'src/b.ts'], realCodeLines: 35, diffBytes: 100, diffTruncated: false,
    }
    const res = await runDiffReviewPipeline({
      taskPrompt: 'refactor', workDir: ws, stateDir: ws, stage: 'observe',
      getSettings: () => SettingsSchema.parse({}), stage0, runPiReview: piSpy, runExternalReview: extSpy,
    })
    expect(piSpy).not.toHaveBeenCalled()
    expect(extSpy).not.toHaveBeenCalled()
    expect(res.dispatch.execution).toBe('skip')
    expect(res.verdict).toMatchObject({ kind: 'unmeasured', cause: 'no-evidence' })
  })

  it('(e) task_status(includeFullPatch: true) 对凭据脱敏并限制输出长度', async () => {
    const rec = {
      id: 'tk-sec', mode: 'coding' as const, title: 'patch', prompt: 'OPENAI_API_KEY=sk-secret-1234567890abcdef',
      workDir: '/tmp/ws', editMode: 'worktree' as const, status: 'completed' as const, createdAt: '2026-12-12T00:00:00.000Z',
      prepareOutput: 'GITHUB_TOKEN=ghp_1234567890abcdefghijklmnop',
      delivery: {
        summary: 'ok', changedFiles: ['src/a.ts'],
        patches: [{ path: 'src/a.ts', patch: '+const k = "sk-ant-api03-secret1234567890abcdef"\n' + '+x\n'.repeat(10_000) }],
        verifyResults: [], durationMs: 100, tokens: { input: 1, output: 1, total: 2 }, costTotal: 0,
      },
    }
    const tools = buildSecretaryTools({
      memoryDir: '/tmp', tasks: { list: () => [rec], get: (id: string) => (id === rec.id ? rec : undefined) } as never,
      rulings: {} as never, memory: {} as never, ftsIndex: {} as never, transcriptFts: {} as never,
      epochInjector: {} as never, appender: {} as never, now: () => new Date(),
      getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
    })
    const res = await tools.find(t => t.name === 'task_status')!.execute('1', { taskId: 'tk-sec', includeFullPatch: true }, undefined, undefined, undefined as never)
    const text = (res.content[0] as { text: string }).text
    expect(text).not.toContain('sk-secret-1234567890abcdef')
    expect(text).not.toContain('ghp_1234567890abcdefghijklmnop')
    expect(text).not.toContain('sk-ant-api03-secret1234567890abcdef')
    expect(text.length).toBeLessThanOrEqual(24_000)
  })

  it('(f) 右删失高分样本下 Platt 校准拒绝外推，不把 rawScore=0.12 安全工具翻成 ask', async () => {
    const dir = mkTmp('w2-cal-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const appender = createSpineAppender(store)
    const rulings = new RulingManager(store, appender, new RuntimeEventBus())
    try {
      for (let i = 0; i < 6; i++) {
        const callId = `c-${i}`, score = 0.55 + i * 0.05
        appender.append({
          id: `ps-${i}`, at: '2026-12-12T00:00:00.000Z', stream: 'ticket:tk1', type: 'gate.calibrated_pre_screen',
          source: { kind: 'system', ref: 'test' }, evidence: [], taint: 'trusted',
          payload: { gateId: 'approval.smart-auto', callId, ticketId: 'tk1', toolName: 'bash', rawScore: score, calibratedProb: score, decision: 'ask' },
        })
        const w = rulings.requestApproval({ question: 'ok?', taskId: 'tk1', toolName: 'bash', callId, rawScore: score })
        const p = rulings.list({ status: 'pending' })[0]!
        rulings.resolve(p.id, { decision: i < 3 ? 'approve' : 'reject' })
        await w
      }
      const fit = await fitAndPersistCalibration({ db: store.db, store, appender })
      expect(fit.ok).toBe(false)
      expect(fit.state).toBe('unmeasured')
      expect(classifyThresholdBand(0.12)).toBe('allow')
    } finally { store.close() }
  })

  it('tryDeterministicBrief 对 <=2500 字符结构化总结免调 LLM', () => {
    const lines = Array.from({ length: 12 }, (_, i) => `- 完成模块 ${i + 1} 瘦身与边界检查，验证通过 (${'ok '.repeat(25).trim()})`).join('\n')
    expect(lines.length).toBeGreaterThan(500)
    expect(lines.length).toBeLessThanOrEqual(2500)
    const brief = tryDeterministicBrief({
      id: 'tk-d', mode: 'coding', title: 't', prompt: 'p', workDir: '/tmp', editMode: 'worktree',
      status: 'completed', createdAt: '2026-12-12T00:00:00.000Z',
      delivery: { summary: lines, changedFiles: ['src/a.ts'], patches: [], verifyResults: [], durationMs: 1, tokens: { input: 1, output: 1, total: 2 }, costTotal: 0 },
    })
    expect(brief).toContain('改动文件（1）')
  })
})
