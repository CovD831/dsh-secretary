import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { computeGovernanceSopDrafts } from '../src/eval/governance-roi.ts'
import { computeModuleLedger } from '../src/eval/ledger.ts'
import { loadDepositPackage } from '../src/judgement/deposit.ts'
import { evaluateChangedPaths } from '../src/judgement/gates/changed-paths.ts'
import { writeMemoryPage } from '../src/memory/codec.ts'
import { buildDepositExtension } from '../src/modules/deposit-runtime.ts'
import type { ModuleInvocationMetric } from '../src/modules/types.ts'
import { SettingsSchema } from '../src/policy.ts'
import { clusterProblemEvents, readM0Events } from '../src/rsi/index.ts'
import { DirectThreadManager } from '../src/runtime/direct-threads/manager.ts'
import type { DirectSessionDriver } from '../src/runtime/direct-threads/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { buildSandboxChildEnv } from '../src/runtime/process-control.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { checkReadonlyToolGuard, createBudgetedReadToolDefinition, isHardRedline } from '../src/runtime/sandbox.ts'
import { attachHostEventWiring } from '../src/runtime/workitem-wiring.ts'
import { buildAcceptanceReport, type AcceptanceContract } from '../src/runtime/work-item-acceptance.ts'
import { createWorkerGuardExtension } from '../src/runtime/worker-guard.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { readWorkspaceBrief, resolveWorkspaceForText } from '../src/workspaces/index.ts'
import type { TraceEvent } from '../src/trace/types.ts'
import {
  buildWorkspacePitfallAppend,
  createBudgetedSearchToolDefinitions,
  DEFAULT_MASK_HARD_CHARS,
  DEFAULT_MASK_SOFT_CHARS,
  DIRECT_PITFALL_HEADER,
  maskOldToolOutputs,
  resolveAdaptiveThinkingLevel,
  SEARCH_LIMITS,
} from '../src/runtime/worker-context.ts'

const temps: string[] = []
const mkTmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('v7 P1 runtime efficiency: context mask, search budget, M3 pitfalls, adaptive thinking', () => {
  it('calibrates default dual-watermark masking to 120K/220K chars to protect prefix KV cache while keeping recent 6 messages', () => {
    expect(DEFAULT_MASK_SOFT_CHARS).toBe(120_000)
    expect(DEFAULT_MASK_HARD_CHARS).toBe(220_000)

    const mkTool = (i: number) => ({ role: 'toolResult', toolName: `read_${i}`, content: `head_${i}\n${'x'.repeat(16_000)}` })
    const belowSoft = [...Array.from({ length: 6 }, (_, i) => mkTool(i)), { role: 'user', content: 'next' }]
    expect(maskOldToolOutputs(belowSoft)).toEqual(belowSoft)

    const tail = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `tail_${i}` }))
    const mid = [...Array.from({ length: 10 }, (_, i) => mkTool(i)), ...tail]
    const midOut = maskOldToolOutputs(mid)
    expect(String(midOut[0]!.content)).toContain('[masked tool output: read_0')
    expect(String(midOut[5]!.content)).toContain('[masked tool output: read_5')
    expect(String(midOut[7]!.content)).not.toContain('[masked tool output:')
    expect(String(midOut[midOut.length - 1]!.content)).toBe('tail_5')

    const hard = [...Array.from({ length: 16 }, (_, i) => mkTool(i)), ...tail]
    const hardOut = maskOldToolOutputs(hard)
    expect(String(hardOut[15]!.content)).toContain('[masked tool output: read_15')
    expect(String(hardOut[16]!.content)).toBe('tail_0')
  })

  it('budgets grep and find outputs cleanly without breaking small queries', async () => {
    const dir = mkTmp('v7-search-')
    const big = Array.from({ length: 150 }, (_, i) => `needle_line_${i}: ${'a'.repeat(120)}`).join('\n')
    writeFileSync(join(dir, 'big.txt'), big, 'utf8')
    writeFileSync(join(dir, 'tiny.txt'), 'unique_marker_alpha\nsecond_line\n', 'utf8')
    for (let i = 0; i < 95; i += 1) writeFileSync(join(dir, `f-${String(i).padStart(3, '0')}.ts`), 'export const x = 1\n', 'utf8')

    const tools = createBudgetedSearchToolDefinitions(dir, 'readonly')
    const grepTool = tools.find(t => t.name === 'grep')!
    const findTool = tools.find(t => t.name === 'find')!
    expect(grepTool).toBeTruthy()
    expect(findTool).toBeTruthy()

    const bigGrep = await grepTool.execute('g1', { pattern: 'needle_line_', path: 'big.txt', limit: 200 } as never, undefined, undefined, undefined as never)
    const bigText = (bigGrep.content[0] as { text: string }).text
    expect(bigText).toContain('Truncated to readonly search budget')
    expect(Buffer.byteLength(bigText, 'utf8')).toBeLessThanOrEqual(SEARCH_LIMITS.readonly.maxBytes + 256)

    const smallGrep = await grepTool.execute('g2', { pattern: 'unique_marker_alpha', path: 'tiny.txt' } as never, undefined, undefined, undefined as never)
    const smallText = (smallGrep.content[0] as { text: string }).text
    expect(smallText).toContain('unique_marker_alpha')
    expect(smallText).not.toContain('Truncated to')

    const bigFind = await findTool.execute('f1', { pattern: '*.ts', limit: 200 } as never, undefined, undefined, undefined as never)
    const findText = (bigFind.content[0] as { text: string }).text
    expect(findText.split('\n').length).toBeLessThanOrEqual(SEARCH_LIMITS.readonly.maxLines + 8)
  })

  it('loads workspace M3 pitfall append cleanly for direct threads and gracefully skips empty dirs', async () => {
    const memDir = mkTmp('v7-m3-')
    await writeMemoryPage(memDir, 'm3/dsh-secretary/pitfalls.md', {
      version: 1,
      layer: 'm3',
      pageKey: 'm3/dsh-secretary/pitfalls.md',
      scope: 'workspace:dsh-secretary',
      revision: 1,
      updatedAt: '2026-12-18T00:00:00.000Z',
      changeLog: [],
      entries: [{
        id: 'mem-m3-cow-1',
        statement: 'dsh-secretary worktree 需要 APFS cowPaths 复制 node_modules，避免每次重装依赖。',
        scope: 'workspace:dsh-secretary',
        sourceType: 'user_direct',
        sourceRef: { seq: 1, id: 'ev-1' },
        observedAt: '2026-12-18T00:00:00.000Z',
        validFrom: '2026-12-18T00:00:00.000Z',
        confidence: 'stated',
        author: 'user',
        taint: 'clean',
        clearance: 'workspace',
        triggerKeys: { primary: ['worktree'] },
      }],
    })

    const out = await buildWorkspacePitfallAppend(memDir, 'dsh-secretary', 1200)
    expect(out).toContain(DIRECT_PITFALL_HEADER)
    expect(out).toContain('cowPaths')
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(1200)
    expect(await buildWorkspacePitfallAppend(memDir, 'nonexistent-ws')).toBe('')
    expect(await buildWorkspacePitfallAppend(undefined, 'dsh-secretary')).toBe('')
  })

  it('resolves adaptive thinking levels cleanly across explicit, readonly, trivial, default coding, and heavy tasks', () => {
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '改个错别字', effort: 'max' })).toBe('xhigh')
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '普通需求', roleThinkingLevel: 'high' })).toBe('high')
    expect(resolveAdaptiveThinkingLevel({ mode: 'readonly', prompt: '分析整个系统架构和并发竞态' })).toBe('low')
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '修一下 README 里的 typo', declaredPaths: ['README.md'] })).toBe('low')
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '给用户列表接口加分页参数并补单测', declaredPaths: ['src/api.ts', 'tests/api.spec.ts'] })).toBe('medium')
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '重构状态机修复并发竞态死锁' })).toBe('high')
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '同步四处接口字段', declaredPaths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] })).toBe('high')
  })

  it('wires mask, budgeted search, and M3 pitfalls into both Pi worker and PiDirectDriver within <= 300 lines', () => {
    const workerExec = readFileSync(join(process.cwd(), 'src/runtime/worker-pi-exec.ts'), 'utf8')
    const piDriver = readFileSync(join(process.cwd(), 'src/runtime/direct-threads/pi-driver.ts'), 'utf8')
    const workerCtx = readFileSync(join(process.cwd(), 'src/runtime/worker-context.ts'), 'utf8')

    expect(workerExec).toContain('createContextMaskExtension()')
    expect(workerExec).toContain('createBudgetedSearchToolDefinitions(')
    expect(workerExec).toContain('resolveAdaptiveThinkingLevel(')
    expect(piDriver).toContain('createContextMaskExtension()')
    expect(piDriver).toContain('createBudgetedSearchToolDefinitions(')
    expect(piDriver).toContain('buildWorkspacePitfallAppend(')

    for (const [name, src] of [['worker-context.ts', workerCtx], ['worker-pi-exec.ts', workerExec], ['pi-driver.ts', piDriver]] as const) {
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0).length
      expect(nonEmpty, `${name} non-empty lines`).toBeLessThanOrEqual(300)
    }
  })

  it('attaches session:<id> evidence pointers on thread.turn_ended so RSI SOP miner sees direct-thread trajectories', async () => {
    const dir = mkTmp('v7-thread-m0-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      ensureSpineSchema(store.db)
      const bus = new RuntimeEventBus()
      const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
      const appender = createSpineAppender(store, flusher)
      const settings = SettingsSchema.parse({ workspaces: [{ id: 'demo', repository: dir, baseBranch: 'main', editMode: 'in-place' }] })
      let seq = 0
      const driverFactory = (): DirectSessionDriver => {
        const sid = `sess-direct-${++seq}`
        return {
          harness: 'pi', canSteer: true, isBusy: () => false,
          sendTurn: async (_inp, cbs) => {
            cbs.onSessionMeta({ sessionId: sid, sessionFile: join(dir, `${sid}.jsonl`), model: 'glm-5.3' })
            return { assistantText: 'done', tokens: { input: 100, output: 30, total: 130 } }
          },
          abort: async () => false, dispose: async () => undefined,
        }
      }
      const mgr = new DirectThreadManager({
        stateDir: dir, sessionsDir: join(dir, 'sessions'), store, appender, bus,
        providers: await ProviderManager.create(dir), rulings: new RulingManager(store, appender, bus),
        attachments: new AttachmentStore(dir), getSettings: () => settings, createDriverOverride: driverFactory,
      })
      const t1 = await mgr.create({ workspaceId: 'demo' })
      await mgr.sendMessage(t1.id, { text: '修复边界检查并跑 typecheck' })
      const t2 = await mgr.create({ workspaceId: 'demo' })
      await mgr.sendMessage(t2.id, { text: '优化路由并跑 typecheck' })
      await new Promise(r => setTimeout(r, 30))

      const m0 = await readM0Events({ db: store.db })
      const ended = m0.filter(e => e.type === 'thread.turn_ended')
      expect(ended.length).toBe(2)
      expect(ended[0]!.evidence).toContainEqual({ kind: 'event', ref: 'session:sess-direct-1' })
      expect((ended[0]!.payload as Record<string, unknown>)['sessionId']).toBe('sess-direct-1')

      const fakeTrace = (sid: string): TraceEvent[] => [
        { type: 'tool/call', seq: 1, time: 1000, data: { callId: `${sid}-1`, name: 'edit', arguments: JSON.stringify({ path: 'src/a.ts' }) } },
        { type: 'tool/result', seq: 2, time: 1100, data: { message: { toolCallId: `${sid}-1`, content: [{ type: 'text', text: 'ok' }], isError: false } } },
        { type: 'tool/call', seq: 3, time: 1200, data: { callId: `${sid}-2`, name: 'bash', arguments: JSON.stringify({ command: 'pnpm typecheck' }) } },
        { type: 'tool/result', seq: 4, time: 1400, data: { message: { toolCallId: `${sid}-2`, content: [{ type: 'text', text: 'ok\n[exit code: 0]' }], isError: false } } },
      ]
      const sopRes = await computeGovernanceSopDrafts({
        db: store.db, minSupport: 2,
        traceStore: {
          listSessions: () => [{ sessionId: 'sess-direct-1', filePath: join(dir, 'sess-direct-1.jsonl') }, { sessionId: 'sess-direct-2', filePath: join(dir, 'sess-direct-2.jsonl') }],
          readAll: async id => fakeTrace(id.includes('2') ? 'sess-direct-2' : 'sess-direct-1'),
        },
      })
      expect(sopRes.drafts.length).toBeGreaterThanOrEqual(1)
      expect(sopRes.drafts[0]!.intent).toContain('tsc --noEmit')
      await mgr.close()
    } finally {
      store.close()
    }
  })

  it('fixes P0/P1 E2E findings: pnpm sandbox env, static typecheck acceptance, shell-blind scoping, observe-skip ledger, boss-reject halt & .env.example read', async () => {
    // P0-1: buildSandboxChildEnv disables pnpm v11 verifyDepsBeforeRun auto-reinstall inside sandboxed worktrees
    const sbEnv = buildSandboxChildEnv({ PATH: '/usr/bin' }, '/tmp/sb-1')
    expect(sbEnv['pnpm_config_verify_deps_before_run']).toBe('false')
    expect(sbEnv['pnpm_config_manage_package_manager_versions']).toBe('false')

    // P0-2A: static compiler check (pnpm typecheck / tsc) passes when code changed, while 0-diff or vacuous echo stays non_discriminative
    const mkContract = (command: string): AcceptanceContract => ({
      items: [{ id: 'tc', criterion: '类型检查通过', command, required: true }],
      commands: [], protectedPaths: [], frozenHashes: {}, frozenHash: 'h', frozenAt: '2026-12-18T00:00:00Z', maxReworkRounds: 2,
      baselineProbes: [{ command, exitCode: 0, discriminative: false, outputTail: '' }],
    })
    const tcChanged = buildAcceptanceReport({ contract: mkContract('pnpm typecheck'), round: 1, commandResults: [{ command: 'pnpm typecheck', exitCode: 0, outputTail: '' }], changedFiles: ['src/a.ts'], at: '2026-12-18T00:01:00Z' })
    expect(tcChanged.overall).toBe('pass')
    const tcNoDiff = buildAcceptanceReport({ contract: mkContract('pnpm typecheck'), round: 1, commandResults: [{ command: 'pnpm typecheck', exitCode: 0, outputTail: '' }], changedFiles: [], at: '2026-12-18T00:01:00Z' })
    expect(tcNoDiff.overall).toBe('unmeasured')
    const vacuous = buildAcceptanceReport({ contract: mkContract('echo ok'), round: 1, commandResults: [{ command: 'echo ok', exitCode: 0, outputTail: 'ok' }], changedFiles: ['src/a.ts'], at: '2026-12-18T00:01:00Z' })
    expect(vacuous.overall).toBe('unmeasured')

    // Plan A: Git worktree with complete gitDirty+untracked observes ordinary bash (including cd app && tsc), catches rogue writes as deny, and keeps true blind spots (.gitignore/git-mutate/outside-write/non-git) as unmeasured(shell-blind)
    const repo = mkTmp('v7-cp-')
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo, stdio: 'ignore' })
    writeFileSync(join(repo, 'a.ts'), 'export const a = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
    writeFileSync(join(repo, 'a.ts'), 'export const a = 2\n', 'utf8')
    const cpPkg = await loadDepositPackage(join(process.cwd(), 'deposits', 'verify-changed-paths'))
    const runCp = async (bashCmd: string, workDir = repo) => {
      const metrics: ModuleInvocationMetric[] = []
      const handlers = new Map<string, (ev: unknown) => Promise<unknown> | unknown>()
      const ext = buildDepositExtension(
        { id: 'verify.changed-paths', name: 'verify.changed-paths', kind: 'deposit', stage: 'enforce', path: '', hooks: ['tool_call', 'agent_before_settle'], hasCases: true },
        cpPkg, m => metrics.push(m), { taskId: 'tk-cp', workDir, declaredPaths: ['a.ts'] },
      )!
      ;(typeof ext === 'function' ? ext : ext.factory)({ on: (n: string, cb: (ev: unknown) => unknown) => { handlers.set(n, cb) } } as never)
      await handlers.get('tool_call')!({ toolName: 'edit', toolCallId: 'e1', input: { path: 'a.ts' } })
      await handlers.get('tool_call')!({ toolName: 'bash', toolCallId: 'b1', input: { command: bashCmd } })
      await handlers.get('agent_before_settle')!({})
      return metrics[0]
    }
    expect((await runCp('npx vitest run tests/a.spec.ts && pnpm typecheck'))?.outcome).toBe('allow')
    expect((await runCp('cd app && ./node_modules/.bin/tsc --noEmit 2>/dev/null'))?.outcome).toBe('allow')
    expect((await runCp("echo '*.ts' >> .gitignore"))?.outcome).toBe('unmeasured')
    expect((await runCp('git update-index --assume-unchanged a.ts'))?.outcome).toBe('unmeasured')
    expect((await runCp('echo leak > ../escape.ts'))?.outcome).toBe('unmeasured')
    // Undeclared file written inside worktree is physically caught as deny (not unmeasured)
    writeFileSync(join(repo, 'rogue.ts'), 'export const x = 1\n', 'utf8')
    expect((await runCp('echo ok'))?.outcome).toBe('deny')
    rmSync(join(repo, 'rogue.ts'), { force: true })
    // Non-Git directory still enforces shell-blind even for benign commands
    const nonGit = mkTmp('v7-cp-nongit-')
    expect((await runCp('npx vitest run', nonGit))?.outcome).toBe('unmeasured')
    // Gate itself refuses to trust gitWorktreeObserved=true if git surfaces are missing
    expect(evaluateChangedPaths({
      declaredPaths: ['a.ts'], sessionDiffPaths: ['a.ts'], gitDirtyPaths: null, untrackedPaths: null,
      gitWorktreeObserved: true, toolCalls: [{ tool: 'bash', hasDiff: false }],
    })).toMatchObject({ kind: 'unmeasured', cause: 'shell-blind' })

    // P0-2C: observe-mode intentional skip does not poison RSI ledger or problem clusters
    const obsEvents = [{
      v: 1 as const, seq: 1, id: 'm-1', at: '2026-12-18T00:00:00Z', stream: 'ticket:tk-1' as const, type: 'module.invoked' as const,
      source: { kind: 'system' as const, ref: 'test' }, evidence: [], taint: 'trusted' as const,
      payload: { moduleId: 'verify.diff-review', stage: 'observe', hook: 'agent_before_settle', outcome: 'unmeasured', reason: 'observe 模式仅记录 Stage 0/1 确定性指标，跳过 Stage 3 LLM 复核', durationMs: 0 },
    }]
    const led = await computeModuleLedger({ events: obsEvents })
    expect(led.items[0]!.unmeasuredCount).toBe(0)
    expect(led.items[0]!.recommendation).toBe('keep')
    expect(clusterProblemEvents(obsEvents, { mode: 'e2e', minSeen: 1, minDistinctDays: 1 })).toHaveLength(0)

    // P0-3: after boss rejects a ruling, worker-guard immediately blocks follow-up bash retries & skips verifyCommands on 0-diff
    const gDir = mkTmp('v7-guard-')
    const gStore = new StateStore(join(gDir, 's.sqlite'))
    try {
      ensureSpineSchema(gStore.db)
      const gBus = new RuntimeEventBus()
      const gApp = createSpineAppender(gStore, createSpineFlusher(gStore.db, createGitShardSink({ dir: join(gDir, 'm'), lock: new GitRepoLock() })))
      const gRulings = new RulingManager(gStore, gApp, gBus)
      let verifyExecs = 0
      const verifyResults: Array<{ command: string; exitCode: number | null; outputTail: string }> = []
      const gExt = createWorkerGuardExtension({
        task: { id: 'tk-rej', mode: 'coding', editMode: 'in-place', title: 't', prompt: 'p', workDir: gDir, status: 'running', createdAt: '2026-12-18T00:00:00Z' },
        approvalMode: 'smart-auto', verifyCommands: ['pnpm typecheck'],
        sandboxOps: { exec: async () => { verifyExecs += 1; return { exitCode: 0 } } } as never,
        signal: new AbortController().signal, bus: gBus, rulings: gRulings, patches: [], verifyResults, setStatus: () => {},
      })
      const gHandlers = new Map<string, (ev: unknown) => Promise<unknown> | unknown>()
      ;(typeof gExt === 'function' ? gExt : gExt.factory)({ on: (n: string, cb: (ev: unknown) => unknown) => { gHandlers.set(n, cb) } } as never)
      const p1 = gHandlers.get('tool_call')!({ toolName: 'bash', toolCallId: 'c1', input: { command: 'rm -rf /tmp/never' } })
      await new Promise(r => setTimeout(r, 10))
      const pending = gRulings.list({ status: 'pending' })
      expect(pending).toHaveLength(1)
      gRulings.resolve(pending[0]!.id, { decision: 'reject', note: 'stop' })
      const r1 = await p1 as { block?: boolean; reason?: string }
      expect(r1.block).toBe(true)
      expect(r1.reason).toContain('严禁重试')
      const r2 = await gHandlers.get('tool_call')!({ toolName: 'bash', toolCallId: 'c2', input: { command: 'rm -rf /tmp/retry' } }) as { block?: boolean }
      expect(r2.block).toBe(true)
      expect(gRulings.list()).toHaveLength(1)
      await gHandlers.get('agent_before_settle')!({})
      expect(verifyExecs).toBe(0)
    } finally { gStore.close() }

    // P1-2: .env.example / .env.sample / .env.template readable, while .env / .env.local and writes to .env.example stay hard-blocked with no-retry guidance + worker-guard repeat escalation
    expect(checkReadonlyToolGuard('read', { path: '.env.example' }, gDir, false)).toBeUndefined()
    expect(checkReadonlyToolGuard('read', { path: '.env.sample' }, gDir, false)).toBeUndefined()
    const envBlock = checkReadonlyToolGuard('read', { path: '.env' }, gDir, false)
    expect(envBlock).toContain('硬红线')
    expect(envBlock).toContain('严禁重试')
    expect(checkReadonlyToolGuard('read', { path: '.env.local' }, gDir, false)).toContain('硬红线')
    expect(isHardRedline('write', { path: '.env.example' }, gDir)).toContain('硬红线')

    const roStore = new StateStore(join(mkTmp('v7-ro-redline-'), 's.sqlite'))
    try {
      ensureSpineSchema(roStore.db)
      const roBus = new RuntimeEventBus()
      const roApp = createSpineAppender(roStore, createSpineFlusher(roStore.db, createGitShardSink({ dir: join(mkTmp('v7-ro-m-'), 'm'), lock: new GitRepoLock() })))
      const roExt = createWorkerGuardExtension({
        task: { id: 'tk-ro', mode: 'readonly', editMode: 'readonly', title: 'r', prompt: 'p', workDir: gDir, status: 'running', createdAt: '2026-12-18T00:00:00Z' },
        approvalMode: 'smart-auto', verifyCommands: [], signal: new AbortController().signal, bus: roBus,
        rulings: new RulingManager(roStore, roApp, roBus), patches: [], verifyResults: [], setStatus: () => {},
      })
      const roH = new Map<string, (ev: unknown) => Promise<unknown> | unknown>()
      ;(typeof roExt === 'function' ? roExt : roExt.factory)({ on: (n: string, cb: (ev: unknown) => unknown) => { roH.set(n, cb) } } as never)
      const b1 = await roH.get('tool_call')!({ toolName: 'read', toolCallId: 'r1', input: { path: '.env' } }) as { block?: boolean; reason?: string }
      const b2 = await roH.get('tool_call')!({ toolName: 'read', toolCallId: 'r2', input: { path: '.env' } }) as { block?: boolean; reason?: string }
      expect(b1.block).toBe(true)
      expect(b1.reason).toContain('严禁重试')
      expect(b2.block).toBe(true)
      expect(b2.reason).toContain('硬红线重复拦截 #2')
      const te = await roH.get('turn_end')!({}) as { entries?: Array<{ customType?: string }> } | undefined
      expect(te?.entries?.[0]?.customType).toBe('redline_halt_nudge')
      expect(await roH.get('turn_end')!({})).toBeUndefined()
    } finally { roStore.close() }
  })

  it('resolves omitted workspaceId deterministically from unique title/prompt mention (T1 cross-workspace routing)', async () => {
    const wsA = { id: 'dsh-secretary', repository: '/tmp/dsh-secretary', baseBranch: 'v3-pi-core', branchPrefix: 'sec/', isolation: 'I2' as const }
    const wsB = { id: 'ohs-report', repository: '/tmp/ohs-report', baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2' as const }
    const list = [wsA, wsB]
    expect(resolveWorkspaceForText(list, { title: '只读侦察', prompt: '帮我看看ohs-report这个项目的入口' })?.id).toBe('ohs-report')
    expect(resolveWorkspaceForText(list, { title: '分析 ohs-report 结构', prompt: '对比 dsh-secretary，只改 ohs-report' })?.id).toBe('ohs-report')
    expect(resolveWorkspaceForText(list, { title: '双仓对比', prompt: '对比 dsh-secretary 和 ohs-report 的测试框架' })?.id).toBe('dsh-secretary')
    expect(resolveWorkspaceForText(list, { explicitId: 'dsh-secretary', prompt: '帮我看 ohs-report' })?.id).toBe('dsh-secretary')
    expect(resolveWorkspaceForText(list, { explicitId: 'missing-repo', prompt: '帮我看 ohs-report' })).toBeUndefined()
    expect(resolveWorkspaceForText(list, { cwd: '/tmp/custom', prompt: '帮我看 ohs-report' })?.id).toBe('dsh-secretary')

    const dir = mkTmp('v7-ws-route-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      ensureSpineSchema(store.db)
      const bus = new RuntimeEventBus()
      const appender = createSpineAppender(store, createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() })))
      const repoA = mkTmp('v7-repo-a-'), repoB = mkTmp('v7-repo-b-')
      const settings = SettingsSchema.parse({
        workspaces: [
          { id: 'dsh-secretary', repository: repoA, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place' },
          { id: 'ohs-report', repository: repoB, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place' },
        ],
      })
      const mgr = new DirectThreadManager({
        store, appender, bus, stateDir: dir, sessionsDir: join(dir, 'sessions'), providers: await ProviderManager.create(dir),
        rulings: new RulingManager(store, appender, bus), attachments: new AttachmentStore(dir),
        getSettings: () => settings,
      })
      const th = await mgr.create({ title: '调研入口', promptHint: '请查看 ohs-report 的前端目录' })
      expect(th.workspaceId).toBe('ohs-report')
      expect(th.workDir).toBe(repoB)
      await mgr.close()
    } finally { store.close() }
  })

  it('fixes Dogfood R1 P0/P1 findings: receipt mode feed delivery card, read EOF probe non-error, and workspace brief extraction', async () => {
    // F1: receipt mode appends delivery feed card for background completed/failed tasks, skipping inline-delivered tasks
    const bus = new RuntimeEventBus()
    const feed: Array<{ kind: string; taskId?: string; text: string }> = []
    const unsub = attachHostEventWiring({
      bus,
      tasks: { list: () => [] } as never,
      rulings: { list: () => [] } as never,
      workItems: { linkTask: () => undefined, findByTask: () => undefined, create: () => ({ id: 'wi-1' }), linkRuling: () => undefined, syncFromState: () => undefined } as never,
      briefing: { trackTask: () => undefined, trackRuling: () => undefined, onRulingDecided: () => undefined, onTaskFinished: () => undefined } as never,
      getBriefingMode: () => 'receipt',
      isInlineDelivered: id => id === 'tk-inline',
      appendFeed: e => { feed.push({ kind: e.kind, taskId: e.taskId, text: e.text }) },
    })
    bus.emit('task.completed', { id: 'tk-bg', mode: 'readonly', title: '查项目', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'completed', createdAt: '2026-12-18T00:00:00Z', delivery: { summary: '一切正常', changedFiles: [], patches: [], verifyResults: [], durationMs: 1200 } })
    bus.emit('task.completed', { id: 'tk-inline', mode: 'readonly', title: '内联', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'completed', createdAt: '2026-12-18T00:00:00Z', delivery: { summary: 'ok', changedFiles: [], patches: [], verifyResults: [], durationMs: 200 } })
    bus.emit('task.failed', { id: 'tk-fail', mode: 'coding', title: '修 Bug', prompt: 'p', workDir: '/tmp', editMode: 'worktree', status: 'failed', error: '429 rate limit', createdAt: '2026-12-18T00:00:00Z' })
    unsub()
    expect(feed.map(f => f.taskId)).toEqual(['tk-bg', 'tk-fail'])
    expect(feed.every(f => f.kind === 'delivery')).toBe(true)

    // F4: budgeted read returns non-error total-lines hint on offset beyond EOF (preventing circuit breaker kill)
    const rDir = mkTmp('v7-eof-read-')
    writeFileSync(join(rDir, 'sample.ts'), 'line1\nline2\nline3\n', 'utf8')
    const readTool = createBudgetedReadToolDefinition(rDir, 'readonly')
    const eofRes = await readTool.execute('call-1', { path: 'sample.ts', offset: 9999 }, undefined, undefined, undefined as never)
    expect((eofRes.content[0] as { text?: string })?.text).toContain('beyond end of file')
    await expect(readTool.execute('call-2', { path: 'missing.ts' }, undefined, undefined, undefined as never)).rejects.toThrow()

    // Workspace brief extracts description from pyproject.toml & package.json
    const pyDir = mkTmp('v7-ws-py-')
    writeFileSync(join(pyDir, 'pyproject.toml'), '[project]\nname = "ehs-eval"\ndescription = "职业卫生评价底座"\n', 'utf8')
    expect(readWorkspaceBrief(pyDir)).toBe('职业卫生评价底座')
    const jsDir = mkTmp('v7-ws-js-')
    writeFileSync(join(jsDir, 'package.json'), JSON.stringify({ description: 'Personal secretary backend' }), 'utf8')
    expect(readWorkspaceBrief(jsDir)).toBe('Personal secretary backend')

    // Readonly find annotates (NL) line counts for regular text files while skipping .env*
    writeFileSync(join(rDir, '.env'), 'SECRET=1\n', 'utf8')
    const roFind = createBudgetedSearchToolDefinitions(rDir, 'readonly')[1]!
    const findOut = await roFind.execute('find-1', { pattern: '*' }, undefined, undefined, undefined as never)
    const findText = (findOut.content[0] as { text?: string })?.text ?? ''
    expect(findText).toContain('sample.ts (3L)')
    expect(findText).not.toMatch(/\.env\s*\(\d+L\)/)
  })
})
