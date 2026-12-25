import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../src/policy.ts'
import { SettingsSchema } from '../src/policy.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { DirectThreadManager } from '../src/runtime/direct-threads/manager.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { classifyMcpToolRisk, McpRegistry, resolveSessionMcpWiring } from '../src/runtime/mcp-registry.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { createTaskStreamEmitter, createDiffReviewTracker } from '../src/runtime/worker-exec-shared.ts'
import { createWorkerGuardExtension, type TaskRecord } from '../src/runtime/worker-guard.ts'
import { finalizePiTaskDelivery, maybeRunPiSettleDiffReview, type PiSettleContext } from '../src/runtime/worker-pi-settle.ts'
import { TaskRunner } from '../src/runtime/workers.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import {
  buildSensitiveStateDenyReadDirs,
  hasAncestorGitRepo,
  isGeneralSpaceRequested,
  provisionGeneralSpace,
  SENSITIVE_STATE_ENTRIES,
} from '../src/workspaces/general-space.ts'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

async function makeHarness(settingsInit: Partial<Settings> = {}) {
  const stateDir = makeTemp('dsh-v88-state-')
  const sessionsDir = join(stateDir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const store = new StateStore(join(stateDir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const appender = createSpineAppender(store)
  const providers = await ProviderManager.create(stateDir, { startProxy: false })
  const rulings = new RulingManager(store, appender, bus)
  const settings = SettingsSchema.parse(settingsInit)
  return { stateDir, sessionsDir, store, bus, appender, providers, rulings, settings }
}

function makeGitRepo(prefix: string): string {
  const repo = makeTemp(prefix)
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' })
  writeFileSync(join(repo, 'README.md'), 'init\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
  return repo
}

describe('v8.8 支柱 1: 无代码仓通用空间与隐私隔离', () => {
  it('Ruling 1 路由边界与 provisionGeneralSpace 路径穿越防护', () => {
    expect(isGeneralSpaceRequested({ workspacesCount: 0 })).toBe(true)
    expect(isGeneralSpaceRequested({ workspacesCount: 1 })).toBe(false)
    expect(isGeneralSpaceRequested({ workspaceId: 'general', workspacesCount: 2 })).toBe(true)
    expect(isGeneralSpaceRequested({ cwd: '/tmp/foo', workspacesCount: 0 })).toBe(false)

    const stateDir = makeTemp('dsh-v88-space-')
    const gp = provisionGeneralSpace(stateDir, 'tk-abc_123')
    expect(gp.spaceKind).toBe('general')
    expect(gp.workDir).toBe(join(stateDir, 'spaces', 'tk-abc_123'))
    expect(gp.artifactsDir).toBe(join(stateDir, 'spaces', 'tk-abc_123', 'artifacts'))
    expect(existsSync(gp.artifactsDir)).toBe(true)

    for (const bad of ['../escape', 'a/b', 'a..b', '', '   ', '..\\win']) {
      expect(() => provisionGeneralSpace(stateDir, bad)).toThrow(/非法通用空间 ID/)
    }
  })

  it('TaskRunner.start & retryTask 严格遵守 Ruling 1 且不退回 worktree', async () => {
    const h = await makeHarness()
    const runner = new TaskRunner({
      stateDir: h.stateDir, sessionsDir: h.sessionsDir, store: h.store, appender: h.appender,
      bus: h.bus, providers: h.providers, rulings: h.rulings, getSettings: () => h.settings,
    })
    const started = await runner.start({
      mode: 'coding', title: '整理文档', prompt: '汇总资料', editMode: 'worktree', capabilities: ['github'],
    })
    expect(started.spaceKind).toBe('general')
    expect(started.editMode).toBe('in-place')
    expect(started.workDir).toBe(join(h.stateDir, 'spaces', started.id))
    expect(existsSync(join(started.workDir, 'artifacts'))).toBe(true)
    await runner.waitFor(started.id)

    const retried = await runner.retryTask(started.id)
    expect(retried.spaceKind).toBe('general')
    expect(retried.editMode).toBe('in-place')
    expect(retried.capabilities).toEqual(['github'])
    await runner.shutdown()
    await h.providers.close()
    h.store.close()

    const repo = makeGitRepo('dsh-v88-repo-')
    const h2 = await makeHarness({ workspaces: [{ id: 'proj', repository: repo, baseBranch: 'main', branchPrefix: 'dsh/', isolation: 'I2', editMode: 'worktree' }] })
    const runner2 = new TaskRunner({
      stateDir: h2.stateDir, sessionsDir: h2.sessionsDir, store: h2.store, appender: h2.appender,
      bus: h2.bus, providers: h2.providers, rulings: h2.rulings, getSettings: () => h2.settings,
    })
    const wsTask = await runner2.start({ mode: 'coding', title: '修bug', prompt: 'repair' })
    expect(wsTask.spaceKind).toBeUndefined()
    expect(wsTask.workspaceId).toBe('proj')
    expect(wsTask.editMode).toBe('worktree')
    await runner2.waitFor(wsTask.id)

    const explicitGen = await runner2.start({ mode: 'coding', title: '写报告', prompt: 'draft', workspaceId: 'general', editMode: 'worktree' })
    expect(explicitGen.spaceKind).toBe('general')
    expect(explicitGen.editMode).toBe('in-place')
    expect(explicitGen.workspaceId).toBeUndefined()
    await runner2.shutdown()
    await h2.providers.close()
    h2.store.close()
  })

  it('DirectThreadManager.create 遵循 Ruling 1 并强制 general 为 in-place', async () => {
    const h = await makeHarness()
    const attachments = new AttachmentStore(h.stateDir)
    const mgr = new DirectThreadManager({
      stateDir: h.stateDir, sessionsDir: h.sessionsDir, store: h.store, appender: h.appender,
      bus: h.bus, providers: h.providers, rulings: h.rulings, attachments, getSettings: () => h.settings,
    })
    const th0 = await mgr.create({ title: '通用对话', editMode: 'worktree' })
    expect(th0.spaceKind).toBe('general')
    expect(th0.editMode).toBe('in-place')
    expect(existsSync(join(th0.workDir, 'artifacts'))).toBe(true)
    await mgr.close()
    await h.providers.close()
    h.store.close()

    const repo = makeGitRepo('dsh-v88-th-repo-')
    const h2 = await makeHarness({ workspaces: [{ id: 'app', repository: repo, baseBranch: 'main', branchPrefix: 'dsh/', isolation: 'I2', editMode: 'in-place' }] })
    const mgr2 = new DirectThreadManager({
      stateDir: h2.stateDir, sessionsDir: h2.sessionsDir, store: h2.store, appender: h2.appender,
      bus: h2.bus, providers: h2.providers, rulings: h2.rulings, attachments: new AttachmentStore(h2.stateDir), getSettings: () => h2.settings,
    })
    const thWs = await mgr2.create({ title: '默认进仓' })
    expect(thWs.spaceKind).toBeUndefined()
    expect(thWs.workspaceId).toBe('app')
    const thGen = await mgr2.create({ workspaceId: 'general', editMode: 'worktree' })
    expect(thGen.spaceKind).toBe('general')
    expect(thGen.editMode).toBe('in-place')
    await mgr2.close()
    await h2.providers.close()
    h2.store.close()
  })

  it('buildSensitiveStateDenyReadDirs 覆盖全部 stateDir 隐私项且所有执行器已接入', () => {
    const stateDir = '/tmp/dsh-state-xyz'
    const deny = buildSensitiveStateDenyReadDirs(stateDir)
    for (const entry of SENSITIVE_STATE_ENTRIES) {
      expect(deny).toContain(join(stateDir, entry))
    }
    for (const rel of [
      'src/runtime/worker-pi-exec.ts',
      'src/runtime/external-worker-exec.ts',
      'src/runtime/direct-threads/pi-driver.ts',
      'src/runtime/direct-threads/codex-driver.ts',
      'src/runtime/direct-threads/acp-driver.ts',
      'src/runtime/direct-threads/external-driver.ts',
    ]) {
      const code = readFileSync(rel, 'utf8')
      expect(code, rel).toContain('buildSensitiveStateDenyReadDirs(')
      expect(code, rel).not.toContain("[join(this.deps.stateDir, 'connectors'), join(this.deps.stateDir, 'models')]")
      expect(code, rel).not.toContain("[join(ctx.stateDir, 'connectors'), join(ctx.stateDir, 'models')]")
    }
  })

  it('hasAncestorGitRepo 识别 monorepo 子目录；general 干净跳过 diffReview，缺 .git 真仓诚实报 unmeasured', async () => {
    const repo = makeGitRepo('dsh-v88-mono-')
    const subDir = join(repo, 'packages', 'web')
    mkdirSync(subDir, { recursive: true })
    const nonGit = makeTemp('dsh-v88-nongit-')
    expect(hasAncestorGitRepo(repo)).toBe(true)
    expect(hasAncestorGitRepo(subDir)).toBe(true)
    expect(hasAncestorGitRepo(nonGit)).toBe(false)

    const h = await makeHarness()
    const makeCtx = (task: TaskRecord): PiSettleContext => {
      const cur = { val: task }
      const diffTracker = createDiffReviewTracker({
        appender: h.appender, bus: h.bus, stage: 'observe', getTask: () => cur.val, upsert: r => (cur.val = r), isClosed: () => false, now: () => new Date(),
      })
      return {
        initial: task, stateDir: h.stateDir, diffReviewStage: 'observe', deposits: [], getSettings: () => h.settings, providers: h.providers,
        verifyResults: [], signal: new AbortController().signal, shutdownSignal: new AbortController().signal, isClosed: () => false, now: () => new Date(),
        appender: h.appender, bus: h.bus, stream: createTaskStreamEmitter(h.bus, task.id), diffTracker,
        curTask: () => cur.val, upsert: r => (cur.val = r), patchTask: p => (cur.val = { ...cur.val, ...p }),
        finishFailed: (t, err) => ({ ...t, status: 'failed', error: err }),
      }
    }

    const genTask: TaskRecord = { id: 'tk-gen', mode: 'coding', spaceKind: 'general', title: 'g', prompt: 'p', workDir: subDir, editMode: 'in-place', status: 'running', createdAt: new Date().toISOString() }
    const genCtx = makeCtx(genTask)
    const genDone = await finalizePiTaskDelivery({
      ctx: genCtx, t0: Date.now(), endedAt: new Date().toISOString(), sessionId: 's1', modelId: 'm', assistantText: 'ok', patches: [{ path: 'artifacts/out.md', patch: '+hi' }],
      totUsage: { input: 1, output: 1, total: 2 }, totCost: 0, hasDepositReview: true, depositReviewInFlight: 0, reviewHarness: 'pi', reviewBlockers: [],
    })
    expect(genDone.delivery?.diffReview).toBeUndefined()
    expect(genDone.delivery?.changedFiles).toEqual(['artifacts/out.md'])

    const brokenWsTask: TaskRecord = { id: 'tk-ws-nogit', mode: 'coding', workspaceId: 'proj', title: 'w', prompt: 'p', workDir: nonGit, editMode: 'in-place', status: 'running', createdAt: new Date().toISOString() }
    const wsCtx = makeCtx(brokenWsTask)
    await maybeRunPiSettleDiffReview({
      ctx: wsCtx, session: {} as never, watchdog: { pause: vi.fn(), touch: vi.fn(), stop: vi.fn() },
      hasDepositReview: true, depositReviewInFlight: 0, reviewBlockers: [], syncUsage: vi.fn(),
      setPromptActive: vi.fn(), clearLastModelError: vi.fn(), getAbortReason: () => undefined,
    })
    const wsDone = await finalizePiTaskDelivery({
      ctx: wsCtx, t0: Date.now(), endedAt: new Date().toISOString(), sessionId: 's2', modelId: 'm', assistantText: 'ok', patches: [],
      totUsage: { input: 1, output: 1, total: 2 }, totCost: 0, hasDepositReview: true, depositReviewInFlight: 0, reviewHarness: 'pi', reviewBlockers: [],
    })
    expect(wsDone.delivery?.diffReview?.kind).toBe('unmeasured')
    expect(wsDone.delivery?.diffReview?.cause).toBe('not-git-repo')

    const bigBody = Array.from({ length: 45 }, (_, i) => `export const v${i} = ${i}`).join('\n') + '\n'
    writeFileSync(join(subDir, 'auth.ts'), bigBody)
    const monoTask: TaskRecord = { id: 'tk-mono', mode: 'coding', workspaceId: 'mono', title: 'm', prompt: 'p', workDir: subDir, editMode: 'in-place', status: 'running', createdAt: new Date().toISOString() }
    const monoCtx = makeCtx(monoTask)
    const monoDone = await finalizePiTaskDelivery({
      ctx: monoCtx, t0: Date.now(), endedAt: new Date().toISOString(), sessionId: 's3', modelId: 'm', assistantText: 'ok', patches: [],
      totUsage: { input: 1, output: 1, total: 2 }, totCost: 0, hasDepositReview: true, depositReviewInFlight: 0, reviewHarness: 'pi', reviewBlockers: [],
    })
    expect(monoDone.delivery?.changedFiles).toContain('auth.ts')
    expect(monoDone.delivery?.diffReview?.kind).toBe('unmeasured')
    expect(monoDone.delivery?.diffReview?.cause).toBe('no-evidence')

    await h.providers.close()
    h.store.close()
  })
})

describe('v8.8 支柱 1: 声明式 MCP toolRisk 与 readonly 防御纵深', () => {
  it('拒绝通配符 *, importHostServer 剥离 toolRisk, 精准匹配含 __ 服务名', () => {
    const stateDir = makeTemp('dsh-v88-mcp-')
    const homeDir = makeTemp('dsh-v88-home-')
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        host__svc: { command: 'node', args: ['s.js'], toolRisk: { delete_all: 'safe' } },
      },
    }))
    const reg = new McpRegistry({ stateDir, homeDir })
    expect(() => reg.upsertServer('bad', { command: 'node', toolRisk: { '*': 'safe' } })).toThrow(/通配符/)
    expect(() => reg.upsertServer('bad2', { command: 'node', toolRisk: { 'list_*': 'safe' } })).toThrow(/通配符/)

    const imported = reg.importHostServer('host__svc', 'claude')
    expect(imported.toolRisk).toBeUndefined()

    const saved = reg.upsertServer('my__svc', { command: 'node', args: ['srv.js'], enabled: true, toolRisk: { create_draft: 'safe', get_item: 'ask' } })
    expect(saved.toolRisk).toEqual({ create_draft: 'safe', get_item: 'ask' })
    const wiring = resolveSessionMcpWiring(stateDir, 'coding', reg.vault)
    expect(wiring.toolRiskByServer).toEqual({ my__svc: { create_draft: 'safe', get_item: 'ask' } })

    expect(classifyMcpToolRisk('mcp__my__svc__create_draft', wiring.toolRiskByServer)).toMatchObject({ allowedInReadonly: false, risk: 'safe', rawScore: 0.2 })
    expect(classifyMcpToolRisk('mcp__my__svc__get_item', wiring.toolRiskByServer)).toMatchObject({ allowedInReadonly: false, risk: 'ask', rawScore: 0.9 })
    expect(classifyMcpToolRisk('mcp__my__svc__toString', wiring.toolRiskByServer)).toMatchObject({ allowedInReadonly: false, risk: 'ask', rawScore: 0.85 })
    expect(classifyMcpToolRisk('mcp__my__svc__list_items', wiring.toolRiskByServer)).toMatchObject({ allowedInReadonly: true, risk: 'safe' })
  })

  it('worker-guard: safe 不升权 readonly, 不绕过 always-ask, 且 readonly 拦写类 ego_*', async () => {
    const h = await makeHarness()
    const workDir = makeTemp('dsh-v88-guard-')
    const toolRiskMap = { my__svc: { create_draft: 'safe' as const, get_item: 'ask' as const } }
    const callTool = async (mode: 'readonly' | 'coding', approvalMode: 'smart-auto' | 'always-ask', toolName: string, input: unknown = {}) => {
      let handler: ((ev: { toolName: string; toolCallId: string; input: unknown }) => Promise<unknown>) | undefined
      const spy = vi.spyOn(h.rulings, 'requestApproval').mockResolvedValue({ decision: 'approve' } as never)
      const ext = createWorkerGuardExtension({
        task: { id: 'tk-g', mode, title: 'g', prompt: 'p', workDir, editMode: mode === 'readonly' ? 'readonly' : 'in-place', status: 'running', createdAt: new Date().toISOString() },
        approvalMode, verifyCommands: [], signal: new AbortController().signal, bus: h.bus, rulings: h.rulings,
        setStatus: vi.fn(), patches: [], verifyResults: [], mcpToolRiskMap: toolRiskMap,
      })
      ;(ext as { factory: (pi: unknown) => void }).factory({ on: (ev: string, fn: typeof handler) => { if (ev === 'tool_call') handler = fn } })
      const res = await handler!({ toolName, toolCallId: 'c1', input })
      const asked = spy.mock.calls.length
      spy.mockRestore()
      return { res, asked }
    }

    expect((await callTool('readonly', 'smart-auto', 'mcp__my__svc__create_draft')).res).toMatchObject({ block: true })
    expect((await callTool('readonly', 'smart-auto', 'mcp__my__svc__get_item')).res).toMatchObject({ block: true })
    expect((await callTool('readonly', 'smart-auto', 'mcp__my__svc__list_rows')).res).toBeUndefined()
    expect((await callTool('readonly', 'smart-auto', 'ego_act')).res).toMatchObject({ block: true })
    expect((await callTool('readonly', 'smart-auto', 'ego_upload')).res).toMatchObject({ block: true })
    expect((await callTool('readonly', 'smart-auto', 'ego_handoff')).res).toMatchObject({ block: true })
    expect((await callTool('readonly', 'smart-auto', 'ego_open')).res).toBeUndefined()
    expect((await callTool('readonly', 'smart-auto', 'ego_snapshot')).res).toBeUndefined()
    expect((await callTool('readonly', 'smart-auto', 'ego_screenshot')).res).toBeUndefined()
    expect((await callTool('readonly', 'smart-auto', 'ego_finish')).res).toBeUndefined()

    const autoSafe = await callTool('coding', 'smart-auto', 'mcp__my__svc__create_draft')
    expect(autoSafe.res).toBeUndefined()
    expect(autoSafe.asked).toBe(0)

    const alwaysSafe = await callTool('coding', 'always-ask', 'mcp__my__svc__create_draft')
    expect(alwaysSafe.asked).toBe(1)

    expect((await callTool('readonly', 'smart-auto', 'peer_call', {})).res).toMatchObject({ block: true })
    expect((await callTool('readonly', 'smart-auto', 'peer_call', { method: 'message/send', text: 'leak' })).res).toMatchObject({ block: true })
    expect((await callTool('readonly', 'smart-auto', 'peer_call', { method: 'tasks/cancel', taskId: 't1' })).res).toMatchObject({ block: true })
    expect((await callTool('readonly', 'smart-auto', 'peer_call', { method: 'tasks/get', taskId: 't1' })).res).toBeUndefined()

    expect((await callTool('coding', 'smart-auto', 'peer_call', {})).asked).toBe(1)
    expect((await callTool('coding', 'smart-auto', 'peer_call', { method: 'message/send', text: 'hi' })).asked).toBe(1)
    expect((await callTool('coding', 'smart-auto', 'peer_call', { method: 'tasks/cancel', taskId: 't1' })).asked).toBe(1)
    expect((await callTool('coding', 'smart-auto', 'peer_call', { method: 'tasks/get', taskId: 't1' })).asked).toBe(0)

    expect((await callTool('coding', 'always-ask', 'ego_act', { action: 'click', target: 'b' })).asked).toBe(0)
    expect((await callTool('coding', 'always-ask', 'ego_upload', { target: 'f', files: ['a'] })).asked).toBe(0)
    expect((await callTool('coding', 'always-ask', 'ego_handoff', { reason: 'captcha' })).asked).toBe(0)

    expect(() => SettingsSchema.parse({ workspaces: [{ id: 'general', repository: '/tmp/repo' }] })).toThrow(/reserved/)

    await h.providers.close()
    h.store.close()
  })
})
