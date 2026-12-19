// @vitest-environment jsdom
import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import type { SecretaryToolsHost } from '../src/runtime/secretary-tools.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { TaskBriefingScheduler, type OwedThreadBriefingItem } from '../src/runtime/task-briefing.ts'
import type { TaskRecord } from '../src/runtime/worker-guard.ts'
import { executePiTask, summarizePiToolArgs } from '../src/runtime/worker-pi-exec.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import type { FeedEntry } from '../app/src/types.ts'

const capturedToolsHosts: SecretaryToolsHost[] = []
vi.mock('../src/runtime/secretary-tools.ts', async importOriginal => {
  const mod = await importOriginal<typeof import('../src/runtime/secretary-tools.ts')>()
  return {
    ...mod,
    buildSecretaryTools: (h: SecretaryToolsHost) => {
      capturedToolsHosts.push(h)
      return mod.buildSecretaryTools(h)
    },
  }
})

const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> =>
  import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void }
}

const temps: string[] = []
const servers: Server[] = []
const hosts: SecretaryHost[] = []
const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
  while (hosts.length) await hosts.pop()!.close()
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

const mkTmp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'README.md'), '# demo\n', 'utf8')
  writeFileSync(join(dir, '.env.example'), 'PORT=3000\n', 'utf8')
  writeFileSync(join(dir, '.env'), 'SECRET_KEY=super-secret-env-value\n', 'utf8')
  writeFileSync(join(dir, 'id_rsa'), 'RSA_DUMMY\n', 'utf8')
  mkdirSync(join(dir, 'certs'), { recursive: true })
  writeFileSync(join(dir, 'certs', 'server.pem'), 'CERT_DUMMY\n', 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init commit'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['checkout', '-b', 'feat-alpha'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# demo v2\nAPI_KEY=sk-proj-secret1234567890abcdef\n', 'utf8')
  execFileSync('git', ['commit', '-am', 'update readme with secret'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['checkout', 'main'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# demo dirty\n', 'utf8')
}

async function mountEl(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => {
    await React.act(async () => { root.unmount() })
    host.remove()
  })
  return host
}

describe('v7.9 Packet 1: git_readonly, path scrubbing, briefing guards & frontend preemption', () => {
  it('1. git_readonly tool enforces strict read-only validation, blocks dangerous flags/.env/keys, allows .env templates, redacts & clips output', async () => {
    const { createGitReadonlyToolDefinition } = await loadMod<{
      createGitReadonlyToolDefinition: (workDir: string) => {
        name: string
        execute: (id: string, params: { subcommand: string; args?: string[] }) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown }>
      }
    }>('src/runtime/git-readonly-tool.ts')

    const repo = mkTmp('v79-git-ro-')
    initGitRepo(repo)
    const nonGit = mkTmp('v79-non-git-')
    const tool = createGitReadonlyToolDefinition(repo)
    expect(tool.name).toBe('git_readonly')

    // Valid read-only queries
    const st = await tool.execute('c1', { subcommand: 'status', args: ['--short'] })
    expect(st.content[0]?.text).toContain('README.md')

    const lg = await tool.execute('c2', { subcommand: 'log', args: ['-n', '2', '--oneline', 'feat-alpha'] })
    expect(lg.content[0]?.text).toContain('update readme with secret')

    const lgPatch = await tool.execute('c3', { subcommand: 'log', args: ['-n', '1', '-p', 'feat-alpha'] })
    expect(lgPatch.content[0]?.text).toContain('[REDACTED]')
    expect(lgPatch.content[0]?.text).not.toContain('sk-proj-secret1234567890abcdef')

    const br = await tool.execute('c4', { subcommand: 'branch', args: ['--list', '--sort=-committerdate'] })
    expect(br.content[0]?.text).toContain('main')
    expect(br.content[0]?.text).toContain('feat-alpha')

    const rp = await tool.execute('c5', { subcommand: 'rev-parse', args: ['--abbrev-ref', 'HEAD'] })
    expect(rp.content[0]?.text.trim()).toBe('main')

    const envExample = await tool.execute('c6', { subcommand: 'show', args: ['HEAD:.env.example'] })
    expect(envExample.content[0]?.text).toContain('PORT=3000')
    writeFileSync(join(repo, '.env.sample'), 'SAMPLE=1\n', 'utf8')
    writeFileSync(join(repo, '.env.template'), 'TEMPLATE=1\n', 'utf8')
    execFileSync('git', ['add', '.env.sample', '.env.template'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'add templates'], { cwd: repo, stdio: 'ignore' })
    expect((await tool.execute('c6s', { subcommand: 'show', args: ['HEAD:.env.sample'] })).content[0]?.text).toContain('SAMPLE=1')
    expect((await tool.execute('c6t', { subcommand: 'show', args: ['HEAD:.env.template'] })).content[0]?.text).toContain('TEMPLATE=1')
    expect((await tool.execute('c6b', { subcommand: 'branch', args: ['--show-current'] })).content[0]?.text.trim()).toBe('main')
    expect((await tool.execute('c6c', { subcommand: 'branch', args: ['--contains=HEAD'] })).content[0]?.text).toContain('main')

    // Dangerous flags & control chars rejected
    const badCalls: Array<{ subcommand: string; args: string[] }> = [
      { subcommand: 'status', args: ['--short\n--porcelain'] },
      { subcommand: 'status', args: ['ok\0bad'] },
      { subcommand: 'log', args: ['-c', 'core.pager=cat'] },
      { subcommand: 'log', args: ['--config=diff.external=sh'] },
      { subcommand: 'diff', args: ['--exec=whoami'] },
      { subcommand: 'diff', args: ['--upload-pack=evil'] },
      { subcommand: 'diff', args: ['--receive-pack=evil'] },
      { subcommand: 'diff', args: ['--ext-diff'] },
      { subcommand: 'show', args: ['--textconv', 'HEAD:README.md'] },
      { subcommand: 'diff', args: ['-o', '/tmp/leak.patch'] },
      { subcommand: 'log', args: ['--output=/tmp/leak.log'] },
      { subcommand: 'status', args: ['--git-dir=/tmp'] },
      { subcommand: 'status', args: ['--work-tree=/tmp'] },
      { subcommand: 'status', args: ['-p'] },
      { subcommand: 'rev-parse', args: ['-p'] },
      { subcommand: 'branch', args: ['-d', 'feat-alpha'] },
      { subcommand: 'branch', args: ['-D', 'feat-alpha'] },
      { subcommand: 'branch', args: ['-m', 'renamed'] },
      { subcommand: 'branch', args: ['-M', 'renamed'] },
      { subcommand: 'branch', args: ['-f', 'feat-alpha'] },
      { subcommand: 'branch', args: ['--delete', 'feat-alpha'] },
      { subcommand: 'branch', args: ['--move', 'renamed'] },
      { subcommand: 'branch', args: ['--copy', 'copied'] },
      { subcommand: 'branch', args: ['--set-upstream-to=origin/main'] },
      { subcommand: 'branch', args: ['--unset-upstream'] },
      { subcommand: 'branch', args: ['--edit-description'] },
      { subcommand: 'branch', args: ['new-branch-positional'] },
      { subcommand: 'branch', args: ['--list', 'feat-alpha'] },
      { subcommand: 'show', args: ['HEAD:.env'] },
      { subcommand: 'diff', args: ['--', '.env'] },
      { subcommand: 'log', args: ['-p', '--', '.env.local'] },
      { subcommand: 'show', args: ['HEAD:id_rsa'] },
      { subcommand: 'show', args: ['HEAD:certs/server.pem'] },
      { subcommand: 'diff', args: ['--', 'private.key'] },
    ]
    for (const call of badCalls) {
      const res = await tool.execute('bad', call)
      const parsed = JSON.parse(res.content[0]!.text) as { ok: boolean; error?: string }
      expect(parsed.ok, JSON.stringify(call)).toBe(false)
      expect(parsed.error, JSON.stringify(call)).toBeTruthy()
    }

    // Non-git folder returns structured { ok: false, error } without throwing
    const nonGitTool = createGitReadonlyToolDefinition(nonGit)
    const nonGitRes = await nonGitTool.execute('c-nongit', { subcommand: 'status' })
    const parsedNonGit = JSON.parse(nonGitRes.content[0]!.text) as { ok: boolean; error?: string }
    expect(parsedNonGit.ok).toBe(false)
    expect(parsedNonGit.error).toBeTruthy()

    // Output clipping <= 16_000 chars
    writeFileSync(join(repo, 'big.txt'), `${'x'.repeat(25_000)}\n`, 'utf8')
    execFileSync('git', ['add', 'big.txt'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'big file'], { cwd: repo, stdio: 'ignore' })
    const bigShow = await tool.execute('c-big', { subcommand: 'show', args: ['HEAD'] })
    expect(bigShow.content[0]!.text.length).toBeLessThanOrEqual(16_000)
  })

  it('2. mounts git_readonly on readonly Pi workers, scrubs /var/folders + /tmp + workDir in summarizePiToolArgs, and updates READONLY_SPEED_PROMPT', async () => {
    const { READONLY_SPEED_PROMPT } = await loadMod<{ READONLY_SPEED_PROMPT: string }>('src/runtime/worker-runner-helpers.ts')
    expect(READONLY_SPEED_PROMPT).toContain('git_readonly')
    expect(READONLY_SPEED_PROMPT).toContain('.git/objects')

    expect(summarizePiToolArgs('git_readonly', { subcommand: 'log', args: ['-n', '5', '--oneline'] })).toBe('git log -n 5 --oneline')
    expect(summarizePiToolArgs('git_readonly', { subcommand: 'diff', args: ['--', '/var/folders/12/abcd/T/work-99/src/a.ts'] })).toBe('git diff -- src/a.ts')
    expect(summarizePiToolArgs('read', { path: '/var/folders/12/abcd/T/work-99/src/a.ts' })).toBe('src/a.ts')
    expect(summarizePiToolArgs('read', { path: '/private/var/folders/12/abcd/T/work-99/src/a.ts' })).toBe('src/a.ts')
    expect(summarizePiToolArgs('read', { path: '/tmp/wt-123/src/b.ts' })).toBe('src/b.ts')
    expect(summarizePiToolArgs('read', { path: '/Users/dev/repo/src/c.ts' }, '/Users/dev/repo')).toBe('src/c.ts')

    const dir = mkTmp('v79-pi-git-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'repo')
    initGitRepo(workDir)
    mkdirSync(stateDir, { recursive: true })

    let turn = 0
    const seenToolNames: string[] = []
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; tools?: Array<{ function?: { name?: string } }> }
        if (turn === 0) seenToolNames.push(...(body.tools ?? []).map(t => t.function?.name ?? '').filter(Boolean))
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const writeChunk = (obj: Record<string, unknown>) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
        if (turn === 0) {
          turn += 1
          writeChunk({
            id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model,
            choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'tc-git', type: 'function', function: { name: 'git_readonly', arguments: JSON.stringify({ subcommand: 'log', args: ['-n', '2', '--oneline'] }) } }] }, finish_reason: 'tool_calls' }],
          })
          writeChunk({ id: 'c1b', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
        } else {
          writeChunk({ id: 'c2', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: '已查清提交记录。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
        }
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(srv)
    const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    const store = new StateStore(join(stateDir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'memory'), lock: new GitRepoLock() }))
    const appender = createSpineAppender(store, flusher)
    const providers = await ProviderManager.create(stateDir)
    providers.upsertProvider({
      id: 'local', name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test-1234',
      models: [{ id: 'fast', name: 'Fast' }],
    })
    const rulings = new RulingManager(store, appender, bus)
    const settings = SettingsSchema.parse({ models: { fastWorker: { provider: 'local', model: 'fast' } } })

    const toolEvents: Array<{ phase?: string; toolName?: string; summary?: string }> = []
    bus.subscribe(ev => { if (ev.type === 'task.tool') toolEvents.push(ev.data as { phase?: string; toolName?: string; summary?: string }) })

    let rec: TaskRecord = {
      id: 'tk-git-ro', mode: 'readonly', title: '查 Git', prompt: '查最近提交',
      workDir, editMode: 'readonly', status: 'running', createdAt: new Date().toISOString(),
    }
    const out = await executePiTask({
      task: rec, prompt: rec.prompt, approvalMode: 'full-trust', verifyCommands: [],
      signal: new AbortController().signal, shutdownSignal: new AbortController().signal,
      maxTurns: 5, maxTokens: 50_000, stateDir, sessionsDir: join(dir, 'sessions'), memoryDir: join(dir, 'memory'),
      bus, appender, providers, rulings, getSettings: () => settings, getTask: () => rec,
      upsert: r => { rec = r; return r }, finishFailed: (i, e) => ({ ...i, status: 'failed', error: e }),
      isClosed: () => false, now: () => new Date(), diffReviewStage: 'observe',
      runDiffReview: async () => ({ status: 'ok', verdict: 'approve', summary: '', findings: [] }),
      registerPiSession: () => undefined, unregisterPiSession: () => undefined,
    })

    expect(out.status).toBe('completed')
    expect(seenToolNames).toContain('git_readonly')
    expect(toolEvents.some(e => e.phase === 'start' && e.toolName === 'git_readonly' && e.summary === 'git log -n 2 --oneline')).toBe(true)
    rulings.dispose()
    store.close()
  }, 15_000)

  it('3. batchWaitMaxMs defaults to 45s, thread sessionEpoch ignores stale reports, and SecretaryHost tracks active-turn polls', async () => {
    vi.useFakeTimers()
    const briefedBatches: string[][] = []
    const tasks = new Map<string, TaskRecord>([
      ['t1', { id: 't1', mode: 'readonly', title: 'A', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'completed', createdAt: '2026-12-19T00:00:00Z' }],
      ['t2', { id: 't2', mode: 'readonly', title: 'B', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'running', createdAt: '2026-12-19T00:00:00Z' }],
    ])
    const sched = new TaskBriefingScheduler({
      getTask: id => tasks.get(id),
      isBossChatBusy: () => false,
      debounceMs: 10,
      runBriefing: async recs => { briefedBatches.push(recs.map(r => r.id)); return 'done' },
    })
    sched.registerBatchTask('b1', 't1')
    sched.registerBatchTask('b1', 't2')
    sched.onTaskFinished(tasks.get('t1')!)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(briefedBatches).toEqual([])
    await vi.advanceTimersByTimeAsync(25_500)
    expect(briefedBatches).toEqual([['t1']])
    sched.dispose()
    vi.useRealTimers()

    // Thread sessionEpoch guard
    const briefedThreads: string[] = []
    const epSched = new TaskBriefingScheduler({
      getTask: () => undefined,
      isBossChatBusy: () => false,
      debounceMs: 10,
      runBriefing: async () => 'done',
      runThreadBriefing: async items => { briefedThreads.push(...items.map(i => i.turnId)); return 'done' },
    })
    const ep0 = epSched.getSessionEpoch()
    const mkThreadItem = (turnId: string, sessionEpoch?: number): OwedThreadBriefingItem => ({
      threadId: 'th-ep', title: 't', harness: 'pi', turnId, status: 'completed',
      brief: 'ok', promptPreview: 'p', deliveryFeedId: `th-rep-th-ep-${turnId}`,
      ...(sessionEpoch !== undefined ? { sessionEpoch } : {}),
    })
    epSched.resetSessionEpoch()
    expect(epSched.getSessionEpoch()).toBe(ep0 + 1)
    epSched.onThreadReportFinished(mkThreadItem('turn-stale-arg'), ep0)
    epSched.onThreadReportFinished(mkThreadItem('turn-stale-field', ep0))
    epSched.onThreadReportFinished(mkThreadItem('turn-fresh', ep0 + 1))
    await new Promise(r => setTimeout(r, 40))
    expect(briefedThreads).toEqual(['turn-fresh'])
    epSched.dispose()

    // SecretaryHost activeTurnDispatchedIds & activeTurnStatusPolls + thread sessionEpoch guard
    capturedToolsHosts.length = 0
    const dir = mkTmp('v79-host-poll-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'repo')
    initGitRepo(workDir)
    let pollChecksDuringTurn: Array<{ dispatchedInTurn: boolean; pollCount: number }> = []
    let briefingInFlightDuringTurn = true
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const last = (body.messages ?? []).at(-1)
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) =>
          res.write(`data: ${JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        if (body.model === 'fast-m') {
          emit({ role: 'assistant', content: 'done' }); emit({}, 'stop'); res.write('data: [DONE]\n\n'); res.end(); return
        }
        const lastUser = JSON.stringify((body.messages ?? []).filter(m => m.role === 'user').at(-1)?.content ?? '')
        if (lastUser.includes('后台任务已完成') || lastUser.includes('子会话已完成本轮执行')) {
          emit({ role: 'assistant', content: `汇报：${lastUser.slice(0, 40)}` }); emit({}, 'stop'); res.write('data: [DONE]\n\n'); res.end(); return
        }
        if (last?.role !== 'tool') {
          emit({ role: 'assistant', tool_calls: [{ index: 0, id: 'c_ro', type: 'function', function: { name: 'run_readonly', arguments: JSON.stringify({ title: '查', prompt: '看README', workspace: 'demo' }) } }] })
          emit({}, 'tool_calls'); res.write('data: [DONE]\n\n'); res.end(); return
        }
        const toolOut = JSON.parse(String(last.content)) as { taskId: string }
        const toolsHost = capturedToolsHosts.at(-1)!
        briefingInFlightDuringTurn = toolsHost.isBriefingInFlight!()
        pollChecksDuringTurn.push(toolsHost.checkActiveTurnStatusPoll!(toolOut.taskId))
        pollChecksDuringTurn.push(toolsHost.checkActiveTurnStatusPoll!('tk-unrelated'))
        emit({ role: 'assistant', content: '已查。' }); emit({}, 'stop'); res.write('data: [DONE]\n\n'); res.end()
      })
    })
    servers.push(srv)
    const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    const host = await SecretaryHost.create({ stateDir })
    hosts.push(host)
    host.providers.upsertProvider({
      id: 'local', name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test-1234',
      models: [{ id: 'sec-m', name: 'Sec' }, { id: 'fast-m', name: 'Fast' }],
    })
    host.updateSettings({
      briefingMode: 'auto',
      models: { secretary: { provider: 'local', model: 'sec-m' }, fastWorker: { provider: 'local', model: 'fast-m' } },
      workspaces: [{ id: 'demo', repository: workDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place' }],
    })
    await host.chat('帮我查 README')
    expect(briefingInFlightDuringTurn).toBe(false)
    expect(pollChecksDuringTurn).toEqual([
      { dispatchedInTurn: true, pollCount: 1 },
      { dispatchedInTurn: false, pollCount: 2 },
    ])
    // Resets in finally after chat() finishes
    const toolsHost = capturedToolsHosts.at(-1)!
    expect(toolsHost.checkActiveTurnStatusPoll!()).toEqual({ dispatchedInTurn: false, pollCount: 1 })

    // Wait for background readonly task before testing thread epoch reset
    for (let i = 0; i < 60 && host.tasks.list().some(t => t.status === 'running' || t.status === 'queued'); i++) {
      await new Promise(r => setTimeout(r, 30))
    }

    // Track pre-reset secretary thread turn via bus, then reset session -> stale report MUST be ignored
    host.bus.emit('thread.item', {
      threadId: 'th-stale-1', seq: 1,
      item: { id: 'u-1', kind: 'user_message', origin: 'secretary', createdAt: new Date().toISOString(), text: 'check' },
    })
    await host.resetSecretarySession()
    host.notifyThreadReport({
      threadId: 'th-stale-1', title: '旧工位', harness: 'pi', turnId: 'turn-old',
      status: 'completed', brief: 'OLD_STALE_REPORT', promptPreview: 'p', deliveryFeedId: 'th-rep-th-stale-1-turn-old',
    })
    await new Promise(r => setTimeout(r, 140))
    expect(host.getFeed(30).some(f => f.text.includes('OLD_STALE_REPORT'))).toBe(false)
  }, 15_000)

  it('4. frontend fixes briefing stream 409 steer race, ignores chat.aborted(source: briefing) mid-preemption, and registers task.tool + memory.updated in SSE', async () => {
    const sseSrc = readFileSync(join(process.cwd(), 'app/src/lib/sse.ts'), 'utf8')
    expect(sseSrc).toContain("'task.tool'")
    expect(sseSrc).toContain("'memory.updated'")

    const { shouldIgnoreBriefingTerminalDuringBossSend } = await loadMod<{
      shouldIgnoreBriefingTerminalDuringBossSend: (bossSendInFlight: boolean, eventData: Record<string, unknown>, activeAttemptId: string | null) => boolean
    }>('app/src/lib/feed-reducer.ts')
    expect(shouldIgnoreBriefingTerminalDuringBossSend(true, { source: 'briefing', attemptId: 'brf-1' }, 'brf-1')).toBe(true)
    expect(shouldIgnoreBriefingTerminalDuringBossSend(true, { source: 'briefing' }, null)).toBe(true)
    expect(shouldIgnoreBriefingTerminalDuringBossSend(false, { source: 'briefing', attemptId: 'brf-1' }, 'brf-1')).toBe(false)
    expect(shouldIgnoreBriefingTerminalDuringBossSend(true, { source: 'boss', attemptId: 'att-1' }, 'att-1')).toBe(false)
    expect(shouldIgnoreBriefingTerminalDuringBossSend(true, { source: 'briefing', attemptId: 'brf-1' }, 'att-1')).toBe(false)

    const { api } = await loadMod<{
      api: { sendSecretaryChat: (t: string, o?: Record<string, unknown>) => Promise<unknown>; steerSecretaryChat: (t: string, m?: string) => Promise<unknown> }
    }>('app/src/lib/api.ts')
    const { useSecretarySend } = await loadMod<{ useSecretarySend: (d: Record<string, unknown>) => (p: Record<string, unknown>) => Promise<void> }>('app/src/hooks/useSecretarySend.ts')
    const { createWorkbenchBusHandler } = await loadMod<{ createWorkbenchBusHandler: (d: Record<string, unknown>) => (ev: Record<string, unknown>) => void }>('app/src/hooks/workbench-bus-events.ts')

    let feedState: FeedEntry[] = []
    let secBusyState = false
    const secBusyRef = { current: false }
    const bossTurnInFlightRef = { current: false }
    const activeAttemptIdRef = { current: null as string | null }
    const setSecBusy = vi.fn((v: boolean | ((p: boolean) => boolean)) => { secBusyState = typeof v === 'function' ? v(secBusyState) : v })
    const setFeed = vi.fn((u: FeedEntry[] | ((p: FeedEntry[]) => FeedEntry[])) => { feedState = typeof u === 'function' ? u(feedState) : u })
    const handler = createWorkbenchBusHandler({
      activeIdRef: { current: 'secretary' }, activeAttemptIdRef, secBusyRef, bossTurnInFlightRef,
      onPulseBusEventRef: { current: undefined }, onSelectActiveId: vi.fn(),
      setSecBusy, setSecStream: vi.fn(), setSecTools: vi.fn(), setFeed,
      setThreads: vi.fn(), setTimeline: vi.fn(), setRulings: vi.fn(), setGrants: vi.fn(), setWatches: vi.fn(),
      setTasks: vi.fn(), setWorkflowRuns: vi.fn(), setWorkItems: vi.fn(), setSettings: vi.fn(), setConnectors: vi.fn(),
      setSwarms: vi.fn(), setRecentSwarmPosts: vi.fn(), refreshMemoryInbox: vi.fn(async () => undefined),
    })

    let sendFn!: (p: Record<string, unknown>) => Promise<void>
    function Harness() {
      sendFn = useSecretarySend({
        secBusyRef, bossTurnInFlightRef, setSecBusy, setSecStream: vi.fn(), setSecTools: vi.fn(), setFeed: setFeed as never, flashToast: vi.fn(),
      })
      return null
    }
    await mountEl(React.createElement(Harness))

    // Briefing starts -> secBusy=true, bossTurnInFlightRef=false
    handler({ seq: 1, at: 't', type: 'chat.started', data: { attemptId: 'brf-100', source: 'briefing' } })
    expect(secBusyRef.current).toBe(true)
    expect(secBusyState).toBe(true)
    expect(bossTurnInFlightRef.current).toBe(false)

    // Boss sends while briefing is streaming -> MUST call sendSecretaryChat (NOT steerSecretaryChat -> 409)
    let resolveChat!: (v: unknown) => void
    const sendSpy = vi.spyOn(api, 'sendSecretaryChat').mockImplementation(() => new Promise(r => { resolveChat = r }))
    const steerSpy = vi.spyOn(api, 'steerSecretaryChat').mockResolvedValue({ ok: true })
    const sendPromise = sendFn({ text: '打断简报的新指令', delivery: 'auto', files: [], attachmentIds: [] })
    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(steerSpy).not.toHaveBeenCalled()
    expect(bossTurnInFlightRef.current).toBe(true)

    // Preemption emits chat.aborted(source: 'briefing') while activeAttemptIdRef is still 'brf-100' -> MUST NOT clear busy state!
    handler({ seq: 2, at: 't', type: 'chat.aborted', data: { attemptId: 'brf-100', source: 'briefing' } })
    handler({ seq: 20, at: 't', type: 'feed.appended', data: { id: 'brf-msg-1', at: 't', role: 'secretary', kind: 'message', text: '旧简报', meta: { briefing: true } } })
    expect(secBusyRef.current).toBe(true)
    expect(secBusyState).toBe(true)
    expect(bossTurnInFlightRef.current).toBe(true)

    // Even if activeAttemptIdRef was null while bossSend was in flight, briefing abort MUST NOT clear busy state
    const savedAttempt = activeAttemptIdRef.current
    activeAttemptIdRef.current = null
    handler({ seq: 21, at: 't', type: 'chat.aborted', data: { source: 'briefing' } })
    expect(secBusyRef.current).toBe(true)
    expect(bossTurnInFlightRef.current).toBe(true)
    activeAttemptIdRef.current = savedAttempt

    // While boss turn is in flight, a follow-up send DOES steer!
    await sendFn({ text: '追加细节', delivery: 'steer', files: [], attachmentIds: [] })
    expect(steerSpy).toHaveBeenCalledTimes(1)

    resolveChat({})
    await sendPromise
    expect(secBusyRef.current).toBe(false)
    expect(bossTurnInFlightRef.current).toBe(false)

    // Briefing aborted WITHOUT boss send in flight -> DOES clear busy state
    handler({ seq: 3, at: 't', type: 'chat.started', data: { attemptId: 'brf-101', source: 'briefing' } })
    expect(secBusyRef.current).toBe(true)
    handler({ seq: 4, at: 't', type: 'chat.aborted', data: { attemptId: 'brf-101', source: 'briefing' } })
    expect(secBusyRef.current).toBe(false)
    expect(secBusyState).toBe(false)

    // Bootstrap with hl.chatInFlight=true sets both secBusyRef and bossTurnInFlightRef
    const { useWorkbenchData } = await loadMod<{ useWorkbenchData: (a: string, b: () => void, c: () => void, d: boolean) => { bossTurnInFlightRef: { current: boolean }; secBusyRef: { current: boolean } } }>('app/src/hooks/useWorkbenchData.ts')
    const { govApi } = await loadMod<{ govApi: Record<string, () => Promise<unknown>> }>('app/src/lib/api-gov.ts')
    const sseMod = await loadMod<{ connectSse: () => () => void }>('app/src/lib/sse.ts')
    vi.spyOn(sseMod, 'connectSse').mockReturnValue(() => undefined)
    vi.spyOn(govApi, 'listMemory').mockResolvedValue(null)
    vi.spyOn(govApi, 'evalProposals').mockResolvedValue(null)
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'health').mockResolvedValue({ ok: true, latestSeq: 0, chatInFlight: true })
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'getSettings').mockResolvedValue({ workspaces: [] })
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listProviders').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listThreads').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'getFeed').mockResolvedValue({ items: [], latestSeq: 0 })
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listTasks').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listRulings').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listGrants').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listWatches').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listWorkflows').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listWorkflowRuns').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listWorkItems').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listConnectors').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listConnectorPresets').mockResolvedValue([])
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listSwarms').mockResolvedValue({ swarms: [] })
    vi.spyOn(api as unknown as Record<string, () => Promise<unknown>>, 'listHarnesses').mockResolvedValue([])
    const stableSelect = vi.fn()
    const stableToast = vi.fn()
    let wbRes!: { bossTurnInFlightRef: { current: boolean }; secBusyRef: { current: boolean } }
    function WbHarness() {
      wbRes = useWorkbenchData('secretary', stableSelect, stableToast, true)
      return null
    }
    await mountEl(React.createElement(WbHarness))
    await React.act(async () => { await new Promise(r => setTimeout(r, 40)) })
    expect(wbRes.secBusyRef.current).toBe(true)
    expect(wbRes.bossTurnInFlightRef.current).toBe(true)
  })

  it('5. static hygiene: all Packet 1 files stay within line/comment/style redlines', () => {
    const targets: Array<[string, number]> = [
      ['src/runtime/git-readonly-tool.ts', 140],
      ['src/runtime/worker-pi-exec.ts', 295],
      ['src/runtime/worker-runner-helpers.ts', 295],
      ['src/runtime/task-briefing.ts', 295],
      ['src/runtime/host-briefing.ts', 295],
      ['src/runtime/secretary-host.ts', 295],
      ['app/src/hooks/workbench-bus-events.ts', 295],
      ['app/src/hooks/useWorkbenchData.ts', 295],
      ['app/src/hooks/useSecretarySend.ts', 295],
      ['app/src/lib/feed-reducer.ts', 295],
      ['app/src/lib/sse.ts', 295],
    ]
    for (const [rel, cap] of targets) {
      const src = readFileSync(join(process.cwd(), rel), 'utf8')
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0)
      expect(nonEmpty.length, `${rel} non-empty lines`).toBeLessThanOrEqual(cap)
      const comments = nonEmpty.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l)).length
      expect(comments / nonEmpty.length, `${rel} comment ratio`).toBeLessThanOrEqual(0.15)
      expect(src, `${rel} forbidden style/hex/dialog`).not.toMatch(/style\s*=|style=\{\{|cssText|transition\s*:\s*all|\bwindow\.(?:alert|confirm)\s*\(|#[0-9a-fA-F]{3,8}\b/)
    }
  })
})
