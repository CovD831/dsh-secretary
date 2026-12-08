import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCliSandboxProfile, spawnSandboxedCli } from '../src/runtime/cli-adapters/sandbox-cli.ts'
import {
  createInactivityWatchdog, DEFAULT_BASH_TIMEOUT_SECONDS, DEFAULT_IDLE_TIMEOUT_MS, SEATBELT_DENY_ENV_RULES,
} from '../src/runtime/process-control.ts'
import { buildMacOsSandboxProfile, createSandboxedBashOperations, isOsSandboxAvailable } from '../src/runtime/sandbox.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'

const temps: string[] = []
const servers: Server[] = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

async function waitUntilDead(pid: number, maxMs = 2000): Promise<boolean> {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise(r => setTimeout(r, 30))
  }
  return !isPidAlive(pid)
}

afterEach(async () => {
  vi.useRealTimers()
  for (const srv of servers.splice(0)) {
    srv.closeAllConnections?.()
    await new Promise<void>(r => srv.close(() => r()))
  }
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Stage 5A P0-2: Seatbelt .env deny, PGID kill & inactivity watchdog', () => {
  it('createInactivityWatchdog: touch resets timer, fires once on silence, stop cancels', () => {
    vi.useFakeTimers()
    let calls = 0
    const w1 = createInactivityWatchdog({ idleMs: 100, onTimeout: () => { calls += 1 } })
    vi.advanceTimersByTime(60)
    w1.touch()
    vi.advanceTimersByTime(60)
    expect(calls).toBe(0)
    vi.advanceTimersByTime(45)
    expect(calls).toBe(1)
    w1.touch()
    vi.advanceTimersByTime(500)
    expect(calls).toBe(1)

    let stoppedCalls = 0
    const w2 = createInactivityWatchdog({ idleMs: 100, onTimeout: () => { stoppedCalls += 1 } })
    vi.advanceTimersByTime(50)
    w2.stop()
    w2.touch()
    vi.advanceTimersByTime(500)
    expect(stoppedCalls).toBe(0)
  })

  it('macOS Seatbelt profiles & real sandbox-exec deny .env/.env.local/.envrc read+write while allowing normal files', async () => {
    const dir = mkTmp('stage5a-env-')
    const workDir = join(dir, 'repo')
    mkdirSync(join(workDir, 'sub'), { recursive: true })

    writeFileSync(join(workDir, '.env'), 'TOP_SECRET_ENV=1\n')
    writeFileSync(join(workDir, '.env.local'), 'LOCAL_SECRET_ENV=2\n')
    writeFileSync(join(workDir, '.env.production'), 'PROD_SECRET_ENV=3\n')
    writeFileSync(join(workDir, '.envrc'), 'export DIRE_SECRET=4\n')
    writeFileSync(join(workDir, 'sub', '.env'), 'SUB_SECRET_ENV=5\n')
    writeFileSync(join(workDir, 'normal.txt'), 'NORMAL_OK\n')
    writeFileSync(join(workDir, 'package.json'), '{"name":"ok"}\n')
    writeFileSync(join(workDir, 'env.ts'), 'export const ok = 1\n')
    writeFileSync(join(workDir, 'myenv'), 'MYENV_OK\n')

    const bashProfile = buildMacOsSandboxProfile(workDir)
    expect(bashProfile.endsWith(SEATBELT_DENY_ENV_RULES)).toBe(true)
    const cliCodingProfile = buildCliSandboxProfile('claude', workDir)
    const cliRoProfile = buildCliSandboxProfile('claude', workDir, [], { readonly: true })
    expect(cliCodingProfile.endsWith(SEATBELT_DENY_ENV_RULES)).toBe(true)
    expect(cliRoProfile.endsWith(SEATBELT_DENY_ENV_RULES)).toBe(true)

    if (!isOsSandboxAvailable()) return

    const sb = createSandboxedBashOperations(workDir, { requireOsSandbox: true })
    expect(sb.mode).toBe('macos-seatbelt')

    for (const secret of ['.env', '.env.local', '.env.production', '.envrc', 'sub/.env']) {
      let out = ''
      const readRes = await sb.operations.exec(`cat "${secret}"`, workDir, { onData: b => { out += b.toString('utf8') } })
      expect(readRes.exitCode, `sandbox.ts must deny reading ${secret}`).not.toBe(0)
      expect(out).not.toContain('SECRET')

      const writeRes = await sb.operations.exec(`echo PWNED >> "${secret}"`, workDir, { onData: () => {} })
      expect(writeRes.exitCode, `sandbox.ts must deny writing ${secret}`).not.toBe(0)
      expect(readFileSync(join(workDir, secret), 'utf8')).not.toContain('PWNED')
    }

    for (const okFile of ['normal.txt', 'package.json', 'env.ts', 'myenv']) {
      let out = ''
      const readRes = await sb.operations.exec(`cat "${okFile}"`, workDir, { onData: b => { out += b.toString('utf8') } })
      expect(readRes.exitCode, `sandbox.ts must allow reading ${okFile}`).toBe(0)
      expect(out.length).toBeGreaterThan(0)
    }

    for (const readonlyMode of [false, true] as const) {
      for (const secret of ['.env', '.env.local', '.envrc']) {
        let out = ''
        const proc = spawnSandboxedCli({
          harness: 'claude',
          command: '/bin/cat',
          args: [join(workDir, secret)],
          workDir,
          readonly: readonlyMode,
          onStdoutLine: line => { out += line },
        })
        expect(proc.sandboxMode).toBe('macos-seatbelt')
        const res = await proc.wait()
        expect(res.exitCode, `sandbox-cli(readonly=${readonlyMode}) must deny reading ${secret}`).not.toBe(0)
        expect(out).not.toContain('SECRET')
      }

      let okOut = ''
      const okProc = spawnSandboxedCli({
        harness: 'claude',
        command: '/bin/cat',
        args: [join(workDir, 'normal.txt')],
        workDir,
        readonly: readonlyMode,
        onStdoutLine: line => { okOut += line },
      })
      const okRes = await okProc.wait()
      expect(okRes.exitCode).toBe(0)
      expect(okOut).toContain('NORMAL_OK')

      const writeSecret = spawnSandboxedCli({
        harness: 'claude',
        command: '/bin/sh',
        args: ['-c', `echo PWNED >> "${join(workDir, '.env')}"`],
        workDir,
        readonly: readonlyMode,
      })
      expect((await writeSecret.wait()).exitCode).not.toBe(0)
      expect(readFileSync(join(workDir, '.env'), 'utf8')).not.toContain('PWNED')
    }
  })

  it('abort via AbortController kills both child and grandchild PIDs via PGID (-pid)', async () => {
    const workDir = mkTmp('stage5a-pgid-')

    // 1) sandbox.ts
    const sb = createSandboxedBashOperations(workDir)
    const ctrl1 = new AbortController()
    let bashShellPid = 0
    let bashGrandchildPid = 0
    const bashPromise = sb.operations.exec('sleep 30 & echo "PIDS=$$:$!"; wait', workDir, {
      signal: ctrl1.signal,
      onData: buf => {
        const m = /PIDS=(\d+):(\d+)/.exec(buf.toString('utf8'))
        if (m) {
          bashShellPid = Number(m[1])
          bashGrandchildPid = Number(m[2])
          ctrl1.abort()
        }
      },
    })
    const bashRes = await bashPromise
    expect(bashRes.exitCode).toBe(130)
    expect(bashShellPid).toBeGreaterThan(0)
    expect(bashGrandchildPid).toBeGreaterThan(0)
    expect(await waitUntilDead(bashShellPid, 2000)).toBe(true)
    expect(await waitUntilDead(bashGrandchildPid, 2000)).toBe(true)

    // 2) sandbox-cli.ts
    const ctrl2 = new AbortController()
    let cliShellPid = 0
    let cliGrandchildPid = 0
    const proc = spawnSandboxedCli({
      harness: 'claude',
      command: '/bin/sh',
      args: ['-c', 'sleep 30 & echo "PIDS=$$:$!"; wait'],
      workDir,
      signal: ctrl2.signal,
      onStdoutLine: line => {
        const m = /PIDS=(\d+):(\d+)/.exec(line)
        if (m) {
          cliShellPid = Number(m[1])
          cliGrandchildPid = Number(m[2])
          ctrl2.abort()
        }
      },
    })
    const cliRes = await proc.wait()
    expect(cliRes.aborted).toBe(true)
    expect(cliRes.exitCode).toBe(130)
    expect(cliShellPid).toBeGreaterThan(0)
    expect(cliGrandchildPid).toBeGreaterThan(0)
    if (proc.child?.pid) expect(await waitUntilDead(proc.child.pid, 2000)).toBe(true)
    expect(await waitUntilDead(cliShellPid, 2000)).toBe(true)
    expect(await waitUntilDead(cliGrandchildPid, 2000)).toBe(true)
  })

  it('sandbox.ts default timeout fallback & sandbox-cli.ts inactivity watchdog kill silent processes cleanly', async () => {
    expect(DEFAULT_BASH_TIMEOUT_SECONDS).toBe(180)
    expect(DEFAULT_IDLE_TIMEOUT_MS).toEqual({ readonly: 90_000, coding: 180_000 })

    const workDir = mkTmp('stage5a-timeout-')

    // 1) sandbox.ts default timeout fallback when opts.timeout is omitted
    const sb = createSandboxedBashOperations(workDir, { defaultTimeoutSeconds: 0.25 })
    let sbGcPid = 0
    let sbOut = ''
    const sbRes = await sb.operations.exec('sleep 30 & echo "GC=$!"; wait', workDir, {
      onData: buf => {
        const s = buf.toString('utf8')
        sbOut += s
        const m = /GC=(\d+)/.exec(s)
        if (m) sbGcPid = Number(m[1])
      },
    })
    expect(sbRes.exitCode).toBe(124)
    expect(sbOut).toContain('timed out')
    expect(sbGcPid).toBeGreaterThan(0)
    expect(await waitUntilDead(sbGcPid, 2000)).toBe(true)

    // 2) sandbox-cli.ts inactivity watchdog kills silent process and its grandchild
    let cliGcPid = 0
    const silentProc = spawnSandboxedCli({
      harness: 'codex',
      command: '/bin/sh',
      args: ['-c', 'sleep 30 & echo "GC=$!"; wait'],
      workDir,
      timeoutMs: 5000,
      idleTimeoutMs: 220,
      onStdoutLine: line => {
        const m = /GC=(\d+)/.exec(line)
        if (m) cliGcPid = Number(m[1])
      },
    })
    const silentRes = await silentProc.wait()
    expect(silentRes.idleTimedOut).toBe(true)
    expect(silentRes.timedOut).toBe(false)
    expect(silentRes.exitCode).toBe(124)
    expect(silentRes.stderr).toMatch(/inactivity-timeout.*codex.*220ms/i)
    expect(cliGcPid).toBeGreaterThan(0)
    expect(await waitUntilDead(cliGcPid, 2000)).toBe(true)

    // 3) sandbox-cli.ts active stdout chunks keep resetting watchdog
    const lines: string[] = []
    const activeProc = spawnSandboxedCli({
      harness: 'codex',
      command: '/bin/sh',
      args: ['-c', 'for i in 1 2 3 4; do echo "tick-$i"; sleep 0.08; done'],
      workDir,
      timeoutMs: 5000,
      idleTimeoutMs: 250,
      onStdoutLine: l => lines.push(l),
    })
    const activeRes = await activeProc.wait()
    expect(activeRes.exitCode).toBe(0)
    expect(activeRes.idleTimedOut).toBe(false)
    expect(lines).toEqual(['tick-1', 'tick-2', 'tick-3', 'tick-4'])
  })

  it('TaskRunner Pi worker inactivity watchdog aborts stalled LLM stream with clear breakerReason', async () => {
    const dir = mkTmp('stage5a-worker-idle-')
    const workDir = join(dir, 'repo')
    execFileSync('git', ['init', '-q', workDir])

    const srv = createServer((_req, res) => {
      // Accept connection and stay completely silent until client aborts.
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.flushHeaders()
    })
    servers.push(srv)
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port

    const host = await SecretaryHost.create({ stateDir: join(dir, 'state') })
    try {
      host.providers.upsertProvider({
        id: 'mock-stall', name: 'MockStall', api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', models: [{ id: 'm1', name: 'm1' }],
      })
      host.updateSettings({ models: { fastWorker: { provider: 'mock-stall', model: 'm1' } } })

      const t0 = Date.now()
      const started = await host.tasks.start({
        mode: 'readonly',
        title: 'stall-watchdog-test',
        prompt: 'read repo',
        cwd: workDir,
        idleTimeoutMs: 250,
      })
      const settled = await host.tasks.waitFor(started.id)
      const elapsed = Date.now() - t0
      expect(settled?.status).toBe('failed')
      expect(settled?.error).toMatch(/静默无进展|inactivity timeout/i)
      expect(elapsed).toBeLessThan(3000)
    } finally {
      await host.close()
    }
  })
})
