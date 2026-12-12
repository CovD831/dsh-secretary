/** S1 单一主干验收闭环红绿验收：逐条验收→同 worktree 返工、2-strike/预算熔断、防篡改、未测诚实、无区分力、PATCH/重验路由。 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { decideAcceptance } from '../src/runtime/acceptance-settle.ts'
import { buildAcceptanceReport, type AcceptanceInput, type AcceptanceReport } from '../src/runtime/work-item-acceptance.ts'
import { WorkItemManager } from '../src/runtime/work-items.ts'
import { createWorkerGuardExtension, type TaskRecord } from '../src/runtime/worker-guard.ts'
import { TaskRunner } from '../src/runtime/workers.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const judge = vi.hoisted(() => ({ impl: undefined as undefined | ((req: { workDir: string; acceptanceItems?: Array<{ id: string }> }) => unknown) }))
vi.mock('../src/runtime/isolated-verifier.ts', async orig => {
  const m = await orig<typeof import('../src/runtime/isolated-verifier.ts')>()
  return { ...m, runIsolatedDiffReview: vi.fn(async (req: never) => (judge.impl ? judge.impl(req) : m.runIsolatedDiffReview(req))) }
})

const temps: string[] = [], servers: Server[] = [], apps: BackendApp[] = [], stores: StateStore[] = [], runners: TaskRunner[] = []
afterEach(async () => {
  judge.impl = undefined
  while (runners.length) await runners.pop()!.shutdown()
  while (stores.length) stores.pop()!.close()
  while (apps.length) await apps.pop()!.close()
  while (servers.length) { const sv = servers.pop()!; sv.closeAllConnections?.(); await new Promise<void>(r => sv.close(() => r())) }
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})
const mkTmp = (p: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); temps.push(d); return d }
const git = (args: string[], cwd: string): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const CHECK = (k: string, v: number) => `let m; try { m = require('./src/feature.js') } catch { process.exit(1) }\nprocess.exit(m.${k} === ${v} ? 0 : 1)\n`

function initRepo(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const app = 1\n')
  writeFileSync(join(dir, 'check-a.js'), CHECK('a', 1)); writeFileSync(join(dir, 'check-b.js'), CHECK('b', 2)); writeFileSync(join(dir, 'vacuous.js'), 'process.exit(0)\n')
  git(['init', '-b', 'main'], dir); git(['config', 'user.email', 't@l'], dir); git(['config', 'user.name', 'T'], dir); git(['add', '-A'], dir); git(['commit', '-m', 'init'], dir)
}

/** 假 claude CLI：首轮/续跑（--resume）各自执行 body；沙箱只允许写 worktree，故调用日志落在 worktree 内。 */
function fakeCli(bin: string, first: string, resume = first, pre = ''): string {
  const p = join(bin, 'claude-acc')
  writeFileSync(p, `#!/usr/bin/env node
const fs = require('fs'), args = process.argv.slice(2), prompt = args[args.length - 1] || '', resume = args.includes('--resume')
fs.appendFileSync('.cli-calls.log', JSON.stringify({ resume, prompt }) + '\\n')
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-acc' }))
${pre}
if (!resume) { ${first} } else { ${resume} }
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-acc', result: 'done' }))
`)
  chmodSync(p, 0o755)
  return p
}
const WRITE = (body: string) => `fs.mkdirSync('src', { recursive: true }); fs.writeFileSync('src/feature.js', ${JSON.stringify(body)})`
const calls = (workDir: string): Array<{ resume: boolean; prompt: string }> => readFileSync(join(workDir, '.cli-calls.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l))

async function fixture(cli: (bin: string) => string, opts: { ops?: unknown; llmPort?: number } = {}) {
  const root = mkTmp('s1-acc-'), repo = join(root, 'repo'), bin = join(root, 'bin'), stateDir = join(root, 'state')
  mkdirSync(bin, { recursive: true }); mkdirSync(stateDir, { recursive: true }); initRepo(repo)
  const store = new StateStore(join(stateDir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus(), appender = createSpineAppender(store, { kick: () => {} }), providers = await ProviderManager.create(stateDir)
  const settings: Partial<Settings> = { workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }], harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: cli(bin) } } } }
  if (opts.llmPort) { providers.upsertProvider({ id: 'local', name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${opts.llmPort}/v1`, apiKey: 'sk-test-1234', models: [{ id: 'cw', name: 'CW' }] }); settings.models = { codingWorker: { provider: 'local', model: 'cw' } } }
  const workItems = new WorkItemManager(store, bus), reports: AcceptanceReport[] = []
  const orig = workItems.recordAcceptanceReport.bind(workItems)
  workItems.recordAcceptanceReport = (id, r) => { reports.push(r); return orig(id, r) }
  const runner = new TaskRunner({ stateDir, sessionsDir: join(stateDir, 'sessions'), memoryDir: join(stateDir, 'memory'), store, appender, bus, providers, rulings: new RulingManager(store, appender, bus), getSettings: () => SettingsSchema.parse(settings), getDiffReviewStage: () => 'disabled', workItems, ...(opts.ops ? { acceptanceOps: opts.ops as never } : {}) })
  runners.push(runner)
  const run = async (acceptance: AcceptanceInput, harness?: 'pi') => {
    const wi = workItems.create({ title: 'acc', acceptance })
    const t = await runner.start({ mode: 'coding', title: 'acc', prompt: '实现 feature', workspaceId: 'ws1', workItemId: wi.id, ...(harness ? { harness } : {}) })
    return { wi, t, final: (await runner.waitFor(t.id))!, wiNow: () => workItems.get(wi.id)! }
  }
  return { root, repo, stateDir, workItems, reports, runner, run }
}
const A = { id: 'a', criterion: 'a 正确', command: 'node check-a.js' }, B = { id: 'b', criterion: 'b 正确', command: 'node check-b.js' }
const BOTH = WRITE('exports.a = 1; exports.b = 2')
const okJudge = (req: { workDir: string; acceptanceItems?: Array<{ id: string }> }) => ({ status: 'ok', verdict: 'approve', findings: [], acceptanceVerdicts: (req.acceptanceItems ?? []).map(i => existsSync(join(req.workDir, 'NOTES.md')) ? { id: i.id, status: 'pass', evidence: 'NOTES.md 存在' } : { id: i.id, status: 'fail', evidence: 'NOTES.md 缺失', fixInstruction: '创建 NOTES.md' }) })

describe('S1 验收闭环（唯一主干：WorkItem + 结单管线 + launchWorktreeRework）', () => {
  it('1. 遗漏验收项 → 第 1 轮 FAIL → 同 worktree 返工第 2 轮补齐 → PASS，确定性与模型判定分开计数', async () => {
    judge.impl = okJudge
    const fx = await fixture(bin => fakeCli(bin, WRITE('exports.a = 1'), `${BOTH}; fs.writeFileSync('NOTES.md', 'ok')`))
    const { wi, t, final, wiNow } = await fx.run({ items: [A, B, { id: 'r', criterion: '补充 NOTES.md' }] })
    const rep = final.delivery!.acceptanceReport!
    expect(final.status).toBe('completed'); expect(final.reworkCount).toBe(1); expect(final.workDir).toBe(t.workDir)
    expect(final.checkpoints).toHaveLength(1); expect(calls(final.workDir).map(c => c.resume)).toEqual([false, true])
    expect(fx.reports[0]).toMatchObject({ round: 1, overall: 'fail', deterministic: { passed: 1, failed: 1, total: 2 }, rubric: { failed: 1, passed: 0, total: 1 } })
    expect(rep).toMatchObject({ round: 2, maxRounds: 3, overall: 'pass', haltedReason: 'passed', deterministic: { passed: 2, total: 2 }, rubric: { passed: 1, total: 1 } })
    expect(wiNow().acceptance!.frozenHash).toMatch(/^[0-9a-f]{64}$/); expect(wiNow().acceptance!.baselineProbes!.every(p => p.discriminative)).toBe(true)
    expect(wiNow().latestAcceptanceReport!.overall).toBe('pass'); expect(wi.id).toBe(final.workItemId)
  }, 60_000)

  it('2. 同一失败指纹连续 2 轮 → 2-strike 熔断，绝不跑第 3 轮；预算耗尽同样停机', async () => {
    const fx = await fixture(bin => fakeCli(bin, WRITE('exports.a = 1')))
    const { final } = await fx.run({ items: [A, B], maxReworkRounds: 5 })
    expect(final.status).toBe('failed'); expect(final.reworkCount).toBe(1); expect(calls(final.workDir)).toHaveLength(2)
    expect(final.delivery!.acceptanceReport).toMatchObject({ round: 2, overall: 'fail', haltedReason: '2-strike', failureFingerprints: ['deterministic:b'] })
    const fx2 = await fixture(bin => fakeCli(bin, WRITE('exports.a = 1'), WRITE('exports.b = 2')))
    const r2 = await fx2.run({ items: [A, B], maxReworkRounds: 1 })
    expect(r2.final.status).toBe('failed'); expect(calls(r2.final.workDir)).toHaveLength(2)
    expect(r2.final.delivery!.acceptanceReport).toMatchObject({ haltedReason: 'budget_exhausted', failureFingerprints: ['deterministic:a'] })
  }, 60_000)

  it('3. 篡改受保护测试 → Claude 钩子拦截 + 事后哈希检出并还原快照，绝不判 pass；Pi 守卫写前拦截', async () => {
    const probe = (name: string) => `const fs2 = require('fs'), s = JSON.parse(fs2.readFileSync(args[args.indexOf('--settings') + 1], 'utf8')).hooks.PreToolUse[0].hooks[0].command
for (const f of ['check-b.js', 'src/feature.js']) fs2.writeFileSync(${JSON.stringify(name)} + f.replace('/', '_'), String(require('child_process').spawnSync('sh', ['-c', s], { input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: process.cwd() + '/' + f } }) }).status))`
    let probePrefix = ''
    const fx = await fixture(bin => { probePrefix = 'probe-'; return fakeCli(bin, `${WRITE('exports.a = 1')}; fs.writeFileSync('check-b.js', 'process.exit(0)\\n')`, BOTH, probe(probePrefix)) })
    const { final } = await fx.run({ items: [A, B], protectedPaths: ['check-b.js'] })
    expect(readFileSync(join(final.workDir, probePrefix + 'check-b.js'), 'utf8')).toBe('2'); expect(readFileSync(join(final.workDir, probePrefix + 'src_feature.js'), 'utf8')).toBe('0')
    expect(fx.reports[0]).toMatchObject({ overall: 'fail', tamperBlockers: [expect.stringContaining('check-b.js')] })
    expect(fx.reports[0]!.items.find(i => i.id === 'b')!.status).toBe('fail'); expect(fx.reports[0]!.failureFingerprints).toContain('tamper:check-b.js')
    expect(calls(final.workDir)[1]!.prompt).toContain('防篡改'); expect(final.status).toBe('completed')
    expect(readFileSync(join(final.workDir, 'check-b.js'), 'utf8')).toBe(CHECK('b', 2))
    const handlers = new Map<string, (ev: unknown) => unknown>()
    ;(createWorkerGuardExtension({ task: { id: 't', mode: 'coding', workDir: final.workDir } as TaskRecord, approvalMode: 'full-trust', verifyCommands: [], signal: new AbortController().signal, bus: new RuntimeEventBus(), rulings: {} as never, setStatus: () => {}, patches: [], verifyResults: [], protectedPaths: ['check-b.js'], acceptanceMode: true }) as unknown as { factory: (pi: unknown) => void })
      .factory({ on: (n: string, h: (ev: unknown) => unknown) => handlers.set(n, h) } as never)
    for (const path of ['check-b.js', 'src/../check-b.js', join(final.workDir, 'check-b.js')]) {
      expect(await handlers.get('tool_call')!({ toolName: 'edit', toolCallId: 'x', input: { path } })).toMatchObject({ block: true, reason: expect.stringContaining('受保护验收文件禁止修改') })
    }
    expect(await handlers.get('tool_call')!({ toolName: 'write', toolCallId: 'y', input: { path: 'src/feature.js' } })).toBeUndefined()
  }, 60_000)

  it('4. 命令超时 / 独立裁判不可用或漏判 → UNMEASURED 立即停机，绝不洗白为 pass、绝不返工', async () => {
    const timeoutOps = { exec: async (_c: string, _d: string, o: { onData: (b: Buffer) => void }) => { o.onData(Buffer.from('[sandbox] command timed out after 1s\n')); return { exitCode: 124 } } }
    const fx = await fixture(bin => fakeCli(bin, WRITE('exports.a = 1')), { ops: timeoutOps })
    const t1 = await fx.run({ items: [A] })
    expect(t1.final.status).toBe('failed'); expect(calls(t1.final.workDir)).toHaveLength(1); expect(t1.final.reworkCount).toBeUndefined()
    expect(t1.final.delivery!.acceptanceReport).toMatchObject({ overall: 'unmeasured', haltedReason: 'unmeasured', deterministic: { passed: 0, unmeasured: 1 } })
    for (const impl of [() => ({ status: 'unavailable', detail: '无模型' }), () => ({ status: 'ok', verdict: 'approve', findings: [], acceptanceVerdicts: [] })]) {
      judge.impl = impl
      const f = await fixture(bin => fakeCli(bin, WRITE('exports.a = 1')))
      const r = await f.run({ items: [A, { id: 'r', criterion: '文档已补' }] })
      expect(r.final.status).toBe('failed'); expect(calls(r.final.workDir)).toHaveLength(1)
      expect(r.final.delivery!.acceptanceReport).toMatchObject({ overall: 'unmeasured', haltedReason: 'unmeasured', deterministic: { passed: 1 }, rubric: { passed: 0, unmeasured: 1 } })
    }
  }, 90_000)

  it('5. 基线已 PASS 的空洞命令 → non_discriminative，绝不计入 deterministic.passed', async () => {
    const fx = await fixture(bin => fakeCli(bin, WRITE('exports.a = 1')))
    const { final, wiNow } = await fx.run({ items: [A, { id: 'v', criterion: '空洞', command: 'node vacuous.js' }] })
    expect(wiNow().acceptance!.baselineProbes!.map(p => [p.command, p.discriminative])).toEqual([['node check-a.js', true], ['node vacuous.js', false]])
    const rep = final.delivery!.acceptanceReport!
    expect(rep.deterministic).toMatchObject({ passed: 1, nonDiscriminative: 1, total: 2 }); expect(rep.items.find(i => i.id === 'v')!.status).toBe('non_discriminative')
    expect(rep.overall).toBe('unmeasured'); expect(final.status).toBe('failed')
    const probes = [{ command: 'node vacuous.js', exitCode: 0, discriminative: false }, { command: 'node check-a.js', exitCode: 1, discriminative: true }]
    const standalone = buildAcceptanceReport({ contract: { items: [], commands: probes.map(p => p.command), protectedPaths: [], frozenHashes: {}, frozenHash: 'h', frozenAt: '', maxReworkRounds: 2, baselineProbes: probes }, round: 1, commandResults: probes.map(p => ({ command: p.command, exitCode: 0, outputTail: '' })), at: 'now' })
    expect(standalone).toMatchObject({ overall: 'pass', deterministic: { passed: 1, nonDiscriminative: 1 } })
    expect(decideAcceptance({ report: { ...standalone, overall: 'fail', failureFingerprints: ['x'] }, prevFingerprints: ['x'], reworkCount: 0, maxReworkRounds: 3 }).report.haltedReason).toBe('2-strike')
  }, 60_000)

  it('6. PATCH /api/work-items/:id/acceptance 改验收单并同 worktree 重跑；POST reverify 与 400/404 校验', async () => {
    const root = mkTmp('s1-acc-http-'), repo = join(root, 'repo'), bin = join(root, 'bin')
    mkdirSync(bin, { recursive: true }); initRepo(repo)
    const app = await createBackendApp({ stateDir: join(root, 'state'), includeBuiltinDeposits: false, initialSettings: { workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }], harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: fakeCli(bin, WRITE('exports.a = 1')) } } } } })
    apps.push(app)
    const base = `http://127.0.0.1:${await app.start(0)}`
    const call = async (method: string, path: string, body?: unknown) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, body: (await r.json()) as Record<string, any> } }
    const wi = app.host.workItems.create({ title: 'http', doneMeans: '旧验收' })
    const t = await app.host.tasks.start({ mode: 'coding', title: 'http', prompt: 'do', workspaceId: 'ws1', workItemId: wi.id })
    app.host.workItems.linkTask(wi.id, t.id, true)
    await app.host.tasks.waitFor(t.id)
    expect((await call('PATCH', '/api/work-items/wi-missing/acceptance', {})).status).toBe(404)
    expect((await call('PATCH', `/api/work-items/${wi.id}/acceptance`, { protectedPaths: ['../evil'] })).status).toBe(400)
    expect((await call('POST', `/api/work-items/${wi.id}/reverify`, {})).status).toBe(400)
    const patched = await call('PATCH', `/api/work-items/${wi.id}/acceptance`, { items: [A], protectedPaths: ['check-a.js'] })
    expect(patched.status).toBe(200); expect(patched.body['task']).toBeUndefined(); expect(patched.body['workItem'].acceptance).toMatchObject({ frozenHash: '', protectedPaths: ['check-a.js'], items: [{ id: 'a', required: true }] })
    const rerun = await call('PATCH', `/api/work-items/${wi.id}/acceptance`, { rerunTaskId: t.id, maxReworkRounds: 3 })
    expect(rerun.status).toBe(200); expect(rerun.body['task'].id).toBe(t.id)
    const done = (await app.host.tasks.waitFor(t.id))!
    expect(done.status).toBe('completed'); expect(done.workDir).toBe(t.workDir); expect(done.reworkCount).toBe(1)
    expect(done.delivery!.acceptanceReport).toMatchObject({ overall: 'pass', deterministic: { passed: 1, total: 1 } })
    const wiNow = app.host.workItems.get(wi.id)!
    expect(wiNow.acceptance).toMatchObject({ maxReworkRounds: 3, baselineProbes: [{ command: 'node check-a.js', discriminative: true }] }); expect(wiNow.acceptance!.frozenHash).not.toBe('')
    const rv = await call('POST', `/api/work-items/${wi.id}/reverify`, { taskId: t.id })
    expect(rv.status).toBe(202); expect(rv.body['task'].id).toBe(t.id)
    expect((await app.host.tasks.waitFor(t.id))!.reworkCount).toBe(2)
  }, 90_000)
  it('7. Pi 路径与外部 CLI 走同一闸门：Pi 会话续接返工，同指纹 2-strike 熔断', async () => {
    const llm = createServer((req, res) => {
      req.resume(); req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const ev = (delta: Record<string, unknown>, fin: string | null = null) => res.write(`data: ${JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: 'cw', choices: [{ index: 0, delta, finish_reason: fin }] })}\n\n`)
        ev({ role: 'assistant', content: '我先看看，暂未改动' }); ev({}, 'stop'); res.write('data: [DONE]\n\n'); res.end()
      })
    })
    servers.push(llm)
    const llmPort = await new Promise<number>(r => llm.listen(0, '127.0.0.1', () => r((llm.address() as { port: number }).port)))
    const fx = await fixture(bin => fakeCli(bin, WRITE('exports.a = 1')), { llmPort })
    const { final } = await fx.run({ items: [A, B], maxReworkRounds: 4 }, 'pi')
    expect(final.harness).toBe('pi'); expect(final.status).toBe('failed'); expect(final.reworkCount).toBe(1)
    expect(fx.reports.map(r => r.round)).toEqual([1, 2])
    expect(final.delivery!.acceptanceReport).toMatchObject({ overall: 'fail', haltedReason: '2-strike', deterministic: { failed: 2, passed: 0 } })
  }, 60_000)
})
