/** Stage 5A (P0-1 + P0-5a) 红绿实测：fork-point git diff、记忆化刷新与 observe 异步脱钩审阅。 */
import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { packageRoot } from '../src/infra/paths.ts'
import { loadDepositPackage } from '../src/judgement/deposit.ts'
import { buildDepositExtension, waitForPendingObserveReviews } from '../src/modules/deposit-runtime.ts'
import type { ModuleInvocationMetric } from '../src/modules/types.ts'
import { SettingsSchema } from '../src/policy.ts'
import {
  clearGitDiffCache, collectForkPointChangedFiles, collectForkPointDiffSummary, collectForkPointPatches, resolveForkPoint,
} from '../src/runtime/git-diff.ts'
import { collectReviewDiffText, runIsolatedDiffReview } from '../src/runtime/isolated-verifier.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { collectGitDeliveryPatches } from '../src/runtime/worktree-delivery.ts'
import { provisionWorktree } from '../src/workspaces/worktree.ts'

const tempDirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  await waitForPendingObserveReviews()
  clearGitDiffCache()
  while (servers.length) {
    const srv = servers.pop()!
    srv.closeAllConnections()
    await new Promise<void>(r => srv.close(() => r()))
  }
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function gitSync(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function createCommittedWorktreeFixture(): Promise<{ repoDir: string; wtDir: string; baseSha: string }> {
  const root = mkTmp('stage5a-wt-')
  const repoDir = join(root, 'repo')
  const wtDir = join(root, 'wt-feat')
  mkdirSync(join(repoDir, 'src', 'runtime'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'runtime', 'sandbox.ts'), 'export const guard = () => true\n', 'utf8')
  writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const version = 1\n', 'utf8')
  gitSync(['init', '-b', 'main'], repoDir)
  gitSync(['config', 'user.email', 'test@local'], repoDir)
  gitSync(['config', 'user.name', 'Tester'], repoDir)
  gitSync(['add', '.'], repoDir)
  gitSync(['commit', '-m', 'init'], repoDir)
  const baseSha = gitSync(['rev-parse', 'HEAD'], repoDir)

  await provisionWorktree({
    ticketId: 'tk-stage5a',
    executionName: 'p0-diff',
    targetDir: wtDir,
    workspace: {
      id: 'ws-stage5a', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree',
    },
  })

  // 在主分支推进一个无关提交，验证 merge-base 不会把主分支新改动反向混入 worktree diff
  writeFileSync(join(repoDir, 'main-only.txt'), 'main moved forward\n', 'utf8')
  gitSync(['add', 'main-only.txt'], repoDir)
  gitSync(['commit', '-m', 'main advance'], repoDir)

  // 在 worktree 修改并提交，保证工作树干净（git status --porcelain === ''）
  writeFileSync(
    join(wtDir, 'src', 'runtime', 'sandbox.ts'),
    'export const guard = () => true\nexport const strictCheck = (p: string) => !p.includes("..")\n',
    'utf8',
  )
  writeFileSync(
    join(wtDir, 'src', 'committed-feature.ts'),
    Array.from({ length: 35 }, (_, i) => `export const featureLine${i} = ${i}`).join('\n') + '\n',
    'utf8',
  )
  gitSync(['add', '-A'], wtDir)
  gitSync(['commit', '-m', 'feat: committed worktree change'], wtDir)

  return { repoDir, wtDir, baseSha }
}

describe('Stage 5A P0-1: fork-point git diff 与记忆化', () => {
  it('worktree 内已提交改动（工作树干净）被 delivery patches、diff summary 与 isolated-verifier 全链路捕获且不混入主仓推进提交', async () => {
    const { wtDir, baseSha } = await createCommittedWorktreeFixture()
    expect(gitSync(['status', '--porcelain'], wtDir)).toBe('')

    // fork-point 应解析到 branch.<current>.base 的 merge-base 而非 HEAD
    expect(await resolveForkPoint(wtDir)).toBe(baseSha)
    expect(await resolveForkPoint(wtDir, 'main')).toBe(baseSha)

    const changedFiles = await collectForkPointChangedFiles(wtDir)
    expect(changedFiles).toContain('src/runtime/sandbox.ts')
    expect(changedFiles).toContain('src/committed-feature.ts')
    expect(changedFiles).not.toContain('main-only.txt')

    // 1) collectGitDeliveryPatches 必须捕获已提交改动
    const patches = await collectGitDeliveryPatches(wtDir)
    expect(patches.some(p => p.path === 'src/runtime/sandbox.ts' && p.patch.includes('+export const strictCheck'))).toBe(true)
    expect(patches.some(p => p.path === 'src/committed-feature.ts' && p.patch.includes('+export const featureLine0'))).toBe(true)

    // 2) collectForkPointDiffSummary 必须给出准确文件列表、代码行数与 diffText
    const summary = await collectForkPointDiffSummary(wtDir)
    expect(summary.forkPoint).toBe(baseSha)
    expect(summary.gitDirty).toContain('src/runtime/sandbox.ts')
    expect(summary.gitDirty).toContain('src/committed-feature.ts')
    expect(summary.codePaths).toContain('src/committed-feature.ts')
    expect(summary.addedLines).toBeGreaterThanOrEqual(36)
    expect(summary.changedCodeLines).toBeGreaterThanOrEqual(36)
    expect(summary.diffText).toContain('strictCheck')
    expect(summary.diffText).toContain('featureLine0')

    // 3) 瞬态垃圾与敏感 .env 绝不污染清单或泄漏内容
    mkdirSync(join(wtDir, '__pycache__'), { recursive: true })
    writeFileSync(join(wtDir, '__pycache__', 'cache.pyc'), 'binary', 'utf8')
    writeFileSync(join(wtDir, '.DS_Store'), 'junk', 'utf8')
    writeFileSync(join(wtDir, '.env'), 'API_SECRET=sk-never-leak-stage5a\n', 'utf8')

    const filteredFiles = await collectForkPointChangedFiles(wtDir)
    expect(filteredFiles).not.toContain('.DS_Store')
    expect(filteredFiles).not.toContain('__pycache__/cache.pyc')

    const safePatches = await collectGitDeliveryPatches(wtDir)
    expect(JSON.stringify(safePatches)).not.toContain('sk-never-leak-stage5a')

    // 4) isolated-verifier 采集与端到端审阅 Prompt 均包含已提交的 worktree diff 且不泄漏 .env
    const reviewDiff = await collectReviewDiffText(wtDir)
    expect(reviewDiff).toContain('strictCheck')
    expect(reviewDiff).toContain('featureLine0')
    expect(reviewDiff).not.toContain('sk-never-leak-stage5a')

    const requests: unknown[] = []
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        requests.push(JSON.parse(raw || '{}'))
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`data: ${JSON.stringify({
          id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock-v',
          choices: [{ index: 0, delta: { role: 'assistant', content: '{"verdict":"approve","summary":"ok","findings":[]}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(srv)
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port

    const stateDir = join(mkTmp('stage5a-state-'), 'state')
    const providers = await ProviderManager.create(stateDir)
    providers.upsertProvider({
      id: 'mock', name: 'Mock', api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', models: [{ id: 'mock-v', name: 'Mock' }],
    })
    const settings = SettingsSchema.parse({ models: { fastWorker: { provider: 'mock', model: 'mock-v' } } })

    const outcome = await runIsolatedDiffReview({
      stateDir, providers, getSettings: () => settings,
      taskPrompt: '核查 worktree 已提交改动', workDir: wtDir,
      codeChangedPaths: ['src/runtime/sandbox.ts', 'src/committed-feature.ts'],
      changedPaths: ['src/runtime/sandbox.ts', 'src/committed-feature.ts'],
      changedCodeLines: summary.changedCodeLines,
    })
    expect(outcome.status).toBe('ok')
    const promptPayload = JSON.stringify(requests[0])
    expect(promptPayload).toContain('strictCheck')
    expect(promptPayload).toContain('featureLine0')
    expect(promptPayload).not.toContain('sk-never-leak-stage5a')
  })

  it('collectForkPointDiffSummary 同键并发与重复调用命中记忆缓存不重跑 git，换 writeEpoch 键后立即刷新', async () => {
    const { wtDir } = await createCommittedWorktreeFixture()
    clearGitDiffCache()

    // 并发 6 次同键调用应合并为同一次快照引用
    const batch = await Promise.all(
      Array.from({ length: 6 }, () => collectForkPointDiffSummary(wtDir, { cacheKey: 'tk-memo:settle:0' })),
    )
    for (const item of batch) expect(item).toBe(batch[0])
    expect(batch[0]!.changedFiles).not.toContain('src/after-cache.ts')

    // 写入磁盘新文件，但保持相同 cacheKey：必须直接命中缓存（无新 git 扫描）
    writeFileSync(join(wtDir, 'src', 'after-cache.ts'), 'export const fresh = 1\n', 'utf8')
    const cachedAgain = await collectForkPointDiffSummary(wtDir, { cacheKey: 'tk-memo:settle:0' })
    expect(cachedAgain).toBe(batch[0])
    expect(cachedAgain.changedFiles).not.toContain('src/after-cache.ts')

    // 推进 writeEpoch 键后必须重新采集并发现新文件
    const refreshed = await collectForkPointDiffSummary(wtDir, { cacheKey: 'tk-memo:settle:1' })
    expect(refreshed).not.toBe(batch[0])
    expect(refreshed.changedFiles).toContain('src/after-cache.ts')

    // 验证多个 deposit 扩展在同阶段共享 1 次快照，且在 mutating tool_result 后刷新
    const pkgRerun = await loadDepositPackage(join(packageRoot(), 'deposits', 'verify-rerun'))
    const pkgCov = await loadDepositPackage(join(packageRoot(), 'deposits', 'verify-change-test-coverage'))
    const mountDeposit = (id: string, pkg: Awaited<ReturnType<typeof loadDepositPackage>>) => {
      const metrics: ModuleInvocationMetric[] = []
      const handlers = new Map<string, (ev: unknown) => Promise<unknown> | unknown>()
      const ext = buildDepositExtension(
        { id, name: id, kind: 'deposit', stage: 'observe', path: '', hooks: ['tool_call', 'agent_before_settle'], hasCases: true },
        pkg, m => metrics.push(m), { taskId: 'tk-shared-epoch', workDir: wtDir },
      )!
      const fn = typeof ext === 'function' ? ext : ext.factory
      fn({ on: (name: string, cb: (ev: unknown) => Promise<unknown> | unknown) => { handlers.set(name, cb) } } as never)
      return { metrics, handlers }
    }
    const ext1 = mountDeposit('verify.rerun', pkgRerun)
    const ext2 = mountDeposit('verify.change-test-coverage', pkgCov)

    await ext1.handlers.get('agent_before_settle')!({})
    mkdirSync(join(wtDir, 'tests'), { recursive: true })
    writeFileSync(join(wtDir, 'tests', 'newly-added.spec.ts'), 'export const t = 1\n', 'utf8')

    // ext2 同阶段（未发生 tool_result）命中 ext1 的缓存快照，故看不到 newly-added.spec.ts → deny（缺测试覆盖）
    await ext2.handlers.get('agent_before_settle')!({})
    expect(ext2.metrics[0]?.outcome).toBe('deny')

    // 触发 mutating tool_result 推进 epoch 后再 settle，应刷新快照看到 tests/newly-added.spec.ts → allow
    ext2.handlers.get('tool_result')!({ toolName: 'write', toolCallId: 'w1', isError: false })
    await ext2.handlers.get('agent_before_settle')!({})
    expect(ext2.metrics[1]?.outcome).toBe('allow')
  })

  it('边界处理：非 git 目录诚实返回 null，无提交空仓与补丁截断预算均安全', async () => {
    const plainDir = mkTmp('stage5a-nongit-')
    const nonGitSummary = await collectForkPointDiffSummary(plainDir)
    expect(nonGitSummary.forkPoint).toBeNull()
    expect(nonGitSummary.gitDirty).toBeNull()
    expect(nonGitSummary.untracked).toBeNull()
    expect(await collectForkPointPatches(plainDir)).toEqual([])

    const unbornDir = mkTmp('stage5a-unborn-')
    gitSync(['init', '-b', 'main'], unbornDir)
    writeFileSync(join(unbornDir, 'staged.ts'), 'export const s = 1\n', 'utf8')
    gitSync(['add', 'staged.ts'], unbornDir)
    writeFileSync(join(unbornDir, 'untracked.ts'), 'export const u = 2\n'.repeat(40), 'utf8')
    expect(await resolveForkPoint(unbornDir)).toBe('HEAD')
    const unbornSummary = await collectForkPointDiffSummary(unbornDir)
    expect(unbornSummary.changedFiles).toContain('staged.ts')
    expect(unbornSummary.changedFiles).toContain('untracked.ts')

    const clipped = await collectForkPointPatches(unbornDir, undefined, 220)
    const totalBytes = clipped.reduce((n, p) => n + Buffer.byteLength(p.patch, 'utf8'), 0)
    expect(clipped.length).toBeGreaterThan(0)
    expect(totalBytes).toBeLessThanOrEqual(220)
  })
})

describe('Stage 5A P0-5a: observe 阶段 verify.diff-review 异步脱钩与 active/enforce 同步阻断', () => {
  async function mountDiffReview(
    stage: 'observe' | 'active' | 'enforce',
    workDir: string,
    taskId: string,
    runDiffReview: Parameters<typeof buildDepositExtension>[3]['runDiffReview'],
  ) {
    const pkg = await loadDepositPackage(join(packageRoot(), 'deposits', 'verify-diff-review'))
    const metrics: ModuleInvocationMetric[] = []
    const handlers = new Map<string, (ev: unknown) => Promise<unknown>>()
    const ext = buildDepositExtension(
      { id: 'verify.diff-review', name: 'verify.diff-review', kind: 'deposit', stage, path: '', hooks: ['agent_before_settle'], hasCases: true },
      pkg, m => metrics.push(m), { taskId, workDir, taskPrompt: '核查高危改动', runDiffReview },
    )!
    const fn = typeof ext === 'function' ? ext : ext.factory
    fn({ on: (name: string, cb: (ev: unknown) => Promise<unknown>) => { handlers.set(name, cb) } } as never)
    return { metrics, settle: () => handlers.get('agent_before_settle')!({}) }
  }

  it('observe 阶段在 250ms 审阅期间立即返回结单，waitForPendingObserveReviews 后诚实落盘 M0 遥测（含异常捕获）', async () => {
    const { wtDir } = await createCommittedWorktreeFixture()

    let reviewStartedAt = 0
    let reviewFinished = false
    const slowReject = async () => {
      reviewStartedAt = Date.now()
      await new Promise(r => setTimeout(r, 250))
      reviewFinished = true
      return {
        status: 'ok' as const,
        verdict: 'request_changes' as const,
        findings: [{
          severity: 'high' as const,
          file: 'src/runtime/sandbox.ts',
          line: 2,
          issue: '未接入主调用链',
          evidence: 'workers.ts 未引用 strictCheck',
        }],
      }
    }

    const obs = await mountDiffReview('observe', wtDir, 'tk-obs-async', slowReject)
    const settleRes = await obs.settle()
    const waitAfterStart = Date.now() - reviewStartedAt

    expect(settleRes).toBeUndefined()
    expect(reviewStartedAt).toBeGreaterThan(0)
    expect(reviewFinished).toBe(false)
    expect(waitAfterStart).toBeLessThan(120)
    expect(obs.metrics).toHaveLength(0)

    await waitForPendingObserveReviews()
    expect(reviewFinished).toBe(true)
    expect(obs.metrics).toHaveLength(1)
    expect(obs.metrics[0]).toMatchObject({
      moduleId: 'verify.diff-review',
      hook: 'agent_before_settle',
      stage: 'observe',
      outcome: 'deny',
      wouldBlock: true,
    })
    expect(obs.metrics[0]!.durationMs).toBeGreaterThanOrEqual(200)

    // observe 异步审阅抛错时不产生未捕获拒绝，并诚实记录 unmeasured
    let errStartedAt = 0
    let errThrown = false
    const failingReviewer = async () => {
      errStartedAt = Date.now()
      await new Promise(r => setTimeout(r, 200))
      errThrown = true
      throw new Error('upstream connection reset')
    }
    const obsErr = await mountDiffReview('observe', wtDir, 'tk-obs-err', failingReviewer)
    expect(await obsErr.settle()).toBeUndefined()
    expect(errStartedAt).toBeGreaterThan(0)
    expect(errThrown).toBe(false)
    expect(Date.now() - errStartedAt).toBeLessThan(120)
    await waitForPendingObserveReviews()
    expect(errThrown).toBe(true)
    expect(obsErr.metrics).toHaveLength(1)
    expect(obsErr.metrics[0]).toMatchObject({
      moduleId: 'verify.diff-review',
      stage: 'observe',
      outcome: 'unmeasured',
    })
    expect(obsErr.metrics[0]?.reason).toContain('upstream connection reset')
  })

  it('active 与 enforce 阶段仍同步 await 并在阻断 finding 时返回 continue:true', async () => {
    const { wtDir } = await createCommittedWorktreeFixture()
    for (const stage of ['active', 'enforce'] as const) {
      let startedAt = 0
      let finished = false
      const slowReject = async () => {
        startedAt = Date.now()
        await new Promise(r => setTimeout(r, 150))
        finished = true
        return {
          status: 'ok' as const,
          verdict: 'request_changes' as const,
          findings: [{
            severity: 'critical' as const,
            file: 'src/runtime/sandbox.ts',
            line: 2,
            issue: '关键守卫缺失',
            evidence: '入口未调用',
          }],
        }
      }
      const run = await mountDiffReview(stage, wtDir, `tk-${stage}-sync`, slowReject)
      const res = await run.settle() as { continue?: boolean } | undefined
      expect(finished).toBe(true)
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(120)
      expect(res?.continue).toBe(true)
      expect(run.metrics).toHaveLength(1)
      expect(run.metrics[0]).toMatchObject({ stage, outcome: 'deny', wouldBlock: true })
    }
  })
})
