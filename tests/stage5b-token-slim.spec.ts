/** Stage 5B · P1-4: Worker Token 瘦身、输出裁剪、沉睡胶囊、Read 上限与辅模型分层护栏单测。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeMemoryPage } from '../src/memory/codec.ts'
import { buildModuleSecretaryTools } from '../src/modules/secretary-module-tools.ts'
import type { Settings } from '../src/policy.ts'
import { filterCommandOutput } from '../src/runtime/output-filter.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import {
  createBudgetedReadToolDefinition, createSandboxedBashOperations, READ_LIMITS,
} from '../src/runtime/sandbox.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { TaskBriefDistiller, tryDeterministicBrief, type DistillUsageEvent } from '../src/runtime/task-distiller.ts'
import {
  buildCodingContextCapsule, CAPSULE_ADVISORY_HEADER, filterSkillPathsForMode, maskOldToolOutputs,
} from '../src/runtime/worker-context.ts'
import type { TaskRecord } from '../src/runtime/worker-guard.ts'

const temps: string[] = []
function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

const baseSettings = (models: Settings['models'] = {}): Settings => ({
  paused: false,
  approvalMode: 'smart-auto',
  briefingMode: 'receipt',
  models,
  workspaces: [],
})

describe('Stage 5B P1-4: Token slimming, output filter, coding capsule & aux tier guard', () => {
  it('1. filterCommandOutput 折叠 vitest 绿灯、去重 tsc 诊断、控长 git 输出并保留关键失败栈', () => {
    const passLines = Array.from({ length: 30 }, (_, i) => ` ✓ tests/mod-${i}.spec.ts (3 tests) 12ms`).join('\n')
    const rawVitest = `${passLines}\n ❯ FAIL tests/broken.spec.ts > should work\nAssertionError: expected 1 to be 2\n    at tests/broken.spec.ts:10:5\n Test Files  1 failed | 30 passed (31)`
    const filteredTest = filterCommandOutput('pnpm test', rawVitest)
    expect(filteredTest).toContain('[collapsed 30 passing test lines]')
    expect(filteredTest).toContain('FAIL tests/broken.spec.ts')
    expect(filteredTest).toContain('AssertionError: expected 1 to be 2')
    expect(filteredTest).toContain('Test Files  1 failed | 30 passed (31)')
    expect(filteredTest.length).toBeLessThan(rawVitest.length)

    const dupTsc = [
      "src/a.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/b.ts(22,3): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/c.ts(31,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      'Found 3 errors in 3 files.',
    ].join('\n')
    const filteredTsc = filterCommandOutput('pnpm typecheck', dupTsc)
    expect(filteredTsc).toContain('[deduplicated 2 repeated TS diagnostics]')
    expect(filteredTsc).toContain('Found 3 errors in 3 files.')

    const bigStatus = ['On branch main', ...Array.from({ length: 80 }, (_, i) => ` M src/file-${i}.ts`)].join('\n')
    const filteredGit = filterCommandOutput('git status', bigStatus)
    expect(filteredGit).toContain('On branch main')
    expect(filteredGit).toContain('more status lines omitted')
  })

  it('2. worker-context: 12KB 沉睡胶囊接通切片与 M3 踩坑、双水位批遮罩与 readonly 技能过滤', async () => {
    const root = mkTmp('s5b-ctx-')
    const repo = join(root, 'my-repo')
    const memDir = join(root, 'memory')
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'helper.ts'), 'export interface HelperCfg { readonly port: number }\nexport function startPort(c: HelperCfg): number { return c.port }\n')
    writeFileSync(join(repo, 'src', 'app.ts'), "import { startPort } from './helper.ts'\nexport const run = () => startPort({ port: 8080 })\n")

    await writeMemoryPage(memDir, 'm3/my-repo/pitfalls.md', {
      version: 1,
      layer: 'm3',
      pageKey: 'm3/my-repo/pitfalls.md',
      scope: 'workspace:my-repo',
      revision: 1,
      updatedAt: '2026-12-09T00:00:00.000Z',
      changeLog: [],
      entries: [{
        id: 'pit-1',
        scope: 'workspace:my-repo',
        sourceType: 'user_direct',
        sourceRef: { seq: 1, id: 'e1' },
        author: 'user',
        taint: 'clean',
        confidence: 'stated',
        clearance: 'workspace',
        validFrom: '2026-12-09T00:00:00.000Z',
        observedAt: '2026-12-09T00:00:00.000Z',
        statement: 'startPort 修改端口前必须同步更新防火墙白名单',
        triggerKeys: { primary: ['startPort'] },
      }],
    })

    const cap = await buildCodingContextCapsule({
      workDir: repo,
      prompt: '检查 src/app.ts 中的 startPort 调用',
      memoryDir: memDir,
      maxBytes: 12 * 1024,
    })
    expect(cap.text).toContain(CAPSULE_ADVISORY_HEADER)
    expect(cap.text).toContain('startPort')
    expect(cap.text).toContain('防火墙白名单')
    expect(cap.pitfallCount).toBe(1)
    expect(cap.usedBytes).toBeLessThanOrEqual(12 * 1024)

    const emptyCap = await buildCodingContextCapsule({ workDir: repo, prompt: '无路径提示', memoryDir: join(root, 'missing-mem') })
    expect(emptyCap.warning).toBeUndefined()
    expect(emptyCap.pitfallCount).toBe(0)

    const smallMsgs = [{ role: 'user', content: 'hi' }, { role: 'toolResult', toolName: 'read', content: 'x'.repeat(500) }]
    expect(maskOldToolOutputs(smallMsgs)).toEqual(smallMsgs)

    const makeToolMsg = (n: number) => ({ role: 'toolResult', toolName: `read_${n}`, content: `line_${n}\n` + 'a'.repeat(5000) })
    const midMsgs = [...Array.from({ length: 8 }, (_, i) => makeToolMsg(i)), { role: 'user', content: 'tail1' }, { role: 'assistant', content: 'tail2' }]
    const maskedMid = maskOldToolOutputs(midMsgs, { softLimitChars: 35_000, hardLimitChars: 70_000, keepRecentTurns: 2, batchSize: 4 })
    expect(String(maskedMid[0]!.content)).toContain('[masked tool output: read_0')
    expect(String(maskedMid[5]!.content)).not.toContain('[masked tool output:')
    expect(String(maskedMid[8]!.content)).toBe('tail1')

    const hardMsgs = [...Array.from({ length: 16 }, (_, i) => makeToolMsg(i)), { role: 'user', content: 'final' }]
    const maskedHard = maskOldToolOutputs(hardMsgs, { softLimitChars: 35_000, hardLimitChars: 70_000, keepRecentTurns: 2, batchSize: 4 })
    expect(String(maskedHard[14]!.content)).toContain('[masked tool output: read_14')
    expect(String(maskedHard[16]!.content)).toBe('final')

    const skills = ['/skills/readonly-audit/SKILL.md', '/skills/coding-refactor/SKILL.md', '/skills/git-commit/SKILL.md', '/skills/memory-recall/SKILL.md']
    expect(filterSkillPathsForMode(skills, 'readonly')).toEqual(['/skills/readonly-audit/SKILL.md', '/skills/memory-recall/SKILL.md'])
    expect(filterSkillPathsForMode(skills, 'coding')).toEqual(skills)
  })

  it('3. sandbox: READ_LIMITS 收紧与预算 read 工具、bash 输出过滤不破坏命令执行', async () => {
    expect(READ_LIMITS).toEqual({ readonly: { maxLines: 160, maxBytes: 8192 }, coding: { maxLines: 300, maxBytes: 16384 } })
    const dir = mkTmp('s5b-sb-')
    const bigLines = Array.from({ length: 400 }, (_, i) => `line-${i + 1}: ${'x'.repeat(80)}`).join('\n')
    writeFileSync(join(dir, 'big.txt'), bigLines, 'utf8')

    const roRead = createBudgetedReadToolDefinition(dir, 'readonly')
    const roRes = await roRead.execute('r1', { path: 'big.txt', limit: 350 }, undefined, undefined, undefined as never)
    const roText = (roRes.content[0] as { text: string }).text
    expect(roText).toContain('Truncated to readonly budget')
    expect(Buffer.byteLength(roText, 'utf8')).toBeLessThan(9000)

    const codeRead = createBudgetedReadToolDefinition(dir, 'coding')
    const codeRes = await codeRead.execute('r2', { path: 'big.txt' }, undefined, undefined, undefined as never)
    const codeText = (codeRes.content[0] as { text: string }).text
    expect(codeText).toContain('Truncated to coding budget')
    expect(Buffer.byteLength(codeText, 'utf8')).toBeLessThan(17200)

    const sb = createSandboxedBashOperations(dir)
    let bashOut = ''
    const res = await sb.operations.exec(
      "node -e \"for(let i=0;i<10;i++) console.log(' ✓ tests/f'+i+'.spec.ts (1 test) 2ms'); console.log('Test Files  10 passed (10)')\" # vitest",
      dir,
      { onData: b => { bashOut += b.toString('utf8') } },
    )
    expect(res.exitCode).toBe(0)
    expect(bashOut).toContain('[collapsed 10 passing test lines]')
    expect(bashOut).toContain('Test Files  10 passed (10)')
  })

  it('4. providers: resolveRoleModelDetailed 自动匹配同/跨 Provider 轻量模型，仅无轻量备选时回退旗舰并告警', async () => {
    const dir = mkTmp('s5b-prov-')
    const pm = await ProviderManager.create(join(dir, 'state'))
    pm.upsertProvider({
      id: 'anthropic-main',
      name: 'Anthropic',
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-test',
      models: [
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
        { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
      ],
    })
    const settings = baseSettings({ secretary: { provider: 'anthropic-main', model: 'claude-opus-4-6' } })
    const fast = pm.resolveRoleModelDetailed('fastWorker', settings)
    expect(fast?.model.id).toBe('claude-haiku-4-5')
    expect(fast?.tier).toBe('lightweight')
    expect(fast?.fallbackToFlagship).toBe(false)
    expect(fast?.warning).toBeUndefined()
    expect(pm.resolveRoleModel('fastWorker', settings)?.model.id).toBe('claude-haiku-4-5')

    const pmOnlyFlagship = await ProviderManager.create(join(dir, 'state2'))
    pmOnlyFlagship.upsertProvider({
      id: 'anthropic-only',
      name: 'Anthropic Only',
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-test',
      models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
    })
    const fbSettings = baseSettings({ secretary: { provider: 'anthropic-only', model: 'claude-opus-4-6' } })
    const dreamerFb = pmOnlyFlagship.resolveRoleModelDetailed('dreamer', fbSettings)
    expect(dreamerFb?.model.id).toBe('claude-opus-4-6')
    expect(dreamerFb?.tier).toBe('flagship')
    expect(dreamerFb?.fallbackToFlagship).toBe(true)
    expect(dreamerFb?.warning).toContain('dreamer')

    // M1: 排除 embedding / tts / audio / whisper 等非对话模型
    const pmMixed = await ProviderManager.create(join(dir, 'state3'))
    pmMixed.upsertProvider({
      id: 'openai-mix',
      name: 'OpenAI Mix',
      api: 'openai-completions',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      models: [
        { id: 'gpt-5', name: 'GPT-5', cost: { input: 10, output: 30, cacheRead: 0, cacheWrite: 0 } },
        { id: 'text-embedding-3-small', name: 'Embedding', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: 'gpt-4o-mini-tts', name: 'TTS', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: 'gpt-4o-audio-preview', name: 'Audio', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ],
    })
    const mixSettings = baseSettings({ secretary: { provider: 'openai-mix', model: 'gpt-5' } })
    const mixFast = pmMixed.resolveRoleModelDetailed('fastWorker', mixSettings)
    expect(mixFast?.model.id).toBe('gpt-5')
    expect(mixFast?.fallbackToFlagship).toBe(true)
  })

  it('5. task-distiller 快路径与 onUsage、task_status 4KB 封顶、module_* 描述精简', async () => {
    const structuredTask: TaskRecord = {
      id: 'tk-fast-1',
      mode: 'coding',
      title: '清理未用导入',
      prompt: '删除无用导入',
      workDir: '/tmp/repo',
      editMode: 'worktree',
      status: 'completed',
      createdAt: '2026-12-09T00:00:00.000Z',
      endedAt: '2026-12-09T00:01:00.000Z',
      delivery: {
        summary: '- 删除 src/a.ts 未使用导入\n- 更新 src/b.ts 导出签名\n- 验证 pnpm typecheck 通过\n- 未改动公共契约\n- 无额外副作用\n- 耗时 1.2s',
        changedFiles: ['src/a.ts', 'src/b.ts'],
        patches: [],
        verifyResults: [{ command: 'pnpm typecheck', exitCode: 0, outputTail: 'ok' }],
        durationMs: 1200,
        tokens: { input: 10, output: 10, total: 20 },
        costTotal: 0,
      },
    }
    expect(tryDeterministicBrief(structuredTask)).toContain('改动文件（2）')

    const usageEvents: DistillUsageEvent[] = []
    const store = new Map<string, TaskRecord>([[structuredTask.id, structuredTask]])
    let llmCalls = 0
    const distiller = new TaskBriefDistiller({
      complete: async () => { llmCalls += 1; return { text: 'ok', model: 'm', usage: { input: 100, output: 20, total: 120 } } },
      getTask: id => store.get(id),
      patchTask: (id, p) => { const n = { ...store.get(id)!, ...p }; store.set(id, n); return n },
      onUsage: e => usageEvents.push(e),
    })
    await distiller.distill(structuredTask)
    expect(llmCalls).toBe(0)
    expect(usageEvents[0]).toEqual({ taskId: 'tk-fast-1', bypassed: true })

    const hugePatch = Array.from({ length: 300 }, (_, i) => `+added_line_${i}_${'x'.repeat(70)}`).join('\n')
    const hugeTask: TaskRecord = {
      ...structuredTask,
      id: 'tk-huge-1',
      delivery: { ...structuredTask.delivery!, patches: [{ path: 'src/big.ts', patch: hugePatch }] },
    }
    const secTools = buildSecretaryTools({
      memoryDir: '/tmp',
      tasks: { list: () => [hugeTask], get: (id: string) => (id === hugeTask.id ? hugeTask : undefined) } as never,
      rulings: {} as never, memory: {} as never, ftsIndex: {} as never, transcriptFts: {} as never,
      epochInjector: {} as never, appender: {} as never, now: () => new Date(),
      getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
    })
    const statusTool = secTools.find(t => t.name === 'task_status')!
    const slimRes = await statusTool.execute('s1', { taskId: 'tk-huge-1' }, undefined, undefined, undefined as never)
    const slimText = (slimRes.content[0] as { text: string }).text
    expect(Buffer.byteLength(slimText, 'utf8')).toBeLessThanOrEqual(4096)
    expect(slimText).toContain('"addedLines":300')
    expect(slimText).toContain('includeFullPatch=true')

    const fullRes = await statusTool.execute('s2', { taskId: 'tk-huge-1', includeFullPatch: true }, undefined, undefined, undefined as never)
    expect((fullRes.content[0] as { text: string }).text).toContain('added_line_299')

    // M4: 16KB prepareOutput + 8KB error + 长 verifyResults 同样严格 <= 4096B 且脱敏
    const hugePrepareTask: TaskRecord = {
      ...structuredTask,
      id: 'tk-prep-16k',
      prepareOutput: `API_KEY=sk-ant-secret-1234567890abcdef\n${'P'.repeat(16_384)}`,
      error: `err:${'E'.repeat(8192)}`,
      delivery: {
        ...structuredTask.delivery!,
        verifyResults: [{ command: 'pnpm test', exitCode: 1, outputTail: 'V'.repeat(4096) }],
      },
    }
    const secTools2 = buildSecretaryTools({
      memoryDir: '/tmp',
      tasks: { list: () => [hugePrepareTask], get: (id: string) => (id === hugePrepareTask.id ? hugePrepareTask : undefined) } as never,
      rulings: {} as never, memory: {} as never, ftsIndex: {} as never, transcriptFts: {} as never,
      epochInjector: {} as never, appender: {} as never, now: () => new Date(),
      getSessionFile: () => undefined, getLastBossText: () => '', appendFeed: () => undefined,
    })
    const prepRes = await secTools2.find(t => t.name === 'task_status')!.execute('s3', { taskId: 'tk-prep-16k' }, undefined, undefined, undefined as never)
    const prepText = (prepRes.content[0] as { text: string }).text
    expect(Buffer.byteLength(prepText, 'utf8')).toBeLessThanOrEqual(4096)
    expect(prepText).not.toContain('sk-ant-secret-1234567890abcdef')

    const modTools = buildModuleSecretaryTools(() => undefined)
    expect(modTools.map(t => t.name)).toEqual(['module_list', 'module_inspect', 'module_deposit', 'module_set_stage', 'module_remove'])
    const totalDescChars = modTools.reduce((s, t) => s + t.description.length, 0)
    expect(totalDescChars).toBeLessThan(350)
  })
})
