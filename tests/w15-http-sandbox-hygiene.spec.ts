/** Wave 15 HTTP/沙箱/脚本卫生红绿回归测试（B1, F1, F2, F4, C1, audit-prefix-cache CLI）。 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSandboxChildEnv } from '../src/runtime/process-control.ts'
import { createBackendApp } from '../src/server/app.ts'
import { createMemoryRoutes } from '../src/server/memory-routes.ts'
import { createStage4Routes } from '../src/server/stage4-routes.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { ThreadStore } from '../src/storage/thread-store.ts'

const temps: string[] = []
function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('w15 HTTP, sandbox & CLI hygiene', () => {
  it('B1: buildSandboxChildEnv strips DSH_PNPM_SHIM_GUARD alongside SECRETARY_VAULT_KEY', () => {
    const env = buildSandboxChildEnv({
      PATH: '/usr/bin',
      DSH_PNPM_SHIM_GUARD: '1',
      SECRETARY_VAULT_KEY: 'secret',
    }, '/tmp/sb-w15')
    expect(env['DSH_PNPM_SHIM_GUARD']).toBeUndefined()
    expect(env['SECRETARY_VAULT_KEY']).toBeUndefined()
  })

  it('F2 (store): ThreadStore sanitizes NaN/Infinity/negative/zero/float limits', () => {
    const dir = mkTmp('w15-ts-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      const threads = new ThreadStore(store)
      const now = new Date().toISOString()
      threads.upsertThread({
        id: 't1', title: 't', harness: 'pi', status: 'idle', canSteer: true,
        workDir: dir, editMode: 'in-place', createdAt: now, updatedAt: now,
      })
      threads.appendItem('t1', { id: 'i1', kind: 'user_message', text: 'hi', createdAt: now })
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -5, 0, 1.9]) {
        expect(threads.listThreads({ limit: bad }).length).toBe(1)
        expect(threads.listItems('t1', { limit: bad }).rows.length).toBe(1)
      }
    } finally {
      store.close()
    }
  })

  it('F1/F2/F4 (HTTP): malformed URI -> 400, NaN limits -> 200, bad JSON & array/null bodies -> 400, unpin accepts entryId', async () => {
    const stateDir = mkTmp('w15-http-')
    const wsDir = mkTmp('w15-ws-')
    const app = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: {
        workspaces: [{ id: 'ws1', repository: wsDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place' }],
      },
    })
    await app.start(0)
    const base = app.server.baseUrl()
    try {
      const badUriPaths: Array<[string, string]> = [
        ['GET', '/api/tasks/%E0%A4%A/trace'],
        ['POST', '/api/tasks/%E0%A4%A/cancel'],
        ['POST', '/api/tasks/%E0%A4%A/merge'],
        ['POST', '/api/tasks/%E0%A4%A/cleanup'],
        ['GET', '/api/tasks/%E0%A4%A'],
        ['POST', '/api/rulings/%E0%A4%A'],
        ['PATCH', '/api/memory/entries/%E0%A4%A'],
        ['POST', '/api/memory/attention/%E0%A4%A'],
      ]
      for (const [method, path] of badUriPaths) {
        const res = await fetch(`${base}${path}`, {
          method,
          ...(method === 'POST' || method === 'PATCH'
            ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'approve', action: 'dismiss' }) }
            : {}),
        })
        expect(res.status, `${method} ${path}`).toBe(400)
      }

      const memRoute = createMemoryRoutes(app.host)
      const directCalls: Array<{ status: number; body: unknown }> = []
      const handled = await memRoute(
        { method: 'PATCH' } as never,
        {} as never,
        new URL('http://127.0.0.1/api/memory/entries/%E0%A4%A'),
        async <T,>() => ({} as T),
        (status, body) => { directCalls.push({ status, body }) },
      )
      expect(handled).toBe(true)
      expect(directCalls[0]?.status).toBe(400)

      const created = await fetch(`${base}/api/memory/entries`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ statement: 'w15 unpin entryId test', layer: 'm2', resident: true }),
      })
      expect(created.status).toBe(201)
      const { entryId } = await created.json() as { entryId: string }
      const conflictRes = await fetch(`${base}/api/memory/unpin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entryId, id: 'different-id' }),
      })
      expect(conflictRes.status).toBe(400)
      const unpinFallbackRes = await fetch(`${base}/api/memory/unpin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entryId: '  ', id: entryId }),
      })
      expect(unpinFallbackRes.status).toBe(200)
      const unpinRes = await fetch(`${base}/api/memory/unpin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entryId }),
      })
      expect(unpinRes.status).toBe(200)

      const thRes = await fetch(`${base}/api/threads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'w15-nan', workspaceId: 'ws1', harness: 'pi' }),
      })
      expect(thRes.status).toBe(201)
      const { thread } = await thRes.json() as { thread: { id: string } }
      for (const p of [
        '/api/threads?limit=NaN',
        `/api/threads/${thread.id}?limit=NaN`,
        `/api/threads/${thread.id}/timeline?limit=NaN`,
      ]) {
        const res = await fetch(`${base}${p}`)
        expect(res.status, p).toBe(200)
      }

      for (const badBody of ['[]', 'null', '"str"']) {
        const sRes = await fetch(`${base}/api/settings`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: badBody })
        expect(sRes.status, `PATCH /api/settings ${badBody}`).toBe(400)
        const wRes = await fetch(`${base}/api/workspaces`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: badBody })
        expect(wRes.status, `PUT /api/workspaces ${badBody}`).toBe(400)
      }
      const wMissing = await fetch(`${base}/api/workspaces`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(wMissing.status).toBe(400)
      const wsAfter = await fetch(`${base}/api/workspaces`).then(r => r.json() as Promise<{ items: unknown[] }>)
      expect(wsAfter.items.length).toBe(1)

      const wiRes = await fetch(`${base}/api/work-items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'w15-wi', workspaceId: 'ws1' }),
      })
      expect(wiRes.status).toBe(201)
      const wi = await wiRes.json() as { id: string }
      for (const [method, path] of [
        ['POST', `/api/work-items/${wi.id}/notes`],
        ['POST', `/api/work-items/${wi.id}/close`],
        ['PATCH', `/api/work-items/${wi.id}/acceptance`],
      ] as const) {
        const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: '{bad' })
        expect(res.status, `${method} ${path} bad json`).toBe(400)
      }
      const emptyNote = await fetch(`${base}/api/work-items/${wi.id}/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '0' },
      })
      expect(emptyNote.status).toBe(400)
      const stage4 = createStage4Routes({
        ...app.host,
        tasks: { get: (id: string) => (id === 'done-1' ? { id, status: 'completed', delivery: {} } : undefined) },
      } as never)
      const distillCalls: Array<{ status: number; body: unknown }> = []
      const distillHandled = await stage4(
        { method: 'POST', headers: {} } as never,
        {} as never,
        new URL('http://127.0.0.1/api/tasks/done-1/distill'),
        async () => { throw new SyntaxError('Unexpected token b in JSON') },
        (status, body) => { distillCalls.push({ status, body }) },
      )
      expect(distillHandled).toBe(true)
      expect(distillCalls[0]?.status, 'POST /api/tasks/:id/distill bad json').toBe(400)

      // Also verify v4 thread merge persists worktreeCleanedAt when worktreeRemoved is true
      const repoDir = mkTmp('w15-merge-repo-')
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' })
      writeFileSync(join(repoDir, 'a.txt'), 'base\n', 'utf8')
      execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
      const wtDir = join(mkTmp('w15-merge-wt-'), 'wt')
      execFileSync('git', ['worktree', 'add', '-b', 'sec/w15-merge', wtDir, 'main'], { cwd: repoDir, stdio: 'ignore' })
      writeFileSync(join(wtDir, 'b.txt'), 'feat\n', 'utf8')
      execFileSync('git', ['add', '-A'], { cwd: wtDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'feat'], { cwd: wtDir, stdio: 'ignore' })
      await fetch(`${base}/api/workspaces`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaces: [{ id: 'ws-git', repository: repoDir, baseBranch: 'main', editMode: 'worktree' }] }),
      })
      const nowIso = new Date().toISOString()
      app.threads.threadStore.upsertThread({
        id: 'th-merge-1', title: 'merge-test', harness: 'pi', status: 'idle', canSteer: true,
        workspaceId: 'ws-git', workDir: wtDir, editMode: 'worktree', branch: 'sec/w15-merge', baseBranch: 'main',
        createdAt: nowIso, updatedAt: nowIso,
      })
      const mergeRes = await fetch(`${base}/api/threads/th-merge-1/merge`, { method: 'POST' })
      expect(mergeRes.status).toBe(200)
      const mergeBody = await mergeRes.json() as { worktreeRemoved?: boolean }
      if (mergeBody.worktreeRemoved) {
        const saved = app.threads.get('th-merge-1')
        expect(saved?.worktreeMergedAt).toBeTruthy()
        expect(saved?.worktreeCleanedAt).toBeTruthy()
      }
    } finally {
      await app.close()
    }
  })

  it('C1 & CLI & line-cap: eval-live-heterogeneous uses plain object, audit-prefix-cache runs via run-ts.mjs, secretary-host <= 294 non-empty lines', () => {
    const evalSrc = readFileSync(resolve('scripts/eval-live-heterogeneous.ts'), 'utf8')
    expect(evalSrc).not.toMatch(/updateSettings\s*\(\s*\w+\s*=>/)

    const secHost = readFileSync(resolve('src/runtime/secretary-host.ts'), 'utf8')
    const secNonEmpty = secHost.split(/\r?\n/).filter(l => l.trim().length > 0).length
    expect(secNonEmpty).toBeLessThanOrEqual(294)

    const dir = mkTmp('w15-cache-')
    const jsonl = join(dir, 'sample.jsonl')
    writeFileSync(jsonl, [
      JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 100, cacheRead: 80, output: 10 }, content: [{ type: 'text', text: 'hi' }] } }),
    ].join('\n') + '\n', 'utf8')
    const out = execFileSync(process.execPath, ['scripts/run-ts.mjs', 'scripts/audit-prefix-cache.ts', jsonl, '--json'], { encoding: 'utf8' })
    expect(out.trim().length).toBeGreaterThan(0)
    const parsed = JSON.parse(out) as { calls: number }
    expect(typeof parsed.calls).toBe('number')
  })
})
