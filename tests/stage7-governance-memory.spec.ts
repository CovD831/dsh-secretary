import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  collectApprovalCalibrationRecords,
  computeGovernanceSopDrafts,
  computeMemoryHealthReport,
  fitAndPersistCalibration,
  getCalibrationStatus,
  recordModuleOverrideReject,
} from '../src/eval/governance-roi.ts'
import { computeModuleLedger } from '../src/eval/ledger.ts'
import { RuleDecisionOracle } from '../src/eval/oracle.ts'
import { KV } from '../src/kv.ts'
import { listMemoryCommits, MEMORY_REVERTABLE_PREFIXES, revertMemoryCommit } from '../src/memory/git-revert.ts'
import { MemoryDreamer } from '../src/memory/dreamer.ts'
import { createSecretaryMemoryPolicy } from '../src/memory/policy.ts'
import { isolatedGitEnv } from '../src/memory/proposal-check.ts'
import { readMemoryPage } from '../src/memory/codec.ts'
import { MemoryWriter } from '../src/memory/writer.ts'
import { readM0Events } from '../src/rsi/online-collector.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import {
  GitRepoLock,
  createGitShardSink,
  createSpineAppender,
  createSpineFlusher,
  ensureSpineSchema,
} from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { PiSessionTraceStore } from '../src/trace/pi-adapter.ts'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function mkTmp(prefix = 's7-gov-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function setupHarness() {
  const dir = mkTmp()
  const store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const appender = createSpineAppender(store, { kick: () => {} })
  const bus = new RuntimeEventBus()
  const memoryDir = join(dir, 'memory')
  const sessionsDir = join(dir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const lock = new GitRepoLock()
  return { dir, store, appender, bus, memoryDir, sessionsDir, lock }
}

function writePiSessionJsonl(sessionsDir: string, sessionId: string, createdAt: string, commands: Array<{ cmd: string; exitCode: number }>) {
  const lines = [
    JSON.stringify({ type: 'session', id: sessionId, cwd: '/tmp/ws', timestamp: createdAt, version: 3 }),
    JSON.stringify({
      type: 'message',
      id: 'm1',
      parentId: null,
      timestamp: createdAt,
      message: {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-read', name: 'read_file', arguments: { file_path: 'src/app.ts' } },
          { type: 'toolCall', id: 'tc-edit', name: 'edit_file', arguments: { file_path: 'src/app.ts' } },
          ...commands.map((c, i) => ({ type: 'toolCall', id: `tc-cmd-${i}`, name: 'bash', arguments: { command: c.cmd } })),
          { type: 'toolCall', id: 'tc-rep', name: 'present', arguments: { ok: true } },
        ],
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: createdAt,
      message: { role: 'toolResult', toolCallId: 'tc-read', toolName: 'read_file', content: [{ type: 'text', text: 'ok' }], isError: false },
    }),
    JSON.stringify({
      type: 'message',
      id: 'm3',
      parentId: 'm2',
      timestamp: createdAt,
      message: { role: 'toolResult', toolCallId: 'tc-edit', toolName: 'edit_file', content: [{ type: 'text', text: 'ok' }], isError: false },
    }),
    ...commands.map((c, i) => JSON.stringify({
      type: 'message',
      id: `m-cmd-${i}`,
      parentId: 'm3',
      timestamp: createdAt,
      message: {
        role: 'toolResult',
        toolCallId: `tc-cmd-${i}`,
        toolName: 'bash',
        content: [{ type: 'text', text: `done\n[exit code: ${c.exitCode}]` }],
        isError: c.exitCode !== 0,
      },
    })),
    JSON.stringify({
      type: 'message',
      id: 'm-rep',
      parentId: 'm3',
      timestamp: createdAt,
      message: { role: 'toolResult', toolCallId: 'tc-rep', toolName: 'present', content: [{ type: 'text', text: 'ok' }], isError: false },
    }),
  ]
  const safeName = `${createdAt.replace(/[:.]/g, '-')}_${sessionId}.jsonl`
  writeFileSync(join(sessionsDir, safeName), `${lines.join('\n')}\n`, 'utf8')
}

describe('Stage 7 Wave 1C: Governance ROI, Calibration, SOP/Health & Safe Memory Git Revert', () => {
  it('RulingManager falseBlock + recordModuleOverrideReject 累计 bossRejectCount 并触发 prune_candidate', async () => {
    const { store, appender, bus, memoryDir } = setupHarness()
    try {
      const rulings = new RulingManager(store, appender, bus)

      // 1) 模块触发拦截某工单，老板裁决 falseBlock: true
      appender.append({
        id: 'mod-inv-1',
        at: '2026-12-09T09:00:00.000Z',
        stream: 'ticket:tk-fb-1',
        type: 'module.invoked',
        source: { kind: 'system', ref: 'modules' },
        evidence: [],
        taint: 'trusted',
        payload: { moduleId: 'over-strict-guard', taskId: 'tk-fb-1', outcome: 'deny', stage: 'enforce', durationMs: 12 },
      })

      const waitPromise = rulings.requestApproval({
        question: '是否放行 bash 命令？',
        taskId: 'tk-fb-1',
        toolName: 'bash',
        callId: 'call-fb-1',
        rawScore: 0.72,
      })
      const pending = rulings.list({ status: 'pending' })
      expect(pending).toHaveLength(1)

      const resolved = rulings.resolve(pending[0]!.id, {
        decision: 'approve',
        note: '误拦截正常命令',
        falseBlock: true,
      })
      expect(resolved.falseBlock).toBe(true)
      await waitPromise

      const ledger1 = await computeModuleLedger({ db: store.db, memoryDir })
      const row1 = ledger1.items.find(i => i.moduleId === 'over-strict-guard')
      expect(row1?.bossRejectCount).toBe(1)
      expect(row1?.recommendation).toBe('keep')

      // 2) 直接人工驳回模块覆盖一次（含密钥脱敏验证）
      expect(() => recordModuleOverrideReject({ appender, moduleId: '   ' })).toThrowError(/moduleId/)
      recordModuleOverrideReject({
        appender,
        moduleId: 'over-strict-guard',
        taskId: 'tk-fb-1',
        reason: '误报拦截 token=sk-secret1234567890abcdef',
      })

      const m0 = await readM0Events({ db: store.db, memoryDir })
      const decidedEv = m0.find(e => e.type === 'ruling.decided')
      expect((decidedEv?.payload as Record<string, unknown>)['falseBlock']).toBe(true)
      const overrideEv = m0.find(e => e.type === 'module.override_rejected')
      expect(overrideEv?.stream).toBe('governance:override')
      expect(overrideEv?.source).toEqual({ kind: 'human', ref: 'boss' })
      expect(JSON.stringify(overrideEv)).not.toContain('sk-secret1234567890abcdef')

      const ledger2 = await computeModuleLedger({ db: store.db, memoryDir })
      const row2 = ledger2.items.find(i => i.moduleId === 'over-strict-guard')
      expect(row2?.bossRejectCount).toBe(2)
      expect(row2?.recommendation).toBe('prune_candidate')
    } finally {
      store.close()
    }
  })

  it('fitAndPersistCalibration：样本不足/单类返回 unmeasured 不改 KV；混合 >=6 样本拟合并激活 RuleDecisionOracle', async () => {
    const { store, appender, bus, memoryDir } = setupHarness()
    try {
      const rulings = new RulingManager(store, appender, bus)
      const oracle = new RuleDecisionOracle({ store, appender })

      // 仅 4 条且全为 approve -> 不足 minSamples=6 且单类别
      for (let i = 0; i < 4; i++) {
        const callId = `call-clean-${i}`
        await oracle.scoreToolCall({ taskId: `tk-${i}`, callId, toolName: 'edit', args: {}, workDir: '/tmp', ruleScore: 0.25 + i * 0.05 })
        const wait = rulings.requestApproval({ question: 'approve?', taskId: `tk-${i}`, toolName: 'edit', callId, rawScore: 0.25 + i * 0.05 })
        const p = rulings.list({ status: 'pending' })[0]!
        rulings.resolve(p.id, { decision: 'approve' })
        await wait
      }

      const statusBefore = await getCalibrationStatus({ db: store.db, memoryDir, store })
      expect(statusBefore.labeledCount).toBe(4)
      expect(statusBefore.cleanCount).toBe(4)
      expect(statusBefore.defectCount).toBe(0)
      expect(statusBefore.readyToFit).toBe(false)

      const unm1 = await fitAndPersistCalibration({ db: store.db, memoryDir, store, appender })
      expect(unm1.ok).toBe(false)
      expect(unm1.state).toBe('unmeasured')
      expect(store.get(KV.governance.temperatureScaler)).toBeUndefined()

      // 补足 >= 6 混合样本，并包含两条无 callId 走 (ticketId, toolName) 队列回退匹配
      const defectPairs = [
        { taskId: 'tk-def-1', toolName: 'bash', ruleScore: 0.75, withCallId: true },
        { taskId: 'tk-def-2', toolName: 'bash', ruleScore: 0.68, withCallId: false },
        { taskId: 'tk-def-2', toolName: 'bash', ruleScore: 0.78, withCallId: false },
      ]
      for (const [idx, item] of defectPairs.entries()) {
        await oracle.scoreToolCall({
          taskId: item.taskId,
          ...(item.withCallId ? { callId: `call-def-${idx}` } : {}),
          toolName: item.toolName,
          args: {},
          workDir: '/tmp',
          ruleScore: item.ruleScore,
        })
        const wait = rulings.requestApproval({
          question: 'reject?',
          taskId: item.taskId,
          toolName: item.toolName,
          ...(item.withCallId ? { callId: `call-def-${idx}` } : {}),
          rawScore: item.ruleScore,
        })
        const p = rulings.list({ status: 'pending' })[0]!
        rulings.resolve(p.id, { decision: 'reject' })
        await wait
      }

      const rawEvents = await readM0Events({ db: store.db, memoryDir })
      const collected = collectApprovalCalibrationRecords(rawEvents)
      expect(collected.matchedCount).toBe(7)
      expect(collected.cleanCount).toBe(4)
      expect(collected.defectCount).toBe(3)

      const statusReady = await getCalibrationStatus({ db: store.db, memoryDir, store })
      expect(statusReady.readyToFit).toBe(true)

      const fitRes = await fitAndPersistCalibration({ db: store.db, memoryDir, store, appender })
      expect(fitRes.ok).toBe(true)
      if (!fitRes.ok) throw new Error('expected fit ok')
      expect(fitRes.state).toBe('measured')
      expect(fitRes.scaler.fitted).toBe(true)
      expect(fitRes.labeledCount).toBe(7)
      expect(fitRes.eceAfter.state).toBe('measured')

      const persisted = store.get(KV.governance.temperatureScaler)
      expect(persisted?.fitted).toBe(true)

      const m0After = await readM0Events({ db: store.db, memoryDir })
      expect(m0After.some(e => e.type === 'oracle.calibrated')).toBe(true)

      // 验证 RuleDecisionOracle 自动切换到已拟合温度缩放
      const scored = await oracle.scoreToolCall({
        taskId: 'tk-post',
        callId: 'call-post',
        toolName: 'bash',
        args: {},
        workDir: '/tmp',
        ruleScore: 0.9,
      })
      expect(scored.source).toBe('calibrated-rule')
    } finally {
      store.close()
    }
  })

  it('computeGovernanceSopDrafts 与 computeMemoryHealthReport：提炼 SOP 草案与计算可信指标', async () => {
    const { store, appender, memoryDir, sessionsDir, lock } = setupHarness()
    try {
      const now = new Date('2026-12-09T10:00:00.000Z')
      const writer = new MemoryWriter({ dir: memoryDir, lock, now: () => now })
      await writer.init()

      // 构造 42 个会话验证 <= 40 封顶与 SOP 提炼
      for (let i = 1; i <= 42; i++) {
        const sid = `sess-${String(i).padStart(2, '0')}`
        const ts = new Date(now.getTime() + i * 1000).toISOString()
        writePiSessionJsonl(sessionsDir, sid, ts, [
          { cmd: 'pnpm typecheck', exitCode: 0 },
          { cmd: 'vitest run', exitCode: 0 },
        ])
      }
      appender.append({
        id: 'tk-sop-1',
        at: '2026-12-09T10:01:00.000Z',
        stream: 'ticket:tk-sop-1',
        type: 'ticket.ended',
        source: { kind: 'system', ref: 'task-runner' },
        evidence: [{ kind: 'event', ref: 'session:sess-41' }],
        taint: 'trusted',
        payload: { ticketId: 'tk-sop-1', outcome: 'completed', sessionId: 'sess-41' },
      })
      appender.append({
        id: 'tk-sop-2',
        at: '2026-12-09T10:02:00.000Z',
        stream: 'ticket:tk-sop-2',
        type: 'ticket.ended',
        source: { kind: 'system', ref: 'task-runner' },
        evidence: [{ kind: 'event', ref: 'session:sess-42' }],
        taint: 'trusted',
        payload: { ticketId: 'tk-sop-2', outcome: 'completed', sessionId: 'sess-42' },
      })

      const traceStore = new PiSessionTraceStore(sessionsDir)
      const sopReport = await computeGovernanceSopDrafts({ db: store.db, memoryDir, traceStore, minSupport: 2 })
      expect(sopReport.scannedSessions).toBe(40)
      expect(sopReport.scannedEvents).toBe(2)
      expect(sopReport.drafts.length).toBeGreaterThanOrEqual(1)
      expect(sopReport.drafts[0]!.point).toBe('verify.preflight')

      // 记忆健康度指标：1 条被纠正 + 2 次重复问题
      const ref1 = appender.append({
        id: 'mem-src-1',
        at: now.toISOString(),
        stream: 'memory:m2',
        type: 'memory.user_direct',
        source: { kind: 'human', ref: 'boss' },
        evidence: [],
        taint: 'trusted',
        payload: { statement: '偏好 pnpm' },
      })
      const w1 = await writer.propose({
        layer: 'm2',
        scope: 'global',
        sourceType: 'user_direct',
        sourceRef: ref1,
        author: 'user',
        statement: '旧偏好 npm',
        topicKey: 'pkg-mgr',
      })
      if (w1.kind !== 'accepted') throw new Error('expected accepted')
      await writer.tombstone({
        target: { layer: 'm2' },
        entryId: w1.entry.id,
        sourceRef: ref1,
        author: 'user',
        reason: '改用 pnpm',
      })
      appender.append({
        id: 'ask-1',
        at: now.toISOString(),
        stream: 'ruling:global',
        type: 'ruling.queued',
        source: { kind: 'secretary', ref: 'secretary' },
        evidence: [],
        taint: 'trusted',
        payload: { rulingId: 'r-1', kind: 'secretary_ask', question: '是否允许自动合并？' },
      })
      appender.append({
        id: 'ask-2',
        at: now.toISOString(),
        stream: 'ruling:global',
        type: 'ruling.queued',
        source: { kind: 'secretary', ref: 'secretary' },
        evidence: [],
        taint: 'trusted',
        payload: { rulingId: 'r-2', kind: 'secretary_ask', question: '是否允许自动合并？' },
      })

      const health = await computeMemoryHealthReport({ memoryDir, db: store.db, now: () => now })
      expect(health.totalQuestions).toBe(2)
      expect(health.repeatQuestions).toBe(1)
      expect(health.repeatQuestionRate).toBe(0.5)
      expect(health.weeklyCorrectedMemories).toBeGreaterThanOrEqual(1)
      expect(health.falseRecallCount).toBe(0)
    } finally {
      store.close()
    }
  })

  it('listMemoryCommits 与 revertMemoryCommit：安全回滚 M1/M2、严拒 M0、冲突自动 abort 并清理 REVERT_HEAD', async () => {
    const { dir, store, appender, memoryDir, lock } = setupHarness()
    try {
      expect(MEMORY_REVERTABLE_PREFIXES).toEqual(['m1/', 'm2/', 'm3/', 'm4/', 'm6/'])

      // 空仓库返回 []
      expect(await listMemoryCommits(memoryDir, lock)).toEqual([])

      const now = new Date('2026-12-09T11:00:00.000Z')
      const sink = createGitShardSink({ dir: memoryDir, lock })
      const flusher = createSpineFlusher(store.db, sink)
      const writer = new MemoryWriter({ dir: memoryDir, lock, now: () => now })
      await sink.init()
      await writer.init()

      // 提交 1：M0 分片落盘
      const srcRef = appender.append({
        id: 'm0-seed-1',
        at: now.toISOString(),
        stream: 'memory:m2',
        type: 'memory.user_direct',
        source: { kind: 'human', ref: 'boss' },
        evidence: [],
        taint: 'trusted',
        payload: { statement: 'seed' },
      })
      const flushRes = await flusher.flush()
      expect(flushRes.commit).toBeTruthy()
      const m0Commit = flushRes.commit!

      // 提交 2 & 3：写入 M2 两条记忆
      const rA = await writer.propose({
        layer: 'm2',
        scope: 'global',
        sourceType: 'user_direct',
        sourceRef: srcRef,
        author: 'user',
        statement: '第一条安全规则',
      })
      expect(rA.kind).toBe('accepted')
      if (rA.kind !== 'accepted') throw new Error('expected accepted')

      const rB = await writer.propose({
        layer: 'm2',
        scope: 'global',
        sourceType: 'user_direct',
        sourceRef: srcRef,
        author: 'user',
        statement: '第二条待回滚规则',
      })
      expect(rB.kind).toBe('accepted')
      if (rB.kind !== 'accepted') throw new Error('expected accepted')
      const m2CommitB = rB.commit!

      // listMemoryCommits 标记 M0 为不可回滚，M2 为可回滚
      const commits = await listMemoryCommits(memoryDir, lock, 10)
      const m0Info = commits.find(c => c.hash === m0Commit)
      const m2Info = commits.find(c => c.hash === m2CommitB)
      expect(m0Info?.revertable).toBe(false)
      expect(m2Info?.revertable).toBe(true)
      expect(m2Info?.files).toContain('m2/profile.md')

      // (a) 拒绝非法 hash / 不存在 commit / M0 提交
      await expect(revertMemoryCommit({ memoryDir, lock, commitHash: 'not-a-hash', appender })).rejects.toMatchObject({ statusCode: 400 })
      await expect(revertMemoryCommit({ memoryDir, lock, commitHash: 'deadbeef01', appender })).rejects.toMatchObject({ statusCode: 404 })
      await expect(revertMemoryCommit({ memoryDir, lock, commitHash: m0Commit, appender })).rejects.toMatchObject({ statusCode: 400 })

      // (b) 干净回滚 M2 提交并恢复文件仅剩第一条规则，且落盘 memory.reverted
      const revRes = await revertMemoryCommit({
        memoryDir,
        lock,
        commitHash: m2CommitB,
        appender,
        reason: '撤销误记 token=sk-secret9999888877776666',
        now: () => now,
      })
      expect(revRes.ok).toBe(true)
      expect(revRes.revertedHash).toBe(m2CommitB)
      expect(revRes.files).toEqual(['m2/profile.md'])

      const pageAfter = await readMemoryPage(memoryDir, 'm2/profile.md')
      expect(pageAfter?.layer).toBe('m2')
      if (pageAfter?.layer === 'm2') {
        expect(pageAfter.entries.map(e => e.statement)).toEqual(['第一条安全规则'])
      }

      const m0Events = await readM0Events({ db: store.db, memoryDir })
      const revertedEv = m0Events.find(e => e.type === 'memory.reverted')
      expect(revertedEv).toBeTruthy()
      expect((revertedEv?.payload as Record<string, unknown>)['revertedHash']).toBe(m2CommitB)
      expect(JSON.stringify(revertedEv)).not.toContain('sk-secret9999888877776666')

      // (c) 制造 M1 冲突提交：提交 C 写一行，提交 D 覆写同一行；尝试回滚 C 触发 409 且 REVERT_HEAD 被自动清理
      const m1Path = join(memoryDir, 'm1', 'conflict.md')
      mkdirSync(join(memoryDir, 'm1'), { recursive: true })
      writeFileSync(m1Path, 'line1: alpha\n', 'utf8')
      execFileSync('git', ['add', 'm1/conflict.md'], { cwd: memoryDir, env: isolatedGitEnv() })
      execFileSync('git', ['commit', '-m', 'm1: add alpha'], { cwd: memoryDir, env: isolatedGitEnv() })
      const commitAlpha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: memoryDir, env: isolatedGitEnv(), encoding: 'utf8' }).trim()

      writeFileSync(m1Path, 'line1: beta\n', 'utf8')
      execFileSync('git', ['add', 'm1/conflict.md'], { cwd: memoryDir, env: isolatedGitEnv() })
      execFileSync('git', ['commit', '-m', 'm1: overwrite beta'], { cwd: memoryDir, env: isolatedGitEnv() })

      await expect(revertMemoryCommit({
        memoryDir,
        lock,
        commitHash: commitAlpha,
        appender,
      })).rejects.toMatchObject({ statusCode: 409 })

      expect(existsSync(join(memoryDir, '.git', 'REVERT_HEAD'))).toBe(false)
      expect(readFileSync(m1Path, 'utf8')).toBe('line1: beta\n')
    } finally {
      store.close()
    }
  })

  it('回归守卫：calibration fallback 防串标/校验与 git-revert 防 rename/merge/staged/REVERT_HEAD 绕过', async () => {
    const { dir, store, appender, memoryDir, lock } = setupHarness()
    try {
      // 1) Calibration fallback non-poisoning + band/score/minSamples guards
      await expect(getCalibrationStatus({ db: store.db, memoryDir, store, minSamples: Number.NaN })).rejects.toMatchObject({ statusCode: 400 })
      await expect(fitAndPersistCalibration({ db: store.db, memoryDir, store, appender, minSamples: 1 })).rejects.toMatchObject({ statusCode: 400 })

      const e1 = appender.append({
        id: 'ps-early-allow',
        at: '2026-12-09T12:00:00.000Z',
        stream: 'ticket:tk-mix',
        type: 'gate.calibrated_pre_screen',
        source: { kind: 'system', ref: 'oracle.rule' },
        evidence: [],
        taint: 'trusted',
        payload: { ticketId: 'tk-mix', toolName: 'bash', rawScore: 0.12, calibratedProb: 1.5, decision: 'allow', bandDecision: 'allow', thresholdBand: [Number.NaN, 0.8] },
      })
      const e2 = appender.append({
        id: 'ps-diff-call',
        at: '2026-12-09T12:00:01.000Z',
        stream: 'ticket:tk-mix',
        type: 'gate.calibrated_pre_screen',
        source: { kind: 'system', ref: 'oracle.rule' },
        evidence: [],
        taint: 'trusted',
        payload: { ticketId: 'tk-mix', toolName: 'bash', callId: 'call-A', rawScore: 0.55, decision: 'ask', bandDecision: 'deterministic_gate', thresholdBand: [0.9, 0.1] },
      })
      const rBefore = appender.append({
        id: 'rl-before-ps',
        at: '2026-12-09T12:00:02.000Z',
        stream: 'ticket:tk-mix',
        type: 'ruling.decided',
        source: { kind: 'human', ref: 'boss' },
        evidence: [],
        taint: 'trusted',
        payload: { rulingId: 'r-pre', kind: 'tool_approval', decision: 'reject', ticketId: 'tk-mix', toolName: 'bash', callId: 'call-B' },
      })
      const e3 = appender.append({
        id: 'ps-ask-target',
        at: '2026-12-09T12:00:03.000Z',
        stream: 'ticket:tk-mix',
        type: 'gate.calibrated_pre_screen',
        source: { kind: 'system', ref: 'oracle.rule' },
        evidence: [],
        taint: 'trusted',
        payload: { ticketId: 'tk-mix', toolName: 'bash', rawScore: 0.45, calibratedProb: 1.2, decision: 'ask', bandDecision: 'deterministic_gate' },
      })
      const rAfter = appender.append({
        id: 'rl-after-ps',
        at: '2026-12-09T12:00:04.000Z',
        stream: 'ticket:tk-mix',
        type: 'ruling.decided',
        source: { kind: 'human', ref: 'boss' },
        evidence: [],
        taint: 'trusted',
        payload: { rulingId: 'r-post', kind: 'tool_approval', decision: 'approve', ticketId: 'tk-mix', toolName: 'bash' },
      })
      expect(e1.seq < e2.seq && e2.seq < rBefore.seq && rBefore.seq < e3.seq && e3.seq < rAfter.seq).toBe(true)

      const m0Events = await readM0Events({ db: store.db, memoryDir })
      const collected = collectApprovalCalibrationRecords(m0Events)
      // Only ps-ask-target matches rl-after-ps; ps-early-allow (allow), ps-diff-call (call-A != call-B), and rl-before-ps (seq < e3.seq) are excluded.
      expect(collected.matchedCount).toBe(1)
      expect(collected.cleanCount).toBe(1)
      expect(collected.defectCount).toBe(0)
      expect(collected.records.every(r => r.thresholdBand[0] <= r.thresholdBand[1])).toBe(true)

      // B2: approve + falseBlock: true AND reject + falseBlock: true both label groundTruthBackfill: 'clean'
      const fbRecords = collectApprovalCalibrationRecords([
        { v: 1, seq: 1, id: 'ps-fb-1', at: '2026-12-09T12:00:00Z', stream: 'ticket:tk-fb', type: 'gate.calibrated_pre_screen', source: { kind: 'system', ref: 'o' }, evidence: [], taint: 'trusted', payload: { ticketId: 'tk-fb', callId: 'c-fb-1', rawScore: 0.7 } },
        { v: 1, seq: 2, id: 'rl-fb-1', at: '2026-12-09T12:00:01Z', stream: 'ticket:tk-fb', type: 'ruling.decided', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: { rulingId: 'r-fb-1', kind: 'tool_approval', decision: 'approve', falseBlock: true, callId: 'c-fb-1', ticketId: 'tk-fb' } },
      ])
      expect(fbRecords.cleanCount).toBe(1)
      expect(fbRecords.records[0]?.groundTruthBackfill).toBe('clean')

      const status = await getCalibrationStatus({ db: store.db, memoryDir, store })
      expect(status.labeledCount).toBe(1)
      expect(status.eceReport.totalLabeled).toBe(1)

      // 2) git-revert guards: m0/ -> m1/ rename, merge commit, staged index, REVERT_HEAD
      const sink = createGitShardSink({ dir: memoryDir, lock })
      await sink.init()
      const env = isolatedGitEnv()
      mkdirSync(join(memoryDir, 'm0'), { recursive: true })
      mkdirSync(join(memoryDir, 'm1'), { recursive: true })
      writeFileSync(join(memoryDir, 'm0', '2026-12-09.jsonl'), '{"seq":1,"id":"seed"}\n', 'utf8')
      execFileSync('git', ['add', 'm0/2026-12-09.jsonl'], { cwd: memoryDir, env })
      execFileSync('git', ['commit', '-m', 'm0: seed'], { cwd: memoryDir, env })

      execFileSync('git', ['mv', 'm0/2026-12-09.jsonl', 'm1/smuggled.md'], { cwd: memoryDir, env })
      execFileSync('git', ['commit', '-m', 'smuggle m0 via rename'], { cwd: memoryDir, env })
      const renameCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: memoryDir, env, encoding: 'utf8' }).trim()

      const commits = await listMemoryCommits(memoryDir, lock, 5)
      expect(commits[0]?.hash).toBe(renameCommit)
      expect(commits[0]?.revertable).toBe(false)
      await expect(revertMemoryCommit({ memoryDir, lock, commitHash: renameCommit, appender })).rejects.toMatchObject({ statusCode: 400 })

      // Merge commit guard
      const baseBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: memoryDir, env, encoding: 'utf8' }).trim()
      execFileSync('git', ['checkout', '-b', 'side'], { cwd: memoryDir, env })
      writeFileSync(join(memoryDir, 'm1', 'side.md'), 'side\n', 'utf8')
      execFileSync('git', ['add', 'm1/side.md'], { cwd: memoryDir, env })
      execFileSync('git', ['commit', '-m', 'm1: side'], { cwd: memoryDir, env })
      execFileSync('git', ['checkout', baseBranch], { cwd: memoryDir, env })
      writeFileSync(join(memoryDir, 'm1', 'main.md'), 'main\n', 'utf8')
      execFileSync('git', ['add', 'm1/main.md'], { cwd: memoryDir, env })
      execFileSync('git', ['commit', '-m', 'm1: main'], { cwd: memoryDir, env })
      const mainCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: memoryDir, env, encoding: 'utf8' }).trim()
      execFileSync('git', ['merge', '--no-ff', 'side', '-m', 'merge side'], { cwd: memoryDir, env })
      const mergeCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: memoryDir, env, encoding: 'utf8' }).trim()
      await expect(revertMemoryCommit({ memoryDir, lock, commitHash: mergeCommit, appender })).rejects.toMatchObject({ statusCode: 400 })

      // Staged index outside m1..m6 guard
      writeFileSync(join(memoryDir, 'm0', '2026-12-10.jsonl'), '{"seq":2,"id":"staged"}\n', 'utf8')
      execFileSync('git', ['add', 'm0/2026-12-10.jsonl'], { cwd: memoryDir, env })
      await expect(revertMemoryCommit({ memoryDir, lock, commitHash: mainCommit, appender })).rejects.toMatchObject({ statusCode: 409 })
      execFileSync('git', ['reset', 'HEAD', '--', 'm0/2026-12-10.jsonl'], { cwd: memoryDir, env })

      // Unstaged m0/ shard modification must NOT block safe m1..m6 revert; pre-existing REVERT_HEAD MUST block with 409
      writeFileSync(join(memoryDir, '.git', 'REVERT_HEAD'), `${mainCommit}\n`, 'utf8')
      await expect(revertMemoryCommit({ memoryDir, lock, commitHash: mainCommit, appender })).rejects.toMatchObject({ statusCode: 409 })
      rmSync(join(memoryDir, '.git', 'REVERT_HEAD'))

      const cleanRev = await revertMemoryCommit({ memoryDir, lock, commitHash: mainCommit, appender })
      expect(cleanRev.ok).toBe(true)
      expect(existsSync(join(memoryDir, 'm1', 'main.md'))).toBe(false)

      // M10: empty revert is distinguished from merge conflict in 409 message
      const emptyFile = join(memoryDir, 'm1', 'empty.md')
      writeFileSync(emptyFile, 'v1\n', 'utf8')
      execFileSync('git', ['add', 'm1/empty.md'], { cwd: memoryDir, env })
      execFileSync('git', ['commit', '-m', 'm1: empty v1'], { cwd: memoryDir, env })
      writeFileSync(emptyFile, 'v2\n', 'utf8')
      execFileSync('git', ['add', 'm1/empty.md'], { cwd: memoryDir, env })
      execFileSync('git', ['commit', '-m', 'm1: empty v2'], { cwd: memoryDir, env })
      const emptyTarget = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: memoryDir, env, encoding: 'utf8' }).trim()
      writeFileSync(emptyFile, 'v1\n', 'utf8')
      execFileSync('git', ['add', 'm1/empty.md'], { cwd: memoryDir, env })
      execFileSync('git', ['commit', '-m', 'm1: restore v1'], { cwd: memoryDir, env })
      await expect(revertMemoryCommit({ memoryDir, lock, commitHash: emptyTarget, appender })).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringMatching(/空回滚|empty/i),
      })

      // M11: ticket_end skips deep consolidation unless runDeep=true, and cursors are capped at 50
      const dDir = mkTmp('s7-dream-cap-')
      const dMemDir = join(dDir, 'memory')
      const dLock = new GitRepoLock()
      const seedCursors: Record<string, { lastSeq: number; lastRunAt: string; failCount: number; totalRuns: number }> = {}
      for (let i = 0; i < 55; i++) {
        seedCursors[`old-${i}`] = { lastSeq: 1, lastRunAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), failCount: 0, totalRuns: 1 }
      }
      store.set(KV.governance.dreamCursors, seedCursors)
      const memWriter = new MemoryWriter({ dir: dMemDir, lock: dLock })
      await memWriter.init()
      const fts = new (await import('../src/memory/fts-index.ts')).MemoryFtsIndex({ memoryDir: dMemDir, dbPath: join(dDir, 'dream-fts.sqlite') })
      await fts.open()
      const dreamer = new MemoryDreamer({
        memoryDir: dMemDir, ftsIndex: fts, memory: memWriter, appender, policy: createSecretaryMemoryPolicy('s-cap'),
        extractFn: async () => ({ ok: true, model: 'm', candidates: [] }),
        getCursors: () => store.get(KV.governance.dreamCursors) ?? {},
        saveCursors: c => store.set(KV.governance.dreamCursors, c),
        now: () => new Date('2026-12-09T12:10:00.000Z'),
      })
      const rep = await dreamer.runNow({ sessionId: 'ticket-new', trigger: 'ticket_end', runDeep: false })
      expect(rep.promotedM4).toBe(0)
      const saved = store.get(KV.governance.dreamCursors) ?? {}
      expect(Object.keys(saved).length).toBe(50)
      expect(saved['ticket-new']).toBeTruthy()
      expect(saved['old-0']).toBeUndefined()
      expect((await readM0Events({ db: store.db, memoryDir })).some(e => e.type === 'memory.dream.deep')).toBe(false)
      fts.close()
    } finally {
      store.close()
    }
  })
})
