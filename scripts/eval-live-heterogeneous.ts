/** 真实模型异构 Harness 联测（隔离临时目录与微型 Git 仓；严禁读写 ~/.dsh 或输出密钥）。 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Settings } from '../src/policy.ts'
import type { WorkerHarnessId } from '../src/runtime/cli-adapters/types.ts'
import { probeHarnesses } from '../src/runtime/cli-adapters/registry.ts'
import type { ThreadRecord, ThreadTimelineItem } from '../src/runtime/direct-threads/types.ts'
import { checkMergePreflight } from '../src/runtime/git-delivery-ops.ts'
import { threadAsTask } from '../src/runtime/swarms/helpers.ts'
import { mergeWorktreeTask } from '../src/runtime/worktree-delivery.ts'
import { readM0Events } from '../src/rsi/index.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'

const argOf = (k: string): string | undefined => process.argv.slice(2).find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3)
const hasFlag = (k: string): boolean => process.argv.slice(2).includes(`--${k}`)
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

function initMiniRepo(repoDir: string): void {
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  mkdirSync(join(repoDir, 'tests'), { recursive: true })
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({
    name: 'mini-het-eval', version: '1.0.0', type: 'module', scripts: { test: 'node --test' },
  }, null, 2))
  writeFileSync(join(repoDir, 'src/index.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n')
  writeFileSync(join(repoDir, 'tests/index.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/index.mjs';\n\ntest('add works', () => {\n  assert.equal(add(1, 2), 3);\n});\n")
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'eval@dsh.local'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'LiveEval'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init mini repo'], { cwd: repoDir, stdio: 'ignore' })
}

function runNodeTest(cwd: string): { readonly exitCode: number; readonly output: string } {
  try {
    const out = execFileSync('node', ['--test'], { cwd, encoding: 'utf8', timeout: 15_000 })
    return { exitCode: 0, output: out.slice(-600) }
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string; message?: string }
    return { exitCode: e.status ?? 1, output: [e.stdout, e.stderr, e.message].filter(Boolean).join('\n').slice(-600) }
  }
}

async function waitThreadSettled(app: BackendApp, threadId: string, timeoutMs = 180_000) {
  const pids: number[] = []
  const started = Date.now()
  let timedOut = false
  while (Date.now() - started < timeoutMs) {
    const th = app.threads.get(threadId)
    if (th?.activePgid && !pids.includes(th.activePgid)) pids.push(th.activePgid)
    const busy = th?.status === 'running' || th?.status === 'waiting_approval' || Boolean(th?.queuedMessages?.length)
    if (!busy && th) break
    await sleep(100)
  }
  const latest = app.threads.get(threadId)
  if (latest && (latest.status === 'running' || latest.status === 'waiting_approval')) {
    timedOut = true
    await app.threads.abort(threadId).catch(() => false)
  }
  const rows = app.threads.getTimeline(threadId, { limit: 120 }).rows.map(r => r.item)
  return { thread: app.threads.get(threadId), pids, timedOut, durationMs: Date.now() - started, rows }
}

function summarizeTimeline(rows: readonly ThreadTimelineItem[]) {
  const toolRows = rows.filter((r): r is Extract<ThreadTimelineItem, { kind: 'tool_call' }> => r.kind === 'tool_call')
  const tools = toolRows.map(r => `${r.name}:${r.status}`)
  const failedTools = toolRows.filter(r => r.status === 'failed').map(r => ({
    name: r.name,
    ...(r.summary ? { summary: r.summary } : {}),
    ...(r.outputPreview ? { outputPreview: r.outputPreview.slice(0, 240) } : {}),
  }))
  const reasoningCount = rows.filter(r => r.kind === 'reasoning').length
  const errors = rows.filter(r => r.kind === 'error').map(r => r.message)
  const handoffs = rows.filter(r => r.kind === 'handoff').map(r => `${r.fromHarness}->${r.toHarness}`)
  const lastText = [...rows].reverse().find(r => r.kind === 'assistant_message')?.text ?? ''
  return { tools, ...(failedTools.length ? { failedTools } : {}), reasoningCount, errors, handoffs, lastTextTail: lastText.slice(-300) }
}

function pickModels(app: BackendApp) {
  const providers = app.host.providers.listProviders()
  const p = providers.find(x => x.id === 'pinhaozhan') ?? providers[0]
  if (!p) return undefined
  const ids = p.models.map(m => m.id)
  const pick = (cands: readonly string[]) => cands.find(c => ids.includes(c)) ?? ids[0]
  return {
    providerId: p.id,
    piModel: pick(['deepseek-v4.1-flash', 'glm-5.3-flash', 'glm-5.3', 'gpt-6-astra']),
    codexModel: pick(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.6-sol']),
  }
}

async function runPreflight(app: BackendApp, picked: ReturnType<typeof pickModels>) {
  const probes = await probeHarnesses(undefined, { forceRefresh: true })
  const byId = Object.fromEntries(probes.map(p => [p.id, { available: p.available, version: p.version, model: p.detectedConfig?.model, baseUrl: p.detectedConfig?.baseUrl }]))

  let codexProbe: Record<string, unknown> = { ok: false, reason: 'no provider' }
  if (picked && byId.codex?.available) {
    const th = await app.threads.create({
      title: 'preflight-codex', workspaceId: 'mini-repo', harness: 'codex',
      provider: picked.providerId, model: picked.codexModel, editMode: 'in-place',
    })
    await app.threads.sendMessage(th.id, { text: 'Reply with exact token CODEX_OK and do not run tools.' })
    const res = await waitThreadSettled(app, th.id, 60_000)
    const sum = summarizeTimeline(res.rows)
    codexProbe = {
      ok: !res.timedOut && !res.thread?.lastError && sum.errors.length === 0 && sum.lastTextTail.includes('CODEX_OK'),
      model: picked.codexModel, durationMs: res.durationMs, error: res.thread?.lastError ?? sum.errors[0], tail: sum.lastTextTail,
    }
  }

  let claudeProbe: Record<string, unknown> = { ok: false, reason: 'not probed' }
  const claudeBase = byId.claude?.baseUrl
  if (claudeBase && /^https?:\/\/127\.0\.0\.1:3425/i.test(claudeBase)) {
    try {
      await fetch(`${claudeBase.replace(/\/+$/, '')}/v1/models`, { signal: AbortSignal.timeout(1200) })
      claudeProbe = { ok: true, reason: 'local magpie reachable' }
    } catch {
      claudeProbe = { ok: false, reason: 'unreachable (local magpie 127.0.0.1:3425 offline)' }
    }
  }

  const piTh = await app.threads.create({ title: 'preflight-pi', workspaceId: 'mini-repo', harness: 'pi', editMode: 'in-place' })
  await app.threads.sendMessage(piTh.id, { text: 'Reply with exact token PI_OK and do not run tools.' })
  const piRes = await waitThreadSettled(app, piTh.id, 60_000)
  const piSum = summarizeTimeline(piRes.rows)
  const piProbe = {
    ok: !piRes.timedOut && !piRes.thread?.lastError && piSum.errors.length === 0 && piSum.lastTextTail.includes('PI_OK'),
    model: picked?.piModel, durationMs: piRes.durationMs, error: piRes.thread?.lastError ?? piSum.errors[0], tail: piSum.lastTextTail,
  }

  const partnerHarness: WorkerHarnessId = codexProbe.ok ? 'codex' : 'pi'
  const partnerReason = codexProbe.ok ? 'codex live probe passed' : `codex unavailable (${String(codexProbe.error ?? codexProbe.reason)}), fallback to pi`
  return { probes: byId, codexProbe, claudeProbe, piProbe, partnerHarness, partnerReason }
}

async function runScenario1(app: BackendApp, stateDir: string) {
  const th = await app.threads.create({ title: 's1-mcode-warm', workspaceId: 'mini-repo', harness: 'mcode', editMode: 'worktree' })
  await app.threads.sendMessage(th.id, {
    text: '请在当前 worktree 的 src/index.mjs 新增并导出 clamp(n, min, max)，在 tests/index.test.mjs 补充单元测试，运行 node --test 确认全绿后用两句中文简明汇报。',
  })
  const t1 = await waitThreadSettled(app, th.id, 180_000)

  await app.threads.sendMessage(th.id, {
    text: '继续在当前 worktree 为 clamp 补充 NaN 边界处理（任意参数为 NaN 时返回 NaN）和对应测试，运行 node --test 验证全绿。',
  })
  const t2 = await waitThreadSettled(app, th.id, 180_000)

  const testCheck = runNodeTest(th.workDir)
  const events = await readM0Events({ db: app.host.store.db, memoryDir: join(stateDir, 'memory') })
  const usageEvs = events.filter(e => e.type === 'usage.recorded' && e.stream === `thread:${th.id}`)
  const sum = summarizeTimeline(t2.rows)
  const epermHit = sum.errors.some(e => /EPERM|Operation not permitted/i.test(e)) || (t2.thread?.lastError ? /EPERM/i.test(t2.thread.lastError) : false)

  return {
    ok: !t1.timedOut && !t2.timedOut && !t2.thread?.lastError && testCheck.exitCode === 0 && !epermHit && usageEvs.length >= 1,
    threadId: th.id,
    workDir: th.workDir,
    turn1Pids: t1.pids,
    turn2Pids: t2.pids,
    warmPidReused: Boolean(t1.pids[0] && t2.pids[0] && t1.pids[0] === t2.pids[0]),
    externalSessionId: t2.thread?.externalSessionId,
    tokens: t2.thread?.tokens,
    m0UsageCount: usageEvs.length,
    epermHit,
    nodeTest: testCheck,
    timeline: sum,
  }
}

async function runScenario2(app: BackendApp, partnerHarness: WorkerHarnessId) {
  const th = await app.threads.create({ title: 's2-handoff', workspaceId: 'mini-repo', harness: 'mcode', editMode: 'worktree' })
  await app.threads.sendMessage(th.id, {
    text: '请在当前 worktree 的 src/index.mjs 新增并导出 slugify(text)（将空白转为单个连字符、去首尾连字符、转小写），并在 tests/index.test.mjs 补基本测试，运行 node --test 确认通过。',
  })
  const t1 = await waitThreadSettled(app, th.id, 180_000)

  const testFile = join(th.workDir, 'tests/index.test.mjs')
  const prevTest = readFileSync(testFile, 'utf8')
  writeFileSync(testFile, `${prevTest}\ntest('slugify handles unicode and repeated hyphens', () => {\n  assert.equal(slugify('Hello, 世界!  Foo--Bar'), 'hello-世界-foo-bar');\n});\n`)
  const preHandoffTest = runNodeTest(th.workDir)

  await app.threads.handoff(th.id, partnerHarness, '请接手当前 worktree 修复新增的 slugify unicode 与连字符折叠失败用例，并确保 node --test 全绿。')
  const t2 = await waitThreadSettled(app, th.id, 180_000)
  const postHandoffTest = runNodeTest(th.workDir)

  const latest = app.threads.get(th.id)!
  const ws = app.host.getSettings().workspaces.find(w => w.id === 'mini-repo')!
  const preflight = await checkMergePreflight(threadAsTask(latest), ws).catch(e => ({ ok: false, error: String(e) }))
  let mergeOutcome: Record<string, unknown> | undefined
  if (postHandoffTest.exitCode === 0) {
    mergeOutcome = await mergeWorktreeTask(threadAsTask(latest), ws).catch(e => ({ ok: false, error: String(e) }))
  }

  return {
    ok: !t1.timedOut && !t2.timedOut && preHandoffTest.exitCode !== 0 && postHandoffTest.exitCode === 0 && Boolean(mergeOutcome?.ok),
    threadId: th.id,
    partnerHarness,
    handedProvider: latest.provider,
    handedModel: latest.model,
    preHandoffExit: preHandoffTest.exitCode,
    postHandoffExit: postHandoffTest.exitCode,
    preflight,
    mergeOutcome,
    timeline: summarizeTimeline(t2.rows),
  }
}

async function runScenario3(app: BackendApp, partnerHarness: WorkerHarnessId) {
  const created = await app.swarms.createSwarm({
    title: 'mcode+partner 异构双人蜂群',
    workspaceId: 'mini-repo',
    goal: '实现并只读验收 parseEnvLine(line) 函数',
    maxAutoTurns: 8,
    members: [
      {
        name: 'author', role: 'author', harness: 'mcode', editMode: 'worktree', wakeOnStart: true,
        brief: '在你的 worktree 的 src/index.mjs 导出 parseEnvLine(line)（解析 KEY=VALUE 为 { key, value }，忽略 # 注释或空行返回 null，支持去掉包裹引号），在 tests/index.test.mjs 写测试并跑 node --test 全绿后，务必输出 <dsh-board>@reviewer [ready] 已完成 parseEnvLine 与测试（附分支名），请审查</dsh-board>。',
      },
      {
        name: 'reviewer', role: 'reviewer', harness: partnerHarness, editMode: 'in-place', wakeOnStart: false,
        brief: '只读审查 @author 分支的改动（必须执行 git diff main...<branch> 查看改动并核对测试边界），绝不改文件；无阻断问题则在 <dsh-board>@coordinator [done] ...</dsh-board> 中至少引用 1 个从 diff 亲眼核实的实现或测试细节；禁止仅凭口头汇报通过，有问题则 @author 返工。',
      },
    ],
  })

  const swarmId = created.swarm.id
  const started = Date.now()
  let timedOut = true
  while (Date.now() - started < 240_000) {
    const view = app.swarms.getSwarm(swarmId, { sinceSeq: 0, limit: 100 })
    const hasDone = view.posts.some(p => p.isDone && p.sender === 'reviewer')
    const paused = view.swarm.status === 'paused' || view.swarm.status === 'completed'
    if (hasDone || paused) { timedOut = false; break }
    await sleep(400)
  }

  const finalView = app.swarms.getSwarm(swarmId, { sinceSeq: 0, limit: 100 })
  const authorMember = finalView.swarm.members.find(m => m.name === 'author')
  const reviewerMember = finalView.swarm.members.find(m => m.name === 'reviewer')
  const authorPosts = finalView.posts.filter(p => p.sender === 'author')
  const reviewerPosts = finalView.posts.filter(p => p.sender === 'reviewer')
  const authorTimeline = authorMember ? summarizeTimeline(app.threads.getTimeline(authorMember.threadId, { limit: 60 }).rows.map(r => r.item)) : undefined
  const reviewerTimeline = reviewerMember ? summarizeTimeline(app.threads.getTimeline(reviewerMember.threadId, { limit: 60 }).rows.map(r => r.item)) : undefined

  return {
    ok: !timedOut && authorPosts.length >= 1 && reviewerPosts.some(p => p.isDone) && (reviewerTimeline?.tools.length ?? 0) >= 1 && Boolean(reviewerTimeline?.tools.some(t => t.endsWith(':completed'))),
    timedOut,
    durationMs: Date.now() - started,
    swarmStatus: finalView.swarm.status,
    partnerHarness,
    authorLastPost: authorPosts.at(-1)?.text,
    reviewerLastPost: reviewerPosts.at(-1)?.text,
    members: finalView.swarm.members.map(m => ({ name: m.name, harness: m.harness, state: m.state, lastPostSeq: m.lastPostSeq })),
    authorTimeline,
    reviewerTimeline,
    posts: finalView.posts.map(p => ({ seq: p.seq, sender: p.sender, mentions: p.mentions, isDone: p.isDone, text: p.text.slice(0, 300) })),
  }
}

async function main() {
  const selected = new Set((argOf('scenarios') ?? 'preflight,s1,s2,s3').split(',').map(s => s.trim()).filter(Boolean))
  const outPath = resolve(argOf('out') ?? '.artifacts/live-heterogeneous-report.json')
  const keep = hasFlag('keep')
  const runDir = mkdtempSync(join(tmpdir(), 'dsh-live-het-'))
  const stateDir = join(runDir, 'state')
  const repoDir = join(runDir, 'mini-repo')
  mkdirSync(join(stateDir, 'models'), { recursive: true, mode: 0o700 })
  const srcModels = join(homedir(), '.dsh-secretary-v3', 'models')
  if (existsSync(srcModels)) cpSync(srcModels, join(stateDir, 'models'), { recursive: true })
  initMiniRepo(repoDir)

  const initialSettings: Partial<Settings> = {
    approvalMode: 'smart-auto',
    briefingMode: 'receipt',
    workspaces: [{ id: 'mini-repo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', verifyCommands: ['node --test'] }],
  }
  const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false, initialSettings })
  const rulingObs: Array<{ toolName?: string; inputSummary?: string; decision: string }> = []
  const unsub = app.host.bus.subscribe(ev => {
    if (ev.type !== 'ruling.queued') return
    const r = ev.data as { id: string; toolName?: string; inputSummary?: string }
    queueMicrotask(() => {
      const decision = r.toolName === 'bash' || r.toolName === 'edit' || r.toolName === 'apply_patch' ? 'approve' : 'reject'
      rulingObs.push({ toolName: r.toolName, inputSummary: r.inputSummary, decision })
      try { app.host.rulings.resolve(r.id, { decision, grantScope: 'thread' }) } catch { /* ignore */ }
    })
  })

  try {
    const picked = pickModels(app)
    if (picked) {
      const s = app.host.getSettings()
      app.host.updateSettings({
        models: {
          secretary: { provider: picked.providerId, model: picked.piModel },
          fastWorker: { provider: picked.providerId, model: picked.piModel },
          codingWorker: { provider: picked.providerId, model: picked.piModel },
          dreamer: { provider: picked.providerId, model: picked.piModel },
        },
        harnesses: {
          ...(s.harnesses ?? {}),
          overrides: {
            ...(s.harnesses?.overrides ?? {}),
            codex: { providerId: picked.providerId, model: picked.codexModel },
          },
        },
      })
    }
    const report: Record<string, unknown> = { at: new Date().toISOString(), runDir, pickedModels: picked, rulingsObserved: rulingObs }
    let partnerHarness: WorkerHarnessId = 'pi'
    if (selected.has('preflight')) {
      const pre = await runPreflight(app, picked)
      report.preflight = pre
      partnerHarness = pre.partnerHarness
    }
    if (selected.has('s1')) report.s1 = await runScenario1(app, stateDir)
    if (selected.has('s2')) report.s2 = await runScenario2(app, partnerHarness)
    if (selected.has('s3')) report.s3 = await runScenario3(app, partnerHarness)

    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    console.log(JSON.stringify(report, null, 2))
  } finally {
    unsub()
    await app.close()
    if (!keep) rmSync(runDir, { recursive: true, force: true })
  }
}

void main()
