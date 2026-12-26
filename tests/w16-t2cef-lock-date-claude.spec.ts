import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { spawnSandboxedCliMock } = vi.hoisted(() => ({
  spawnSandboxedCliMock: vi.fn(() => {
    throw new Error('spawnSandboxedCli MUST NOT be called when Claude endpoint is unreachable')
  }),
}))

vi.mock('../src/runtime/cli-adapters/sandbox-cli.ts', async importOriginal => {
  const mod = await importOriginal<typeof import('../src/runtime/cli-adapters/sandbox-cli.ts')>()
  return { ...mod, spawnSandboxedCli: spawnSandboxedCliMock }
})

import { SettingsSchema } from '../src/policy.ts'
import { ClaudeDirectDriver } from '../src/runtime/direct-threads/claude-driver.ts'
import { capturePgidIdentity } from '../src/runtime/long-run-control.ts'
import { buildStaticSecretaryAppendPrompt, createSecretaryMemoryExtension, SECRETARY_TURN_CONTEXT_TYPE } from '../src/runtime/secretary-context.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { checkBootCrashLoopGuard, KV_HOST_BOOT_STATE, KV_OWED_BRIEFINGS, KV_OWED_THREAD_BRIEFINGS } from '../src/runtime/subagent-delegation.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
const children: ChildProcess[] = []

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

async function getClosedLocalPort(): Promise<number> {
  const srv = createServer()
  const port = await new Promise<number>(resolve => {
    srv.listen(0, '127.0.0.1', () => resolve((srv.address() as { port: number }).port))
  })
  await new Promise<void>(resolve => srv.close(() => resolve()))
  return port
}

async function spawnHostChild(stateDir: string, dshHome: string): Promise<ChildProcess> {
  const hostModUrl = new URL('../src/runtime/secretary-host.ts', import.meta.url).href
  const script = `
    import { readFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    import { fileURLToPath } from 'node:url';
    import ts from 'typescript';
    registerHooks({
      load(url, ctx, nextLoad) {
        if (url.startsWith('file://') && url.endsWith('.ts') && !url.includes('/node_modules/')) {
          const src = readFileSync(fileURLToPath(url), 'utf8');
          const out = ts.transpileModule(src, { fileName: url, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, esModuleInterop: true, rewriteRelativeImportExtensions: false } });
          return { format: 'module', shortCircuit: true, source: out.outputText };
        }
        return nextLoad(url, ctx);
      },
    });
    const { SecretaryHost } = await import(${JSON.stringify(hostModUrl)});
    const host = await SecretaryHost.create({ stateDir: ${JSON.stringify(stateDir)} });
    process.stdout.write('HOST_READY:' + process.pid + '\\n');
    setInterval(() => {}, 10_000);
    process.on('SIGTERM', async () => { await host.close(); process.exit(0); });
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DSH_HOME: dshHome },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  await new Promise<void>((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => reject(new Error(`child boot timeout: stdout=${stdout} stderr=${stderr}`)), 12_000)
    child.stdout!.on('data', chunk => {
      stdout += String(chunk)
      if (stdout.includes('HOST_READY:')) { clearTimeout(timer); resolve() }
    })
    child.stderr!.on('data', chunk => { stderr += String(chunk) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`child exited early (${code}): ${stderr}`)) })
  })
  return child
}

async function killAndWait(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
  child.kill(signal)
  await exited
}

afterEach(async () => {
  spawnSandboxedCliMock.mockClear()
  vi.unstubAllEnvs()
  while (children.length) await killAndWait(children.pop()!, 'SIGKILL')
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('Wave 16 T2-C / T2-E / T2-F regressions', () => {
  it('T2-C: live lock rejects 2nd process, stale/reused owner reclaimed, 2x SIGKILL <5s triggers crash_loop_guarded', async () => {
    const base = mkTmp('w16-lock-')
    const stateDir = join(base, 'state')
    const dshHome = join(base, 'dsh-home')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(dshHome, { recursive: true })

    // Seed owed thread briefing (survives Boot 1 & Boot 2 restoreOwed) so Boot 3 fires host.crash_loop_guarded
    const seedStore = new StateStore(join(stateDir, 'state.sqlite'))
    ensureSpineSchema(seedStore.db)
    seedStore.setRaw(KV_OWED_THREAD_BRIEFINGS, [{ threadId: 'th-owed', title: 'owed', harness: 'pi', turnId: 't1', status: 'completed', brief: 'b', promptPreview: 'p', deliveryFeedId: 'd1' }])
    seedStore.close()

    const startedAt = Date.now()
    // Boot 1: live child holds lock -> parent MUST fail with ELOCKED
    const child1 = await spawnHostChild(stateDir, dshHome)
    await expect(SecretaryHost.create({ stateDir })).rejects.toThrow(/already being held|ELOCKED/i)

    // SIGKILL #1 without deleting .lock
    await killAndWait(child1, 'SIGKILL')

    // Boot 2 reclaims dead-PID lock immediately -> SIGKILL #2 without deleting .lock
    const child2 = await spawnHostChild(stateDir, dshHome)
    await killAndWait(child2, 'SIGKILL')

    // Boot 3 succeeds within 5s after SIGKILL and triggers crash_loop_guarded
    const host3 = await SecretaryHost.create({ stateDir })
    try {
      expect(Date.now() - startedAt).toBeLessThan(15_000)
      expect(host3.store.getRaw<unknown[]>(KV_OWED_THREAD_BRIEFINGS)).toEqual([])
      const spineRows = host3.store.db.prepare(`SELECT value FROM event_spine`).all() as Array<{ value: string }>
      const hasGuarded = spineRows.some(r => (JSON.parse(r.value) as { type?: string }).type === 'host.crash_loop_guarded')
      expect(hasGuarded).toBe(true)
      expect(host3.getFeed(20).some(f => f.text.includes('防启动死循环'))).toBe(true)
    } finally {
      await host3.close()
    }

    // Fail-closed: fresh .lock without owner.json MUST reject
    const lockPath = `${stateDir}.lock`
    mkdirSync(lockPath, { recursive: true })
    try {
      await expect(SecretaryHost.create({ stateDir })).rejects.toThrow(/already being held|ELOCKED/i)
    } finally {
      rmSync(lockPath, { recursive: true, force: true })
    }

    // PID-reuse reclamation: alive PID with mismatched lstart MUST be reclaimed
    const liveSleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 5000)'], { stdio: 'ignore' })
    children.push(liveSleeper)
    mkdirSync(lockPath, { recursive: true })
    writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
      pid: liveSleeper.pid,
      lstart: 'Mon Jan  1 00:00:00 2020',
      startedAtMs: Date.now(),
    }), 'utf8')
    const hostReused = await SecretaryHost.create({ stateDir })
    await hostReused.close()
    await killAndWait(liveSleeper, 'SIGKILL')

    // Verify matching lstart on alive PID is NEVER stolen
    const liveSleeper2 = spawn(process.execPath, ['-e', 'setInterval(() => {}, 5000)'], { stdio: 'ignore' })
    children.push(liveSleeper2)
    const realIdentity = capturePgidIdentity(liveSleeper2.pid!)
    expect(realIdentity?.lstart).toBeTruthy()
    mkdirSync(lockPath, { recursive: true })
    writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
      pid: liveSleeper2.pid,
      lstart: realIdentity!.lstart,
      startedAtMs: Date.now(),
    }), 'utf8')
    try {
      await expect(SecretaryHost.create({ stateDir })).rejects.toThrow(/already being held|ELOCKED/i)
    } finally {
      rmSync(lockPath, { recursive: true, force: true })
      await killAndWait(liveSleeper2, 'SIGKILL')
    }

    // Verify CRASH_LOOP_WINDOW_MS widened to 60_000 (45s crash still counts as short crash)
    const wDir = mkTmp('w16-crash-win-')
    const wStore = new StateStore(join(wDir, 'state.sqlite'))
    ensureSpineSchema(wStore.db)
    const wFlusher = createSpineFlusher(wStore.db, createGitShardSink({ dir: join(wDir, 'mem'), lock: new GitRepoLock() }))
    const wAppender = createSpineAppender(wStore, wFlusher)
    wStore.setRaw(KV_HOST_BOOT_STATE, { bootedAtMs: 1_000, cleanShutdown: false, consecutiveShortCrashes: 1 })
    wStore.setRaw(KV_OWED_BRIEFINGS, ['tk-45s'])
    const out = checkBootCrashLoopGuard({ store: wStore, appender: wAppender, nowMs: 46_000 })
    expect(out.guarded).toBe(true)
    wStore.close()
  }, 25_000)

  it('T2-E: dynamic local date/weekday context injects on first turn, relative phrasing, midnight rollover, and post-compact while keeping static prompt stable', async () => {
    const dir = mkTmp('w16-date-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      let current = new Date(2026, 11, 26, 9, 15, 0) // 2026-12-26 Sat 09:15 local
      const staticA = buildStaticSecretaryAppendPrompt([], 'resident-v1', 'pers-v1')
      const staticB = buildStaticSecretaryAppendPrompt([], 'resident-v1', 'pers-v1')
      expect(staticA).toEqual(staticB)
      expect(staticA.join('\n')).not.toContain('2026-12-26')

      const ext = createSecretaryMemoryExtension({
        epochInjector: {
          residentSection: () => 'resident-v1',
          prepareTurnDelta: async () => ({ text: '', includedEntries: [], includedIds: [], droppedIds: [], timedOut: false, latencyMs: 0 }),
          onCompactionEnded: async () => ({ anchorText: '[comp-anchor]', residentText: 'resident-v1', epoch: 1 }),
        },
        store,
        tasks: { get: () => undefined, list: () => [] },
        rulings: { list: () => [] },
        waitForPendingDistill: async () => {},
        getWorkspaces: () => [],
        getSessionId: () => 'sec-1',
        now: () => current,
      })

      const handlers = new Map<string, (ev: Record<string, unknown>) => Promise<unknown>>()
      const factory = typeof ext === 'function' ? ext : ext.factory
      factory({ on: (name: string, fn: (ev: Record<string, unknown>) => Promise<unknown>) => { handlers.set(name, fn) } } as never)
      const beforeStart = handlers.get('before_agent_start')!
      const onCompact = handlers.get('session_compact')!

      // First user turn -> injects date + weekday + HH:mm + TZ
      const t1 = await beforeStart({ messageType: 'user', prompt: '你好' }) as { message?: { customType: string; content: string } } | undefined
      expect(t1?.message?.customType).toBe(SECRETARY_TURN_CONTEXT_TYPE)
      expect(t1?.message?.content).toMatch(/\[当前本地时间\] 2026-12-26 \(周六\) 09:15 \(.+\)/)

      // Same day, non-relative prompt -> no duplicate date injection
      const t2 = await beforeStart({ messageType: 'user', prompt: '帮我总结 readme' })
      expect(t2).toBeUndefined()

      // Same day, relative time phrasing -> injects updated HH:mm
      current = new Date(2026, 11, 26, 14, 5, 0)
      const t3 = await beforeStart({ messageType: 'user', prompt: '下周三提醒我复盘' }) as { message?: { content: string } } | undefined
      expect(t3?.message?.content).toMatch(/\[当前本地时间\] 2026-12-26 \(周六\) 14:05 \(.+\)/)

      // Internal system notice -> untouched
      const internal = await beforeStart({ messageType: 'user', prompt: '[系统通知：后台完成]' })
      expect(internal).toBeUndefined()

      // Midnight rollover -> injects new date & weekday even without relative words
      current = new Date(2026, 11, 27, 0, 5, 0) // 2026-12-27 Sun 00:05 local
      const t4 = await beforeStart({ messageType: 'user', prompt: '继续' }) as { message?: { content: string } } | undefined
      expect(t4?.message?.content).toMatch(/\[当前本地时间\] 2026-12-27 \(周日\) 00:05 \(.+\)/)

      // After session_compact -> resets lastInjectedDateKey so next plain turn re-injects date
      await onCompact({})
      const t5 = await beforeStart({ messageType: 'user', prompt: '继续' }) as { message?: { content: string } } | undefined
      expect(t5?.message?.content).toMatch(/\[当前本地时间\] 2026-12-27 \(周日\) 00:05 \(.+\)/)
    } finally {
      store.close()
    }
  })

  it('T2-F: ClaudeDirectDriver fails fast <3s against unreachable endpoint without spawning CLI', async () => {
    const dir = mkTmp('w16-claude-probe-')
    const fakeHome = join(dir, 'home')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'work')
    mkdirSync(join(fakeHome, '.claude'), { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })

    const closedPort = await getClosedLocalPort()
    const baseUrl = `http://127.0.0.1:${closedPort}`
    writeFileSync(join(fakeHome, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: baseUrl } }), 'utf8')
    vi.stubEnv('HOME', fakeHome)

    const noopCallbacks = {
      onSessionMeta: () => {},
      onAssistantDelta: () => {},
      onReasoningDelta: () => {},
      onToolStart: () => {},
      onToolEnd: () => {},
      onUsage: () => {},
    }
    const driver = new ClaudeDirectDriver({
      thread: {
        id: 'th-claude-down', title: 'down', harness: 'claude', workDir, editMode: 'in-place',
        status: 'idle', canSteer: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        queuedMessages: [],
      },
      stateDir,
      getSettings: () => SettingsSchema.parse({}),
    })

    const t0 = Date.now()
    const res = await driver.sendTurn({ prompt: 'hello' }, noopCallbacks)
    const elapsed = Date.now() - t0
    expect(elapsed).toBeLessThan(3_000)
    expect(res.aborted).toBe(false)
    expect(res.assistantText).toBe('')
    expect(res.error).toContain('不可达')
    expect(res.error).toContain(baseUrl)
    expect(spawnSandboxedCliMock).not.toHaveBeenCalled()

    // Injected probeEndpoint returning unreachable also fails fast with zero spawn
    const probeEndpoint = vi.fn(async () => ({ reachable: false, error: 'connection refused' }))
    const driver2 = new ClaudeDirectDriver({
      thread: {
        id: 'th-claude-di', title: 'di', harness: 'claude', workDir, editMode: 'in-place',
        status: 'idle', canSteer: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        queuedMessages: [], provider: 'custom-gw',
      },
      stateDir,
      getSettings: () => SettingsSchema.parse({}),
      probeEndpoint,
    })
    const res2 = await driver2.sendTurn({ prompt: 'hello' }, noopCallbacks)
    expect(probeEndpoint).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'custom-gw', timeoutMs: 2500 }))
    expect(res2.error).toContain('不可达')
    expect(spawnSandboxedCliMock).not.toHaveBeenCalled()
  })
})
