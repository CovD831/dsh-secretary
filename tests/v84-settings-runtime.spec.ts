import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SettingsManager } from '@earendil-works/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import {
  CompactionConfigSchema,
  PersonalizationConfigSchema,
  ReviewSettingsSchema,
  SettingsSchema,
  type Settings,
} from '../src/policy.ts'
import {
  runDiffReviewPipeline,
  type PostHocDepositEntry,
  type Stage0DiffResult,
  type Stage2DispatchDecision,
} from '../src/runtime/diff-review-pipeline.ts'
import type { ForkPointDiffSummary } from '../src/runtime/git-diff.ts'
import {
  buildStaticSecretaryAppendPrompt,
  createSecretaryMemoryExtension,
  SECRETARY_TURN_CONTEXT_HEADER,
  SECRETARY_TURN_CONTEXT_TYPE,
} from '../src/runtime/secretary-context.ts'
import { evaluateDiffReview } from '../src/judgement/gates/diff-review.ts'
import { runIsolatedDiffReview } from '../src/runtime/isolated-verifier.ts'
import {
  appendCustomReviewRules,
  applyReviewSettingsToStage2,
  buildPiSessionSettings,
  formatPersonalizationPrompt,
  shouldRunSettleDiffPipeline,
} from '../src/runtime/settings-runtime.ts'
import { StateStore } from '../src/storage/state-store.ts'

function makeStage0(overrides: Omit<Partial<Stage0DiffResult>, 'summary'> & { summary?: Partial<ForkPointDiffSummary> } = {}): Stage0DiffResult {
  const realCodeFiles = overrides.realCodeFiles ?? ['src/a.ts']
  const changedFiles = overrides.summary?.changedFiles ?? [...realCodeFiles]
  return {
    summary: {
      forkPoint: 'abc123',
      gitDirty: [],
      untracked: [],
      changedFiles,
      codePaths: [...realCodeFiles],
      testPaths: [],
      addedLines: 30,
      deletedLines: 30,
      changedCodeLines: overrides.realCodeLines ?? 60,
      diffText: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
      ...(overrides.summary ?? {}),
    },
    realCodeFiles,
    realCodeLines: overrides.realCodeLines ?? 60,
    diffBytes: overrides.diffBytes ?? 120,
    diffTruncated: overrides.diffTruncated ?? false,
  }
}

function mountExtension(ext: ReturnType<typeof createSecretaryMemoryExtension>) {
  const handlers = new Map<string, (ev: unknown) => Promise<unknown>>()
  const fn = typeof ext === 'function' ? ext : ext.factory
  fn({ on: (name: string, cb: (ev: unknown) => Promise<unknown>) => { handlers.set(name, cb) } } as never)
  return handlers
}

function makeBlockingDeposit(): PostHocDepositEntry {
  return {
    id: 'dep-no-env',
    stage: 'enforce',
    manifest: {
      id: 'dep-no-env',
      version: 1,
      kind: 'gate',
      point: 'verify.changed-paths',
      params: {},
      trust: 'owner',
      prose: 'forbid .env edits',
      cases: './cases.jsonl',
      rule: { kind: 'path_rules', forbiddenGlobs: ['**/.env*'] },
    },
  }
}

describe('v84 settings schema & runtime wiring', () => {
  it('SettingsSchema parses defaults, stays backward compatible with {}, and rejects out-of-bounds values', () => {
    const empty = SettingsSchema.parse({})
    expect(empty.personalization).toBeUndefined()
    expect(empty.review).toBeUndefined()
    expect(empty.compaction).toBeUndefined()

    expect(PersonalizationConfigSchema.parse({}).applyToWorkers).toBe(true)
    expect(ReviewSettingsSchema.parse({})).toEqual({ deliveryMode: 'auto', advisorMode: 'off' })
    expect(CompactionConfigSchema.parse({})).toEqual({ enabled: true, cacheWarming: 'off' })

    const parsed = SettingsSchema.parse({
      personalization: {
        nickname: '  老板  ',
        occupation: '  CTO ',
        about: '偏好简洁中文',
        globalInstructions: '先查证再改代码',
      },
      review: { deliveryMode: 'always', advisorMode: 'pre-delivery', customRules: '禁止空 catch' },
      compaction: { enabled: false, reserveTokens: 4096, keepRecentTokens: 8192, cacheWarming: 'streaming' },
    })
    expect(parsed.personalization?.nickname).toBe('老板')
    expect(parsed.personalization?.occupation).toBe('CTO')
    expect(parsed.personalization?.applyToWorkers).toBe(true)

    expect(() => SettingsSchema.parse({ personalization: { globalInstructions: 'x'.repeat(16385) } })).toThrow()
    expect(() => SettingsSchema.parse({ compaction: { reserveTokens: 1023 } })).toThrow()
    expect(() => SettingsSchema.parse({ compaction: { keepRecentTokens: 200001 } })).toThrow()
    expect(() => SettingsSchema.parse({ review: { customRules: 'r'.repeat(8193) } })).toThrow()
    expect(SettingsSchema.parse({ personalization: { globalInstructions: '中'.repeat(5461) } }).personalization?.globalInstructions?.length).toBe(5461)
    expect(() => SettingsSchema.parse({ personalization: { globalInstructions: '中'.repeat(5462) } })).toThrow()
    expect(SettingsSchema.parse({ review: { customRules: '中'.repeat(2730) } }).review?.customRules?.length).toBe(2730)
    expect(() => SettingsSchema.parse({ review: { customRules: '中'.repeat(2731) } })).toThrow()
  })

  it('buildPiSessionSettings produces valid config accepted by Pi SettingsManager.inMemory', () => {
    const settings = SettingsSchema.parse({
      compaction: { enabled: false, reserveTokens: 12000, keepRecentTokens: 24000, cacheWarming: 'idle' },
    })
    const sec = buildPiSessionSettings(settings, 'secretary')
    const wrk = buildPiSessionSettings(settings, 'worker')
    const thr = buildPiSessionSettings(settings, 'thread')
    expect(sec.retry).toEqual({ enabled: true, maxRetries: 3 })
    expect(wrk.retry).toEqual({ enabled: false })
    expect(thr.retry).toEqual({ enabled: true, maxRetries: 2 })

    const mgr = SettingsManager.inMemory(sec)
    const effective = mgr.getSettings()
    expect(effective.compaction?.enabled).toBe(false)
    expect(effective.compaction?.reserveTokens).toBe(12000)
    expect(effective.compaction?.keepRecentTokens).toBe(24000)
    expect(effective.cacheWarming).toBe('idle')

    const defMgr = SettingsManager.inMemory(buildPiSessionSettings(undefined, 'worker'))
    expect(defMgr.getSettings().compaction?.enabled).toBe(true)
    expect(defMgr.getSettings().cacheWarming).toBe('off')

    mgr.applyOverrides(buildPiSessionSettings(SettingsSchema.parse({
      compaction: { enabled: true, reserveTokens: 6000, keepRecentTokens: 9000, cacheWarming: 'streaming' },
    }), 'secretary'))
    expect(mgr.getSettings().compaction?.enabled).toBe(true)
    expect(mgr.getSettings().compaction?.reserveTokens).toBe(6000)
    expect(mgr.getSettings().compaction?.keepRecentTokens).toBe(9000)
    expect(mgr.getSettings().cacheWarming).toBe('streaming')
  })

  it('formatPersonalizationPrompt honors applyToWorkers default true vs false', () => {
    const enabled = SettingsSchema.parse({
      personalization: { nickname: 'Alice', occupation: 'Architect', about: 'TS first', globalInstructions: 'Always verify' },
    })
    const secPrompt = formatPersonalizationPrompt(enabled, 'secretary')
    expect(secPrompt).toContain('[用户背景与偏好]')
    expect(secPrompt).toContain('Alice')
    expect(secPrompt).toContain('[全局 Agent 规则]')
    expect(secPrompt).toContain('Always verify')
    expect(formatPersonalizationPrompt(enabled, 'worker')).toBe(secPrompt)

    const disabled = SettingsSchema.parse({
      personalization: { nickname: 'Alice', globalInstructions: 'Always verify', applyToWorkers: false },
    })
    expect(formatPersonalizationPrompt(disabled, 'secretary')).toContain('Always verify')
    expect(formatPersonalizationPrompt(disabled, 'worker')).toBe('')
    expect(formatPersonalizationPrompt(SettingsSchema.parse({ personalization: { nickname: '   ' } }), 'secretary')).toBe('')
  })

  it('createSecretaryMemoryExtension keeps KV cache intact and emits delta only when personalization changes', async () => {
    const store = new StateStore(':memory:')
    try {
      const workspaces: Settings['workspaces'] = [
        { id: 'alpha', repository: '/tmp/alpha', baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' },
      ]
      let currentPers = '[全局 Agent 规则]\n规则 v1'
      expect(buildStaticSecretaryAppendPrompt(workspaces, '[Memory]\n- A', currentPers)).toHaveLength(3)

      const ext = createSecretaryMemoryExtension({
        epochInjector: {
          residentSection: () => '[Memory]\n- A',
          prepareTurnDelta: async () => ({ text: '', includedIds: [], droppedIds: [], timedOut: false, latencyMs: 1 }),
          onCompactionEnded: async () => ({ residentText: '[Memory]\n- A', anchorText: '[Anchor]', epoch: 1 }),
        },
        store,
        tasks: { get: () => undefined, list: () => [] },
        rulings: { list: () => [] },
        waitForPendingDistill: async () => undefined,
        getWorkspaces: () => workspaces,
        getSessionId: () => 'sec-1',
        getPersonalization: () => currentPers,
        initialPersonalization: currentPers,
      })
      const handlers = mountExtension(ext)
      const before = handlers.get('before_agent_start')!
      const compact = handlers.get('session_compact')!

      expect(await before({ type: 'before_agent_start', messageType: 'user', prompt: 'hi' })).toBeUndefined()

      currentPers = '[全局 Agent 规则]\n规则 v2'
      const updated = await before({ type: 'before_agent_start', messageType: 'user', prompt: 'next' }) as {
        systemPrompt?: string
        message?: { customType: string; content: string; display: boolean }
      }
      expect(updated.systemPrompt).toBeUndefined()
      expect(updated.message?.customType).toBe(SECRETARY_TURN_CONTEXT_TYPE)
      expect(updated.message?.display).toBe(false)
      expect(updated.message?.content.startsWith(SECRETARY_TURN_CONTEXT_HEADER)).toBe(true)
      expect(updated.message?.content).toContain('[用户偏好与规则更新]')
      expect(updated.message?.content).toContain('规则 v2')

      expect(await before({ type: 'before_agent_start', messageType: 'user', prompt: 'same again' })).toBeUndefined()

      currentPers = ''
      const cleared = await before({ type: 'before_agent_start', messageType: 'user', prompt: 'clear' }) as {
        message?: { content: string }
      }
      expect(cleared.message?.content).toContain('已清空自定义偏好与规则')

      currentPers = '[全局 Agent 规则]\n规则 v3'
      await compact({ type: 'session_compact' })
      const postCompact = await before({ type: 'before_agent_start', messageType: 'user', prompt: 'after compact' }) as {
        message?: { content: string }
      }
      expect(postCompact.message?.content).toContain('[Anchor]')
      expect(postCompact.message?.content).toContain('规则 v3')
      expect(await before({ type: 'before_agent_start', messageType: 'user', prompt: 'settled' })).toBeUndefined()

      await compact({ type: 'session_compact' })
      const postCompactNoEdit = await before({ type: 'before_agent_start', messageType: 'user', prompt: 'after second compact' }) as {
        message?: { content: string }
      }
      expect(postCompactNoEdit.message?.content).toContain('[Anchor]')
      expect(postCompactNoEdit.message?.content).toContain('规则 v3')
      expect(await before({ type: 'before_agent_start', messageType: 'user', prompt: 'settled again' })).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('appendCustomReviewRules & applyReviewSettingsToStage2 honor off/always/pre-delivery and deposit honesty', async () => {
    const baseSkip: Stage2DispatchDecision = { shouldRun: false, execution: 'skip', blocking: false, reason: 'fast-tier' }
    const baseEnforce: Stage2DispatchDecision = { shouldRun: true, execution: 'sync_enforce', blocking: true, reason: 'blocking-enforce' }

    expect(appendCustomReviewRules('BASE', SettingsSchema.parse({}))).toBe('BASE')
    const withRules = appendCustomReviewRules('BASE', SettingsSchema.parse({ review: { customRules: '严禁忽略错误' } }))
    expect(withRules).toContain('[用户自定义代码审查准则]\n严禁忽略错误')

    expect(applyReviewSettingsToStage2(baseEnforce, SettingsSchema.parse({ review: { deliveryMode: 'off' } }), 'high_risk', true))
      .toEqual({ shouldRun: false, execution: 'skip', blocking: false, reason: 'review-disabled-by-settings' })
    expect(applyReviewSettingsToStage2(baseSkip, SettingsSchema.parse({ review: { deliveryMode: 'always' } }), 'fast', true, 'observe'))
      .toMatchObject({ shouldRun: true, execution: 'async_observe', blocking: false })
    expect(applyReviewSettingsToStage2(baseSkip, SettingsSchema.parse({ review: { deliveryMode: 'always' } }), 'fast', true, 'active'))
      .toMatchObject({ shouldRun: true, execution: 'sync_enforce', blocking: true })
    expect(applyReviewSettingsToStage2(baseSkip, SettingsSchema.parse({ review: { advisorMode: 'pre-delivery' } }), 'elevated', true, 'observe'))
      .toEqual({ shouldRun: true, execution: 'sync_enforce', blocking: true, reason: 'advisor-pre-delivery' })
    expect(applyReviewSettingsToStage2(baseSkip, SettingsSchema.parse({ review: { advisorMode: 'pre-delivery' } }), 'fast', true, 'observe'))
      .toBe(baseSkip)
    const baseInactive: Stage2DispatchDecision = { shouldRun: false, execution: 'skip', blocking: false, reason: 'stage-inactive' }
    expect(applyReviewSettingsToStage2(baseInactive, SettingsSchema.parse({ review: { advisorMode: 'pre-delivery', deliveryMode: 'always' } }), 'high_risk', true, 'disabled'))
      .toBe(baseInactive)
    expect(applyReviewSettingsToStage2(baseSkip, SettingsSchema.parse({ review: { advisorMode: 'pre-delivery', deliveryMode: 'always' } }), 'high_risk', true, 'shadow'))
      .toBe(baseSkip)
    expect(applyReviewSettingsToStage2(baseInactive, SettingsSchema.parse({ review: { advisorMode: 'pre-delivery', deliveryMode: 'always' } }), 'elevated', true))
      .toBe(baseInactive)

    const ws = mkdtempSync(join(tmpdir(), 'v84-review-'))
    try {
      const extSpy = vi.fn(async (inp: { systemPrompt: string }) => {
        expect(inp.systemPrompt).toContain('严禁忽略错误')
        return { exitCode: 0, output: JSON.stringify({ verdict: 'approve', summary: 'ok', findings: [] }) }
      })

      const offElevated = await runDiffReviewPipeline({
        taskPrompt: 'edit', workDir: ws, stateDir: ws, stage: 'active',
        getSettings: () => SettingsSchema.parse({ harnesses: { defaults: { diffReview: 'claude' } }, review: { deliveryMode: 'off' } }),
        stage0: makeStage0({ realCodeLines: 80 }),
        runExternalReview: extSpy,
      })
      expect(offElevated.blocking).toBe(false)
      expect(offElevated.verdict).toMatchObject({ kind: 'unmeasured', cause: 'no-evidence' })
      expect(extSpy).not.toHaveBeenCalled()

      const offWithDeposit = await runDiffReviewPipeline({
        taskPrompt: 'touch env', workDir: ws, stateDir: ws, stage: 'active',
        deposits: [makeBlockingDeposit()],
        getSettings: () => SettingsSchema.parse({ review: { deliveryMode: 'off' } }),
        stage0: makeStage0({ realCodeFiles: ['src/app.ts'], summary: { forkPoint: 'a', changedFiles: ['config/.env'], diffText: '' } }),
        runExternalReview: extSpy,
      })
      expect(offWithDeposit.blocking).toBe(true)
      expect(offWithDeposit.verdict.kind).toBe('deny')

      const offWithUnmeasuredDeposit = await runDiffReviewPipeline({
        taskPrompt: 'tiny fix', workDir: ws, stateDir: ws, stage: 'active',
        deposits: [makeBlockingDeposit()],
        getSettings: () => SettingsSchema.parse({ review: { deliveryMode: 'off' } }),
        stage0: makeStage0({ realCodeFiles: ['src/app.ts'], realCodeLines: 5, summary: { forkPoint: null, changedFiles: [], diffText: '' } }),
        runExternalReview: extSpy,
      })
      expect(offWithUnmeasuredDeposit.blocking).toBe(false)
      expect(offWithUnmeasuredDeposit.verdict.kind).toBe('unmeasured')

      const alwaysFast = await runDiffReviewPipeline({
        taskPrompt: 'tiny fix', workDir: ws, stateDir: ws, stage: 'observe',
        getSettings: () => SettingsSchema.parse({ harnesses: { defaults: { diffReview: 'claude' } }, review: { deliveryMode: 'always', customRules: '严禁忽略错误' } }),
        stage0: makeStage0({ realCodeLines: 10 }),
        runExternalReview: extSpy,
      })
      expect(alwaysFast.dispatch).toMatchObject({ shouldRun: true, execution: 'async_observe' })
      await alwaysFast.backgroundReview
      expect(extSpy).toHaveBeenCalledTimes(1)

      const advisorObs = await runDiffReviewPipeline({
        taskPrompt: 'feature', workDir: ws, stateDir: ws, stage: 'observe',
        getSettings: () => SettingsSchema.parse({ harnesses: { defaults: { diffReview: 'claude' } }, review: { advisorMode: 'pre-delivery', customRules: '严禁忽略错误' } }),
        stage0: makeStage0({ realCodeLines: 80 }),
        runExternalReview: extSpy,
      })
      expect(advisorObs.dispatch).toEqual({ shouldRun: true, execution: 'sync_enforce', blocking: true, reason: 'advisor-pre-delivery' })
      expect(advisorObs.verdict.kind).toBe('allow')
      expect(extSpy).toHaveBeenCalledTimes(2)
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('hasDepositReview settle override and isolated enforce deliveryMode=off preserve honest unmeasured', async () => {
    const base = { hasDepositReview: true, diffReviewStage: 'observe' as const, hasTrackedReview: false, depositReviewInFlight: 0 }
    expect(shouldRunSettleDiffPipeline({ ...base, hasDepositReview: false, settings: SettingsSchema.parse({}) })).toBe(true)
    expect(shouldRunSettleDiffPipeline({ ...base, settings: SettingsSchema.parse({}) })).toBe(false)
    expect(shouldRunSettleDiffPipeline({ ...base, settings: SettingsSchema.parse({ review: { deliveryMode: 'always' } }) })).toBe(true)
    expect(shouldRunSettleDiffPipeline({ ...base, settings: SettingsSchema.parse({ review: { advisorMode: 'pre-delivery' } }) })).toBe(true)
    expect(shouldRunSettleDiffPipeline({ ...base, diffReviewStage: 'disabled', settings: SettingsSchema.parse({ review: { deliveryMode: 'always', advisorMode: 'pre-delivery' } }) })).toBe(false)
    expect(shouldRunSettleDiffPipeline({ ...base, diffReviewStage: 'shadow', settings: SettingsSchema.parse({ review: { deliveryMode: 'always', advisorMode: 'pre-delivery' } }) })).toBe(false)
    expect(shouldRunSettleDiffPipeline({ ...base, hasTrackedReview: true, settings: SettingsSchema.parse({ review: { deliveryMode: 'always' } }) })).toBe(false)
    expect(shouldRunSettleDiffPipeline({ ...base, depositReviewInFlight: 1, settings: SettingsSchema.parse({ review: { advisorMode: 'pre-delivery' } }) })).toBe(false)

    const stubProviders = { resolveRoleModel: () => undefined } as unknown as Parameters<typeof runIsolatedDiffReview>[0]['providers']
    const offReview = await runIsolatedDiffReview({
      taskPrompt: 'fix', workDir: tmpdir(), stateDir: tmpdir(), providers: stubProviders,
      codeChangedPaths: ['src/a.ts'], changedPaths: ['src/a.ts'], changedCodeLines: 20,
      getSettings: () => SettingsSchema.parse({ review: { deliveryMode: 'off' } }),
    })
    expect(offReview).toEqual({ status: 'unavailable', detail: '用户设置已关闭独立 LLM Diff 复核' })
    expect(evaluateDiffReview({ workflowRiskTier: 'elevated', codeChangedPaths: ['src/a.ts'], changedPaths: ['src/a.ts'], review: offReview }))
      .toMatchObject({ kind: 'unmeasured', cause: 'no-evidence' })

    const acceptReview = await runIsolatedDiffReview({
      taskPrompt: 'fix', workDir: tmpdir(), stateDir: tmpdir(), providers: stubProviders,
      codeChangedPaths: ['src/a.ts'], changedPaths: ['src/a.ts'], changedCodeLines: 20,
      acceptanceItems: [{ id: 'ac1', title: 'check', kind: 'llm', criteria: 'works' }] as never,
      getSettings: () => SettingsSchema.parse({ review: { deliveryMode: 'off' } }),
    })
    expect(acceptReview).toEqual({ status: 'unavailable', detail: '未配置独立复核模型接口' })
  })
})
