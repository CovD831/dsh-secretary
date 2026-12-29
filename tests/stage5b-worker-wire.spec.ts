/** Stage 5B · Wave 2A 红绿验收：TaskStore/PGID、异步 worktree+prepare、4 段 Diff 复核、节流 SSE+轨迹、胶囊/遮罩/预算/记账、steer 与限流恢复。 */
import { execFileSync, spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeMemoryPage } from '../src/memory/codec.ts'
import type { PostHocDepositEntry } from '../src/runtime/diff-review-pipeline.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { isOsSandboxAvailable } from '../src/runtime/sandbox.ts'
import { DEFAULT_TASK_TOKEN_BUDGET, TaskRunner } from '../src/runtime/workers.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { TaskStore } from '../src/storage/task-store.ts'
import { PiSessionTraceStore } from '../src/trace/pi-adapter.ts'

const temps: string[] = []
const servers: Server[] = []

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const app = 1\n', 'utf8')
  writeFileSync(join(dir, 'big.txt'), Array.from({ length: 360 }, (_, i) => `L${i + 1}: ${'x'.repeat(60)}`).join('\n'), 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir })
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
}

function writeScript(dir: string, name: string, code: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/usr/bin/env node\n${code}\n`, 'utf8')
  chmodSync(p, 0o755)
  return p
}

async function createRunnerFixture(opts: {
  readonly settings?: Partial<Settings>
  readonly getDiffReviewStage?: () => 'observe' | 'active' | 'enforce' | 'disabled'
  readonly getPostHocDeposits?: () => readonly PostHocDepositEntry[]
  readonly getExtraSkillPaths?: () => readonly string[]
  readonly quotaBackoffBaseMs?: number
} = {}) {
  const root = mkTmp('s5b-wire-')
  const stateDir = join(root, 'state'), sessionsDir = join(stateDir, 'sessions'), memoryDir = join(stateDir, 'memory')
  mkdirSync(stateDir, { recursive: true })
  const store = new StateStore(join(stateDir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const appender = createSpineAppender(store, { kick: () => {} })
  const providers = await ProviderManager.create(stateDir)
  const rulings = new RulingManager(store, appender, bus)
  let currentSettings = SettingsSchema.parse(opts.settings ?? {})
  const runner = new TaskRunner({
    stateDir, sessionsDir, memoryDir, store, appender, bus, providers, rulings,
    getSettings: () => currentSettings,
    ...(opts.getDiffReviewStage ? { getDiffReviewStage: opts.getDiffReviewStage } : {}),
    ...(opts.getPostHocDeposits ? { getPostHocDeposits: opts.getPostHocDeposits } : {}),
    ...(opts.getExtraSkillPaths ? { getExtraSkillPaths: opts.getExtraSkillPaths } : {}),
    ...(opts.quotaBackoffBaseMs !== undefined ? { quotaBackoffBaseMs: opts.quotaBackoffBaseMs } : {}),
  })
  return { root, stateDir, sessionsDir, memoryDir, store, bus, providers, rulings, runner, updateSettings: (s: Partial<Settings>) => { currentSettings = SettingsSchema.parse({ ...currentSettings, ...s }) } }
}

async function startMockServer(handler: (body: Record<string, unknown>, reqIndex: number) => { status?: number; chunks?: unknown[]; json?: unknown }) {
  let reqCount = 0
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      const idx = reqCount++
      const body = JSON.parse(raw || '{}') as Record<string, unknown>
      const out = handler(body, idx)
      if (out.status && out.status >= 400) {
        res.writeHead(out.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(out.json ?? { error: { message: `HTTP ${out.status}` } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      for (const c of out.chunks ?? []) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  servers.push(srv)
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
  return (srv.address() as { port: number }).port
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('Stage 5B Wave 2A: Worker 调度与执行内核总接线', () => {
  it('1. TaskStore 持久化 + PGID 实时落盘/清空 + reconcileStaleOnBoot 收割孤儿进程并清理 waiting_quota', async () => {
    const fix = await createRunnerFixture()
    try {
      const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
      const orphanPid = child.pid!
      expect(orphanPid).toBeGreaterThan(0)
      child.unref()

      const ts = new TaskStore(fix.store)
      ts.upsert({ id: 'tk-orphan-pgid', mode: 'coding', title: 'orphan', prompt: 'p', workDir: fix.root, editMode: 'in-place', status: 'running', activePgid: orphanPid, createdAt: new Date().toISOString() })
      ts.upsert({ id: 'tk-orphan-quota', mode: 'readonly', title: 'quota', prompt: 'p', workDir: fix.root, editMode: 'readonly', status: 'waiting_quota', phase: 'waiting_quota', createdAt: new Date().toISOString() })

      const count = fix.runner.reconcileStaleOnBoot()
      expect(count).toBe(2)
      expect(fix.runner.get('tk-orphan-pgid')?.status).toBe('cancelled')
      expect(fix.runner.get('tk-orphan-quota')?.status).toBe('cancelled')

      // 验证异步 SIGKILL 收割完成后孤儿进程已死
      await new Promise(r => setTimeout(r, 650))
      expect(() => process.kill(-orphanPid, 0)).toThrow()
      expect(ts.listActivePgids()).toEqual([])
    } finally {
      await fix.runner.shutdown()
      fix.store.close()
    }
  })

  it('2. 异步 provisionWorktree 秒返 (<50ms, phase=provisioning) + 沙箱 workspace.prepare 成败接线', async () => {
    const repo = join(mkTmp('s5b-wt-repo-'), 'repo')
    initGitRepo(repo)
    const mockClaude = writeScript(mkTmp('s5b-cli-'), 'mock-cli', `
      const fs = require('node:fs');
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-prep-1' }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-prep-1', result: fs.existsSync('prep.ok') ? 'PREP_SEEN' : 'NO_PREP', usage: { input_tokens: 10, output_tokens: 5 } }));
    `)
    const fix = await createRunnerFixture({
      settings: {
        workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', prepare: 'echo "PREP_LOG_OK" && echo "ready" > prep.ok' }],
        harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: mockClaude } } },
      },
    })
    try {
      const t0 = Date.now()
      const started = await fix.runner.start({ mode: 'coding', title: 'async-wt', prompt: 'do work', workspaceId: 'ws1' })
      expect(Date.now() - t0).toBeLessThan(50)
      expect(started.status).toBe('running')
      expect(started.phase).toBe('provisioning')
      expect(started.branch).toBe(`sec/${started.id}`)

      const phases: string[] = []
      const unsub = fix.bus.subscribe(ev => { if (ev.type === 'task.phase') phases.push(String((ev.data as { phase?: string }).phase)) })
      const done = await fix.runner.waitFor(started.id)
      unsub()
      expect(done?.status).toBe('completed')
      if (isOsSandboxAvailable()) {
        expect(done?.prepareOutput).toContain('PREP_LOG_OK')
        expect(done?.delivery?.summary).toBe('PREP_SEEN')
        expect(phases).toContain('preparing')
        expect(phases).toContain('running')
      }

      // prepare 失败时必须诚实失败并记录 prepareOutput
      fix.updateSettings({
        workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', prepare: 'echo "PREP_BOOM" >&2 && exit 2' }],
      })
      const failStart = await fix.runner.start({ mode: 'coding', title: 'bad-prep', prompt: 'should not run', workspaceId: 'ws1' })
      const failed = await fix.runner.waitFor(failStart.id)
      expect(failed?.status).toBe('failed')
      expect(failed?.error).toContain('workspace.prepare')
      if (isOsSandboxAvailable()) expect(failed?.prepareOutput).toContain('PREP_BOOM')
    } finally {
      await fix.runner.shutdown()
      fix.store.close()
    }
  })

  it('3. 外部 CLI 轨迹落盘 + PGID + 节流 task.text/phase/usage + 4 段 Diff 复核 (跨 Harness & path_rules) + usage.recorded', async () => {
    const repo = join(mkTmp('s5b-ext-repo-'), 'repo')
    initGitRepo(repo)
    const dir = mkTmp('s5b-ext-bin-')
    const pgidSeenDuringRun: number[] = []

    const workerCli = writeScript(dir, 'worker-claude', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const isResume = args.includes('--resume');
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'ext-s-1' }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: 'src/app.ts' } } } }));
      for (let i = 0; i < 6; i++) {
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'D' + i + ' ' } } }));
      }
      if (!isResume) {
        for (let i = 0; i < 60; i++) fs.appendFileSync('src/app.ts', 'export const k' + i + ' = ' + i + '\\n');
        setTimeout(() => {
          console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ext-s-1', result: 'first pass', usage: { input_tokens: 40, output_tokens: 20 } }));
        }, 120);
      } else {
        fs.appendFileSync('src/app.ts', 'export const fixed = true\\n');
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ext-s-1', result: 'reworked ok', usage: { input_tokens: 30, output_tokens: 10 } }));
      }
    `)
    const revCounterName = 's5b-rev-round.txt'
    const reviewerCli = writeScript(dir, 'rev-claude', `
      const fs = require('node:fs');
      const path = require('node:path');
      const flag = path.join(process.env.TMPDIR || process.cwd(), ${JSON.stringify(revCounterName)});
      const n = fs.existsSync(flag) ? Number(fs.readFileSync(flag, 'utf8')) + 1 : 1;
      fs.writeFileSync(flag, String(n));
      const payload = n === 1
        ? { verdict: 'request_changes', summary: 'fix src/app.ts', findings: [{ severity: 'high', file: 'src/app.ts', line: 1, issue: 'missing fixed export', evidence: 'src/app.ts:1' }] }
        : { verdict: 'approve', summary: 'clean', findings: [] };
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } }));
        else if (msg.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'rev-s-' + n } } }));
        else if (msg.method === 'turn/start') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't1', status: 'inProgress', items: [] } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: JSON.stringify(payload) } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'rev-s-' + n, turnId: 't1', tokenUsage: { total: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'rev-s-' + n, turn: { id: 't1', status: 'completed' } } }));
        }
      });
    `)

    let deposits: PostHocDepositEntry[] = []
    const fix = await createRunnerFixture({
      getDiffReviewStage: () => 'active',
      getPostHocDeposits: () => deposits,
      settings: {
        workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { defaults: { coding: 'claude', diffReview: 'codex' }, overrides: { claude: { command: workerCli }, codex: { command: reviewerCli } } },
      },
    })
    const events: Array<{ type: string; data: Record<string, unknown> }> = []
    const ts = new TaskStore(fix.store)
    fix.bus.subscribe(ev => {
      events.push({ type: ev.type, data: ev.data as Record<string, unknown> })
      if (ev.type === 'task.tool' || ev.type === 'task.text') {
        for (const p of ts.listActivePgids()) pgidSeenDuringRun.push(p.pgid)
      }
    })
    try {
      const started = await fix.runner.start({ mode: 'coding', title: 'ext-pipe', prompt: 'edit src/app.ts', workspaceId: 'ws1' })
      const done = await fix.runner.waitFor(started.id)
      expect(done?.status).toBe('completed')
      expect(done?.sessionFile).toBe(join(fix.sessionsDir, `${started.id}.jsonl`))
      expect(done?.externalTracePath).toBe(done?.sessionFile)
      expect(existsSync(done!.sessionFile!)).toBe(true)
      expect(pgidSeenDuringRun.length).toBeGreaterThan(0)
      expect(ts.listActivePgids()).toEqual([])

      // 节流 task.text 合并 6 个 delta（<6 次事件）、包含 diff_review phase 与 task.usage
      const textEvs = events.filter(e => e.type === 'task.text')
      expect(textEvs.length).toBeGreaterThanOrEqual(1)
      expect(textEvs.length).toBeLessThan(6)
      expect(textEvs.map(e => String(e.data['delta'])).join('')).toContain('D0 D1 D2')
      expect(events.some(e => e.type === 'task.phase' && e.data['phase'] === 'diff_review')).toBe(true)
      expect(events.some(e => e.type === 'task.usage')).toBe(true)

      // 轨迹可读（与 /api/tasks/:id/trace 使用同一 PiSessionTraceStore）
      const traceEvents = await new PiSessionTraceStore(fix.sessionsDir).readAll(done!.sessionFile!)
      expect(traceEvents?.some(e => e.type === 'user/message')).toBe(true)
      expect(traceEvents?.some(e => e.type === 'trace/trace_external_finish')).toBe(true)

      // 跨 Harness diffReview (codex) 执行了 2 轮（1 轮退回返工 + 1 轮放行）
      expect(Number(readFileSync(join(fix.stateDir, 'diff-review-tmp', revCounterName), 'utf8'))).toBe(2)

      // M0 usage.recorded 记账
      const spineRows = fix.store.db.prepare("SELECT value FROM event_spine WHERE value LIKE '%usage.recorded%'").all() as Array<{ value: string }>
      expect(spineRows.some(r => r.value.includes(started.id) && r.value.includes('"billableTokens"'))).toBe(true)

      // 事后确定性 path_rules Deposit 拦截外部 CLI 禁改文件
      deposits = [{
        id: 'dep.no-app', stage: 'active',
        manifest: { id: 'dep.no-app', version: 1, kind: 'gate', point: 'verify.changed-paths', params: {}, trust: 'owner', prose: 'no app.ts', cases: './c.jsonl', rule: { kind: 'path_rules', forbiddenGlobs: ['src/app.ts'] } },
      }]
      const s2 = await fix.runner.start({ mode: 'coding', title: 'ext-dep-deny', prompt: 'edit src/app.ts', workspaceId: 'ws1' })
      const d2 = await fix.runner.waitFor(s2.id)
      expect(d2?.status).toBe('failed')
      expect(d2?.error).toContain('Diff 复核发现阻断问题')
    } finally {
      await fix.runner.shutdown()
      fix.store.close()
    }
  }, 15_000)

  it('4. Pi 立即建 sessionFile + M3 胶囊 + BudgetedRead + 70K 遮罩 + 技能过滤 + steer/followUp (含 404/409)', async () => {
    const root = mkTmp('s5b-pi-wire-'), repo = join(root, 'my-repo')
    initGitRepo(repo)
    const skillRo = join(root, 'skills', 'audit-readonly', 'SKILL.md'), skillCode = join(root, 'skills', 'coding-refactor', 'SKILL.md')
    mkdirSync(join(root, 'skills', 'audit-readonly'), { recursive: true }); mkdirSync(join(root, 'skills', 'coding-refactor'), { recursive: true })
    writeFileSync(skillRo, '---\nname: audit-readonly\ndescription: ro\n---\nRO_SKILL_OK\n')
    writeFileSync(skillCode, '---\nname: coding-refactor\ndescription: code\n---\nCODING_SKILL_SECRET\n')

    const seenPayloads: Array<{ system: string; messages: unknown[] }> = []
    let steerSent = false
    const port = await startMockServer(body => {
      const msgs = (body['messages'] as Array<{ role?: string; content?: unknown }>) ?? []
      const sys = JSON.stringify(msgs.filter(m => m.role === 'system'))
      seenPayloads.push({ system: sys, messages: msgs })
      const toolResults = msgs.filter(m => m.role === 'tool')
      const hasSteer = JSON.stringify(msgs).includes('STEER_NOW')
      if (toolResults.length === 0) {
        return { chunks: [{ id: '1', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c_read', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'big.txt' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }] }
      }
      if (toolResults.length === 1 && !hasSteer && JSON.stringify(msgs).includes('TRIGGER_STEER')) {
        return { chunks: [{ id: '2', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c_bash', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'sleep 0.25 && echo OK' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }] }
      }
      if (JSON.stringify(msgs).includes('MASK_TEST') && toolResults.length < 4) {
        return { chunks: [{ id: `m${toolResults.length}`, object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `cb_${toolResults.length}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: `node -e "console.log('Z'.repeat(25000))"` }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }] }
      }
      return { chunks: [{ id: '9', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', content: hasSteer ? 'STEER_DONE' : 'PI_DONE' }, finish_reason: 'stop' }], usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 } }] }
    })

    const fix = await createRunnerFixture({
      getExtraSkillPaths: () => [join(root, 'skills', 'audit-readonly'), join(root, 'skills', 'coding-refactor')],
    })
    await writeMemoryPage(fix.memoryDir, 'm3/ws1/pitfalls.md', {
      version: 1, layer: 'm3', pageKey: 'm3/ws1/pitfalls.md', scope: 'workspace:ws1', revision: 1, updatedAt: '2026-12-09T00:00:00.000Z', changeLog: [],
      entries: [{ id: 'pit-app', scope: 'workspace:ws1', sourceType: 'user_direct', sourceRef: { seq: 1, id: 'e1' }, author: 'user', taint: 'clean', confidence: 'stated', clearance: 'workspace', validFrom: '2026-12-09T00:00:00.000Z', observedAt: '2026-12-09T00:00:00.000Z', statement: '修改 src/app.ts 前必看PITFALL_TOKEN', triggerKeys: { primary: ['app.ts'] } }],
    })
    fix.providers.upsertProvider({ id: 'mock', name: 'M', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', models: [{ id: 'm1', name: 'm1' }] })
    fix.updateSettings({
      approvalMode: 'full-trust',
      models: { fastWorker: { provider: 'mock', model: 'm1' }, codingWorker: { provider: 'mock', model: 'm1' } },
      workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place' }],
    })

    try {
      // 404 on unknown task
      await expect(fix.runner.steer('tk-missing', 'hi')).rejects.toMatchObject({ statusCode: 404 })

      // readonly: 技能过滤 + BudgetedRead (readonly 160L/8KB) + 立即建 sessionFile
      const ro = await fix.runner.start({ mode: 'readonly', title: 'ro-check', prompt: 'read big.txt', workspaceId: 'ws1' })
      const roDone = await fix.runner.waitFor(ro.id)
      expect(roDone?.status).toBe('completed')
      expect(roDone?.sessionFile && existsSync(roDone.sessionFile)).toBe(true)
      // 409 on completed task
      await expect(fix.runner.steer(ro.id, 'late')).rejects.toMatchObject({ statusCode: 409 })
      expect(seenPayloads[0]?.system).not.toContain('coding-refactor')
      const roToolMsg = JSON.stringify(seenPayloads[1]?.messages)
      expect(roToolMsg).toContain('Truncated to readonly budget')

      // coding: M3 胶囊 + 实时 sessionFile + steer() 注入运行中会话
      const stTask = await fix.runner.start({ mode: 'coding', title: 'steer-test', prompt: 'TRIGGER_STEER check src/app.ts', workspaceId: 'ws1' })
      for (let i = 0; i < 60; i++) {
        const cur = fix.runner.get(stTask.id)
        if (cur?.sessionFile && !steerSent && seenPayloads.some(p => JSON.stringify(p.messages).includes('TRIGGER_STEER'))) {
          try {
            const res = await fix.runner.steer(stTask.id, 'STEER_NOW', 'steer')
            if (res.ok) { steerSent = true; break }
          } catch { /* wait until session active */ }
        }
        await new Promise(r => setTimeout(r, 25))
      }
      const stDone = await fix.runner.waitFor(stTask.id)
      expect(steerSent).toBe(true)
      expect(stDone?.status).toBe('completed')
      expect(stDone?.delivery?.summary).toContain('STEER_DONE')
      const steerReq = seenPayloads.find(p => JSON.stringify(p.messages).includes('TRIGGER_STEER'))
      expect(steerReq?.system + JSON.stringify(steerReq?.messages)).toContain('PITFALL_TOKEN')

      // 吞吐裁剪验证：单条 >6KB bash 输出在入模前即被截断，避免撑爆 70K 高水位遮罩破坏 KV-Cache
      const maskTask = await fix.runner.start({ mode: 'coding', title: 'mask-test', prompt: 'MASK_TEST', workspaceId: 'ws1' })
      const maskDone = await fix.runner.waitFor(maskTask.id)
      expect(maskDone?.status).toBe('completed')
      const lastMaskPayload = JSON.stringify(seenPayloads.at(-1)?.messages)
      expect(lastMaskPayload).toContain('full output (25001 chars) saved:')
      expect(lastMaskPayload).not.toContain('[masked tool output:')
      expect(DEFAULT_TASK_TOKEN_BUDGET.coding).toBe(400_000)

      // Pi M0 usage.recorded 记账
      const piUsageRows = fix.store.db.prepare("SELECT value FROM event_spine WHERE value LIKE '%usage.recorded%'").all() as Array<{ value: string }>
      expect(piUsageRows.some(r => r.value.includes(stTask.id) && r.value.includes('"billableTokens"'))).toBe(true)

      // followUp 投递模式与外部 CLI 409 拒绝
      const fuTask = await fix.runner.start({ mode: 'coding', title: 'followup-test', prompt: 'TRIGGER_STEER check src/app.ts', workspaceId: 'ws1' })
      let fuSent = false
      for (let i = 0; i < 60; i++) {
        if (fix.runner.get(fuTask.id)?.sessionFile) {
          try {
            const fuRes = await fix.runner.steer(fuTask.id, 'STEER_NOW followup', 'followUp')
            expect(fuRes).toEqual({ ok: true, mode: 'followUp', taskId: fuTask.id })
            fuSent = true
            break
          } catch { /* wait until session active */ }
        }
        await new Promise(r => setTimeout(r, 25))
      }
      const fuDone = await fix.runner.waitFor(fuTask.id)
      expect(fuSent).toBe(true)
      expect(fuDone?.status).toBe('completed')

      // Pi coding 同步 active Diff 复核期间必须暂停 watchdog，避免慢审阅触发误超时
      const slowRevCli = writeScript(join(root, 'skills'), 'slow-rev', `
        setTimeout(() => {
          console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sr-1' }));
          console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ verdict: 'approve', summary: 'slow ok', findings: [] }) }));
        }, 220);
      `)
      const wtRepo = join(root, 'wt-rev-repo')
      initGitRepo(wtRepo)
      let stageVal: 'observe' | 'active' = 'active'
      const revFix = await createRunnerFixture({
        getDiffReviewStage: () => stageVal,
        settings: {
          approvalMode: 'full-trust',
          workspaces: [{ id: 'w2', repository: wtRepo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
          harnesses: { defaults: { coding: 'pi', diffReview: 'claude' }, overrides: { claude: { command: slowRevCli } } },
        },
      })
      const slowPort = await startMockServer(body => {
        const msgs = (body['messages'] as Array<{ role?: string }>) ?? []
        const tr = msgs.filter(m => m.role === 'tool').length
        if (tr === 0) {
          return { chunks: [{ id: 's1', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'cw', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'src/app.ts', content: Array.from({ length: 55 }, (_, i) => `export const v${i} = ${i}`).join('\n') }) } }] }, finish_reason: 'tool_calls' }] }] }
        }
        return { chunks: [{ id: 's2', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', content: 'SLOW_REV_PI_OK' }, finish_reason: 'stop' }] }] }
      })
      revFix.providers.upsertProvider({ id: 'mock', name: 'M', api: 'openai-completions', baseUrl: `http://127.0.0.1:${slowPort}/v1`, apiKey: 'sk-test', models: [{ id: 'm1', name: 'm1' }] })
      revFix.updateSettings({ models: { codingWorker: { provider: 'mock', model: 'm1' } } })
      try {
        const srTask = await revFix.runner.start({ mode: 'coding', title: 'slow-diff-wd', prompt: 'update src/app.ts', workspaceId: 'w2', idleTimeoutMs: 120 })
        const srDone = await revFix.runner.waitFor(srTask.id)
        expect(srDone?.status).toBe('completed')
        expect(srDone?.delivery?.summary).toBe('SLOW_REV_PI_OK')
      } finally {
        await revFix.runner.shutdown()
        revFix.store.close()
      }
    } finally {
      await fix.runner.shutdown()
      fix.store.close()
    }
  })

  it('5. waiting_quota 指数退避自动续跑（Pi 与外部 CLI）及等待期 cancel 立即取消', async () => {
    const repo = join(mkTmp('s5b-quota-repo-'), 'repo')
    initGitRepo(repo)
    const dir = mkTmp('s5b-quota-bin-')
    const quotaCli = writeScript(dir, 'quota-claude', `
      const fs = require('node:fs');
      const path = require('node:path');
      const args = process.argv.slice(2);
      const attemptFile = path.join(process.env.TMPDIR || process.cwd(), 's5b-ext-attempts.txt');
      const n = fs.existsSync(attemptFile) ? Number(fs.readFileSync(attemptFile, 'utf8')) + 1 : 1;
      fs.writeFileSync(attemptFile, String(n));
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'q-ext-1' }));
      if (n === 1) {
        console.log(JSON.stringify({ type: 'result', subtype: 'error_max', is_error: true, session_id: 'q-ext-1', errors: ['HTTP 429 rate_limit retry-after-ms: 40'] }));
        process.exit(1);
      }
      const hasResume = args.includes('--resume');
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'q-ext-1', result: hasResume ? 'QUOTA_RESUMED_OK' : 'NO_RESUME', usage: { input_tokens: 15, output_tokens: 5 } }));
    `)

    let piCalls = 0
    const port = await startMockServer(() => {
      piCalls += 1
      if (piCalls === 1) return { status: 429, json: { error: { message: '429 Too Many Requests retry-after-ms: 35' } } }
      return { chunks: [{ id: 'q1', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', content: 'PI_QUOTA_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } }] }
    })

    const fix = await createRunnerFixture({ quotaBackoffBaseMs: 30 })
    fix.providers.upsertProvider({ id: 'mock', name: 'M', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', models: [{ id: 'm1', name: 'm1' }] })
    fix.updateSettings({
      models: { fastWorker: { provider: 'mock', model: 'm1' } },
      harnesses: { overrides: { claude: { command: quotaCli } } },
    })

    const phases: string[] = []
    let b2Tools = 0
    fix.bus.subscribe(ev => {
      if (ev.type === 'task.phase') phases.push(String((ev.data as { phase?: string }).phase))
      if (ev.type === 'task.tool' && (ev.data as { toolName?: string }).toolName === 'Read') b2Tools += 1
    })

    try {
      // 外部 CLI 限流退避自动携带 --resume 续跑成功
      const extStart = await fix.runner.start({ mode: 'readonly', title: 'ext-quota', prompt: 'run', harness: 'claude', cwd: repo })
      const extDone = await fix.runner.waitFor(extStart.id)
      expect(extDone?.status).toBe('completed')
      expect(extDone?.quotaRetryCount).toBe(1)
      expect(extDone?.delivery?.summary).toBe('QUOTA_RESUMED_OK')
      expect(phases).toContain('waiting_quota')

      // Pi 限流退避自动续跑成功
      const piStart = await fix.runner.start({ mode: 'readonly', title: 'pi-quota', prompt: 'run pi', harness: 'pi', cwd: repo })
      const piDone = await fix.runner.waitFor(piStart.id)
      expect(piDone?.status).toBe('completed')
      expect(piDone?.quotaRetryCount).toBe(1)
      expect(piDone?.delivery?.summary).toBe('PI_QUOTA_OK')

      // waiting_quota 期间调用 cancel() 必须立即取消而不傻等退避窗口
      const longQuotaCli = writeScript(dir, 'long-quota-claude', `
        console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, errors: ['HTTP 429 retry-after: 30'] }));
        process.exit(1);
      `)
      fix.updateSettings({ harnesses: { overrides: { claude: { command: longQuotaCli } } } })
      const cStart = await fix.runner.start({ mode: 'readonly', title: 'cancel-quota', prompt: 'run', harness: 'claude', cwd: repo })
      for (let i = 0; i < 150; i++) {
        if (fix.runner.get(cStart.id)?.status === 'waiting_quota') break
        await new Promise(r => setTimeout(r, 20))
      }
      expect(fix.runner.get(cStart.id)?.status).toBe('waiting_quota')
      const t0 = Date.now()
      expect(fix.runner.cancel(cStart.id)).toBe(true)
      const cDone = await fix.runner.waitFor(cStart.id)
      expect(cDone?.status).toBe('cancelled')
      expect(Date.now() - t0).toBeLessThan(1000)

      // 连续 4 次 429 超过最大 3 次退避上限后诚实失败
      const alwaysQuotaCli = writeScript(dir, 'always-quota-claude', `
        console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, errors: ['HTTP 429 rate_limit retry-after-ms: 10'] }));
        process.exit(1);
      `)
      fix.updateSettings({ harnesses: { overrides: { claude: { command: alwaysQuotaCli } } } })
      const exhaustStart = await fix.runner.start({ mode: 'readonly', title: 'exhaust-quota', prompt: 'run', harness: 'claude', cwd: repo })
      const exhaustDone = await fix.runner.waitFor(exhaustStart.id)
      expect(exhaustDone?.status).toBe('failed')
      expect(exhaustDone?.quotaRetryCount).toBe(3)

      // 首次请求即 429 且无 session_id 时，退避重试必须保留原始 prompt（不得替换成系统恢复提示）
      const noSidQuotaCli = writeScript(dir, 'nosid-quota-claude', `
        const fs = require('node:fs');
        const path = require('node:path');
        const args = process.argv.slice(2);
        const promptArg = args[args.length - 1] || '';
        const flag = path.join(process.env.TMPDIR || process.cwd(), 's5b-nosid-q.txt');
        const n = fs.existsSync(flag) ? Number(fs.readFileSync(flag, 'utf8')) + 1 : 1;
        fs.writeFileSync(flag, String(n));
        if (n === 1) {
          console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, errors: ['HTTP 429 rate_limit retry-after-ms: 10'] }));
          process.exit(1);
        }
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: promptArg.includes('KEEP_ORIGINAL_PROMPT') && !args.includes('--resume') ? 'ORIG_PROMPT_KEPT' : 'LOST:' + promptArg }));
      `)
      fix.updateSettings({ harnesses: { overrides: { claude: { command: noSidQuotaCli } } } })
      const nsStart = await fix.runner.start({ mode: 'readonly', title: 'nosid-quota', prompt: 'KEEP_ORIGINAL_PROMPT', harness: 'claude', cwd: repo })
      const nsDone = await fix.runner.waitFor(nsStart.id)
      expect(nsDone?.status).toBe('completed')
      expect(nsDone?.delivery?.summary).toBe('ORIG_PROMPT_KEPT')
    } finally {
      await fix.runner.shutdown()
      fix.store.close()
    }
  }, 15_000)

  it('6. B1/B2 回归：限流完成后 commentAndRework 保留批注 prompt；stderr 含 429 但 exitCode=0 不误判重跑', async () => {
    const repo = join(mkTmp('s5b-b12-repo-'), 'repo')
    initGitRepo(repo)
    const dir = mkTmp('s5b-b12-bin-')
    const b1Cli = writeScript(dir, 'b1-claude', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const promptArg = args[args.length - 1] || '';
      const appSrc = fs.readFileSync('src/app.ts', 'utf8');
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'b1-sid-1' }));
      if (!args.includes('--resume')) {
        console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, session_id: 'b1-sid-1', errors: ['HTTP 429 rate_limit retry-after-ms: 10'] }));
        process.exit(1);
      }
      if (!appSrc.includes('app = 2')) {
        fs.writeFileSync('src/app.ts', 'export const app = 2\\n');
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'b1-sid-1', result: 'INIT_OK' }));
        process.exit(0);
      }
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'b1-sid-1', result: promptArg.includes('BOSS_NOTE_CHECK') && !promptArg.includes('[系统恢复]') ? 'REWORK_GOT_NOTE' : 'SWALLOWED:' + promptArg }));
    `)
    const b2Cli = writeScript(dir, 'b2-claude', `
      const args = process.argv.slice(2);
      console.error('Attempt 1 failed with status 429. Retrying...');
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'b2-sid-1' }));
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'b2-tu', name: 'Read', input: {} } } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'b2-sid-1', result: args.includes('--resume') ? 'RERUN_429' : 'CLI_SUCCEEDED_AFTER_429' }));
    `)
    const fix = await createRunnerFixture({
      quotaBackoffBaseMs: 20,
      getDiffReviewStage: () => 'disabled',
      settings: {
        workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { defaults: { coding: 'claude', readonly: 'claude' }, overrides: { claude: { command: b1Cli } } },
      },
    })
    const phases: string[] = []
    let b2Tools = 0
    fix.bus.subscribe(ev => {
      if (ev.type === 'task.phase') phases.push(String((ev.data as { phase?: string }).phase))
      if (ev.type === 'task.tool' && (ev.data as { toolName?: string }).toolName === 'Read') b2Tools += 1
    })
    try {
      // B1: 首次限流重试 1 次后完成，随后 commentAndRework 首轮必须收到老板批注而非 [系统恢复]
      const t1 = await fix.runner.start({ mode: 'coding', title: 'b1-rework', prompt: 'initial task', workspaceId: 'ws1' })
      const d1 = await fix.runner.waitFor(t1.id)
      expect(d1?.status).toBe('completed')
      expect(d1?.quotaRetryCount).toBe(1)
      const rw = await fix.runner.commentAndRework(t1.id, { path: 'src/app.ts', line: 1, comment: 'BOSS_NOTE_CHECK' })
      expect(rw.quotaRetryCount).toBeUndefined()
      const rwDone = await fix.runner.waitFor(t1.id)
      expect(rwDone?.status).toBe('completed')
      expect(rwDone?.delivery?.summary).toBe('REWORK_GOT_NOTE')

      // B2: stderr 含 429 但 exitCode=0 成功，不得进入 waiting_quota 或重跑
      phases.length = 0
      fix.updateSettings({ harnesses: { overrides: { claude: { command: b2Cli } } } })
      const t2 = await fix.runner.start({ mode: 'readonly', title: 'b2-ok-429', prompt: 'run', harness: 'claude', cwd: repo })
      const d2 = await fix.runner.waitFor(t2.id)
      expect(d2?.status).toBe('completed')
      expect(d2?.delivery?.summary).toBe('CLI_SUCCEEDED_AFTER_429')
      expect(phases).not.toContain('waiting_quota')
      expect(d2?.quotaRetryCount).toBeUndefined()
      expect(b2Tools).toBe(1)
    } finally {
      await fix.runner.shutdown()
      fix.store.close()
    }
  }, 15_000)

  it('7. B3/B5/M4/M5 回归：Pi 返工增量记账、enforce unmeasured 与 observe 回调落盘、diff_review 期 steer 409、prepareOutput 脱敏', async () => {
    const repo = join(mkTmp('s5b-b35-repo-'), 'repo')
    initGitRepo(repo)
    let piRound = 0
    const port = await startMockServer(body => {
      piRound += 1
      const msgs = (body['messages'] as Array<{ role?: string; content?: unknown }>) ?? []
      const text = JSON.stringify(msgs)
      if (text.includes('REWORK_DELTA_NOTE')) {
        return { chunks: [{ id: 'r2', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', content: text.includes('[系统恢复]') ? 'WRONG_RECOVERY' : 'PI_DELTA_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } }] }
      }
      if (msgs.filter(m => m.role === 'tool').length === 0 && text.includes('WRITE_CODE_FOR_DIFF')) {
        return { chunks: [{ id: 'w1', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'cw1', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'src/app.ts', content: Array.from({ length: 55 }, (_, i) => `export const x${i} = ${i}`).join('\n') }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 } }] }
      }
      const bigInit = text.includes('BIG_INIT_50K')
      return {
        chunks: [{
          id: `c${piRound}`, object: 'chat.completion.chunk', created: 1, model: 'm1',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'PI_INIT_OK' }, finish_reason: 'stop' }],
          usage: bigInit ? { prompt_tokens: 45_000, completion_tokens: 5_000, total_tokens: 50_000 } : { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
        }],
      }
    })

    const dir = mkTmp('s5b-b35-bin-')
    const garbledRevCli = writeScript(dir, 'garbled-rev', `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'gr-1' }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'not-valid-json' }));
    `)
    const slowObsRevCli = writeScript(dir, 'slow-obs-rev', `
      setTimeout(() => {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'obs-1' }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ verdict: 'request_changes', summary: 'found bug', findings: [{ severity: 'high', file: 'src/app.ts', line: 1, issue: 'obs issue', evidence: 'src/app.ts:1' }] }) }));
      }, 120);
    `)

    let stage: 'observe' | 'active' | 'enforce' | 'disabled' = 'disabled'
    const fix = await createRunnerFixture({
      getDiffReviewStage: () => stage,
      settings: {
        approvalMode: 'full-trust',
        workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree', prepare: 'echo "API_KEY=sk-secret-token-1234567890abcdef"' }],
        harnesses: { defaults: { coding: 'pi', diffReview: 'claude' }, overrides: { claude: { command: garbledRevCli } } },
      },
    })
    fix.providers.upsertProvider({ id: 'mock', name: 'M', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', models: [{ id: 'm1', name: 'm1' }] })
    fix.updateSettings({ models: { codingWorker: { provider: 'mock', model: 'm1' } } })

    try {
      // B3 + M4: 首轮 50K token 且 prepareOutput 脱敏；返工限额 10K 不误熔断，M0 仅记 150 增量
      const tInit = await fix.runner.start({ mode: 'coding', title: 'b3-pi', prompt: 'BIG_INIT_50K', workspaceId: 'ws1' })
      const dInit = await fix.runner.waitFor(tInit.id)
      expect(dInit?.status).toBe('completed')
      expect(dInit?.tokens?.total).toBe(50_000)
      if (isOsSandboxAvailable()) {
        expect(dInit?.prepareOutput).toContain('[REDACTED]')
        expect(dInit?.prepareOutput).not.toContain('sk-secret-token-1234567890abcdef')
      }

      fix.updateSettings({ maxTaskTokens: 10_000 })
      await fix.runner.commentAndRework(tInit.id, { path: 'src/app.ts', line: 1, comment: 'REWORK_DELTA_NOTE' })
      const dRework = await fix.runner.waitFor(tInit.id)
      expect(dRework?.status).toBe('completed')
      expect(dRework?.delivery?.summary).toBe('PI_DELTA_OK')
      expect(dRework?.tokens?.total).toBe(150)
      const r1UsageRow = fix.store.db.prepare("SELECT value FROM event_spine WHERE id = ?").get(`usage:${tInit.id}:r1:completed`) as { value: string } | undefined
      expect(r1UsageRow).toBeDefined()
      expect(JSON.parse(r1UsageRow!.value).payload.tokens.total).toBe(150)
      expect(JSON.parse(r1UsageRow!.value).payload.billableTokens).toBe(150)

      // B5 enforce unmeasured + M5 diff_review 期间 steer() 必须抛 409
      fix.updateSettings({
        maxTaskTokens: 400_000,
        workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
      })
      stage = 'enforce'
      let steerDuringReviewRejected = false
      const unsubSteer = fix.bus.subscribe(ev => {
        if (ev.type === 'task.phase' && (ev.data as { phase?: string }).phase === 'diff_review') {
          const tid = String((ev.data as { id?: string }).id)
          void fix.runner.steer(tid, 'LATE_STEER').catch(err => {
            if ((err as { statusCode?: number }).statusCode === 409) steerDuringReviewRejected = true
          })
        }
      })
      const tEnf = await fix.runner.start({ mode: 'coding', title: 'b5-enforce', prompt: 'WRITE_CODE_FOR_DIFF', workspaceId: 'ws1' })
      const dEnf = await fix.runner.waitFor(tEnf.id)
      unsubSteer()
      expect(steerDuringReviewRejected).toBe(true)
      expect(dEnf?.status).toBe('completed')
      expect(dEnf?.delivery?.diffReview).toMatchObject({ kind: 'unmeasured', cause: 'parse-failed', mode: 'enforce', harness: 'claude' })
      const enfRow = fix.store.db.prepare("SELECT value FROM event_spine WHERE id = ?").get(`diff_review:${tEnf.id}:sync`) as { value: string } | undefined
      expect(JSON.parse(enfRow!.value).payload).toMatchObject({ kind: 'unmeasured', cause: 'parse-failed' })

      // B5 observe: 不调用 Stage-3 LLM，诚实落盘 unmeasured(no-evidence) 与 :sync M0
      stage = 'observe'
      fix.updateSettings({ harnesses: { defaults: { coding: 'pi', diffReview: 'claude' }, overrides: { claude: { command: slowObsRevCli } } } })
      const tObs = await fix.runner.start({ mode: 'coding', title: 'b5-observe', prompt: 'WRITE_CODE_FOR_DIFF', workspaceId: 'ws1' })
      const dObs = await fix.runner.waitFor(tObs.id)
      expect(dObs?.status).toBe('completed')
      expect(dObs?.delivery?.diffReview).toMatchObject({ kind: 'unmeasured', cause: 'no-evidence', mode: 'observe' })
      const obsSyncRow = fix.store.db.prepare("SELECT value FROM event_spine WHERE id = ?").get(`diff_review:${tObs.id}:sync`) as { value: string } | undefined
      expect(JSON.parse(obsSyncRow!.value).payload).toMatchObject({ kind: 'unmeasured', cause: 'no-evidence', mode: 'observe' })
    } finally {
      await fix.runner.shutdown()
      fix.store.close()
    }
  }, 15_000)
})
