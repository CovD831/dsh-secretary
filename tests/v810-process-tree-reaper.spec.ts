import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { spawnSandboxedCli } from '../src/runtime/cli-adapters/sandbox-cli.ts'
import { runWorkspacePrepare } from '../src/runtime/long-run-control.ts'
import {
  buildSandboxChildEnv, collectEscapedProcessTargets, createProcLeaseId, IS_POSIX,
  parsePsSnapshot, PROC_LEASE_ENV_KEY, readProcessTable, reapProcessTree, type ProcessTableEntry,
} from '../src/runtime/process-control.ts'
import { createSandboxedBashOperations, isOsSandboxAvailable } from '../src/runtime/sandbox.ts'

const temps: string[] = []
const trackedPids: number[] = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

async function waitUntilDead(pid: number, maxMs = 3500): Promise<boolean> {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise(r => setTimeout(r, 30))
  }
  return !isPidAlive(pid)
}

async function waitForFileContent(filePath: string, maxMs = 3000): Promise<string> {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const txt = readFileSync(filePath, 'utf8').trim()
      if (txt) return txt
    }
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for file: ${filePath}`)
}

afterEach(() => {
  for (const pid of trackedPids.splice(0)) {
    if (IS_POSIX) {
      try { process.kill(-pid, 'SIGKILL') } catch { /* ignore */ }
    }
    try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
  }
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('MECH-029: process tree reaper for escaped setsid and double-fork descendants', () => {
  it('parsePsSnapshot parses pid, ppid, pgid, command and skips blank/header lines', () => {
    const raw = [
      '  PID  PPID  PGID COMMAND',
      '    1     0     1 /sbin/launchd',
      '  500   100   500 node worker.js',
      ` 9001     1  9001 node sleeper.js FOO=bar ${PROC_LEASE_ENV_KEY}=lease-abc BAR=baz`,
      '',
    ].join('\n')
    expect(parsePsSnapshot(raw)).toEqual([
      { pid: 1, ppid: 0, pgid: 1, command: '/sbin/launchd' },
      { pid: 500, ppid: 100, pgid: 500, command: 'node worker.js' },
      { pid: 9001, ppid: 1, pgid: 9001, command: `node sleeper.js FOO=bar ${PROC_LEASE_ENV_KEY}=lease-abc BAR=baz` },
    ])
  })

  it('buildSandboxChildEnv injects and overrides DSH_PROC_LEASE when leaseId is set', () => {
    const withoutTmp = buildSandboxChildEnv({ PATH: '/usr/bin', [PROC_LEASE_ENV_KEY]: 'stale' }, undefined, { leaseId: 'lease-1' })
    expect(withoutTmp[PROC_LEASE_ENV_KEY]).toBe('lease-1')
    const withTmp = buildSandboxChildEnv({ PATH: '/usr/bin' }, '/tmp/sb-lease', { leaseId: 'lease-2' })
    expect(withTmp[PROC_LEASE_ENV_KEY]).toBe('lease-2')
    const omitted = buildSandboxChildEnv({ PATH: '/usr/bin' })
    expect(omitted[PROC_LEASE_ENV_KEY]).toBeUndefined()
  })

  it('collectEscapedProcessTargets catches setsid + ppid=1 + lease escapees, isolates leases, and protects self/ancestors', () => {
    const leaseA = 'lease-alpha'
    const leaseB = 'lease-alpha-2'
    const entries: ProcessTableEntry[] = [
      { pid: 1, ppid: 0, pgid: 1, command: '/sbin/launchd' },
      { pid: 100, ppid: 1, pgid: 100, command: `/bin/zsh -c ${PROC_LEASE_ENV_KEY}=${leaseA}` },
      { pid: 200, ppid: 100, pgid: 200, command: 'node vitest-host.js' },
      { pid: 300, ppid: 200, pgid: 200, command: 'node test-runner.js' },
      { pid: 310, ppid: 200, pgid: 200, command: 'node sibling-worker.js' },
      { pid: 500, ppid: 300, pgid: 500, command: `bash -c work ${PROC_LEASE_ENV_KEY}=${leaseA}` },
      { pid: 501, ppid: 500, pgid: 500, command: 'node child.js' },
      { pid: 502, ppid: 1, pgid: 500, command: 'sleep 30' },
      { pid: 600, ppid: 1, pgid: 600, command: `node escaped-setsid.js ${PROC_LEASE_ENV_KEY}=${leaseA}` },
      { pid: 601, ppid: 600, pgid: 600, command: '/bin/sleep 30' },
      { pid: 602, ppid: 1, pgid: 200, command: `node shared-ancestor-pgid.js ${PROC_LEASE_ENV_KEY}=${leaseA}` },
      { pid: 700, ppid: 1, pgid: 700, command: `node other-lease.js ${PROC_LEASE_ENV_KEY}=${leaseB}` },
      { pid: 701, ppid: 1, pgid: 701, command: `node prefixed.js OTHER_${PROC_LEASE_ENV_KEY}=${leaseA}` },
    ]

    const targets = collectEscapedProcessTargets({ rootPid: 500, leaseId: leaseA, entries, selfPid: 300 })

    expect(targets.protectedPids).toEqual(new Set([0, 1, 100, 200, 300]))
    expect(targets.protectedPgids).toEqual(new Set([0, 1, 100, 200]))
    expect(targets.pids).toEqual([500, 501, 502, 600, 601, 602])
    expect(targets.pgids).toEqual([500, 600])
    expect(targets.pids).not.toContain(100)
    expect(targets.pids).not.toContain(200)
    expect(targets.pids).not.toContain(300)
    expect(targets.pids).not.toContain(310)
    expect(targets.pids).not.toContain(700)
    expect(targets.pids).not.toContain(701)
    expect(targets.pgids).not.toContain(200)
  })

  it('reapProcessTree snapshots before SIGTERM, skips SIGKILL when clean, and SIGKILLs surviving or newly-seen targets', async () => {
    const leaseId = createProcLeaseId()
    const killed: Array<readonly [number, NodeJS.Signals | 0]> = []
    let callCount = 0

    // Case 1: escaped process ignores SIGTERM and spawns a child before SIGKILL
    const res = await reapProcessTree(500, {
      leaseId,
      graceMs: 10,
      selfPid: 300,
      killFn: (target, sig) => { killed.push([target, sig]) },
      snapshot: () => {
        callCount += 1
        if (callCount === 1) {
          return [
            { pid: 1, ppid: 0, pgid: 1, command: '/sbin/launchd' },
            { pid: 300, ppid: 1, pgid: 300, command: 'node self.js' },
            { pid: 500, ppid: 300, pgid: 500, command: 'bash' },
            { pid: 600, ppid: 1, pgid: 600, command: `node escaped.js ${PROC_LEASE_ENV_KEY}=${leaseId}` },
          ]
        }
        return [
          { pid: 1, ppid: 0, pgid: 1, command: '/sbin/launchd' },
          { pid: 300, ppid: 1, pgid: 300, command: 'node self.js' },
          { pid: 600, ppid: 1, pgid: 600, command: `node escaped.js ${PROC_LEASE_ENV_KEY}=${leaseId}` },
          { pid: 605, ppid: 600, pgid: 600, command: `node newborn.js ${PROC_LEASE_ENV_KEY}=${leaseId}` },
        ]
      },
    })

    expect(res.signaledTerm).toBe(true)
    expect(res.signaledKill).toBe(true)
    expect(res.initialPids).toEqual([500, 600])
    expect(res.initialPgids).toEqual([500, 600])
    expect(res.finalPids).toEqual([600, 605])
    expect(res.finalPgids).toEqual([600])
    expect(killed).toContainEqual([-500, 'SIGTERM'])
    expect(killed).toContainEqual([-600, 'SIGTERM'])
    expect(killed).toContainEqual([600, 'SIGTERM'])
    expect(killed).toContainEqual([-600, 'SIGKILL'])
    expect(killed).toContainEqual([605, 'SIGKILL'])
    expect(killed.some(([t]) => t === 300 || t === -300 || t === 1 || t === -1)).toBe(false)

    // Case 2: clean exit after SIGTERM skips SIGKILL
    const cleanKilled: Array<readonly [number, NodeJS.Signals | 0]> = []
    let cleanCall = 0
    const cleanRes = await reapProcessTree(500, {
      leaseId,
      graceMs: 10,
      selfPid: 300,
      killFn: (target, sig) => { cleanKilled.push([target, sig]) },
      snapshot: () => {
        cleanCall += 1
        return cleanCall === 1
          ? [{ pid: 300, ppid: 1, pgid: 300, command: 'node self' }, { pid: 500, ppid: 300, pgid: 500, command: 'bash' }]
          : []
      },
    })
    expect(cleanRes.signaledTerm).toBe(true)
    expect(cleanRes.signaledKill).toBe(false)
    expect(cleanKilled.some(([, sig]) => sig === 'SIGKILL')).toBe(false)
  })

  it('real POSIX subprocess: sandbox.ts, sandbox-cli.ts, and long-run-control.ts reap escaped setsid + ppid=1 grandchildren', { timeout: 15_000 }, async () => {
    if (!IS_POSIX) return

    const dir = mkTmp('v810-reaper-real-')
    const workDir = join(dir, 'repo')
    const stateDir = join(dir, 'state')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })

    // 1) sandbox.ts: root exits cleanly (exitCode=0) after spawning detached setsid grandchild (ppid=1)
    const gcScript = join(workDir, 'gc-sleeper.mjs')
    const pidFile1 = join(workDir, 'gc1.pid')
    writeFileSync(gcScript, [
      "import { writeFileSync } from 'node:fs'",
      "if (process.argv[3] === 'ignore-term') process.on('SIGTERM', () => {})",
      'writeFileSync(process.argv[2], String(process.pid))',
      'setTimeout(() => {}, 30_000)',
    ].join('\n'), 'utf8')

    const parentScript1 = join(workDir, 'parent-exit.mjs')
    writeFileSync(parentScript1, [
      "import { spawn } from 'node:child_process'",
      "import { existsSync, readFileSync } from 'node:fs'",
      `const c = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(gcScript)}, ${JSON.stringify(pidFile1)}], { detached: true, stdio: 'ignore' })`,
      'c.unref()',
      `while (!existsSync(${JSON.stringify(pidFile1)}) || !readFileSync(${JSON.stringify(pidFile1)}, 'utf8').trim()) { await new Promise(r => setTimeout(r, 15)) }`,
      'process.exit(0)',
    ].join('\n'), 'utf8')

    const sb = createSandboxedBashOperations(workDir, { tempDir: join(dir, 'sb-tmp') })
    const sbRes = await sb.operations.exec(`${JSON.stringify(process.execPath)} ${JSON.stringify(parentScript1)}`, workDir, { onData: () => {} })
    expect(sbRes.exitCode).toBe(0)
    const gcPid1 = Number(await waitForFileContent(pidFile1))
    expect(gcPid1).toBeGreaterThan(1)
    trackedPids.push(gcPid1)
    expect(await waitUntilDead(gcPid1, 3500)).toBe(true)

    // 2) sandbox-cli.ts: double-forked setsid grandchild (ppid=1) that ignores SIGTERM dies on abort via DSH_PROC_LEASE + SIGKILL
    const pidFile2 = join(workDir, 'gc2.pid')
    const doubleForkParent = join(workDir, 'double-fork-parent.mjs')
    writeFileSync(doubleForkParent, [
      "import { spawn } from 'node:child_process'",
      "import { existsSync, readFileSync } from 'node:fs'",
      'const middleCode = `const { spawn } = require("node:child_process"); const g = spawn(process.execPath, [' + JSON.stringify(gcScript) + ', ' + JSON.stringify(pidFile2) + ', "ignore-term"], { detached: true, stdio: "ignore" }); g.unref(); process.exit(0);`',
      `const m = spawn(${JSON.stringify(process.execPath)}, ['-e', middleCode], { detached: true, stdio: 'ignore' })`,
      'm.unref()',
      `while (!existsSync(${JSON.stringify(pidFile2)}) || !readFileSync(${JSON.stringify(pidFile2)}, 'utf8').trim()) { await new Promise(r => setTimeout(r, 15)) }`,
      'console.log("READY=" + readFileSync(' + JSON.stringify(pidFile2) + ', "utf8").trim())',
      'setTimeout(() => {}, 30_000)',
    ].join('\n'), 'utf8')

    const ctrl2 = new AbortController()
    let gcPid2 = 0
    let cliParentPid = 0
    let readySeen!: () => void
    const readyPromise = new Promise<void>(r => { readySeen = r })
    const cliProc = spawnSandboxedCli({
      harness: 'claude',
      command: process.execPath,
      args: [doubleForkParent],
      workDir,
      tempDir: join(dir, 'cli-tmp'),
      signal: ctrl2.signal,
      onStdoutLine: line => {
        const m = /^READY=(\d+)$/.exec(line.trim())
        if (m) {
          gcPid2 = Number(m[1])
          readySeen()
        }
      },
    })
    cliParentPid = cliProc.child?.pid ?? 0
    if (cliParentPid > 0) trackedPids.push(cliParentPid)
    await readyPromise
    expect(gcPid2).toBeGreaterThan(1)
    trackedPids.push(gcPid2)

    const liveBeforeAbort = await readProcessTable()
    const escapedRow = liveBeforeAbort.find(e => e.pid === gcPid2)
    expect(escapedRow).toBeDefined()
    expect(escapedRow?.ppid).toBe(1)
    expect(escapedRow?.pgid).toBe(gcPid2)
    expect(escapedRow?.pgid).not.toBe(cliParentPid)

    ctrl2.abort()
    const cliRes = await cliProc.wait()
    expect(cliRes.aborted).toBe(true)
    if (cliParentPid > 0) expect(await waitUntilDead(cliParentPid, 3500)).toBe(true)
    expect(await waitUntilDead(gcPid2, 4000)).toBe(true)

    // 3) long-run-control.ts: runWorkspacePrepare reaps escaped setsid grandchild on macOS Seatbelt
    if (isOsSandboxAvailable()) {
      const pidFile3 = join(workDir, 'gc3.pid')
      const prepParent = join(workDir, 'prep-parent.mjs')
      writeFileSync(prepParent, [
        "import { spawn } from 'node:child_process'",
        "import { existsSync, readFileSync } from 'node:fs'",
        `const c = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(gcScript)}, ${JSON.stringify(pidFile3)}], { detached: true, stdio: 'ignore' })`,
        'c.unref()',
        `while (!existsSync(${JSON.stringify(pidFile3)}) || !readFileSync(${JSON.stringify(pidFile3)}, 'utf8').trim()) { await new Promise(r => setTimeout(r, 15)) }`,
      ].join('\n'), 'utf8')
      const prepRes = await runWorkspacePrepare({
        prepare: `${JSON.stringify(process.execPath)} ${JSON.stringify(prepParent)}`,
        workDir,
        stateDir,
      })
      expect(prepRes.ok).toBe(true)
      const gcPid3 = Number(await waitForFileContent(pidFile3))
      expect(gcPid3).toBeGreaterThan(1)
      trackedPids.push(gcPid3)
      expect(await waitUntilDead(gcPid3, 3500)).toBe(true)
    }

    expect(spawnSync('true').status).toBe(0)
  })
})
