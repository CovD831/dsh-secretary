/** W1 跟进任务同 Worktree 复用、tk-/wi- 引用归一化与 Python 瞬态缓存过滤红绿验收。 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { filterTransientChangedFiles as filterExecTransient, gitChangedFiles as gitExecChangedFiles } from '../src/runtime/external-worker-exec.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { buildSecretaryTools } from '../src/runtime/secretary-tools.ts'
import { WorkItemManager } from '../src/runtime/work-items.ts'
import { attachHostEventWiring } from '../src/runtime/workitem-wiring.ts'
import { filterTransientChangedFiles, TaskRunner } from '../src/runtime/workers.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
const runners: TaskRunner[] = []
const stores: StateStore[] = []

afterEach(async () => {
  while (runners.length) await runners.pop()!.shutdown()
  while (stores.length) stores.pop()!.close()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

const mkTmp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}
const git = (args: readonly string[], cwd: string): string => execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()

function initRepo(dir: string, files: Record<string, string> = {}): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, '.gitignore'), '.cli-runs.log\n', 'utf8')
  writeFileSync(join(dir, 'src', 'base.ts'), 'export const base = 1\n', 'utf8')
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), body, 'utf8')
  }
  git(['init', '-b', 'main'], dir)
  git(['config', 'user.email', 'test@local'], dir)
  git(['config', 'user.name', 'Test'], dir)
  git(['add', '-A'], dir)
  git(['commit', '-m', 'init'], dir)
}

function makeFakeClaude(binDir: string, name = 'claude-followup'): string {
  const cli = join(binDir, name)
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || '';
const isResume = args.includes('--resume');
fs.appendFileSync('.cli-runs.log', JSON.stringify({ isResume, prompt }) + '\\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-followup' }));
const slowMatch = /SLEEP_MS=(\\d+)/.exec(prompt);
const writeMatch = /WRITE:([^=\\s]+)=([^\\s]+)/g;
const run = () => {
  let m;
  while ((m = writeMatch.exec(prompt)) !== null) {
    fs.mkdirSync(path.dirname(m[1]), { recursive: true });
    fs.writeFileSync(m[1], m[2] + '\\n', 'utf8');
  }
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-followup', result: isResume ? 'FOLLOWUP_DONE' : 'INIT_DONE' }));
};
if (slowMatch) setTimeout(run, Number(slowMatch[1]));
else run();
`, 'utf8')
  chmodSync(cli, 0o755)
  return cli
}

function makeFakeCodex(binDir: string): string {
  const cli = join(binDir, 'codex-followup')
  writeFileSync(cli, `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-codex' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'CODEX_OK' } }));
`, 'utf8')
  chmodSync(cli, 0o755)
  return cli
}

async function setupEnv(opts: { readonly extraWorkspace?: boolean; readonly ws2Isolation?: 'I1' | 'I2' } = {}) {
  const root = mkTmp('w1-followup-')
  const repo1 = join(root, 'repo1'), repo2 = join(root, 'repo2'), binDir = join(root, 'bin'), stateDir = join(root, 'state')
  mkdirSync(binDir, { recursive: true }); mkdirSync(stateDir, { recursive: true })
  initRepo(repo1, { 'check.js': "const fs=require('fs'); process.exit(fs.existsSync('src/one.ts') && fs.existsSync('src/two.ts') ? 0 : 1)\n" })
  if (opts.extraWorkspace) initRepo(repo2)

  const store = new StateStore(join(stateDir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus(), appender = createSpineAppender(store, { kick: () => {} })
  const providers = await ProviderManager.create(stateDir)
  const rulings = new RulingManager(store, appender, bus)
  const workItems = new WorkItemManager(store, bus)
  const settings: Partial<Settings> = {
    workspaces: [
      { id: 'ws1', repository: repo1, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' },
      ...(opts.extraWorkspace ? [{ id: 'ws2', repository: repo2, baseBranch: 'main', branchPrefix: 'sec/', isolation: opts.ws2Isolation ?? 'I2', editMode: 'worktree' as const }] : []),
    ],
    harnesses: {
      defaults: { coding: 'claude', readonly: 'claude' },
      overrides: { claude: { command: makeFakeClaude(binDir) }, codex: { command: makeFakeCodex(binDir) } },
    },
  }
  const runner = new TaskRunner({
    stateDir, sessionsDir: join(stateDir, 'sessions'), memoryDir: join(stateDir, 'memory'),
    store, appender, bus, providers, rulings,
    getSettings: () => SettingsSchema.parse(settings),
    getDiffReviewStage: () => 'disabled',
    workItems,
  })
  runners.push(runner)
  attachHostEventWiring({
    bus,
    tasks: runner,
    rulings,
    workItems,
    briefing: { trackTask: () => undefined, trackRuling: () => undefined, onRulingDecided: () => undefined, onTaskFinished: () => undefined } as never,
    appendFeed: () => undefined,
  })
  return { root, repo1, repo2, stateDir, store, bus, appender, rulings, workItems, runner }
}

describe('W1 跟进任务同 worktree 复用与缓存过滤', () => {
  it('1. 传 workItemId(wi-...) 或 task1.id(tk-...) 均复用空闲未合并 worktree 并保留首轮改动', async () => {
    const fx = await setupEnv()
    const wi = fx.workItems.create({ title: '功能开发' })

    const t1 = await fx.runner.start({
      mode: 'coding', title: '第一步', prompt: 'WRITE:src/one.ts=one_v1',
      workspaceId: 'ws1', workItemId: wi.id, declaredPaths: ['src/one.ts'],
    })
    const done1 = (await fx.runner.waitFor(t1.id))!
    expect(done1.status).toBe('completed')
    expect(readFileSync(join(done1.workDir, 'src', 'one.ts'), 'utf8')).toBe('one_v1\n')
    fx.runner.patchRecord(t1.id, { acceptanceFailureFingerprints: ['deterministic:stale'] })

    // A) 传 wi.id 跟进：复用同一 worktree，保留 src/one.ts，合并 declaredPaths，清理失败指纹并执行新 verifyCommands
    const f1 = await fx.runner.start({
      mode: 'coding', title: '第二步', prompt: 'WRITE:src/two.ts=two_v1',
      workspaceId: 'ws1', workItemId: wi.id, declaredPaths: ['src/two.ts'],
      verifyCommands: ['node -e "process.exit(0)"'],
    })
    expect(f1.id).toBe(t1.id)
    expect(f1.workDir).toBe(done1.workDir)
    expect(f1.branch).toBe(done1.branch)
    expect(f1.reworkCount).toBe(1)
    expect(f1.checkpoints).toHaveLength(1)
    expect(f1.acceptanceFailureFingerprints).toEqual([])
    expect(f1.declaredPaths).toEqual(['src/one.ts', 'src/two.ts'])

    const done2 = (await fx.runner.waitFor(f1.id))!
    expect(done2.status).toBe('completed')
    expect(readFileSync(join(done2.workDir, 'src', 'one.ts'), 'utf8')).toBe('one_v1\n')
    expect(readFileSync(join(done2.workDir, 'src', 'two.ts'), 'utf8')).toBe('two_v1\n')
    expect(done2.delivery?.changedFiles).toEqual(expect.arrayContaining(['src/one.ts', 'src/two.ts']))
    expect(done2.delivery?.verifyResults).toHaveLength(1)

    // B) 传 task1.id (tk-...) 跟进（模拟秘书误传 taskId 作 workItemId）：同样复用原 worktree，并归一化 workItemId 为 wi.id（含 backfill）
    fx.runner.patchRecord(t1.id, { workItemId: undefined })
    const f2 = await fx.runner.start({
      mode: 'coding', title: '第三步', prompt: 'WRITE:src/three.ts=three_v1',
      workItemId: t1.id, maxTurns: 12, maxTokens: 50_000, idleTimeoutMs: 30_000,
    })
    expect(f2.id).toBe(t1.id)
    expect(f2.workDir).toBe(done1.workDir)
    expect(f2.workItemId).toBe(wi.id)
    expect(f2.reworkCount).toBe(2)
    const done3 = (await fx.runner.waitFor(f2.id))!
    expect(done3.status).toBe('completed')
    expect(done3.workItemId).toBe(wi.id)
    expect(readFileSync(join(done3.workDir, 'src', 'one.ts'), 'utf8')).toBe('one_v1\n')
    expect(readFileSync(join(done3.workDir, 'src', 'two.ts'), 'utf8')).toBe('two_v1\n')
    expect(readFileSync(join(done3.workDir, 'src', 'three.ts'), 'utf8')).toBe('three_v1\n')

    // C) 传同事项下只读任务 id (tk-readonly) 作 workItemId：也能解析出 primaryWorktreeTaskId 并复用
    const ro = await fx.runner.start({ mode: 'readonly', title: '侦察', prompt: 'read', workspaceId: 'ws1', workItemId: wi.id })
    await fx.runner.waitFor(ro.id)
    const f3 = await fx.runner.start({ mode: 'coding', title: '第四步', prompt: 'WRITE:src/four.ts=four_v1', workItemId: ro.id })
    expect(f3.id).toBe(t1.id)
    expect(f3.reworkCount).toBe(3)
    const done4 = (await fx.runner.waitFor(f3.id))!
    expect(done4.status).toBe('completed')
    expect(readFileSync(join(done4.workDir, 'src', 'four.ts'), 'utf8')).toBe('four_v1\n')
  }, 30_000)

  it('2. secretary-tools run_task 传 tk-... 更新关联 WorkItem 验收单并返回归一化 workItemId', async () => {
    const fx = await setupEnv()
    const wi = fx.workItems.create({ title: '秘书工具测试' })
    const t1 = await fx.runner.start({
      mode: 'coding', title: '初版', prompt: 'WRITE:src/one.ts=one_ok',
      workspaceId: 'ws1', workItemId: wi.id,
    })
    await fx.runner.waitFor(t1.id)

    const tools = buildSecretaryTools({
      memoryDir: join(fx.stateDir, 'memory'),
      tasks: fx.runner,
      rulings: fx.rulings,
      workItems: fx.workItems,
      memory: {} as never,
      ftsIndex: {} as never,
      transcriptFts: {} as never,
      epochInjector: {} as never,
      appender: fx.appender,
      now: () => new Date(),
      getSessionFile: () => undefined,
      getLastBossText: () => '继续补齐 two.ts 并验收',
      appendFeed: () => undefined,
    })
    const runTaskTool = tools.find(t => t.name === 'run_task')!
    const res = await runTaskTool.execute('call-1', {
      title: '跟进补齐',
      prompt: 'WRITE:src/two.ts=two_ok',
      workItemId: t1.id,
      acceptanceItems: [{ id: 'ac-both', criterion: 'one 与 two 同时存在', command: 'node check.js' }],
    }, new AbortController().signal, undefined, undefined as never)

    const payload = JSON.parse((res.content[0] as { text: string }).text) as { taskId: string; workItemId?: string }
    expect(payload.taskId).toBe(t1.id)
    expect(payload.workItemId).toBe(wi.id)
    const done = (await fx.runner.waitFor(t1.id))!
    expect(done.status).toBe('completed')
    expect(done.workItemId).toBe(wi.id)
    expect(done.delivery?.acceptanceReport?.overall).toBe('pass')
  }, 30_000)

  it('3. 已合并 / 已清理 / 运行中 / 磁盘缺失 / 跨工作区 / retryOf / 异构 harness 一律不复用（且不落盘 tk-...）', async () => {
    const fx = await setupEnv({ extraWorkspace: true })

    // 3a) 已合并 worktree -> 新开 task，且传 tk-... 时新任务 workItemId 归一化为 wi.id
    const wiMerged = fx.workItems.create({ title: '已合并事项' })
    const tMerged = await fx.runner.start({ mode: 'coding', title: 'm', prompt: 'WRITE:src/a.ts=1', workspaceId: 'ws1', workItemId: wiMerged.id })
    await fx.runner.waitFor(tMerged.id)
    fx.runner.patchRecord(tMerged.id, { worktreeMergedAt: new Date().toISOString() })
    const afterMerge = await fx.runner.start({ mode: 'coding', title: 'm2', prompt: 'WRITE:src/b.ts=2', workspaceId: 'ws1', workItemId: tMerged.id })
    expect(afterMerge.id).not.toBe(tMerged.id)
    expect(afterMerge.workItemId).toBe(wiMerged.id)
    await fx.runner.waitFor(afterMerge.id)

    // 3b) 已清理 worktree -> 新开 task
    const wiCleaned = fx.workItems.create({ title: '已清理事项' })
    const tCleaned = await fx.runner.start({ mode: 'coding', title: 'c', prompt: 'WRITE:src/a.ts=1', workspaceId: 'ws1', workItemId: wiCleaned.id })
    await fx.runner.waitFor(tCleaned.id)
    fx.runner.patchRecord(tCleaned.id, { worktreeCleanedAt: new Date().toISOString() })
    const afterClean = await fx.runner.start({ mode: 'coding', title: 'c2', prompt: 'WRITE:src/b.ts=2', workspaceId: 'ws1', workItemId: wiCleaned.id })
    expect(afterClean.id).not.toBe(tCleaned.id)
    await fx.runner.waitFor(afterClean.id)

    // 3c) 磁盘目录或 .git 缺失 -> 新开 task
    const wiMissing = fx.workItems.create({ title: '目录缺失' })
    const tMissing = await fx.runner.start({ mode: 'coding', title: 'd', prompt: 'WRITE:src/a.ts=1', workspaceId: 'ws1', workItemId: wiMissing.id })
    await fx.runner.waitFor(tMissing.id)
    rmSync(tMissing.workDir, { recursive: true, force: true })
    const afterMissing = await fx.runner.start({ mode: 'coding', title: 'd2', prompt: 'WRITE:src/b.ts=2', workspaceId: 'ws1', workItemId: wiMissing.id })
    expect(afterMissing.id).not.toBe(tMissing.id)
    await fx.runner.waitFor(afterMissing.id)

    // 3d) 仍在运行中 (busy) -> 不复用，新开 task
    const wiBusy = fx.workItems.create({ title: '运行中' })
    const tBusy = await fx.runner.start({ mode: 'coding', title: 'b', prompt: 'SLEEP_MS=400 WRITE:src/a.ts=1', workspaceId: 'ws1', workItemId: wiBusy.id })
    const whileBusy = await fx.runner.start({ mode: 'coding', title: 'b2', prompt: 'WRITE:src/b.ts=2', workspaceId: 'ws1', workItemId: wiBusy.id })
    expect(whileBusy.id).not.toBe(tBusy.id)
    await Promise.all([fx.runner.waitFor(tBusy.id), fx.runner.waitFor(whileBusy.id)])

    // 3e) retryOf 显式重试 -> 不复用；跨工作区（workspaceId / cwd / title-prompt 显式提及 ws2）-> 不复用；异构 harness -> 不复用
    const wiWs1 = fx.workItems.create({ title: 'ws1 事项' })
    const tWs1 = await fx.runner.start({ mode: 'coding', title: 'w1', prompt: 'WRITE:src/a.ts=1', workspaceId: 'ws1', workItemId: wiWs1.id })
    await fx.runner.waitFor(tWs1.id)

    const retried = await fx.runner.start({ mode: 'coding', title: 'retry', prompt: 'WRITE:src/r.ts=1', workspaceId: 'ws1', workItemId: wiWs1.id, retryOf: tWs1.id })
    expect(retried.id).not.toBe(tWs1.id)
    await fx.runner.waitFor(retried.id)

    const diffWs = await fx.runner.start({ mode: 'coding', title: 'w2', prompt: 'WRITE:src/b.ts=1', workspaceId: 'ws2', workItemId: wiWs1.id })
    expect(diffWs.id).not.toBe(tWs1.id)
    await fx.runner.waitFor(diffWs.id)

    const diffCwd = await fx.runner.start({ mode: 'coding', title: 'cwd2', prompt: 'WRITE:src/b.ts=1', cwd: fx.repo2, workItemId: wiWs1.id })
    expect(diffCwd.id).not.toBe(tWs1.id)
    await fx.runner.waitFor(diffCwd.id)

    const mentionOtherWs = await fx.runner.start({ mode: 'coding', title: '改 ws2 文件', prompt: 'WRITE:src/b.ts=1', workItemId: tWs1.id })
    expect(mentionOtherWs.id).not.toBe(tWs1.id)
    await fx.runner.waitFor(mentionOtherWs.id)

    const diffHarness = await fx.runner.start({ mode: 'coding', title: 'codex', prompt: 'WRITE:src/b.ts=1', workspaceId: 'ws1', workItemId: tWs1.id, harness: 'codex' })
    expect(diffHarness.id).not.toBe(tWs1.id)
    await fx.runner.waitFor(diffHarness.id)

    // 3f) 非默认工作区 ws2 上未传 workspaceId/cwd 也未提及他仓 -> 允许复用 ws2 的未合并 worktree；未知 tk-missing 绝不落盘为 workItemId
    const wiWs2 = fx.workItems.create({ title: 'ws2 事项' })
    const tWs2 = await fx.runner.start({ mode: 'coding', title: 'ws2 首轮', prompt: 'WRITE:src/x.ts=1', workspaceId: 'ws2', workItemId: wiWs2.id })
    await fx.runner.waitFor(tWs2.id)
    const reuseWs2 = await fx.runner.start({ mode: 'coding', title: 'ws2 跟进', prompt: 'WRITE:src/y.ts=2', workItemId: wiWs2.id })
    expect(reuseWs2.id).toBe(tWs2.id)
    await fx.runner.waitFor(reuseWs2.id)

    const rawTkOnly = await fx.runner.start({ mode: 'coding', title: '无wi测试', prompt: 'WRITE:src/z.ts=1', workspaceId: 'ws1', workItemId: 'tk-missing999' })
    expect(rawTkOnly.workItemId).toBeUndefined()
    await fx.runner.waitFor(rawTkOnly.id)

    // 3g) effectiveWs 隔离级别为 I1 时，跟进编码任务必须被 checkMandateIsolation 403 拒绝
    const fxI1 = await setupEnv({ extraWorkspace: true, ws2Isolation: 'I1' })
    const wiI1 = fxI1.workItems.create({ title: 'I1 守卫' })
    fxI1.runner.upsert({
      id: 'tk-i1-cand', mode: 'coding', title: 'cand', prompt: 'p', workspaceId: 'ws2',
      workDir: tWs2.workDir, editMode: 'worktree', branch: tWs2.branch!, status: 'completed',
      workItemId: wiI1.id, createdAt: new Date().toISOString(),
    })
    fxI1.workItems.linkTask(wiI1.id, 'tk-i1-cand', true)
    await expect(fxI1.runner.start({ mode: 'coding', title: 'follow', prompt: 'edit', workItemId: wiI1.id })).rejects.toMatchObject({ statusCode: 403 })
  }, 60_000)

  it('4. filterTransientChangedFiles 与 gitChangedFiles 过滤 .pytest_cache/.ruff_cache/.mypy_cache 但保留 uv.lock', async () => {
    const sample = [
      'src/main.py',
      'uv.lock',
      'pkg/uv.lock',
      '.pytest_cache/README.md',
      'sub/.pytest_cache/v/cache/nodeids',
      '.ruff_cache/CACHEDIR.TAG',
      'pkg/.ruff_cache/0.5/idx',
      '.mypy_cache/3.12/main.meta.json',
      'pkg/.mypy_cache/CACHEDIR.TAG',
      '__pycache__/a.pyc',
      '.DS_Store',
    ]
    expect(filterTransientChangedFiles(sample)).toEqual(['src/main.py', 'uv.lock', 'pkg/uv.lock'])
    expect(filterExecTransient(sample)).toEqual(['src/main.py', 'uv.lock', 'pkg/uv.lock'])

    const repo = mkTmp('w1-py-cache-')
    initRepo(repo, { 'src/main.py': 'print(1)\n', 'uv.lock': 'version = 1\n' })
    mkdirSync(join(repo, '.pytest_cache', 'v'), { recursive: true })
    mkdirSync(join(repo, '.ruff_cache'), { recursive: true })
    mkdirSync(join(repo, '.mypy_cache', '3.12'), { recursive: true })
    writeFileSync(join(repo, '.pytest_cache', 'v', 'nodeids'), '[]', 'utf8')
    writeFileSync(join(repo, '.ruff_cache', 'CACHEDIR.TAG'), 'tag', 'utf8')
    writeFileSync(join(repo, '.mypy_cache', '3.12', 'meta.json'), '{}', 'utf8')
    writeFileSync(join(repo, 'src', 'main.py'), 'print(2)\n', 'utf8')
    writeFileSync(join(repo, 'uv.lock'), 'version = 2\n', 'utf8')

    const changed = await gitExecChangedFiles(repo)
    expect(changed).toEqual(['src/main.py', 'uv.lock'])
    expect(existsSync(join(repo, 'uv.lock'))).toBe(true)

    // 通过 TaskRunner external-worker-exec 端到端产出 delivery 时，同样过滤 .pytest_cache/.ruff_cache/.mypy_cache 并保留 uv.lock
    const fx = await setupEnv()
    const pyTask = await fx.runner.start({
      mode: 'coding', title: 'py-cache', workspaceId: 'ws1',
      prompt: 'WRITE:src/mod.py=ok WRITE:uv.lock=v2 WRITE:.pytest_cache/v/nodeids=1 WRITE:.ruff_cache/TAG=1 WRITE:.mypy_cache/m.json=1',
    })
    const pyDone = (await fx.runner.waitFor(pyTask.id))!
    expect(pyDone.status).toBe('completed')
    expect(pyDone.delivery?.changedFiles).toEqual(['src/mod.py', 'uv.lock'])
    expect(pyDone.delivery?.patches.map(p => p.path)).toEqual(['src/mod.py', 'uv.lock'])
  })
})
