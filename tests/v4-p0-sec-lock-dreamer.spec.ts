import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSecretaryMemoryPolicy, EpochMemoryInjector, MemoryDreamer, MemoryFtsIndex, MemoryWriter,
} from '../src/memory/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { cleanupClaudePreToolHook, prepareClaudePreToolHook } from '../src/runtime/cli-adapters/claude-pretool-hook.ts'
import { buildCliSandboxProfile } from '../src/runtime/cli-adapters/sandbox-cli.ts'
import { ConnectorGateway } from '../src/runtime/connectors/gateway.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { buildPrecheckSandboxProfile } from '../src/runtime/patrol-scheduler.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import type { TraceEvent, TracePersistenceLike } from '../src/trace/types.ts'

const tempDirs: string[] = []
function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function makeCore() {
  const dir = mkTmp('v4-p0-')
  const store = new StateStore(join(dir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const lock = new GitRepoLock()
  const memoryDir = join(dir, 'memory')
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: memoryDir, lock }))
  const appender = createSpineAppender(store, flusher)
  const rulings = new RulingManager(store, appender, bus)
  return { dir, memoryDir, store, bus, lock, flusher, appender, rulings }
}

describe('P0 Security Lock, EpochInjector Deadlock/Cooldown, Dreamer Threshold & Usage', () => {
  it('(a) buildCliSandboxProfile & buildPrecheckSandboxProfile enforce vault, model keys, extraDenyReadDirs and ego rules', () => {
    const workDir = mkTmp('sbpl-work-')
    const customDeny = mkTmp('sbpl-deny-')
    const profile = buildCliSandboxProfile('claude', workDir, [], { extraDenyReadDirs: [customDeny] })

    expect(profile).toContain('/connectors/vault\\.(key|enc)$')
    expect(profile).toContain('/models/(byok-providers|web-search|auth)\\.json$')
    expect(profile).toContain(join(homedir(), '.dsh-secretary-v3/connectors'))
    expect(profile).toContain(join(homedir(), '.dsh-secretary-v3/models'))
    expect(profile).toContain(`(deny file-read* (subpath "`)
    expect(profile).toContain('ego-browser')

    if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
      const tmpStateDir = mkTmp('sbpl-probe-state-')
      mkdirSync(join(tmpStateDir, 'models'), { recursive: true })
      mkdirSync(join(tmpStateDir, 'connectors'), { recursive: true })
      const secretByok = 'SECRET_BYOK_KEY_PROBE_999'
      const secretVault = 'SECRET_VAULT_KEY_PROBE_999'
      writeFileSync(join(tmpStateDir, 'models', 'byok-providers.json'), JSON.stringify({ key: secretByok }))
      writeFileSync(join(tmpStateDir, 'connectors', 'vault.key'), secretVault)

      // Deliberately omit extraDenyReadDirs to prove POSIX ERE regex itself blocks both paths
      const regexOnlyProfile = buildCliSandboxProfile('claude', workDir)
      const p1 = spawnSync('/usr/bin/sandbox-exec', ['-p', regexOnlyProfile, '/bin/cat', join(tmpStateDir, 'models', 'byok-providers.json')], { encoding: 'utf8' })
      expect(p1.status).not.toBe(0)
      expect(p1.stdout).not.toContain(secretByok)

      const p2 = spawnSync('/usr/bin/sandbox-exec', ['-p', regexOnlyProfile, '/bin/cat', join(tmpStateDir, 'connectors', 'vault.key')], { encoding: 'utf8' })
      expect(p2.status).not.toBe(0)
      expect(p2.stdout).not.toContain(secretVault)
    }

    const precheckProfile = buildPrecheckSandboxProfile(workDir, mkTmp('precheck-state-'))
    expect(precheckProfile).toContain('ego-browser')
    expect(precheckProfile).toContain('/connectors/vault\\.(key|enc)$')
  })

  it('(b) claude-pretool-hook blocks reading connectors/vault.key and models/byok-providers.json via Read & Bash', () => {
    const stateDir = mkTmp('hook-state-')
    const workDir = mkTmp('hook-work-')
    const hook = prepareClaudePreToolHook({
      stateDir,
      taskId: 't-sec-lock',
      workDir,
      policy: { allowedPrefixSets: [], forbiddenGlobs: [], forbidPatterns: [], rejectTraversal: false, commandContractEnforce: false },
    })
    try {
      const runHook = (payload: unknown) => spawnSync(process.execPath, [hook.scriptPath], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
      })

      const r1 = runHook({ tool_name: 'Read', tool_input: { file_path: join(stateDir, 'connectors', 'vault.key') } })
      expect(r1.status).toBe(2)

      const r2 = runHook({ tool_name: 'Read', tool_input: { file_path: join(stateDir, 'models', 'byok-providers.json') } })
      expect(r2.status).toBe(2)

      const r3 = runHook({ tool_name: 'Bash', tool_input: { command: `cat ${join(stateDir, 'connectors', 'vault.key')}` } })
      expect(r3.status).toBe(2)

      const r4 = runHook({ tool_name: 'Bash', tool_input: { command: 'cat ~/.dsh-secretary-v3/models/web-search.json' } })
      expect(r4.status).toBe(2)

      const ok = runHook({ tool_name: 'Read', tool_input: { file_path: join(workDir, 'README.md') } })
      expect(ok.status).toBe(0)
    } finally {
      cleanupClaudePreToolHook(hook.hookDir)
    }
  })

  it('(c) EpochMemoryInjector.prepareTurnDelta does not deadlock on tickM6AttentionLifecycle and obeys cooldown for pending M6 items', async () => {
    const core = makeCore()
    const writer = new MemoryWriter({ dir: core.memoryDir, lock: core.lock })
    await writer.init()
    const ftsIndex = new MemoryFtsIndex({ memoryDir: core.memoryDir, dbPath: join(core.dir, 'fts.sqlite') })
    await ftsIndex.open()
    try {
      const now = () => new Date('2026-12-13T10:00:00.000Z')
      const ref = core.appender.append({
        id: 'ev-m6-1', at: now().toISOString(), stream: 'memory:test', type: 'ruling.queued',
        source: { kind: 'system', ref: 'test' }, evidence: [], taint: 'trusted', payload: {},
      })
      // delaySeen=2, seenCount=0 => first turn ticks seenCount=1, second turn ticks seenCount=2 (becomes visible), third turn obeys cooldown
      await writer.upsertAttention({
        kind: 'verification',
        sourceRefs: [ref],
        delaySeen: 1,
        seenCount: 0,
        question: '确认是否需要启用夜间自动归档？',
      }, 'test')

      const injector = new EpochMemoryInjector({
        memoryDir: core.memoryDir,
        memoryRepoLock: core.lock,
        policy: { ...createSecretaryMemoryPolicy('sec-lock-test'), recallTimeoutMs: 2000 },
        ftsIndex,
        memory: writer,
        appender: core.appender,
        now,
        reinjectCooldownTurns: 5,
      })

      const turn1 = await injector.prepareTurnDelta('今天进度如何')
      expect(turn1.timedOut).toBe(false)
      expect(turn1.text).toContain('确认是否需要启用夜间自动归档？')

      const turn2 = await injector.prepareTurnDelta('继续聊下一个话题')
      expect(turn2.timedOut).toBe(false)
      expect(turn2.text).not.toContain('确认是否需要启用夜间自动归档？')
    } finally {
      ftsIndex.close()
      core.store.close()
    }
  })

  it('(d) MemoryDreamer enforces threshold for ticket_end when force=false and records usage.recorded when extractFn returns usage', async () => {
    const core = makeCore()
    const writer = new MemoryWriter({ dir: core.memoryDir, lock: core.lock })
    await writer.init()
    const ftsIndex = new MemoryFtsIndex({ memoryDir: core.memoryDir, dbPath: join(core.dir, 'fts.sqlite') })
    await ftsIndex.open()
    try {
      const smallEvents: TraceEvent[] = [
        { seq: 0, time: Date.parse('2026-12-13T10:00:00.000Z'), type: 'user/message', surfaceOp: 'append', sourceEventSeqs: [], data: { id: 'm0', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } },
      ]
      const persistence: TracePersistenceLike = {
        flush: async () => undefined,
        open: async () => ({
          async read(offset: number, limit: number) {
            const slice = smallEvents.slice(offset, offset + limit)
            return { events: slice, eof: offset + slice.length >= smallEvents.length }
          },
          async [Symbol.asyncDispose]() {},
        }),
      }
      let extractCalls = 0
      const cursors: Record<string, { lastSeq: number; lastRunAt?: string; failCount: number; totalRuns: number }> = {}
      const dreamer = new MemoryDreamer({
        memoryDir: core.memoryDir,
        persistence,
        ftsIndex,
        memory: writer,
        appender: core.appender,
        policy: createSecretaryMemoryPolicy('dream-test'),
        extractFn: async () => {
          extractCalls += 1
          return {
            ok: true,
            model: 'mock/mini',
            candidates: [],
            usage: { input: 120, output: 30, total: 150, costTotal: 0.002 },
          } as unknown as { ok: true; model: string; candidates: [] }
        },
        getCursors: () => cursors,
        saveCursors: c => { Object.assign(cursors, c) },
        now: () => new Date('2026-12-13T10:05:00.000Z'),
      })

      const skipped = await dreamer.runNow({ sessionId: 's-small', trigger: 'ticket_end', force: false })
      expect(skipped.status).toBe('skipped')
      expect(skipped.detail).toBe('below-threshold')
      expect(extractCalls).toBe(0)

      const forced = await dreamer.runNow({ sessionId: 's-small', trigger: 'ticket_end', force: true })
      expect(forced.status).toBe('completed')
      expect(extractCalls).toBe(1)

      await core.flusher.flush()
      const m0Dir = join(core.memoryDir, 'm0')
      const events = existsSync(m0Dir)
        ? readdirSync(m0Dir).filter(f => f.endsWith('.jsonl')).flatMap(f =>
            readFileSync(join(m0Dir, f), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { type: string; payload: Record<string, unknown> }))
        : []
      const usageEvents = events.filter(e => e.type === 'usage.recorded')
      expect(usageEvents).toHaveLength(1)
      const payload = usageEvents[0]!.payload
      expect(payload['role']).toBe('dreamer')
      expect(payload['billableTokens']).toBe(150)
    } finally {
      ftsIndex.close()
      core.store.close()
    }
  })

  it('(e) ProviderManager.createTextCompletionFn forwards usage from msg.usage', async () => {
    const dir = mkTmp('prov-usage-')
    const mgr = await ProviderManager.create(dir)
    mgr.upsertProvider({
      id: 'mockp',
      name: 'Mock',
      api: 'openai-completions',
      baseUrl: 'https://example.com/v1',
      apiKey: 'sk-test-123456',
      models: [{ id: 'mini-1', name: 'Mini 1' }],
    })
    mgr.runtime.completeSimple = (async () => ({
      role: 'assistant',
      content: [{ type: 'text', text: 'hello' }],
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } },
    })) as unknown as typeof mgr.runtime.completeSimple

    const baseSettings = SettingsSchema.parse({})
    const complete = mgr.createTextCompletionFn(() => ({
      ...baseSettings,
      models: { ...baseSettings.models, dreamer: { provider: 'mockp', model: 'mini-1' } },
    }), 'dreamer')
    const res = await complete({ system: 'sys', user: 'hi' }) as { text: string; model: string; usage?: Record<string, number> } | undefined
    expect(res?.text).toBe('hello')
    expect(res?.model).toBe('mockp/mini-1')
    expect(res?.usage).toEqual({ input: 10, output: 5, total: 18, cacheRead: 2, cacheWrite: 1, costTotal: 0.01 })
  })

  it('(f) ConnectorGateway rejects empty DNS and truncates oversized streaming responses without reading whole stream', async () => {
    const core = makeCore()
    try {
      let chunksPulled = 0
      let cancelled = false
      const gwEmptyDns = new ConnectorGateway({
        stateDir: core.dir,
        store: core.store,
        appender: core.appender,
        bus: core.bus,
        rulings: core.rulings,
        lookupFn: async () => [],
      })
      gwEmptyDns.upsert({ id: 'ext-api', name: 'Ext', baseUrl: 'https://api.example.com', authKind: 'none' })
      await expect(gwEmptyDns.call({ connectorId: 'ext-api', method: 'GET', path: '/items' })).rejects.toThrow(/DNS 解析为空/)

      const gwStream = new ConnectorGateway({
        stateDir: core.dir,
        store: core.store,
        appender: core.appender,
        bus: core.bus,
        rulings: core.rulings,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async () => {
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              chunksPulled += 1
              controller.enqueue(new Uint8Array(16 * 1024).fill(65))
            },
            cancel() {
              cancelled = true
            },
          })
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } })
        },
      })
      gwStream.upsert({ id: 'ext-stream', name: 'ExtStream', baseUrl: 'https://api.example.com', authKind: 'none' })
      const res = await gwStream.call({ connectorId: 'ext-stream', method: 'GET', path: '/big' })
      expect(res.ok).toBe(true)
      expect(cancelled).toBe(true)
      expect(chunksPulled).toBeLessThanOrEqual(4)
      expect(res.body.length).toBe(12_000)
    } finally {
      core.store.close()
    }
  })
})
