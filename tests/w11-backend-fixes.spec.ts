/** Wave 11 后端定点修复红绿回归：Git 只读白名单、用户记忆去重、Zod 400、与非字符串类型混淆防护。 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadDepositPackage } from '../src/judgement/deposit.ts'
import { buildDepositExtension, isGitObservationBlindCommand } from '../src/modules/deposit-runtime.ts'
import type { ModuleInvocationMetric } from '../src/modules/types.ts'
import { createBackendApp } from '../src/server/app.ts'

const temps: string[] = []
function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

async function reqJson<T>(url: string, method: string, data?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method,
    ...(data !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) } : {}),
  })
  return { status: res.status, body: await res.json() as T }
}

describe('W11 backend surgical fixes', () => {
  it('1. treats read-only git branch/tag inspection as non-blind while catching mutating git ref and global-flagged commands', async () => {
    const readOnlyCmds = [
      'git branch',
      'git branch --show-current',
      'git status --short && git branch --show-current',
      'git branch -a',
      'git branch -vv --no-color',
      'git -C sub branch --list',
      'git --no-pager branch --show-current 2>/dev/null',
      'git tag',
      'git tag -l',
      "git tag -l 'v1.*'",
      'git tag --list --sort=-creatordate >/dev/null',
      'git -c color.ui=false tag --format=%(refname:short)',
    ]
    for (const cmd of readOnlyCmds) {
      expect(isGitObservationBlindCommand(cmd), `expected read-only: ${cmd}`).toBe(false)
    }

    const mutatingCmds = [
      'git branch foo',
      'git branch -D foo',
      'git branch -d foo',
      'git branch -m old new',
      'git branch -f main HEAD~1',
      'git branch -u origin/main',
      'git tag v1.0',
      'git tag -d v1.0',
      'git tag -a v1.0 -m release',
      'git tag -s v1.0 -m signed',
      'git tag -f v1.0',
      'git tag -l -d v1.0',
      'git branch --show-current && git branch -D old',
      'git --no-pager commit -m test',
      'git -C sub reset --hard',
      'git -c user.name=bot rebase main',
    ]
    for (const cmd of mutatingCmds) {
      expect(isGitObservationBlindCommand(cmd), `expected mutating: ${cmd}`).toBe(true)
    }

    const repo = mkTmp('w11-git-cp-')
    execFileSync('git', ['init', '-q'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo })
    writeFileSync(join(repo, 'a.ts'), 'export const a = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo })
    writeFileSync(join(repo, 'a.ts'), 'export const a = 2\n', 'utf8')

    const pkg = await loadDepositPackage(join(process.cwd(), 'deposits', 'verify-changed-paths'))
    const runCp = async (bashCmd: string) => {
      const metrics: ModuleInvocationMetric[] = []
      const handlers = new Map<string, (ev: unknown) => Promise<unknown> | unknown>()
      const ext = buildDepositExtension(
        { id: 'verify.changed-paths', name: 'verify.changed-paths', kind: 'deposit', stage: 'enforce', path: '', hooks: ['tool_call', 'agent_before_settle'], hasCases: true },
        pkg, m => metrics.push(m), { taskId: 'tk-w11', workDir: repo, declaredPaths: ['a.ts'] },
      )!
      ;(typeof ext === 'function' ? ext : ext.factory)({ on: (n: string, cb: (ev: unknown) => unknown) => { handlers.set(n, cb) } } as never)
      await handlers.get('tool_call')!({ toolName: 'edit', toolCallId: 'e1', input: { path: 'a.ts' } })
      await handlers.get('tool_call')!({ toolName: 'bash', toolCallId: 'b1', input: { command: bashCmd } })
      await handlers.get('agent_before_settle')!({})
      return metrics[0]?.outcome
    }

    expect(await runCp('git status --short && git branch --show-current')).toBe('allow')
    expect(await runCp('git tag -l')).toBe('allow')
    expect(await runCp('git branch rogue-branch')).toBe('unmeasured')
    expect(await runCp('git tag v9.9.9')).toBe('unmeasured')
  })

  it('2. rejects duplicate active user memory on create/edit while allowing self-edit and tombstone + undo re-add', async () => {
    const stateDir = mkTmp('w11-mem-dedup-')
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    await app.start(0)
    const base = app.server.baseUrl()
    try {
      const first = await reqJson<{ ok: true; entryId: string }>(`${base}/api/memory/entries`, 'POST', { statement: 'Always use Tabs' })
      expect(first.status).toBe(201)

      const dup = await reqJson<{ error: string; code?: string }>(`${base}/api/memory/entries`, 'POST', { statement: '  always   use tabs  ' })
      expect(dup.status).toBe(400)
      expect(dup.body.code).toBe('duplicate-active-statement')

      const m3A = await reqJson<{ ok: true; entryId: string }>(`${base}/api/memory/entries`, 'POST', { layer: 'm3', workspaceKey: 'ws-a', statement: 'Run pnpm check' })
      expect(m3A.status).toBe(201)
      const m3B = await reqJson<{ ok: true; entryId: string }>(`${base}/api/memory/entries`, 'POST', { layer: 'm3', workspaceKey: 'ws-b', statement: 'Run pnpm check' })
      expect(m3B.status).toBe(201)
      const m3Dup = await reqJson<{ code?: string }>(`${base}/api/memory/entries`, 'POST', { layer: 'm3', workspaceKey: 'ws-a', statement: 'run pnpm check' })
      expect(m3Dup.status).toBe(400)
      expect(m3Dup.body.code).toBe('duplicate-active-statement')

      const selfEdit = await reqJson<{ ok: true; entryId: string }>(`${base}/api/memory/entries/${first.body.entryId}`, 'PATCH', { statement: 'Always use Tabs', resident: false })
      expect(selfEdit.status).toBe(200)

      const second = await reqJson<{ ok: true; entryId: string }>(`${base}/api/memory/entries`, 'POST', { statement: 'Prefer short replies' })
      expect(second.status).toBe(201)
      const conflictEdit = await reqJson<{ code?: string }>(`${base}/api/memory/entries/${second.body.entryId}`, 'PATCH', { statement: 'always use tabs' })
      expect(conflictEdit.status).toBe(400)
      expect(conflictEdit.body.code).toBe('duplicate-active-statement')

      const tomb = await reqJson<{ ok: true }>(`${base}/api/memory/tombstone`, 'POST', { entryId: selfEdit.body.entryId })
      expect(tomb.status).toBe(200)
      const undo = await reqJson<{ ok: true; entryId: string }>(`${base}/api/memory/entries`, 'POST', { statement: 'Always use Tabs' })
      expect(undo.status).toBe(201)
    } finally {
      await app.close()
    }
  })

  it('3. returns HTTP 400 instead of 500 on Zod validation failures in /api/threads routes', async () => {
    const stateDir = mkTmp('w11-zod-state-')
    const repo = mkTmp('w11-zod-repo-')
    const app = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'demo', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place', cowPaths: [], verifyCommands: [] }],
      },
    })
    await app.start(0)
    const base = app.server.baseUrl()
    try {
      const badCreateHarness = await reqJson<{ error: string }>(`${base}/api/threads`, 'POST', { workspaceId: 'demo', harness: 'invalid-harness' })
      expect(badCreateHarness.status).toBe(400)

      const badCreateCap = await reqJson<{ error: string }>(`${base}/api/threads`, 'POST', { workspaceId: 'demo', harness: 'pi', capabilities: ['bad-cap'] })
      expect(badCreateCap.status).toBe(400)

      const created = await reqJson<{ thread: { id: string } }>(`${base}/api/threads`, 'POST', { workspaceId: 'demo', harness: 'pi', editMode: 'in-place' })
      expect(created.status).toBe(201)
      const tid = created.body.thread.id

      const badPatchHarness = await reqJson<{ error: string }>(`${base}/api/threads/${tid}`, 'PATCH', { harness: 'unknown' })
      expect(badPatchHarness.status).toBe(400)

      const badPatchCap = await reqJson<{ error: string }>(`${base}/api/threads/${tid}`, 'PATCH', { capabilities: ['invalid-cap'] })
      expect(badPatchCap.status).toBe(400)

      const badHandoff = await reqJson<{ error: string }>(`${base}/api/threads/${tid}/handoff`, 'POST', { harness: 'not-a-harness' })
      expect(badHandoff.status).toBe(400)
    } finally {
      await app.close()
    }
  })

  it('4 & 5. returns HTTP 400 instead of 500 on non-string JSON fields in /api/memory/* and POST /api/tasks', async () => {
    const stateDir = mkTmp('w11-types-state-')
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    await app.start(0)
    const base = app.server.baseUrl()
    try {
      const created = await reqJson<{ ok: true; entryId: string }>(`${base}/api/memory/entries`, 'POST', { statement: 'Valid baseline entry' })
      expect(created.status).toBe(201)
      const eid = created.body.entryId

      const ref1 = app.host.appender.append({ id: 'r1', stream: 'memory:m2', type: 'trigger.received', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {} })
      const att = await app.host.memory.upsertAttention({ kind: 'conflict', conflictingEntryIds: [eid], question: '主题 test 同级冲突：现行「a」vs 新提议「b」', sourceRefs: [ref1] })

      const checks: Array<[string, string, unknown]> = [
        [`${base}/api/memory/entries`, 'POST', { statement: 12345 }],
        [`${base}/api/memory/entries`, 'POST', { statement: 'ok', layer: 'm3', workspaceKey: 123 }],
        [`${base}/api/memory/entries/${eid}`, 'PATCH', { statement: { nested: true } }],
        [`${base}/api/memory/pin`, 'POST', { entryId: 123 }],
        [`${base}/api/memory/pin`, 'POST', { entryId: eid, reason: 999 }],
        [`${base}/api/memory/unpin`, 'POST', { id: ['bad'] }],
        [`${base}/api/memory/unpin`, 'POST', { id: eid, reason: false }],
        [`${base}/api/memory/tombstone`, 'POST', { entryId: { id: 1 } }],
        [`${base}/api/memory/tombstone`, 'POST', { entryId: eid, reason: 42 }],
        [`${base}/api/memory/dream`, 'POST', { sessionId: 12345 }],
        [`${base}/api/memory/attention/${att.item.id}`, 'POST', { action: 'approve', statement: 12345 }],
        [`${base}/api/tasks`, 'POST', { prompt: 123 }],
        [`${base}/api/tasks`, 'POST', { prompt: { text: 'hi' } }],
        [`${base}/api/tasks`, 'POST', { prompt: '   ' }],
        [`${base}/api/tasks`, 'POST', { prompt: '检查日志', title: 456 }],
        [`${base}/api/tasks`, 'POST', { prompt: '检查日志', title: { raw: 'x' } }],
      ]
      for (const [url, method, body] of checks) {
        const res = await reqJson<{ error: string }>(url, method, body)
        expect(res.status, `${method} ${url} with ${JSON.stringify(body)}`).toBe(400)
      }
    } finally {
      await app.close()
    }
  })
})
