import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import {
  classifyDiffRiskTier,
  collectCallerContextSlice,
  collectStage0Diff,
  countRealCodeLines,
  formatReviewReworkPrompt,
  getStage3ReviewBudget,
  resolveDiffReviewStageStrategy,
  runDiffReviewPipeline,
  runPostHocDeterministicDeposits,
  type PostHocDepositEntry,
  type Stage0DiffResult,
} from '../src/runtime/diff-review-pipeline.ts'
import { clearGitDiffCache } from '../src/runtime/git-diff.ts'
import type { ProviderManager } from '../src/runtime/providers.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function makeSettings(diffReview?: Settings['harnesses']): Settings {
  return SettingsSchema.parse(diffReview ? { harnesses: diffReview } : {})
}

function makeStage0(overrides: Partial<Stage0DiffResult> = {}): Stage0DiffResult {
  const realCodeFiles = overrides.realCodeFiles ?? ['src/a.ts', 'src/b.ts']
  return {
    summary: {
      forkPoint: 'abc123',
      gitDirty: [...realCodeFiles],
      untracked: [],
      changedFiles: [...realCodeFiles],
      codePaths: [...realCodeFiles],
      testPaths: [],
      addedLines: 20,
      deletedLines: 5,
      changedCodeLines: 25,
      diffText: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n+export const x = 1\n',
    },
    realCodeFiles,
    realCodeLines: overrides.realCodeLines ?? 25,
    diffBytes: overrides.diffBytes ?? 120,
    diffTruncated: overrides.diffTruncated ?? false,
    ...overrides,
  }
}

afterEach(() => {
  clearGitDiffCache()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Stage 0: countRealCodeLines & collectStage0Diff', () => {
  it('排除 diff 头、测试文件、文档与锁文件，只统计真实代码增删行', () => {
    const patch = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,3 @@',
      ' const a = 1',
      '-const b = 2',
      '+const b = 3',
      '+const c = 4',
      'diff --git a/tests/app.spec.ts b/tests/app.spec.ts',
      '--- a/tests/app.spec.ts',
      '+++ b/tests/app.spec.ts',
      '@@ -1,1 +1,3 @@',
      '+expect(1).toBe(1)',
      '+expect(2).toBe(2)',
      'diff --git a/src/__tests__/helper.test.ts b/src/__tests__/helper.test.ts',
      '--- a/src/__tests__/helper.test.ts',
      '+++ b/src/__tests__/helper.test.ts',
      '@@ -1,1 +1,2 @@',
      '+it("x", () => {})',
      'diff --git a/docs/guide.md b/docs/guide.md',
      '--- a/docs/guide.md',
      '+++ b/docs/guide.md',
      '@@ -1,1 +1,2 @@',
      '+new doc line',
      'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml',
      '--- a/pnpm-lock.yaml',
      '+++ b/pnpm-lock.yaml',
      '@@ -1,1 +1,2 @@',
      '+lockfile-entry: 1.0.0',
      'diff --git a/package-lock.json b/package-lock.json',
      '--- a/package-lock.json',
      '+++ b/package-lock.json',
      '@@ -1,1 +1,2 @@',
      '+"version": "1.0.0"',
      'diff --git a/yarn.lock b/yarn.lock',
      '--- a/yarn.lock',
      '+++ b/yarn.lock',
      '@@ -1,1 +1,2 @@',
      '+pkg@^1.0.0:',
    ].join('\n')
    expect(countRealCodeLines(patch)).toBe(3)
    expect(countRealCodeLines(patch, ['tests/app.spec.ts', 'docs/guide.md', 'pnpm-lock.yaml'])).toBe(0)
  })

  it('复用 fork-point diff 与单飞缓存采集真实仓库改动', async () => {
    const repo = makeTempDir('stage0-repo-')
    git(repo, 'init')
    git(repo, 'config', 'user.email', 'test@example.com')
    git(repo, 'config', 'user.name', 'Tester')
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src/index.ts'), 'export const v = 1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'init')
    const baseBranch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')
    git(repo, 'checkout', '-b', 'feat/diff')
    writeFileSync(join(repo, 'src/index.ts'), 'export const v = 2\nexport const w = 3\n')
    writeFileSync(join(repo, 'README.md'), '# hello\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'feat')

    const s1 = await collectStage0Diff(repo, { baseBranch, cacheKey: 'k1' })
    const s2 = await collectStage0Diff(repo, { baseBranch, cacheKey: 'k1' })
    expect(s1.realCodeFiles).toEqual(['src/index.ts'])
    expect(s1.realCodeLines).toBe(3)
    expect(s1.diffTruncated).toBe(false)
    expect(s2.summary).toBe(s1.summary)
  })
})

describe('Stage 1: 风险分级、事后确定性 Deposit 与 1-Hop 上下文', () => {
  it('classifyDiffRiskTier 按 0 代码/单文件<50行/高危路径/16KB截断精准分档', () => {
    expect(classifyDiffRiskTier({ codeChangedPaths: ['tests/a.spec.ts', 'README.md', 'pnpm-lock.yaml'], changedCodeLines: 120 })).toBe('fast')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/utils/fmt.ts'], changedCodeLines: 49 })).toBe('fast')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/utils/fmt.ts'], changedCodeLines: 50 })).toBe('elevated')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/a.ts', 'src/b.ts'], changedCodeLines: 5 })).toBe('elevated')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/auth/jwt.ts'], changedCodeLines: 2 })).toBe('high_risk')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/runtime/sandbox.ts'], changedCodeLines: 1 })).toBe('high_risk')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/guards/rate.ts'], changedCodeLines: 1 })).toBe('high_risk')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['db/migrations/001.sql'], changedCodeLines: 1 })).toBe('high_risk')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/billing/payment.ts'], changedCodeLines: 1 })).toBe('high_risk')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/utils/fmt.ts'], changedCodeLines: 10, diffTruncated: true })).toBe('high_risk')
    expect(classifyDiffRiskTier({ codeChangedPaths: ['src/utils/fmt.ts'], changedCodeLines: 10, diffBytes: 16_001 })).toBe('high_risk')
  })

  it('runPostHocDeterministicDeposits 严格返回 allow / deny / unmeasured，绝不洗白超时或缺失输入', async () => {
    const pathDep: PostHocDepositEntry = {
      id: 'dep.path',
      stage: 'active',
      manifest: {
        id: 'dep.path', version: 1, kind: 'gate', point: 'verify.changed-paths',
        params: {}, trust: 'owner', prose: 'path rules', cases: './cases.jsonl',
        rule: { kind: 'path_rules', forbiddenGlobs: ['**/.env*'], allowedPrefixes: ['src/'] },
      },
    }
    const cmdDep: PostHocDepositEntry = {
      id: 'dep.cmd',
      stage: 'active',
      manifest: {
        id: 'dep.cmd', version: 1, kind: 'gate', point: 'verify.command-contract',
        params: {}, trust: 'owner', prose: 'cmd rules', cases: './cases.jsonl',
        rule: { kind: 'command_check', requiredCommands: ['pnpm test'], forbidPatterns: ['rm -rf'] },
      },
    }

    const ok = await runPostHocDeterministicDeposits({
      deposits: [pathDep, cmdDep],
      changedFiles: ['src/ok.ts'],
      commands: [{ command: 'pnpm test', exitCode: 0 }],
    })
    expect(ok.verdict.kind).toBe('allow')
    expect(ok.blocking).toBe(false)

    const denied = await runPostHocDeterministicDeposits({
      deposits: [pathDep, cmdDep],
      changedFiles: ['src/ok.ts', '.env.local'],
      commands: [{ command: 'pnpm test', exitCode: 1 }],
    })
    expect(denied.verdict.kind).toBe('deny')
    expect(denied.blocking).toBe(true)

    const missingInput = await runPostHocDeterministicDeposits({
      deposits: [pathDep],
      changedFiles: null,
    })
    expect(missingInput.verdict.kind).toBe('unmeasured')

    const timedOutCmd = await runPostHocDeterministicDeposits({
      deposits: [cmdDep],
      commands: [{ command: 'pnpm test', exitCode: null, timedOut: true }],
    })
    expect(timedOutCmd.verdict.kind).toBe('unmeasured')
  })

  it('collectCallerContextSlice 附带 ≤4KB 1-hop 调用方上下文，无匹配或异常时优雅降级', async () => {
    const ws = makeTempDir('slice-ws-')
    mkdirSync(join(ws, 'src'), { recursive: true })
    writeFileSync(join(ws, 'src/target.ts'), 'export function computeScore(n: number): number { return n + 1 }\n')
    writeFileSync(join(ws, 'src/caller.ts'), 'import { computeScore } from "./target.ts"\nexport const res = computeScore(41)\n')

    const ctx = await collectCallerContextSlice(ws, ['src/target.ts'])
    expect(ctx).toContain('src/caller.ts')
    expect(Buffer.byteLength(ctx, 'utf8')).toBeLessThanOrEqual(4_096)

    expect(await collectCallerContextSlice(join(ws, 'missing'), ['src/none.ts'])).toBe('')
  })
})

describe('Stage 2 & Stage 3: 模式分流、预算控制、跨 Harness 复核与返工提示', () => {
  it('Stage 2 分流：observe 异步不阻塞且不触发 diff_review 阶段通知；active/enforce 同步拦截并通知', async () => {
    expect(resolveDiffReviewStageStrategy('disabled', 'high_risk').execution).toBe('skip')
    expect(resolveDiffReviewStageStrategy('active', 'fast').execution).toBe('skip')
    expect(resolveDiffReviewStageStrategy('observe', 'elevated').execution).toBe('async_observe')
    expect(resolveDiffReviewStageStrategy('active', 'elevated').execution).toBe('sync_enforce')

    const ws = makeTempDir('pipe-ws-')
    const phases: string[] = []
    const observeDone = vi.fn()
    const obsRes = await runDiffReviewPipeline({
      taskPrompt: 'fix bug',
      workDir: ws,
      stateDir: ws,
      stage: 'observe',
      getSettings: () => makeSettings({ defaults: { diffReview: 'claude' } }),
      stage0: makeStage0(),
      onPhase: p => phases.push(p),
      onObserveComplete: observeDone,
      runExternalReview: async () => ({
        exitCode: 0,
        output: JSON.stringify({
          verdict: 'request_changes',
          findings: [{ severity: 'critical', file: 'src/a.ts', line: 10, issue: 'unwired guard', evidence: 'src/a.ts:10 unused' }],
        }),
      }),
    })
    expect(obsRes.blocking).toBe(false)
    expect(obsRes.verdict).toMatchObject({ kind: 'unmeasured', cause: 'observe-async' })
    expect(phases).toEqual([])
    await obsRes.backgroundReview
    expect(observeDone).toHaveBeenCalledTimes(1)
    expect(observeDone.mock.calls[0]?.[0]?.verdict.kind).toBe('deny')

    const activePhases: string[] = []
    const actRes = await runDiffReviewPipeline({
      taskPrompt: 'fix bug',
      workDir: ws,
      stateDir: ws,
      stage: 'active',
      getSettings: () => makeSettings({ defaults: { diffReview: 'codex' } }),
      stage0: makeStage0(),
      onPhase: p => activePhases.push(p),
      runExternalReview: async () => ({
        exitCode: 0,
        output: JSON.stringify({
          verdict: 'request_changes',
          findings: [{ severity: 'high', file: 'src/a.ts', line: 12, issue: 'missing check', evidence: 'src/a.ts:12 skips checkAuth()' }],
        }),
      }),
    })
    expect(activePhases).toEqual(['diff_review'])
    expect(actRes.blocking).toBe(true)
    expect(actRes.verdict.kind).toBe('deny')
    const rework = formatReviewReworkPrompt(actRes)
    expect(rework).toContain('evidence: src/a.ts:12 skips checkAuth()')
  })

  it('Stage 3 预算与 harnesses.defaults.diffReview 路由：pi 走轻量参数，claude/codex 走隔离执行器，异常诚实返回 unmeasured', async () => {
    expect(getStage3ReviewBudget('elevated')).toEqual({ maxTurns: 1, maxTokens: 20_000, timeoutMs: 30_000, zeroTools: true })
    expect(getStage3ReviewBudget('high_risk')).toEqual({ maxTurns: 3, maxTokens: 40_000, timeoutMs: 60_000, zeroTools: false })

    const ws = makeTempDir('s3-ws-')
    const piSpy = vi.fn(async () => ({ status: 'ok' as const, verdict: 'approve' as const, findings: [] }))
    const piRes = await runDiffReviewPipeline({
      taskPrompt: 'update helper',
      workDir: ws,
      stateDir: ws,
      stage: 'enforce',
      getSettings: () => makeSettings({ defaults: { diffReview: 'pi' } }),
      providers: {} as ProviderManager,
      stage0: makeStage0({ realCodeFiles: ['src/a.ts', 'src/b.ts'], realCodeLines: 20 }),
      runPiReview: piSpy,
    })
    expect(piRes.verdict.kind).toBe('allow')
    expect(piSpy).toHaveBeenCalledWith(expect.objectContaining({ maxTurns: 1, maxTokens: 20_000, timeoutMs: 30_000, zeroTools: true }))

    const claudeTimeout = await runDiffReviewPipeline({
      taskPrompt: 'auth change',
      workDir: ws,
      stateDir: ws,
      stage: 'active',
      getSettings: () => makeSettings({ defaults: { diffReview: 'claude' } }),
      stage0: makeStage0({ realCodeFiles: ['src/auth/login.ts'], realCodeLines: 5 }),
      runExternalReview: async inp => {
        expect(inp.harness).toBe('claude')
        expect(inp.budget).toEqual({ maxTurns: 3, maxTokens: 40_000, timeoutMs: 60_000, zeroTools: false })
        return { exitCode: 1, output: '', timedOut: true }
      },
    })
    expect(claudeTimeout.tier).toBe('high_risk')
    expect(claudeTimeout.verdict.kind).toBe('unmeasured')

    const codexGarbled = await runDiffReviewPipeline({
      taskPrompt: 'codex garbled',
      workDir: ws,
      stateDir: ws,
      stage: 'active',
      getSettings: () => makeSettings({ defaults: { diffReview: 'codex' } }),
      stage0: makeStage0(),
      runExternalReview: async () => ({ exitCode: 0, output: 'not-json-at-all' }),
    })
    expect(codexGarbled.verdict.kind).toBe('unmeasured')

    const noProviderPi = await runDiffReviewPipeline({
      taskPrompt: 'missing provider',
      workDir: ws,
      stateDir: ws,
      stage: 'active',
      getSettings: () => makeSettings({ defaults: { diffReview: 'pi' } }),
      stage0: makeStage0(),
    })
    expect(noProviderPi.verdict.kind).toBe('unmeasured')
  })

  it('三态诚实与接地过滤：forkPoint=null 与 deposit unmeasured 绝不洗白为 allow，返工提示过滤幻觉路径', async () => {
    const nonGitDir = makeTempDir('non-git-')
    const cmdDep: PostHocDepositEntry = {
      id: 'dep.cmd',
      stage: 'active',
      manifest: {
        id: 'dep.cmd', version: 1, kind: 'gate', point: 'verify.command-contract',
        params: {}, trust: 'owner', prose: 'cmd rules', cases: './cases.jsonl',
        rule: { kind: 'command_check', requiredCommands: ['pnpm test'] },
      },
    }
    const missingDiffRes = await runDiffReviewPipeline({
      taskPrompt: 'non git',
      workDir: nonGitDir,
      stateDir: nonGitDir,
      stage: 'active',
      getSettings: () => makeSettings(),
      deposits: [cmdDep],
      verifyCommands: [{ command: 'pnpm test', exitCode: 0 }],
    })
    expect(missingDiffRes.verdict.kind).toBe('unmeasured')

    const fastUnmeasured = await runDiffReviewPipeline({
      taskPrompt: 'fast with missing cmd',
      workDir: nonGitDir,
      stateDir: nonGitDir,
      stage: 'active',
      getSettings: () => makeSettings(),
      stage0: makeStage0({ realCodeFiles: ['src/one.ts'], realCodeLines: 5 }),
      deposits: [cmdDep],
      verifyCommands: null,
    })
    expect(fastUnmeasured.tier).toBe('fast')
    expect(fastUnmeasured.verdict.kind).toBe('unmeasured')

    const elevatedUnmeasured = await runDiffReviewPipeline({
      taskPrompt: 'elevated approve with missing cmd',
      workDir: nonGitDir,
      stateDir: nonGitDir,
      stage: 'active',
      getSettings: () => makeSettings({ defaults: { diffReview: 'claude' } }),
      stage0: makeStage0(),
      deposits: [cmdDep],
      verifyCommands: null,
      runExternalReview: async () => ({ exitCode: 0, output: JSON.stringify({ verdict: 'approve', findings: [] }) }),
    })
    expect(elevatedUnmeasured.verdict.kind).toBe('unmeasured')

    const s0 = makeStage0()
    const filteredRework = formatReviewReworkPrompt({
      stage0: s0,
      verdict: { kind: 'deny', blockers: ['[high] src/a.ts:5: real issue (real evidence)'] },
      review: {
        status: 'ok',
        verdict: 'request_changes',
        findings: [
          { severity: 'critical', file: 'ghost/hallucinated.ts', line: 1, issue: 'fake', evidence: 'fake ev' },
          { severity: 'high', file: 'src/a.ts', line: 5, issue: 'real issue', evidence: 'real evidence' },
        ],
      },
    })
    expect(filteredRework).toContain('evidence: real evidence')
    expect(filteredRework).not.toContain('ghost/hallucinated.ts')
  })
})
