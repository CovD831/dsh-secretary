import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyClaudeStreamLine, type ClaudePendingTurn } from '../src/runtime/direct-threads/claude-parser.ts'
import { DirectThreadManager, type DirectSessionDriver, type DirectTurnCallbacks, type DirectTurnInput, type DirectTurnResult } from '../src/runtime/direct-threads/index.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { listImportableSessions, readImportableSessionTimeline } from '../src/runtime/session-discovery.ts'
import { assertAllowedOpenPath, AttachmentStore, searchWorkspaceFiles } from '../src/runtime/workspace-files.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { ThreadStore } from '../src/storage/thread-store.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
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

class FakeDriver implements DirectSessionDriver {
  readonly harness = 'pi' as const
  busy = false
  steered: string[] = []
  turns: DirectTurnInput[] = []
  private pendingResolve?: (r: DirectTurnResult) => void

  constructor(readonly canSteer: boolean, readonly holdTurn = false) {}
  isBusy(): boolean { return this.busy }

  async sendTurn(input: DirectTurnInput, cb: DirectTurnCallbacks): Promise<DirectTurnResult> {
    this.busy = true
    this.turns.push(input)
    cb.onReasoningDelta('先定位目标文件')
    cb.onToolStart({ callId: 'c1', name: 'Read', category: 'read', summary: 'src/index.ts' })
    cb.onToolEnd({ callId: 'c1', name: 'Read', status: 'completed', outputPreview: 'ok', durationMs: 12 })
    cb.onAssistantDelta(`收到: ${input.prompt}`)
    cb.onUsage({ input: 100, output: 40, total: 140 }, 0.002)
    if (this.holdTurn) {
      return new Promise<DirectTurnResult>(resolve => {
        this.pendingResolve = r => { this.busy = false; resolve(r) }
      })
    }
    this.busy = false
    return { assistantText: `收到: ${input.prompt}` }
  }

  finishHeld(text = 'done'): void {
    this.pendingResolve?.({ assistantText: text })
    this.pendingResolve = undefined
  }

  async steer(text: string): Promise<boolean> {
    if (!this.canSteer || !this.busy) return false
    this.steered.push(text)
    return true
  }

  async abort(): Promise<boolean> {
    if (!this.busy) return false
    this.pendingResolve?.({ assistantText: '', aborted: true })
    this.pendingResolve = undefined
    this.busy = false
    return true
  }

  async dispose(): Promise<void> { await this.abort() }
}

describe('Wave 1: ThreadStore, DirectThreadManager, SessionDiscovery & v4 HTTP routes', () => {
  it('ThreadStore persists threads, paginates timeline items, and reconciles running state on boot', () => {
    const dir = makeTempDir('v4-ts-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    const ts = new ThreadStore(store)
    const now = '2026-12-11T04:00:00.000Z'
    ts.upsertThread({ id: 'th-1', title: '测试线程', harness: 'pi', editMode: 'in-place', workDir: dir, status: 'running', canSteer: true, createdAt: now, updatedAt: now })
    ts.appendItem('th-1', { id: 'i1', kind: 'user_message', createdAt: now, text: 'hello' })
    ts.appendItem('th-1', { id: 'i2', kind: 'assistant_message', createdAt: now, text: 'world' })
    ts.appendItem('th-1', { id: 'i3', kind: 'tool_call', createdAt: now, name: 'Read', category: 'read', status: 'completed' })

    const page1 = ts.listItems('th-1', { limit: 2 })
    expect(page1.rows.map(r => r.item.id)).toEqual(['i2', 'i3'])
    expect(page1.hasMore).toBe(true)
    const page2 = ts.listItems('th-1', { limit: 2, beforeSeq: page1.nextBeforeSeq })
    expect(page2.rows.map(r => r.item.id)).toEqual(['i1'])
    expect(page2.hasMore).toBe(false)

    expect(ts.reconcileRunningOnBoot()).toBe(1)
    expect(ts.getThread('th-1')?.status).toBe('idle')
    store.close()
  })

  it('DirectThreadManager enforces steer vs queue fallback, abort holds queue, and handoff switches harness', async () => {
    const dir = makeTempDir('v4-mgr-')
    const wsDir = makeTempDir('v4-ws-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const bus = new RuntimeEventBus()
    const lock = new GitRepoLock()
    const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock }))
    const appender = createSpineAppender(store, flusher)
    const providers = await ProviderManager.create(dir)
    const rulings = new RulingManager(store, appender, bus)
    const attachments = new AttachmentStore(dir)

    const drivers = new Map<string, FakeDriver>()
    const mgr = new DirectThreadManager({
      stateDir: dir, sessionsDir: join(dir, 'sessions'), store, appender, bus, providers, rulings, attachments,
      getSettings: () => ({
        approvalMode: 'smart-auto', briefingMode: 'auto', paused: false,
        models: {}, workspaces: [{ id: 'demo', repository: wsDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place', cowPaths: [], verifyCommands: [] }],
      }),
      createDriverOverride: rec => {
        const d = new FakeDriver(rec.harness === 'pi', true)
        drivers.set(rec.id, d)
        return d
      },
    })

    const thPi = await mgr.create({ workspaceId: 'demo', harness: 'pi', editMode: 'in-place' })
    const r1 = await mgr.sendMessage(thPi.id, { text: '第一个任务' })
    expect(r1.appliedDelivery).toBe('direct')
    const r2 = await mgr.sendMessage(thPi.id, { text: '实时插队补充', delivery: 'steer' })
    expect(r2.appliedDelivery).toBe('steer')
    expect(drivers.get(thPi.id)?.steered).toEqual(['实时插队补充'])
    const r3 = await mgr.sendMessage(thPi.id, { text: '排队下轮', delivery: 'queue' })
    expect(r3.appliedDelivery).toBe('queue')
    expect(mgr.get(thPi.id)?.queuedMessages?.length).toBe(1)

    // Abort holds queued messages instead of dropping them
    expect(await mgr.abort(thPi.id)).toBe(true)
    expect(mgr.get(thPi.id)?.queueHeld).toBe(true)
    expect(mgr.get(thPi.id)?.queuedMessages?.length).toBe(1)

    // Non-steering harness falls back honestly to queue
    const thClaude = await mgr.create({ workspaceId: 'demo', harness: 'claude', editMode: 'in-place' })
    await mgr.sendMessage(thClaude.id, { text: '第一句' })
    const fb = await mgr.sendMessage(thClaude.id, { text: '想插队', delivery: 'steer' })
    expect(fb.appliedDelivery).toBe('queue')
    expect(fb.note).toContain('自动排入下轮队列')
    await mgr.abort(thClaude.id)

    // Handoff switches harness while keeping workDir
    const handed = await mgr.handoff(thPi.id, 'codex', '请继续审查')
    expect(handed.harness).toBe('codex')
    expect(handed.workDir).toBe(wsDir)
    await mgr.close()
    store.close()
  })

  it('SessionDiscovery scans mocked ~/.claude and ~/.codex read-only with redaction and imports timeline', () => {
    const fakeHome = makeTempDir('v4-home-')
    const repoDir = makeTempDir('v4-repo-')
    const claudeDir = join(fakeHome, '.claude', 'projects', 'demo-proj')
    const codexDir = join(fakeHome, '.codex', 'sessions', '2026', '12')
    mkdirSync(claudeDir, { recursive: true })
    mkdirSync(codexDir, { recursive: true })

    writeFileSync(join(claudeDir, 'sess-abc.jsonl'), [
      JSON.stringify({ type: 'user', sessionId: 'sess-abc', cwd: repoDir, gitBranch: 'main', timestamp: '2026-12-11T01:00:00Z', message: { role: 'user', content: '排查 token sk-ant-api03-secretvalue1234567890 报错' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'sess-abc', cwd: repoDir, timestamp: '2026-12-11T01:00:05Z', message: { role: 'assistant', model: 'claude-sonnet', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/a.ts' } }, { type: 'text', text: '已定位原因。' }] } }),
    ].join('\n'))

    writeFileSync(join(codexDir, 'rollout-codex.jsonl'), [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-11T02:00:00Z', payload: { id: 'cx-123', cwd: repoDir, model: 'gpt-5-codex' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-11T02:00:02Z', payload: { role: 'user', content: [{ type: 'input_text', text: '帮我优化构建脚本' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-11T02:00:10Z', payload: { role: 'assistant', content: [{ type: 'output_text', text: '已完成构建加速。' }] } }),
    ].join('\n'))

    const workspaces = [{ id: 'my-app', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2' as const, editMode: 'worktree' as const, cowPaths: [], verifyCommands: [] }]
    const found = listImportableSessions({ homeDir: fakeHome, workspaces })
    expect(found.length).toBe(2)
    const claudeEntry = found.find(s => s.provider === 'claude')!
    expect(claudeEntry.workspaceId).toBe('my-app')
    expect(claudeEntry.title).not.toContain('sk-ant-api03-secretvalue')

    const items = readImportableSessionTimeline(claudeEntry)
    expect(items.some(i => i.kind === 'tool_call' && i.name === 'Read')).toBe(true)
    expect(items.some(i => i.kind === 'assistant_message' && i.text.includes('已定位原因'))).toBe(true)
  })

  it('Workspace files excludes .env, AttachmentStore persists images safely, and open-external blocks arbitrary paths', async () => {
    const repo = makeTempDir('v4-files-')
    const stateDir = makeTempDir('v4-state-')
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const x = 1\n')
    writeFileSync(join(repo, '.env'), 'SECRET=1\n')
    writeFileSync(join(repo, '.env.local'), 'SECRET=2\n')

    const files = await searchWorkspaceFiles(repo, 'app')
    expect(files).toContain('src/app.ts')
    expect(files.some(f => f.includes('.env'))).toBe(false)

    const attStore = new AttachmentStore(stateDir)
    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const saved = attStore.saveBase64({ name: 'shot.png', mimeType: 'image/png', dataBase64: png1x1 })
    expect(attStore.readBytes(saved.id)?.mimeType).toBe('image/png')
    expect(() => attStore.saveBase64({ name: 'x.svg', mimeType: 'image/svg+xml', dataBase64: png1x1 })).toThrow()

    const ws = [{ id: 'w1', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2' as const, editMode: 'in-place' as const, cowPaths: [], verifyCommands: [] }]
    expect(assertAllowedOpenPath(repo, ws, stateDir)).toBeTruthy()
    expect(() => assertAllowedOpenPath('/etc', ws, stateDir)).toThrow(/安全拦截/)
  })

  it('End-to-end HTTP v4 routes serve threads, files, attachments, and block unsafe open-external', async () => {
    const stateDir = makeTempDir('v4-e2e-state-')
    const repo = makeTempDir('v4-e2e-repo-')
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'hello.ts'), 'export const hi = 1\n')

    const app = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'proj', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place', cowPaths: [], verifyCommands: [] }],
      },
    })
    const port = await app.start(0)
    const base = `http://127.0.0.1:${port}`
    try {
      const createRes = await fetch(`${base}/api/threads`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'proj', harness: 'pi', editMode: 'in-place', title: '新直连工位' }),
      })
      expect(createRes.status).toBe(201)
      const { thread } = await createRes.json() as { thread: { id: string } }

      const listRes = await fetch(`${base}/api/threads`)
      expect(listRes.status).toBe(200)
      const listed = await listRes.json() as { threads: Array<{ id: string }> }
      expect(listed.threads.some(t => t.id === thread.id)).toBe(true)

      const filesRes = await fetch(`${base}/api/workspaces/proj/files?q=hello`)
      expect(filesRes.status).toBe(200)
      expect((await filesRes.json() as { files: string[] }).files).toContain('src/hello.ts')

      const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      const attRes = await fetch(`${base}/api/attachments`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ui.png', mimeType: 'image/png', dataBase64: png1x1 }),
      })
      expect(attRes.status).toBe(201)
      const { attachment } = await attRes.json() as { attachment: { url: string } }
      const getAtt = await fetch(`${base}${attachment.url}`)
      expect(getAtt.status).toBe(200)
      expect(getAtt.headers.get('content-type')).toBe('image/png')

      const badOpen = await fetch(`${base}/api/open-external`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app: 'cursor', path: '/tmp' }),
      })
      expect(badOpen.status).toBe(403)
    } finally {
      await app.close()
    }
  })

  it('Claude bidirectional stream-json parser extracts sessionId, thinking, text, tool_use, tool_result, and usage', () => {
    const events: string[] = []
    const turn: ClaudePendingTurn = {
      assistantText: '',
      aborted: false,
      startedTools: new Map(),
      blockIndexToTool: new Map(),
      resolve: () => {},
      callbacks: {
        onSessionMeta: m => events.push(`meta:${m.externalSessionId ?? ''}:${m.model ?? ''}`),
        onAssistantDelta: d => events.push(`text:${d}`),
        onReasoningDelta: d => events.push(`think:${d}`),
        onToolStart: t => events.push(`tstart:${t.callId}:${t.name}:${t.summary ?? ''}`),
        onToolEnd: t => events.push(`tend:${t.callId}:${t.status}:${t.outputPreview ?? ''}`),
        onUsage: (u, c) => events.push(`usage:${u.total}:${c ?? 0}`),
      },
    }
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-1', model: 'claude-opus' }),
      JSON.stringify({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 1500, error: 'overloaded' }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '分析中' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'Read' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":"src/a.ts"}' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'line1' }] } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '修好了' } } }),
      JSON.stringify({ type: 'result', is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 50, output_tokens: 20 } }),
    ]
    let finished = false
    for (const l of lines) {
      const out = applyClaudeStreamLine(l, turn)
      if (out.finished) finished = true
    }
    expect(finished).toBe(true)
    expect(events.some(e => e.includes('上游连接重试 1/3'))).toBe(true)
    expect(events).toContain('think:分析中')
    expect(events).toContain('tstart:tu1:Read:src/a.ts')
    expect(events).toContain('tend:tu1:completed:line1')
    expect(events).toContain('text:修好了')
    expect(events).toContain('usage:70:0.01')
  })
})
