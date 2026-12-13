import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DiffReviewOutcome } from '../src/judgement/gates/diff-review.ts'
import { runExternalWorker } from '../src/runtime/cli-adapters/registry.ts'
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

    let pausedCalls = 0
    const w3 = createInactivityWatchdog({ idleMs: 100, onTimeout: () => { pausedCalls += 1 } })
    vi.advanceTimersByTime(60)
    w3.pause()
    vi.advanceTimersByTime(1000)
    expect(pausedCalls).toBe(0)
    w3.touch()
    vi.advanceTimersByTime(60)
    expect(pausedCalls).toBe(0)
    vi.advanceTimersByTime(45)
    expect(pausedCalls).toBe(1)

    let pauseStopCalls = 0
    const w4 = createInactivityWatchdog({ idleMs: 100, onTimeout: () => { pauseStopCalls += 1 } })
    w4.pause()
    w4.stop()
    w4.touch()
    vi.advanceTimersByTime(500)
    expect(pauseStopCalls).toBe(0)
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
      host.store.setRaw('v3-module-stages', { 'verify.diff-review': 'active' })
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

  it('Pi worker paused in waiting_approval and agent_before_settle does not trip inactivity watchdog', async () => {
    const dir = mkTmp('stage5a-approve-idle-')
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    writeFileSync(join(workDir, 'app.txt'), 'v1\n', 'utf8')
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workDir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workDir })
    execFileSync('git', ['add', '.'], { cwd: workDir })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workDir })

    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string }> }
        const toolResults = (body.messages ?? []).filter(m => m.role === 'tool').length
        const chunks = toolResults === 0
          ? [
              { id: 'a1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c_approve', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'echo APPROVED_OK > approved.txt' }) } }] }, finish_reason: null }] },
              { id: 'a1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
            ]
          : [
              { id: 'a2', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: '审批与结单验证均已完成' }, finish_reason: null }] },
              { id: 'a2', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
            ]
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(srv)
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port

    let blockingSettleRan = false
    const host = await SecretaryHost.create({
      stateDir: join(dir, 'state'),
      getExtraExtensions: ({ mode }) => (mode === 'coding' ? [{
        name: 'test-slow-blocking-settle',
        hidden: true,
        factory: pi => {
          pi.on('agent_before_settle', async () => {
            await new Promise(r => setTimeout(r, 320))
            blockingSettleRan = true
            return undefined
          })
        },
      }] : []),
    })
    try {
      host.providers.upsertProvider({
        id: 'mock-approve', name: 'MockApprove', api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', models: [{ id: 'm1', name: 'm1' }],
      })
      host.store.setRaw('v3-module-stages', { 'verify.diff-review': 'active' })
      host.updateSettings({
        approvalMode: 'always-ask',
        models: { codingWorker: { provider: 'mock-approve', model: 'm1' } },
      })

      const started = await host.tasks.start({
        mode: 'coding',
        title: 'approval-watchdog-pause-test',
        prompt: 'write approved.txt',
        cwd: workDir,
        editMode: 'in-place',
        idleTimeoutMs: 180,
        verifyCommands: ['sleep 0.32 && test -f approved.txt'],
      })

      let rulingId = ''
      for (let i = 0; i < 80; i++) {
        const hit = host.rulings.list({ status: 'pending' }).find(r => r.taskId === started.id)
        if (hit) { rulingId = hit.id; break }
        await new Promise(r => setTimeout(r, 20))
      }
      expect(rulingId).toBeTruthy()
      expect(host.tasks.get(started.id)?.status).toBe('waiting_approval')

      // Hold approval longer than idleTimeoutMs (180ms) to verify watchdog stays paused.
      await new Promise(r => setTimeout(r, 360))
      expect(host.tasks.get(started.id)?.status).toBe('waiting_approval')

      host.rulings.resolve(rulingId, { decision: 'approve' })
      const settled = await host.tasks.waitFor(started.id)
      expect(settled?.status).toBe('completed')
      expect(blockingSettleRan).toBe(true)
      expect(settled?.delivery?.verifyResults[0]?.exitCode).toBe(0)
      expect(readFileSync(join(workDir, 'approved.txt'), 'utf8').trim()).toBe('APPROVED_OK')
    } finally {
      await host.close()
    }
  })

  it('external CLI adapters forward idleTimeoutMs and return crisp inactivity timeout error without stderr flood', async () => {
    const dir = mkTmp('stage5a-ext-idle-')
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    const script = join(dir, 'mock-stall-cli.sh')
    writeFileSync(script, [
      '#!/bin/sh',
      'i=0',
      'while [ "$i" -lt 150 ]; do',
      '  echo "NOISY_STDERR_LINE_$i xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" >&2',
      '  i=$((i + 1))',
      'done',
      'sleep 30',
    ].join('\n'), 'utf8')
    chmodSync(script, 0o755)

    const cases = [
      { harness: 'claude' as const, extraArgs: undefined },
      { harness: 'codex' as const, extraArgs: undefined },
      { harness: 'dsh' as const, extraArgs: undefined },
      { harness: 'opencode' as const, extraArgs: undefined },
    ]
    const results = await Promise.all(cases.map(c => runExternalWorker({
      harness: c.harness,
      taskId: `idle-${c.harness}`,
      mode: 'readonly',
      workDir,
      prompt: 'stall test',
      tempDir: join(dir, `tmp-${c.harness}`),
      timeoutMs: 5000,
      idleTimeoutMs: 200,
      config: { command: script, ...(c.extraArgs ? { extraArgs: c.extraArgs } : {}) },
    })))
    for (let i = 0; i < cases.length; i++) {
      const res = results[i]!
      const harness = cases[i]!.harness
      expect(res.exitCode, `${harness} exitCode`).toBe(124)
      expect(res.error, `${harness} error`).toMatch(new RegExp(`inactivity-timeout.*${harness}.*200ms`, 'i'))
      expect(res.error, `${harness} must strip noisy stderr`).not.toContain('NOISY_STDERR_LINE')
      expect((res.error ?? '').length, `${harness} crisp error`).toBeLessThan(200)
    }

    // Also verify TaskRunner forwards idleTimeoutMs to external worker harness.
    const host = await SecretaryHost.create({ stateDir: join(dir, 'state') })
    try {
      host.store.setRaw('v3-module-stages', { 'verify.diff-review': 'active' })
      host.updateSettings({ harnesses: { overrides: { claude: { command: script } } } })
      const started = await host.tasks.start({
        mode: 'readonly',
        title: 'ext-runner-idle-forward',
        prompt: 'stall via runner',
        harness: 'claude',
        cwd: workDir,
        idleTimeoutMs: 200,
      })
      const settled = await host.tasks.waitFor(started.id)
      expect(settled?.status).toBe('failed')
      expect(settled?.error).toMatch(/inactivity-timeout.*claude.*200ms/i)
      expect(settled?.error).not.toContain('NOISY_STDERR_LINE')
    } finally {
      await host.close()
    }
  })

  it('TaskRunner.shutdown aborts in-flight active diff-review promptly', async () => {
    const dir = mkTmp('stage5a-observe-shutdown-')
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    writeFileSync(join(workDir, 'a.ts'), 'export const a = 1\n', 'utf8')
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workDir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workDir })
    execFileSync('git', ['add', '.'], { cwd: workDir })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workDir })

    let reviewRequestSeen: (() => void) | undefined
    const reviewStarted = new Promise<void>(r => { reviewRequestSeen = r })
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        if (body.model === 'm-rev') {
          res.flushHeaders()
          reviewRequestSeen?.()
          return
        }
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(srv)
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port

    let bgReview: Promise<DiffReviewOutcome> | undefined
    const host = await SecretaryHost.create({
      stateDir: join(dir, 'state'),
      getExtraExtensions: ({ mode, runDiffReview }) => (mode === 'coding' && runDiffReview ? [{
        name: 'test-observe-diff-review',
        hidden: true,
        factory: pi => {
          pi.on('agent_before_settle', () => {
            bgReview = runDiffReview({
              taskPrompt: 'update a.ts',
              workDir,
              codeChangedPaths: ['a.ts'],
              changedPaths: ['a.ts'],
              changedCodeLines: 60,
            })
            return undefined
          })
        },
      }] : []),
    })
    try {
      host.providers.upsertProvider({
        id: 'mock-rev', name: 'MockRev', api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test',
        models: [{ id: 'm-code', name: 'm-code' }, { id: 'm-rev', name: 'm-rev' }],
      })
      host.store.setRaw('v3-module-stages', { 'verify.diff-review': 'active' })
      host.updateSettings({
        models: {
          codingWorker: { provider: 'mock-rev', model: 'm-code' },
          fastWorker: { provider: 'mock-rev', model: 'm-rev' },
        },
      })

      const started = await host.tasks.start({
        mode: 'coding',
        title: 'observe-review-shutdown',
        prompt: 'quick task',
        cwd: workDir,
        editMode: 'in-place',
      })
      const settled = await host.tasks.waitFor(started.id)
      expect(settled?.status).toBe('completed')
      expect(bgReview).toBeDefined()
      await reviewStarted

      const t0 = Date.now()
      await host.tasks.shutdown()
      const outcome = await bgReview!
      expect(Date.now() - t0).toBeLessThan(2000)
      expect(outcome.status).toBe('unavailable')
    } finally {
      await host.close()
    }
  })
})
