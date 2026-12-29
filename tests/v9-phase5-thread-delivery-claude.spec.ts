import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { AssetPolicyStore } from '../src/runtime/asset-policy.ts'
import { runClaudeAdapter } from '../src/runtime/cli-adapters/claude-adapter.ts'
import { buildHarnessParityMatrix } from '../src/runtime/cli-adapters/parity-matrix.ts'
import { finalizeThreadRebaseAfterTurn } from '../src/runtime/direct-threads/delivery-ops.ts'
import { ClaudeDirectDriver } from '../src/runtime/direct-threads/claude-driver.ts'
import { DirectThreadManager } from '../src/runtime/direct-threads/manager.ts'
import type { DirectSessionDriver } from '../src/runtime/direct-threads/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { buildTaskSlotRequirements } from '../src/runtime/subagent-delegation.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { WorkspaceSlotCoordinator } from '../src/runtime/workspace-semaphore.ts'
import { canonicalPath } from '../src/runtime/process-control.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}

function gitSync(args: readonly string[], cwd: string): string {
  return execFileSync('git', [...args], {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' },
  }).trim()
}

function writeExec(dir: string, name: string, body: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!${process.execPath}\n${body}`)
  chmodSync(p, 0o755)
  return p
}

async function waitFor(check: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`)
    await new Promise(r => setTimeout(r, 20))
  }
}

function initGitRepo(): string {
  const repo = makeTempDir('p5-repo-')
  gitSync(['init', '-b', 'main'], repo)
  gitSync(['config', 'user.name', 'Test'], repo)
  gitSync(['config', 'user.email', 'test@example.com'], repo)
  writeFileSync(join(repo, 'app.ts'), 'export const v = 1\nexport const b = 2\nexport const c = 3\n')
  gitSync(['add', '-A'], repo)
  gitSync(['commit', '-m', 'init'], repo)
  return repo
}

async function reqJson<T = Record<string, unknown>>(url: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } })
  return { status: res.status, data: await res.json() as T }
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('Phase 5A: DirectThread delivery parity, shared slots & Claude Code P1', () => {
  it('1. DirectThread delivery parity: batch comments, resolve toggle, rollback, clean & conflict rebase + abort', async () => {
    const stateDir = makeTempDir('p5-dlv-state-'), repo = initGitRepo(), binDir = makeTempDir('p5-dlv-bin-')
    const hangFlag = join(binDir, 'hang.flag')
    const mockClaude = writeExec(binDir, 'mock-claude.mjs', `
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
const hangPath = ${JSON.stringify(hangFlag)}
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.type !== 'user') return
  const text = typeof msg.message?.content === 'string' ? msg.message.content : JSON.stringify(msg.message?.content ?? '')
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-dlv', model: 'claude-sonnet' }) + '\\n')
  if (text.includes('冲突') && fs.existsSync(hangPath)) return
  if (text.includes('修改批注') || text.includes('改成 99')) {
    fs.writeFileSync(path.join(process.cwd(), 'app.ts'), 'export const v = 99\\nexport const b = 2\\nexport const c = 3\\n')
  } else if (text.includes('冲突')) {
    fs.writeFileSync(path.join(process.cwd(), 'app.ts'), 'export const v = 777\\nexport const b = 2\\nexport const c = 3\\n')
  }
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'done', is_error: false, duration_ms: 5 }) + '\\n')
})
`)
    const app = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: SettingsSchema.parse({
        workspaces: [{ id: 'ws', repository: repo, baseBranch: 'main', approvalMode: 'smart-auto' }],
        harnesses: { overrides: { claude: { command: mockClaude } } },
      }),
    })
    try {
      const port = await app.start(0)
      const base = `http://127.0.0.1:${port}`
      const th = await app.threads.create({ workspaceId: 'ws', harness: 'claude', editMode: 'worktree', title: '修复交付链路' })
      expect(th.workDir).not.toBe(repo)
      writeFileSync(join(th.workDir, 'app.ts'), 'export const v = 10\nexport const b = 2\nexport const c = 3\n')
      gitSync(['add', '-A'], th.workDir)
      gitSync(['commit', '-m', 'branch work'], th.workDir)

      // 1a. 批量批注 + checkpoint + 返工完成
      const cRes = await reqJson<{ id: string; reworkCount?: number; comments?: { id: string; resolved?: boolean }[]; checkpoints?: { ref: string; label: string }[] }>(
        `${base}/api/threads/${th.id}/comments`,
        { method: 'POST', body: JSON.stringify({ comments: [{ path: 'app.ts', line: 1, side: 'new', comment: '改成 99' }] }) },
      )
      expect(cRes.status).toBe(202)
      expect(cRes.data.reworkCount).toBe(1)
      expect(cRes.data.comments).toHaveLength(1)
      const cp1 = cRes.data.checkpoints![0]!
      expect(cp1.ref).toContain(`refs/dsh-checkpoints/${th.id}/`)
      await waitFor(() => app.threads.get(th.id)?.status !== 'running')
      expect(app.threads.get(th.id)?.lastError).toBeUndefined()
      expect(app.threads.get(th.id)?.status).toBe('idle')
      expect(readFileSync(join(th.workDir, 'app.ts'), 'utf8')).toContain('v = 99')

      // 1b. 单条批注解决状态切换 + 不存在 404
      const cid = cRes.data.comments![0]!.id
      const patchRes = await reqJson<{ comments?: { id: string; resolved?: boolean; resolvedAt?: string }[] }>(
        `${base}/api/threads/${th.id}/comments/${cid}`,
        { method: 'PATCH', body: JSON.stringify({ resolved: true }) },
      )
      expect(patchRes.status).toBe(200)
      expect(patchRes.data.comments?.[0]?.resolved).toBe(true)
      expect(patchRes.data.comments?.[0]?.resolvedAt).toBeTruthy()
      const missRes = await reqJson(`${base}/api/threads/${th.id}/comments/missing`, { method: 'PATCH', body: JSON.stringify({ resolved: true }) })
      expect(missRes.status).toBe(404)

      // 1c. 检查点回滚恢复到 r1 前状态
      const rbRes = await reqJson<{ ok: boolean; ref: string }>(`${base}/api/threads/${th.id}/rollback`, { method: 'POST', body: JSON.stringify({ ref: cp1.ref }) })
      expect(rbRes.status).toBe(200)
      expect(rbRes.data.ok).toBe(true)
      expect(readFileSync(join(th.workDir, 'app.ts'), 'utf8')).toContain('v = 10')

      // 1d. 主干推进无冲突文件 -> 200 干净变基
      writeFileSync(join(repo, 'other.ts'), 'export const other = true\n')
      gitSync(['add', '-A'], repo)
      gitSync(['commit', '-m', 'main clean commit'], repo)
      const cleanRebase = await reqJson<{ activeRebase?: { baseBranch: string }; checkpoints?: unknown[] }>(
        `${base}/api/threads/${th.id}/rebase-resolve`,
        { method: 'POST', body: '{}' },
      )
      expect(cleanRebase.status).toBe(200)
      expect(cleanRebase.data.activeRebase).toBeUndefined()
      expect(existsSync(join(th.workDir, 'other.ts'))).toBe(true)

      // 1e. 主干修改同文件首行冲突 -> 202 发起解冲突 + finalizeThreadRebaseAfterTurn 自动完成 rebase
      writeFileSync(join(repo, 'app.ts'), 'export const v = 200\nexport const b = 2\nexport const c = 3\n')
      gitSync(['add', '-A'], repo)
      gitSync(['commit', '-m', 'main conflict commit'], repo)
      const conflictRebase = await reqJson<{ activeRebase?: { baseBranch: string } }>(
        `${base}/api/threads/${th.id}/rebase-resolve`,
        { method: 'POST', body: '{}' },
      )
      expect(conflictRebase.status).toBe(202)
      expect(conflictRebase.data.activeRebase?.baseBranch).toBe('main')
      await waitFor(() => {
        const cur = app.threads.get(th.id)
        return Boolean(cur && cur.status === 'idle' && !cur.activeRebase)
      })
      expect(readFileSync(join(th.workDir, 'app.ts'), 'utf8')).toContain('v = 777')
      expect(gitSync(['status', '--porcelain'], th.workDir)).toBe('')

      // 1f. 变基解冲突中被中止 -> finalizeThreadRebaseAfterTurn 安全 rebase --abort 并保留检查点
      writeFileSync(join(repo, 'app.ts'), 'export const v = 300\nexport const b = 2\nexport const c = 3\n')
      gitSync(['add', '-A'], repo)
      gitSync(['commit', '-m', 'main conflict 2'], repo)
      writeFileSync(hangFlag, '1')
      const abortRebase = await reqJson<{ activeRebase?: { baseBranch: string } }>(
        `${base}/api/threads/${th.id}/rebase-resolve`,
        { method: 'POST', body: '{}' },
      )
      expect(abortRebase.status).toBe(202)
      await waitFor(() => app.threads.get(th.id)?.status === 'running')
      expect(await app.threads.abort(th.id)).toBe(true)
      const latestAfterAbort = app.threads.get(th.id)!
      await finalizeThreadRebaseAfterTurn({ threads: app.threads, getSettings: () => app.host.getSettings() }, latestAfterAbort, { aborted: true })
      await waitFor(() => !app.threads.get(th.id)?.activeRebase)
      expect(gitSync(['status', '--porcelain'], th.workDir)).toBe('')
    } finally {
      await app.close()
    }
  }, 25_000)

  it('2. WorkspaceSlotCoordinator cross-stack mutual exclusion, general exemption, cancel & clean queue drain', async () => {
    const dir = makeTempDir('p5-slot-'), wsDir = initGitRepo()
    const store = new StateStore(join(dir, 'state.sqlite')), bus = new RuntimeEventBus()
    ensureSpineSchema(store.db)
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const providers = await ProviderManager.create(dir)
    const rulings = new RulingManager(store, appender, bus)
    const attachments = new AttachmentStore(dir)
    const slots = new WorkspaceSlotCoordinator()
    const settings: Settings = SettingsSchema.parse({ workspaces: [{ id: 'ws', repository: wsDir, baseBranch: 'main', approvalMode: 'smart-auto', maxConcurrentCoding: 1 }] })

    const events: string[] = []
    let releaseTurn1!: () => void
    const startedThreads = new Set<string>()
    const mgr = new DirectThreadManager({
      stateDir: dir, sessionsDir: join(dir, 'sessions'), store, appender, bus, providers, rulings, slots, attachments,
      getSettings: () => settings,
      createDriverOverride: rec => {
        let busy = false
        let turnNum = 0
        const drv: DirectSessionDriver = {
          harness: 'pi', canSteer: false, isBusy: () => busy,
          sendTurn: async inp => {
            busy = true; turnNum += 1; startedThreads.add(rec.id); events.push(`start:${rec.id}:${turnNum}:${inp.prompt}`)
            if (inp.prompt.includes('HOLD_TURN')) await new Promise<void>(r => { releaseTurn1 = r })
            busy = false; events.push(`end:${rec.id}:${turnNum}`)
            return { assistantText: `ok-${turnNum}` }
          },
          abort: async () => { busy = false; releaseTurn1?.(); return true },
          dispose: async () => { busy = false; releaseTurn1?.() },
        }
        return drv
      },
    })
    try {
      const repoKey = `repo:${canonicalPath(wsDir)}`
      const reqs = buildTaskSlotRequirements({ mode: 'coding', editMode: 'in-place', workDir: wsDir, workspaceId: 'ws' }, settings.workspaces[0], () => settings)
      expect(slots.tryAcquireOrEnqueue('task-hold', reqs, { priority: 2, depth: 1, start: () => {}, cancel: () => {} })).toBe(true)

      const thWs = await mgr.create({ workspaceId: 'ws', harness: 'pi', editMode: 'in-place' })
      const thCancel = await mgr.create({ workspaceId: 'ws', harness: 'pi', editMode: 'in-place' })
      const thGeneral = await mgr.create({ spaceKind: 'general', harness: 'pi' })

      // 2a. general space 不受工作区互斥槽限制
      await mgr.sendMessage(thGeneral.id, { text: 'general-fast' })
      await waitFor(() => mgr.get(thGeneral.id)?.status === 'idle' && startedThreads.has(thGeneral.id))

      // 2b. sendMessage 立即返回不阻塞；槽被 Task 占用时 DirectThread 仅排队不启动
      const rWs = await mgr.sendMessage(thWs.id, { text: 'HOLD_TURN' })
      expect(rWs.appliedDelivery).toBe('direct')
      await waitFor(() => slots.isQueued(`thread:${thWs.id}`))
      expect(startedThreads.has(thWs.id)).toBe(false)

      // 2c. 排队中被 abort 取消应立刻撤出队列，绝不在释放后误触发
      await mgr.sendMessage(thCancel.id, { text: 'CANCEL_ME' })
      await waitFor(() => slots.isQueued(`thread:${thCancel.id}`))
      expect(await mgr.abort(thCancel.id)).toBe(true)
      expect(slots.isQueued(`thread:${thCancel.id}`)).toBe(false)

      // 2d. 释放 Task 槽 -> DirectThread 拿槽执行；此时队列发入第 2 轮，应在释放第 1 轮槽后顺序拿槽执行，期间 Task 也要等 DirectThread
      slots.releaseAll('task-hold')
      await waitFor(() => events.some(e => e.startsWith(`start:${thWs.id}:1:`)))
      expect(startedThreads.has(thCancel.id)).toBe(false)
      expect(slots.runningCount(repoKey)).toBe(1)

      let taskAfterStarted = false
      expect(slots.tryAcquireOrEnqueue('task-waiter', reqs, { priority: 2, depth: 1, start: () => { taskAfterStarted = true }, cancel: () => {} })).toBe(false)
      await mgr.sendMessage(thWs.id, { text: 'QUEUED_FOLLOWUP', delivery: 'queue' })
      releaseTurn1()
      await waitFor(() => taskAfterStarted, 2000)
      expect(events.some(e => e.startsWith(`start:${thWs.id}:2:`))).toBe(false)
      slots.releaseAll('task-waiter')
      await waitFor(() => events.some(e => e.startsWith(`start:${thWs.id}:2:`)) && mgr.get(thWs.id)?.status === 'idle', 2000)
      expect(slots.runningCount(repoKey)).toBe(0)
      expect(slots.runningCount('__global_coding__')).toBe(0)
    } finally {
      await mgr.close(); slots.close(); store.close()
    }
  }, 15_000)

  it('3. Claude Code P1: no auto --bare for BYOK, explicit permission-mode respected, bidirectional can_use_tool & warm protocol interrupt', async () => {
    const dir = makeTempDir('p5-claude-'), wsDir = initGitRepo(), binDir = makeTempDir('p5-claude-bin-')
    writeFileSync(join(wsDir, '.env'), 'SECRET_KEY=topsecret\n')
    writeFileSync(join(wsDir, 'ok.ts'), 'export const ok = 1\n')
    const dumpPath = join(wsDir, 'adapter-dump.json')
    const mockAdapterCli = writeExec(binDir, 'mock-adapter.mjs', `
import fs from 'node:fs'
fs.writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify(process.argv.slice(2)))
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', is_error: false, duration_ms: 1 }) + '\\n')
`)
    await runClaudeAdapter({ harness: 'claude', taskId: 't-byok', mode: 'coding', workDir: wsDir, prompt: 'hi', env: { ANTHROPIC_API_KEY: 'sk-byok' }, config: { command: mockAdapterCli } })
    const byokArgs = JSON.parse(readFileSync(dumpPath, 'utf8')) as string[]
    expect(byokArgs).not.toContain('--bare')
    expect(byokArgs).toContain('--permission-mode')

    await runClaudeAdapter({ harness: 'claude', taskId: 't-strict', mode: 'coding', workDir: wsDir, prompt: 'hi', config: { command: mockAdapterCli, strictIsolation: true, extraArgs: ['--permission-mode', 'dontAsk'] } })
    const strictArgs = JSON.parse(readFileSync(dumpPath, 'utf8')) as string[]
    expect(strictArgs).toContain('--bare')
    expect(strictArgs.filter(a => a === '--permission-mode')).toHaveLength(1)
    expect(strictArgs).toContain('dontAsk')

    // Parity matrix verification
    const matrix = buildHarnessParityMatrix([])
    const claudeRow = matrix.find(r => r.id === 'claude')!
    expect(claudeRow.protocol).toContain('control_request')
    expect(claudeRow.notes).toContain('--bare')

    // Bidirectional control_request(can_use_tool) + warm control_request(interrupt)
    const argsFile = join(wsDir, 'driver-args.json'), responsesFile = join(wsDir, 'driver-resps.jsonl'), pidLog = join(wsDir, 'driver-pids.jsonl')
    const mockBidirectional = writeExec(binDir, 'mock-bi-claude.mjs', `
import fs from 'node:fs'
import readline from 'node:readline'
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)))
fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
let seq = 0
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.type === 'user') {
    const prompt = JSON.stringify(msg.message?.content ?? '')
    if (prompt.includes('WARM_INTERRUPT')) {
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'working...' } } }) + '\\n')
      return
    }
    if (prompt.includes('SECOND_TURN')) {
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'warm-reused', is_error: false, duration_ms: 2 }) + '\\n')
      return
    }
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-bi', model: 'claude-sonnet' }) + '\\n')
    const sends = [
      { request_id: 'req-read', request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'ok.ts' }, tool_use_id: 'u1' } },
      { request_id: 'req-env', request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: '.env' }, tool_use_id: 'u2' } },
      { request_id: 'req-mcp', request: { subtype: 'can_use_tool', tool_name: 'mcp__demo__write_doc', input: { id: '1' }, tool_use_id: 'u3' } },
      { request_id: 'req-bash', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf dist_tmp' }, tool_use_id: 'u4' } },
    ]
    for (const s of sends) process.stdout.write(JSON.stringify({ type: 'control_request', ...s }) + '\\n')
    return
  }
  if (msg.type === 'control_response') {
    fs.appendFileSync(${JSON.stringify(responsesFile)}, JSON.stringify(msg) + '\\n')
    seq += 1
    if (seq >= 4) process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'perm-done', is_error: false, duration_ms: 5 }) + '\\n')
  } else if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } }) + '\\n')
  }
})
`)

    const store = new StateStore(join(dir, 'state.sqlite')), bus = new RuntimeEventBus()
    ensureSpineSchema(store.db)
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const rulings = new RulingManager(store, appender, bus)
    const assetPolicy = new AssetPolicyStore(store, appender, bus)
    assetPolicy.setAssetOverride('mcp', 'demo', 'readonly')
    const settings: Settings = SettingsSchema.parse({ harnesses: { overrides: { claude: { command: mockBidirectional } } } })
    const thread = { id: 'th-claude-bi', title: 'bi-test', harness: 'claude' as const, editMode: 'in-place' as const, workDir: wsDir, status: 'idle' as const, canSteer: false, createdAt: 't1', updatedAt: 't1' }
    const driver = new ClaudeDirectDriver({ thread, stateDir: dir, getSettings: () => settings, rulings, assetPolicy, interruptGraceMs: 400 })
    const approvals: boolean[] = []
    const cbs = { onSessionMeta: () => {}, onAssistantDelta: () => {}, onReasoningDelta: () => {}, onToolStart: () => {}, onToolEnd: () => {}, onUsage: () => {}, onWaitingApproval: (w: boolean) => approvals.push(w) }

    try {
      const turnP = driver.sendTurn({ prompt: 'RUN_PERM_CHECKS' }, cbs)
      await waitFor(() => rulings.list({ status: 'pending' }).length === 1)
      const pending = rulings.list({ status: 'pending' })[0]!
      expect(pending.toolName).toBe('Bash')
      rulings.resolve(pending.id, { decision: 'approve' })
      const res1 = await turnP
      expect(res1.assistantText).toBe('perm-done')

      const cliArgs = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
      expect(cliArgs).toContain('--permission-mode')
      expect(cliArgs[cliArgs.indexOf('--permission-mode') + 1]).toBe('default')
      expect(cliArgs).toContain('--permission-prompt-tool')
      expect(cliArgs).not.toContain('acceptEdits')

      const recorded = readFileSync(responsesFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { response: { request_id: string; response: { behavior: string } } })
      const byReq = new Map(recorded.map(r => [r.response.request_id, r.response.response.behavior]))
      expect(byReq.get('req-read')).toBe('allow')
      expect(byReq.get('req-env')).toBe('deny')
      expect(byReq.get('req-mcp')).toBe('deny')
      expect(byReq.get('req-bash')).toBe('allow')
      expect(approvals).toContain(true)

      // 协议 interrupt 保活：abort 后保留同 PID 常驻进程续跑第二轮
      const warmTurnP = driver.sendTurn({ prompt: 'WARM_INTERRUPT' }, cbs)
      await new Promise(r => setTimeout(r, 80))
      expect(await driver.abort()).toBe(true)
      expect((await warmTurnP).aborted).toBe(true)
      const secondRes = await driver.sendTurn({ prompt: 'SECOND_TURN' }, cbs)
      expect(secondRes.assistantText).toBe('warm-reused')
      const pids = readFileSync(pidLog, 'utf8').trim().split('\n')
      expect(pids).toHaveLength(1)
    } finally {
      await driver.dispose()
    }

    // readOnly 硬拒写 + 无响应 interrupt 降级 terminate
    const roDir = makeTempDir('p5-claude-ro-')
    const roTmpDir = join(roDir, 'task-tmp', thread.id)
    const roArgsFile = join(roTmpDir, 'ro-args.json'), roRespFile = join(roTmpDir, 'ro-resp.jsonl')
    const mockDeafRo = writeExec(binDir, 'mock-ro-deaf.mjs', `
import fs from 'node:fs'
import readline from 'node:readline'
fs.writeFileSync(${JSON.stringify(roArgsFile)}, JSON.stringify(process.argv.slice(2)))
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.type === 'user') {
    const p = JSON.stringify(msg.message?.content ?? '')
    if (p.includes('RO_EDIT')) {
      process.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'ro-e', request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'ok.ts' } } }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'ro-r', request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'ok.ts' } } }) + '\\n')
      return
    }
  }
  if (msg.type === 'control_response') {
    fs.appendFileSync(${JSON.stringify(roRespFile)}, JSON.stringify(msg) + '\\n')
  }
})
setInterval(() => {}, 1000)
`)
    const roSettings: Settings = SettingsSchema.parse({ harnesses: { overrides: { claude: { command: mockDeafRo } } } })
    const roDriver = new ClaudeDirectDriver({ thread, stateDir: roDir, getSettings: () => roSettings, rulings, readOnly: true, interruptGraceMs: 80 })
    try {
      const roTurn = roDriver.sendTurn({ prompt: 'RO_EDIT' }, cbs)
      await waitFor(() => existsSync(roRespFile) && readFileSync(roRespFile, 'utf8').trim().split('\n').length >= 2)
      const roArgs = JSON.parse(readFileSync(roArgsFile, 'utf8')) as string[]
      expect(roArgs[roArgs.indexOf('--permission-mode') + 1]).toBe('plan')
      const roResps = readFileSync(roRespFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { response: { request_id: string; response: { behavior: string } } })
      expect(roResps.find(r => r.response.request_id === 'ro-e')?.response.response.behavior).toBe('deny')
      expect(roResps.find(r => r.response.request_id === 'ro-r')?.response.response.behavior).toBe('allow')
      expect(await roDriver.abort()).toBe(true)
      expect((await roTurn).aborted).toBe(true)
    } finally {
      await roDriver.dispose(); store.close()
    }
  }, 20_000)

  it('4. Phase 5B: TaskRunner Claude /mcp host-bridge injection (non-strict vs strict) & readOnlyOnly MCP filter', async () => {
    const stateDir = makeTempDir('p5b-task-state-'), repo = initGitRepo(), binDir = makeTempDir('p5b-task-bin-')
    const dumpNonStrict = join(repo, 'dump-nonstrict.json'), dumpStrict = join(repo, 'dump-strict.json')
    const mockTaskClaude = writeExec(binDir, 'mock-task-claude.mjs', `
import fs from 'node:fs'
const args = process.argv.slice(2)
const prompt = args[args.length - 1] || ''
const idx = args.indexOf('--mcp-config')
const mcpCfg = idx >= 0 && args[idx + 1] ? JSON.parse(fs.readFileSync(args[idx + 1], 'utf8')) : null
const out = prompt.includes('STRICT_TASK') ? ${JSON.stringify(dumpStrict)} : ${JSON.stringify(dumpNonStrict)}
if (!prompt.includes('STRICT_TASK')) fs.writeFileSync(out, JSON.stringify({ args, mcpCfg }))
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-task', model: 'claude-sonnet' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'task-ok', is_error: false, duration_ms: 2 }) + '\\n')
`)
    const mockStrictClaude = writeExec(binDir, 'mock-strict-claude.mjs', `
import fs from 'node:fs'
const args = process.argv.slice(2)
const idx = args.indexOf('--mcp-config')
fs.writeFileSync(${JSON.stringify(dumpStrict)}, JSON.stringify({ args, hasMcpConfig: idx >= 0 }))
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-strict', model: 'claude-sonnet' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'strict-ok', is_error: false, duration_ms: 2 }) + '\\n')
`)
    const app = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: SettingsSchema.parse({
        workspaces: [{ id: 'ws', repository: repo, baseBranch: 'main', approvalMode: 'smart-auto' }],
        harnesses: { overrides: { claude: { command: mockTaskClaude } } },
      }),
    })
    try {
      await app.start(0)
      const gwOrigin = app.host.providers.gateway.getOrigin()!
      expect(gwOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

      // 4a. readOnlyOnly MCP lease filters out generate_media & ego_browser
      const roTok = app.host.providers.gateway.issueToken({ taskId: 'ro-mcp', workDir: repo, role: 'worker', readOnlyOnly: true, capabilities: ['ego'] })
      const roList = await reqJson<{ result?: { tools?: { name: string }[] } }>(`${gwOrigin}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${roTok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      expect(roList.status).toBe(200)
      expect(roList.data.result?.tools?.map(t => t.name)).toEqual(['ask_boss', 'asset_list', 'memory_recall', 'skill_read'])

      const roCall = await reqJson<{ result?: { isError?: boolean; content?: { text: string }[] } }>(`${gwOrigin}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${roTok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp__dsh_host__generate_media', arguments: { prompt: 'x' } } }),
      })
      expect(roCall.data.result?.isError).toBe(true)

      const rwTok = app.host.providers.gateway.issueToken({ taskId: 'rw-mcp', workDir: repo, role: 'worker', readOnlyOnly: false })
      const rwList = await reqJson<{ result?: { tools?: { name: string }[] } }>(`${gwOrigin}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${rwTok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      })
      expect(rwList.data.result?.tools?.map(t => t.name)).toContain('generate_media')

      // 4b. TaskRunner coding task (claude, non-strict) injects --mcp-config pointing to /mcp + Bearer gw_*
      const t1 = await app.host.tasks.start({ mode: 'coding', harness: 'claude', title: 'mcp-bridge-task', prompt: 'CHECK_MCP', workspaceId: 'ws', editMode: 'in-place' })
      const d1 = await app.host.tasks.waitFor(t1.id)
      expect(d1?.status).toBe('completed')
      const seen1 = JSON.parse(readFileSync(dumpNonStrict, 'utf8')) as { args: string[]; mcpCfg: { mcpServers?: { dsh_host?: { url?: string; headers?: { Authorization?: string } } } } }
      expect(seen1.args).toContain('--mcp-config')
      expect(seen1.mcpCfg?.mcpServers?.dsh_host?.url).toBe(`${gwOrigin}/mcp`)
      expect(seen1.mcpCfg?.mcpServers?.dsh_host?.headers?.Authorization).toMatch(/^Bearer gw_/)

      // 4c. strictIsolation: true omits --mcp-config
      app.host.updateSettings({ harnesses: { overrides: { claude: { command: mockStrictClaude } } } })
      const t2 = await app.host.tasks.start({ mode: 'coding', harness: 'claude', title: 'mcp-strict-task', prompt: 'STRICT_TASK', workspaceId: 'ws', editMode: 'in-place', strictIsolation: true })
      const d2 = await app.host.tasks.waitFor(t2.id)
      expect(d2?.status).toBe('completed')
      const seen2 = JSON.parse(readFileSync(dumpStrict, 'utf8')) as { args: string[]; hasMcpConfig: boolean }
      expect(seen2.hasMcpConfig).toBe(false)
      expect(seen2.args).toContain('--strict-mcp-config')
    } finally {
      await app.close()
    }
  }, 20_000)
})
