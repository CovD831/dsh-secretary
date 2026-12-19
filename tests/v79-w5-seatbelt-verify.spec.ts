import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { isSandboxPermissionError, isUnmeasuredExit } from '../src/runtime/acceptance-freeze.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { buildMacOsSandboxProfile, buildSeatbeltDenyEnvRules, SEATBELT_DENY_ENV_RULES } from '../src/runtime/process-control.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { createSandboxedBashOperations, isOsSandboxAvailable } from '../src/runtime/sandbox.ts'
import { createWorkerGuardExtension, type TaskRecord, type VerifyCommandOutcome } from '../src/runtime/worker-guard.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []
const stores: StateStore[] = []
const mkTmp = (p: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); temps.push(d); return d }

afterEach(() => {
  while (stores.length) stores.pop()!.close()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('Wave 5 Card A: Seatbelt isolated temp .env fixtures & verify EPERM unmeasured guard', () => {
  it('buildSeatbeltDenyEnvRules allows only safe isolated tmpdir or single-level task-tmp while blocking workDir/home/root', () => {
    const root = mkTmp('w5-sb-rules-')
    const workDir = join(root, 'repo')
    const validTmp = join(root, 'sub-tmp')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(validTmp, { recursive: true })

    // Default / unsafe targets MUST stay strictly equal to SEATBELT_DENY_ENV_RULES
    expect(buildSeatbeltDenyEnvRules(undefined, workDir)).toBe(SEATBELT_DENY_ENV_RULES)
    expect(buildSeatbeltDenyEnvRules(workDir, workDir)).toBe(SEATBELT_DENY_ENV_RULES)
    expect(buildSeatbeltDenyEnvRules(join(workDir, 'task-tmp', 'tk-1'), workDir)).toBe(SEATBELT_DENY_ENV_RULES)
    expect(buildSeatbeltDenyEnvRules(tmpdir(), workDir)).toBe(SEATBELT_DENY_ENV_RULES)
    expect(buildSeatbeltDenyEnvRules(homedir(), workDir)).toBe(SEATBELT_DENY_ENV_RULES)
    expect(buildSeatbeltDenyEnvRules(join(homedir(), '.dsh', 'task-tmp', 'tk-1'), workDir)).toBe(SEATBELT_DENY_ENV_RULES)
    expect(buildSeatbeltDenyEnvRules('/opt/dsh-state', workDir)).toBe(SEATBELT_DENY_ENV_RULES)

    // Safe isolated temp dirs (inside tmpdir OR dedicated .../task-tmp/<id> outside workDir) exempt only that subpath
    expect(buildSeatbeltDenyEnvRules(validTmp, workDir)).toContain(`(require-not (subpath "${validTmp}"))`)
    expect(buildSeatbeltDenyEnvRules('/opt/dsh-state/task-tmp/tk-123', workDir)).toContain('(require-not (subpath "/opt/dsh-state/task-tmp/tk-123"))')

    // Legacy 1-arg buildMacOsSandboxProfile still ends with SEATBELT_DENY_ENV_RULES
    expect(buildMacOsSandboxProfile(workDir).endsWith(SEATBELT_DENY_ENV_RULES)).toBe(true)
  })

  it.skipIf(!isOsSandboxAvailable())('real sandbox-exec allows .env fixture write/read inside tempDir while blocking workDir .env and .env.example write', async () => {
    const root = mkTmp('w5-sb-exec-')
    const workDir = join(root, 'repo')
    const taskTmp = join(root, 'task-tmp', 'tk-abc')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(taskTmp, { recursive: true })
    writeFileSync(join(workDir, '.env'), 'REPO_SECRET=1\n')
    writeFileSync(join(workDir, '.env.example'), 'EXAMPLE=1\n')

    const sb = createSandboxedBashOperations(workDir, { requireOsSandbox: true, tempDir: taskTmp })
    expect(sb.mode).toBe('macos-seatbelt')

    const readRepoEnv = await sb.operations.exec('cat .env', workDir, { onData: () => {} })
    expect(readRepoEnv.exitCode).not.toBe(0)

    const writeRepoExample = await sb.operations.exec('echo X >> .env.example', workDir, { onData: () => {} })
    expect(writeRepoExample.exitCode).not.toBe(0)

    let tmpOut = ''
    const tmpFixture = await sb.operations.exec('mkdir -p "$TMPDIR/fx" && echo FIXTURE=1 > "$TMPDIR/fx/.env" && cat "$TMPDIR/fx/.env"', workDir, {
      onData: b => { tmpOut += b.toString('utf8') },
    })
    expect(tmpFixture.exitCode).toBe(0)
    expect(tmpOut).toContain('FIXTURE=1')
  })

  it('worker-guard treats sandbox EPERM verify failures as unmeasured without injecting verify_failed, while preserving retry for normal test failures', async () => {
    expect(isSandboxPermissionError("Error: EPERM: operation not permitted, open '/tmp/x/.env'")).toBe(true)
    expect(isUnmeasuredExit(1, "Error: EPERM: operation not permitted, open '/tmp/x/.env'")).toBe(true)
    expect(isUnmeasuredExit(1, 'AssertionError: expected 1 to be 2')).toBe(false)

    const runBeforeSettle = async (exitCode: number, output: string) => {
      const dir = mkTmp('w5-guard-')
      const store = new StateStore(join(dir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
      const bus = new RuntimeEventBus()
      const appender = createSpineAppender(store, { kick: () => {} })
      const rulings = new RulingManager(store, appender, bus)
      const verifyResults: VerifyCommandOutcome[] = []
      const handlers = new Map<string, (ev: unknown) => unknown>()
      const fakePi = { on: (ev: string, fn: (arg: unknown) => unknown) => { handlers.set(ev, fn) } }
      const sandboxOps: BashOperations = {
        exec: async (_cmd, _cwd, opts) => { opts.onData(Buffer.from(output)); return { exitCode } },
      }
      const task: TaskRecord = {
        id: 'tk-w5', title: 'test', prompt: 'test', mode: 'coding', editMode: 'in-place', status: 'running',
        workDir: dir, createdAt: new Date().toISOString(),
      }
      const ext = createWorkerGuardExtension({
        task, approvalMode: 'smart-auto', verifyCommands: ['npx vitest run'], sandboxOps,
        signal: new AbortController().signal, bus, rulings, setStatus: () => {}, patches: [], verifyResults,
      }) as unknown as { factory: (pi: unknown) => void }
      ext.factory(fakePi)
      const res = await handlers.get('agent_before_settle')?.({})
      return { res, verifyResults }
    }

    const epermRes = await runBeforeSettle(1, "FAIL tests/x.spec.ts\nError: EPERM: operation not permitted, open '/tmp/x/.env'")
    expect(epermRes.res).toBeUndefined()
    expect(epermRes.verifyResults[0]!.outputTail).toContain('[unmeasured:sandbox-eperm]')

    const normalFailRes = await runBeforeSettle(1, 'FAIL tests/x.spec.ts\nAssertionError: expected 1 to equal 2')
    const hookOut = normalFailRes.res as { continue?: boolean; entries?: Array<{ customType?: string }> } | undefined
    expect(hookOut?.continue).toBe(true)
    expect(hookOut?.entries?.[0]?.customType).toBe('verify_failed')
  })
})
