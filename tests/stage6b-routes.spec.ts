/** Stage 6B Wave 2A 红绿验收：全量 11 条 HTTP 路由（200/202 与 400/404/409 校验）及 worker-guard inputSummary 脱敏接线。 */
import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { createWorkerGuardExtension, type TaskRecord } from '../src/runtime/worker-guard.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'
import { createSpineAppender, createSpineFlusher, ensureSpineSchema, type ShardSink } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { provisionWorktree, type WorkspaceDef } from '../src/workspaces/index.ts'

const temps: string[] = []
const servers: Server[] = []
const apps: BackendApp[] = []
const origPath = process.env.PATH

afterEach(async () => {
  process.env.PATH = origPath
  while (apps.length) await apps.pop()!.close()
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

function gitSync(args: readonly string[], cwd: string): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()
}

function writeExec(dir: string, name: string, code: string): string {
  const p = join(dir, name)
  writeFileSync(p, `#!/usr/bin/env node\n${code}\n`, 'utf8')
  chmodSync(p, 0o755)
  return p
}

function initRepo(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const app = 1\nexport const keep = true\n', 'utf8')
  gitSync(['init', '-b', 'main'], dir)
  gitSync(['config', 'user.email', 'test@local'], dir)
  gitSync(['config', 'user.name', 'Tester'], dir)
  gitSync(['add', '-A'], dir)
  gitSync(['commit', '-m', 'init'], dir)
}

async function reqJson(baseUrl: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

describe('Stage 6B Wave 2A: HTTP Routes & worker-guard inputSummary', () => {
  it('1. POST /api/chat/steer 校验 400/409 与思考期 202 steer/followUp', async () => {
    const root = mkTmp('s6b-http-steer-')
    let releaseTurn!: () => void
    const turnGate = new Promise<void>(r => { releaseTurn = r })

    const llmSrv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const users = (body.messages ?? []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
        const last = users.filter(t => !t.includes('[本轮动态上下文]')).at(-1) ?? ''
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        const done = () => { if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end() } }
        if (last.includes('HOLD_TURN')) {
          emit({ role: 'assistant', content: '思考中' })
          void turnGate.then(() => { emit({}, 'stop'); done() })
          return
        }
        emit({ role: 'assistant', content: last.includes('纠偏X') ? '已按纠偏X调整' : 'ok' })
        emit({}, 'stop'); done()
      })
    })
    servers.push(llmSrv)
    const llmPort = await new Promise<number>(r => llmSrv.listen(0, '127.0.0.1', () => r((llmSrv.address() as { port: number }).port)))

    const app = await createBackendApp({ stateDir: join(root, 'state'), includeBuiltinDeposits: false })
    apps.push(app)
    const port = await app.start(0)
    const baseUrl = `http://127.0.0.1:${port}`

    expect((await reqJson(baseUrl, 'POST', '/api/chat/steer', { text: '   ' })).status).toBe(400)
    expect((await reqJson(baseUrl, 'POST', '/api/chat/steer', { text: 'hi', mode: 'bad' })).status).toBe(400)
    expect((await reqJson(baseUrl, 'POST', '/api/chat/steer', { text: 'hi' })).status).toBe(409)

    app.host.providers.upsertProvider({
      id: 'local', name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: 'sk-test-1234',
      models: [{ id: 'sec-m', name: 'Sec' }],
    })
    app.host.updateSettings({ models: { secretary: { provider: 'local', model: 'sec-m' } } })

    const deltas: string[] = []
    const unsub = app.host.bus.subscribe(ev => {
      if (ev.type === 'chat.delta') deltas.push(String((ev.data as { delta?: string }).delta ?? ''))
    })
    const chatPromise = reqJson(baseUrl, 'POST', '/api/chat', { text: 'HOLD_TURN' })
    for (let i = 0; i < 80 && !deltas.some(d => d.includes('思考中')); i++) await new Promise(r => setTimeout(r, 20))

    const steered = await reqJson(baseUrl, 'POST', '/api/chat/steer', { text: '纠偏X' })
    expect(steered.status).toBe(202)
    expect(steered.body['ok']).toBe(true)
    expect(steered.body['mode']).toBe('steer')
    expect((steered.body['bossEntry'] as { text?: string }).text).toBe('纠偏X')

    releaseTurn()
    const chatRes = await chatPromise
    unsub()
    expect(chatRes.status).toBe(200)
    expect((chatRes.body['replyEntry'] as { text?: string }).text).toContain('已按纠偏X调整')
  }, 15_000)

  it('2. diff / comments(batch+single) / resolveComment / revert-file / rollback 全链路与校验', async () => {
    const root = mkTmp('s6b-http-diff-')
    const repo = join(root, 'repo'), binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    initRepo(repo)
    const cli = writeExec(binDir, 'claude-stub', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const p = args[args.length - 1] || '';
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-1' }));
      if (!args.includes('--resume')) {
        fs.writeFileSync('src/app.ts', 'export const app = 2\\nexport const keep = true\\n');
        fs.writeFileSync('src/added.ts', 'export const added = 1\\n');
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-1', result: 'DONE_1' }));
      } else {
        fs.writeFileSync('src/app.ts', 'export const app = 3\\nexport const keep = true\\n');
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-1', result: p.includes('BATCH_1') ? 'REWORK_BATCH' : 'REWORK_SINGLE' }));
      }
    `)
    const app = await createBackendApp({
      stateDir: join(root, 'state'), includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: cli } } },
      },
    })
    apps.push(app)
    const baseUrl = `http://127.0.0.1:${await app.start(0)}`

    // 启动并等待任务完成
    const created = await reqJson(baseUrl, 'POST', '/api/tasks', { mode: 'coding', title: 'diff-task', prompt: 'edit app', workspaceId: 'ws1' })
    expect(created.status).toBe(202)
    const taskId = String(created.body['id'])
    await app.host.tasks.waitFor(taskId)

    // GET /api/tasks/:id/diff
    expect((await reqJson(baseUrl, 'GET', '/api/tasks/tk-missing/diff')).status).toBe(404)
    const diffRes = await reqJson(baseUrl, 'GET', `/api/tasks/${taskId}/diff`)
    expect(diffRes.status).toBe(200)
    expect(diffRes.body['taskId']).toBe(taskId)
    expect(diffRes.body['baseBranch']).toBe('main')
    expect((diffRes.body['files'] as Array<{ path: string }>).map(f => f.path)).toEqual(expect.arrayContaining(['src/app.ts', 'src/added.ts']))

    // POST /api/tasks/:id/comments 校验 400/404 与批量 202
    expect((await reqJson(baseUrl, 'POST', '/api/tasks/tk-missing/comments', { path: 'src/app.ts', line: 1, comment: 'x' })).status).toBe(404)
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/comments`, { comments: [] })).status).toBe(400)
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/comments`, { path: '../evil', line: 1, comment: 'x' })).status).toBe(400)

    // 运行中任务触发 409 校验（含 comments / rebase-resolve / revert-file / rollback）
    app.host.tasks.upsert({ ...app.host.tasks.get(taskId)!, status: 'running' })
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/comments`, { path: 'src/app.ts', line: 1, comment: 'x' })).status).toBe(409)
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/rebase-resolve`)).status).toBe(409)
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/revert-file`, { path: 'src/app.ts' })).status).toBe(409)
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/rollback`, { ref: `refs/dsh-checkpoints/${taskId}/r1` })).status).toBe(409)
    app.host.tasks.upsert({ ...app.host.tasks.get(taskId)!, status: 'completed' })

    // B2 HTTP 并发返工：同时发出两个 POST /comments 必须 1 个 202、1 个 409
    const raceComments = await Promise.all([
      reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/comments`, { path: 'src/app.ts', line: 1, comment: 'RACE_1' }),
      reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/comments`, { path: 'src/app.ts', line: 1, comment: 'RACE_2' }),
    ])
    expect(raceComments.map(r => r.status).sort()).toEqual([202, 409])
    await app.host.tasks.waitFor(taskId)

    const batchRes = await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/comments`, {
      comments: [
        { path: 'src/app.ts', line: 1, side: 'new', comment: 'BATCH_1' },
        { path: 'src/app.ts', line: 2, side: 'old', comment: 'BATCH_2' },
      ],
    })
    expect(batchRes.status).toBe(202)
    await app.host.tasks.waitFor(taskId)

    // 单条兼容格式 { path, line, comment }
    const singleRes = await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/comments`, { path: 'src/app.ts', line: 1, comment: 'SINGLE_3' })
    expect(singleRes.status).toBe(202)
    const afterSingle = await app.host.tasks.waitFor(taskId)
    expect(afterSingle?.comments?.length).toBe(4)
    const cpRef = afterSingle!.checkpoints![0]!.ref
    const cId = afterSingle!.comments![0]!.id

    // PATCH /api/tasks/:id/comments/:commentId
    expect((await reqJson(baseUrl, 'PATCH', `/api/tasks/${taskId}/comments/${cId}`, { resolved: 'yes' })).status).toBe(400)
    expect((await reqJson(baseUrl, 'PATCH', `/api/tasks/${taskId}/comments/cmt-missing`, { resolved: true })).status).toBe(404)
    const resolved = await reqJson(baseUrl, 'PATCH', `/api/tasks/${taskId}/comments/${cId}`, { resolved: true })
    expect(resolved.status).toBe(200)
    expect((resolved.body['comments'] as Array<{ id: string; resolved?: boolean }>)[0]!.resolved).toBe(true)

    // POST /api/tasks/:id/revert-file
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/revert-file`, { path: '.env' })).status).toBe(400)
    expect((await reqJson(baseUrl, 'POST', '/api/tasks/tk-missing/revert-file', { path: 'src/app.ts' })).status).toBe(404)
    const revRes = await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/revert-file`, { path: 'src/added.ts' })
    expect(revRes.status).toBe(200)
    expect(revRes.body['action']).toBe('removed')
    expect(existsSync(join(afterSingle!.workDir, 'src', 'added.ts'))).toBe(false)

    // POST /api/tasks/:id/rollback
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/rollback`, { ref: '' })).status).toBe(400)
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/rollback`, { ref: 'refs/heads/main' })).status).toBe(400)
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/rollback`, { ref: `refs/dsh-checkpoints/${taskId}/r999` })).status).toBe(404)
    const rbRes = await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/rollback`, { ref: cpRef })
    expect(rbRes.status).toBe(200)
    expect(rbRes.body['ok']).toBe(true)
    expect(rbRes.body['ref']).toBe(cpRef)
    expect(readFileSync(join(afterSingle!.workDir, 'src', 'app.ts'), 'utf8')).toContain('export const app = 2')

    // Minor 4: readonly / in-place / 已合并 worktree 一律走 buildFallbackDiff，绝不暴露主仓未提交改动或合并后空 diff
    writeFileSync(join(repo, 'boss-uncommitted.ts'), 'export const secretWip = 1\n', 'utf8')
    const roTask: TaskRecord = {
      id: 'tk-ro-diff', mode: 'readonly', title: 'ro', prompt: 'ro', workDir: repo, editMode: 'readonly',
      workspaceId: 'ws1', status: 'completed', createdAt: new Date().toISOString(),
    }
    app.host.tasks.upsert(roTask)
    const roDiff = await reqJson(baseUrl, 'GET', '/api/tasks/tk-ro-diff/diff')
    expect(roDiff.status).toBe(200)
    expect(roDiff.body['forkPoint']).toBeNull()
    expect(roDiff.body['files']).toEqual([])

    const mergedWtTask: TaskRecord = {
      id: 'tk-merged-diff', mode: 'coding', title: 'merged', prompt: 'm', workDir: repo, editMode: 'worktree',
      workspaceId: 'ws1', branch: 'sec/merged', worktreeMergedAt: new Date().toISOString(), status: 'completed', createdAt: new Date().toISOString(),
      delivery: { summary: 'ok', changedFiles: ['src/app.ts'], patches: [{ path: 'src/app.ts', patch: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-a\n+b' }], verifyResults: [], durationMs: 1, tokens: { input: 1, output: 1, total: 2 }, costTotal: 0 },
    }
    app.host.tasks.upsert(mergedWtTask)
    const mergedDiff = await reqJson(baseUrl, 'GET', '/api/tasks/tk-merged-diff/diff')
    expect(mergedDiff.status).toBe(200)
    expect(mergedDiff.body['forkPoint']).toBeNull()
    expect((mergedDiff.body['files'] as Array<{ path: string }>).map(f => f.path)).toEqual(['src/app.ts'])

    // cleanup worktree 后 GET /api/tasks/:id/diff 安全降级复用 delivery.patches
    const cleaned = await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/cleanup`, { discardUnmerged: true })
    expect(cleaned.status).toBe(200)
    const fallbackDiff = await reqJson(baseUrl, 'GET', `/api/tasks/${taskId}/diff`)
    expect(fallbackDiff.status).toBe(200)
    expect(fallbackDiff.body['forkPoint']).toBeNull()
    expect((fallbackDiff.body['files'] as Array<{ path: string }>).length).toBeGreaterThan(0)
  }, 20_000)

  it('3. merge-check / rebase-resolve / pr / retry 全链路与 400/404/409 校验', async () => {
    const root = mkTmp('s6b-http-git-')
    const bare = join(root, 'origin.git'), repo = join(root, 'repo'), binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    initRepo(repo)
    gitSync(['init', '--bare', bare], root)
    gitSync(['remote', 'add', 'origin', bare], repo)
    gitSync(['push', '-u', 'origin', 'main'], repo)

    const claudeCli = writeExec(binDir, 'claude-rb', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const p = args[args.length - 1] || '';
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-rb' }));
      if (p.includes('变基以解决合并冲突')) {
        fs.writeFileSync('src/app.ts', 'export const app = 200\\nexport const keep = true\\n');
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-rb', result: 'REBASED' }));
      } else {
        fs.writeFileSync('src/app.ts', 'export const app = 100\\nexport const keep = true\\n');
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sid-rb', result: 'INIT_OK' }));
      }
    `)
    const codexCli = writeExec(binDir, 'codex-stub', `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } }));
        else if (msg.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1' } } }));
        else if (msg.method === 'turn/start') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't1', status: 'inProgress', items: [] } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'CODEX_OK' } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 't1', status: 'completed' } } }));
        }
      });
    `)
    writeExec(binDir, 'gh', `
      const args = process.argv.slice(2);
      if (args[0] === '--version') { console.log('gh version 2.60.0'); process.exit(0); }
      if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in'); process.exit(0); }
      if (args[0] === 'pr' && args[1] === 'create') { console.log('https://github.com/acme/repo/pull/88'); process.exit(0); }
      process.exit(1);
    `)
    process.env.PATH = `${binDir}:${origPath ?? ''}`

    const app = await createBackendApp({
      stateDir: join(root, 'state'), includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'ws1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree' }],
        harnesses: { defaults: { coding: 'claude' }, overrides: { claude: { command: claudeCli }, codex: { command: codexCli } } },
      },
    })
    apps.push(app)
    const baseUrl = `http://127.0.0.1:${await app.start(0)}`

    // 404 校验
    expect((await reqJson(baseUrl, 'GET', '/api/tasks/tk-missing/merge-check')).status).toBe(404)
    expect((await reqJson(baseUrl, 'POST', '/api/tasks/tk-missing/rebase-resolve')).status).toBe(404)
    expect((await reqJson(baseUrl, 'POST', '/api/tasks/tk-missing/pr', { push: true })).status).toBe(404)
    expect((await reqJson(baseUrl, 'POST', '/api/tasks/tk-missing/retry', {})).status).toBe(404)

    const t1 = await reqJson(baseUrl, 'POST', '/api/tasks', { mode: 'coding', title: 'git-flow', prompt: 'update app', workspaceId: 'ws1' })
    const taskId = String(t1.body['id'])
    const d1 = await app.host.tasks.waitFor(taskId)
    gitSync(['add', 'src/app.ts'], d1!.workDir)
    gitSync(['commit', '-m', 'wt app=100'], d1!.workDir)

    // 主仓冲突提交 -> merge-check 检出冲突
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 50\nexport const keep = true\n', 'utf8')
    gitSync(['add', 'src/app.ts'], repo)
    gitSync(['commit', '-m', 'main conflict'], repo)

    const mc1 = await reqJson(baseUrl, 'GET', `/api/tasks/${taskId}/merge-check`)
    expect(mc1.status).toBe(200)
    expect(mc1.body['canMerge']).toBe(false)
    expect(mc1.body['conflicts']).toEqual(['src/app.ts'])

    // 运行中任务冲突 409 校验
    app.host.tasks.upsert({ ...app.host.tasks.get(taskId)!, status: 'running' })
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/pr`, { push: true })).status).toBe(409)
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/retry`, {})).status).toBe(409)
    app.host.tasks.upsert({ ...app.host.tasks.get(taskId)!, status: 'completed' })

    // rebase-resolve -> 202 并解决冲突
    const rbRes = await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/rebase-resolve`)
    expect(rbRes.status).toBe(202)
    await app.host.tasks.waitFor(taskId)

    const mc2 = await reqJson(baseUrl, 'GET', `/api/tasks/${taskId}/merge-check`)
    expect(mc2.status).toBe(200)
    expect(mc2.body['canMerge']).toBe(true)
    expect(mc2.body['conflicts']).toEqual([])

    // PR 校验：未推送禁自动推送(400)、非法字段(400)、显式 push:true 成功并回写 prUrl
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/pr`, { push: 'yes' })).status).toBe(400)
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/pr`, {})).status).toBe(400)
    const prRes = await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/pr`, { title: 'My PR', push: true })
    expect(prRes.status).toBe(200)
    expect(prRes.body['ok']).toBe(true)
    expect(prRes.body['prUrl']).toBe('https://github.com/acme/repo/pull/88')
    const taskAfterPr = await reqJson(baseUrl, 'GET', `/api/tasks/${taskId}`)
    expect(taskAfterPr.body['prUrl']).toBe('https://github.com/acme/repo/pull/88')

    // retry 校验非法 harness -> 400；合法切换 harness -> 202
    expect((await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/retry`, { harness: 'invalid-cli' })).status).toBe(400)
    const retryRes = await reqJson(baseUrl, 'POST', `/api/tasks/${taskId}/retry`, { harness: 'codex' })
    expect(retryRes.status).toBe(202)
    expect(retryRes.body['retryOf']).toBe(taskId)
    expect(retryRes.body['harness']).toBe('codex')
    const retriedId = String(retryRes.body['id'])
    const retryDone = await app.host.tasks.waitFor(retriedId)
    expect(retryDone?.status).toBe('completed')
  }, 20_000)

  it('4. GET /api/governance/badges 轻量统计 M6/RSI 计数且异常安全容错', async () => {
    const root = mkTmp('s6b-http-badges-')
    const app = await createBackendApp({ stateDir: join(root, 'state'), includeBuiltinDeposits: false })
    apps.push(app)
    const baseUrl = `http://127.0.0.1:${await app.start(0)}`

    const empty = await reqJson(baseUrl, 'GET', '/api/governance/badges')
    expect(empty.status).toBe(200)
    expect(empty.body).toEqual({ m6AttentionCount: 0, rsiProposalCount: 0 })

    // 写入 2 条 M6 attention（1 条 pending、1 条 approved）
    const ref1 = app.host.appender.append({
      id: 'b-att-1', at: new Date().toISOString(), stream: 'memory:m6', type: 'trigger.received',
      source: { kind: 'system', ref: 'test' }, evidence: [], taint: 'trusted', payload: {},
    })
    const a1 = await app.host.memory.upsertAttention({ kind: 'verification', sourceRefs: [ref1], question: '待确认条目 1', delaySeen: 1, seenCount: 1 }, 'secretary')
    const a2 = await app.host.memory.upsertAttention({ kind: 'verification', sourceRefs: [ref1], question: '已解决条目 2', delaySeen: 1, seenCount: 1 }, 'secretary')
    await app.host.memory.transitionAttention({ id: a2.item.id, action: 'approve' }, 'user')

    // 写入 2 条相同显式 clusterKey 摩擦事件（触发 1 条 deposit_candidate 提案）
    for (let i = 1; i <= 2; i++) {
      app.host.appender.append({
        id: `b-fric-${i}`, at: '2026-12-09T10:00:00Z', stream: `ticket:tk-${i}`, type: 'worker.tool_blocked',
        source: { kind: 'system', ref: 'guard' }, evidence: [], taint: 'trusted',
        payload: { ticketId: `tk-${i}`, toolName: 'bash', clusterKey: 'gate-contract:demo-friction', reason: 'blocked' },
      })
    }

    const counted = await reqJson(baseUrl, 'GET', '/api/governance/badges')
    expect(counted.status).toBe(200)
    expect(counted.body).toEqual({ m6AttentionCount: 1, rsiProposalCount: 1 })
    expect(a1.item.status).toBe('pending')

    // 破坏 M6 ledger 文件格式验证容错不抛 500
    writeFileSync(join(app.host.memoryDir, 'm6', 'ledger.md'), '{{corrupted:::', 'utf8')
    const safe = await reqJson(baseUrl, 'GET', '/api/governance/badges')
    expect(safe.status).toBe(200)
    expect(safe.body['m6AttentionCount']).toBe(0)
  })

  it('5. worker-guard.ts 提取并脱敏 inputSummary 透传至 RulingManager', async () => {
    const dir = mkTmp('s6b-guard-summary-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const noopSink: ShardSink = { latest: async () => undefined, repairTorn: async () => 0, append: async () => undefined, commit: async () => undefined }
    const bus = new RuntimeEventBus()
    const rulings = new RulingManager(store, createSpineAppender(store, createSpineFlusher(store.db, noopSink)), bus)
    try {
      const task: TaskRecord = {
        id: 'tk-g1', mode: 'coding', title: 'guard-test', prompt: 'p', workDir: dir, editMode: 'in-place', status: 'running', createdAt: new Date().toISOString(),
      }
      const ext = createWorkerGuardExtension({
        task, approvalMode: 'always-ask', verifyCommands: [], signal: new AbortController().signal,
        bus, rulings, setStatus: () => undefined, patches: [], verifyResults: [],
      })
      let handler!: (ev: { toolName: string; toolCallId: string; input: unknown }) => Promise<unknown>
      const runFactory = typeof ext === 'function' ? ext : ext.factory
      runFactory({
        on: (name: string, fn: typeof handler) => { if (name === 'tool_call') handler = fn },
      } as never)

      // 1) bash command 含敏感 Bearer token -> 提取 command 并脱敏
      const p1 = handler({
        toolName: 'bash', toolCallId: 'tc-bash',
        input: { command: 'curl -H "Authorization: Bearer tok_super_secret_123456" https://api.test/run' },
      })
      await Promise.resolve()
      const r1 = rulings.list({ status: 'pending' })[0]!
      expect(r1.inputSummary).toContain('curl -H')
      expect(r1.inputSummary).not.toContain('tok_super_secret_123456')
      expect(r1.inputSummary).toContain('[REDACTED]')
      rulings.resolve(r1.id, { decision: 'approve' })
      await p1

      // 2) write/edit 提取 path 而非长 content
      const p2 = handler({
        toolName: 'write', toolCallId: 'tc-write',
        input: { path: 'src/server/stage6b-routes.ts', content: 'VERY_LONG_FILE_CONTENT' },
      })
      await Promise.resolve()
      const r2 = rulings.list({ status: 'pending' })[0]!
      expect(r2.inputSummary).toBe('src/server/stage6b-routes.ts')
      rulings.resolve(r2.id, { decision: 'approve' })
      await p2
    } finally {
      store.close()
    }
  })
})
