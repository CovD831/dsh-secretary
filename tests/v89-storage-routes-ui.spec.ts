import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCleanCli } from '../src/cli-clean.ts'
import type { StorageCleanResult, StorageScanReport } from '../src/runtime/storage-hygiene-types.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'
import { runSafePatrolStorageHygiene } from '../src/server/storage-routes.ts'

const cleanupFns: Array<() => Promise<void> | void> = []
const oldTime = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000)
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })

function initRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(join(dir, 'README.md'), 'init\n')
  git(dir, 'add', 'README.md')
  git(dir, 'commit', '-m', 'init')
  return dir
}

function addManagedWt(repoDir: string, wtPath: string, branch: string, unmerged = false): void {
  mkdirSync(join(wtPath, '..'), { recursive: true })
  git(repoDir, 'worktree', 'add', '-b', branch, wtPath, 'main')
  if (unmerged) {
    writeFileSync(join(wtPath, 'unmerged.txt'), 'wip\n')
    git(wtPath, 'add', 'unmerged.txt')
    git(wtPath, 'commit', '-m', 'unmerged commit')
  }
}

async function setupIsolatedApp() {
  const root = mkdtempSync(join(tmpdir(), 'v89-storage-routes-'))
  const stateDir = join(root, 'state'), fakeHome = join(root, 'home'), dshHome = join(root, 'dsh')
  const repoDir = initRepo(join(root, 'repo'))
  const namedSpaceDir = join(stateDir, 'spaces', 'my-space')
  mkdirSync(join(namedSpaceDir, 'artifacts'), { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const prevHome = process.env['HOME'], prevDsh = process.env['DSH_HOME']
  process.env['HOME'] = fakeHome
  process.env['DSH_HOME'] = dshHome
  const app: BackendApp = await createBackendApp({
    stateDir, includeBuiltinDeposits: false,
    initialSettings: {
      workspaces: [
        { id: 'repo', repository: repoDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I1', editMode: 'worktree' },
        { id: 'my-space', kind: 'space', repository: namedSpaceDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place' },
      ],
    },
  })
  const port = await app.start(0)
  const baseUrl = `http://127.0.0.1:${port}`
  cleanupFns.push(async () => {
    await app.close()
    if (prevHome === undefined) delete process.env['HOME']; else process.env['HOME'] = prevHome
    if (prevDsh === undefined) delete process.env['DSH_HOME']; else process.env['DSH_HOME'] = prevDsh
    rmSync(root, { recursive: true, force: true })
  })
  return { root, stateDir, fakeHome, repoDir, namedSpaceDir, app, baseUrl }
}

afterEach(async () => {
  while (cleanupFns.length) await cleanupFns.pop()!()
})

describe('v89 storage routes, patrol, thread DELETE, and CLI clean', () => {
  it('scans categories/WAL/worktrees, enforces 400 on unconfirmed external clean, and protects active/named items', async () => {
    const { stateDir, fakeHome, repoDir, namedSpaceDir, app, baseUrl } = await setupIsolatedApp()

    const orphanSpace = join(stateDir, 'spaces', 'th-orphan-old')
    mkdirSync(orphanSpace, { recursive: true })
    writeFileSync(join(orphanSpace, 'a.txt'), 'orphan-bytes')
    utimesSync(join(orphanSpace, 'a.txt'), oldTime, oldTime)
    utimesSync(orphanSpace, oldTime, oldTime)

    const extFile = join(fakeHome, '.claude', 'projects', 'demo', 'ext-old.jsonl')
    mkdirSync(join(extFile, '..'), { recursive: true })
    writeFileSync(extFile, '{"type":"msg","text":"external"}\n')
    utimesSync(extFile, oldTime, oldTime)

    const wtArchived = join(stateDir, 'worktrees', 'repo', 'wt-archived')
    const wtActive = join(stateDir, 'worktrees', 'repo', 'wt-active')
    addManagedWt(repoDir, wtArchived, 'sec/archived-merged')
    addManagedWt(repoDir, wtActive, 'sec/active-merged')
    const now = new Date().toISOString()
    app.threads.threadStore.upsertThread({
      id: 'th-arch-1', title: 'arch', workspaceId: 'repo', harness: 'pi', editMode: 'worktree',
      workDir: wtArchived, branch: 'sec/archived-merged', baseBranch: 'main', status: 'idle', canSteer: true,
      createdAt: now, updatedAt: now, archivedAt: now,
    })
    app.threads.threadStore.upsertThread({
      id: 'th-act-1', title: 'active', workspaceId: 'repo', harness: 'pi', editMode: 'worktree',
      workDir: wtActive, branch: 'sec/active-merged', baseBranch: 'main', status: 'idle', canSteer: true,
      createdAt: now, updatedAt: now,
    })

    const scanRes = await fetch(`${baseUrl}/api/storage/scan`)
    expect(scanRes.status).toBe(200)
    const report = await scanRes.json() as StorageScanReport
    expect(report.categories.map(c => c.category)).toEqual(
      expect.arrayContaining(['memory-git', 'sqlite', 'sessions', 'orphan-state', 'worktrees', 'external-harness']),
    )
    expect(report.sqliteBytes).toBeGreaterThan(0)
    expect(report.items.some(i => i.id === 'orphan:spaces:th-orphan-old')).toBe(true)
    expect(report.items.some(i => i.id.includes('my-space'))).toBe(false)
    expect(report.items.find(i => i.branch === 'sec/archived-merged' && realpathSync(i.path) === realpathSync(wtArchived))?.reclaimability).toBe('safe')
    expect(report.items.find(i => i.branch === 'sec/active-merged' && realpathSync(i.path) === realpathSync(wtActive))?.reclaimability).toBe('blocked')
    expect(report.items.some(i => i.category === 'external-harness' && i.provenance === 'external')).toBe(true)

    const badRes = await fetch(`${baseUrl}/api/storage/clean`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: false, includeExternal: true }),
    })
    expect(badRes.status).toBe(400)
    expect(existsSync(extFile)).toBe(true)

    const safeRes = await fetch(`${baseUrl}/api/storage/clean`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: false, includeExternal: false }),
    })
    expect(safeRes.status).toBe(200)
    const safeBody = await safeRes.json() as StorageCleanResult
    expect(safeBody.removedIds).toContain('orphan:spaces:th-orphan-old')
    expect(existsSync(orphanSpace)).toBe(false)
    expect(existsSync(wtArchived)).toBe(false)
    expect(existsSync(wtActive)).toBe(true)
    expect(existsSync(namedSpaceDir)).toBe(true)
    expect(existsSync(extFile)).toBe(true)

    const patrolRes = await runSafePatrolStorageHygiene(app.host, app.threads)
    expect(patrolRes.dryRun).toBe(false)
    expect(existsSync(extFile)).toBe(true)

    const extCleanRes = await fetch(`${baseUrl}/api/storage/clean`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: false, includeExternal: true, confirmExternal: true, categories: ['external-harness'] }),
    })
    expect(extCleanRes.status).toBe(200)
    expect(existsSync(extFile)).toBe(false)
  })

  it('DELETE /api/threads/:id cleans merged worktree/tmp and supports ?discardUnmerged=1', async () => {
    const { stateDir, repoDir, app, baseUrl } = await setupIsolatedApp()
    const wtMerged = join(stateDir, 'worktrees', 'repo', 'wt-del-merged')
    const wtUnmerged = join(stateDir, 'worktrees', 'repo', 'wt-del-unmerged')
    const tmpMerged = join(stateDir, 'task-tmp', 'th-del-merged')
    addManagedWt(repoDir, wtMerged, 'sec/del-merged', false)
    addManagedWt(repoDir, wtUnmerged, 'sec/del-unmerged', true)
    mkdirSync(tmpMerged, { recursive: true })
    writeFileSync(join(tmpMerged, 'scratch.txt'), 'tmp')
    const now = new Date().toISOString()
    app.threads.threadStore.upsertThread({
      id: 'th-del-merged', title: 'del-m', workspaceId: 'repo', harness: 'pi', editMode: 'worktree',
      workDir: wtMerged, branch: 'sec/del-merged', baseBranch: 'main', status: 'idle', canSteer: true, createdAt: now, updatedAt: now,
    })
    app.threads.threadStore.upsertThread({
      id: 'th-del-unmerged', title: 'del-u', workspaceId: 'repo', harness: 'pi', editMode: 'worktree',
      workDir: wtUnmerged, branch: 'sec/del-unmerged', baseBranch: 'main', status: 'idle', canSteer: true, createdAt: now, updatedAt: now,
    })

    const r1 = await fetch(`${baseUrl}/api/threads/th-del-merged`, { method: 'DELETE' })
    expect(r1.status).toBe(200)
    expect(existsSync(wtMerged)).toBe(false)
    expect(existsSync(tmpMerged)).toBe(false)

    const r2 = await fetch(`${baseUrl}/api/threads/th-del-unmerged?discardUnmerged=1`, { method: 'DELETE' })
    expect(r2.status).toBe(200)
    expect(existsSync(wtUnmerged)).toBe(false)
  })

  it('runCleanCli validates confirmation gate and distinguishes dry-run vs apply', async () => {
    const root = mkdtempSync(join(tmpdir(), 'v89-cli-clean-'))
    const stateDir = join(root, 'state'), homeDir = join(root, 'home')
    const orphanDir = join(stateDir, 'task-tmp', 'tk-old')
    const extFile = join(homeDir, '.codex', 'sessions', 'old-session.jsonl')
    mkdirSync(orphanDir, { recursive: true })
    mkdirSync(join(extFile, '..'), { recursive: true })
    writeFileSync(join(orphanDir, 'x.log'), '12345')
    writeFileSync(extFile, '{"type":"session_meta","payload":{"id":"old-sid"}}\n')
    utimesSync(join(orphanDir, 'x.log'), oldTime, oldTime)
    utimesSync(orphanDir, oldTime, oldTime)
    utimesSync(extFile, oldTime, oldTime)
    cleanupFns.push(() => rmSync(root, { recursive: true, force: true }))

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await runCleanCli({ stateDir, homeDir, apply: true, includeExternal: true })).exitCode).toBe(1)
      const dry = await runCleanCli({ stateDir, homeDir, apply: false })
      expect(dry.exitCode).toBe(0)
      expect(dry.report?.items.some(i => i.id === 'orphan:task-tmp:tk-old')).toBe(true)
      expect(existsSync(orphanDir)).toBe(true)
      expect(existsSync(extFile)).toBe(true)

      const applied = await runCleanCli({ stateDir, homeDir, apply: true, includeExternal: false })
      expect(applied.exitCode).toBe(0)
      expect(existsSync(orphanDir)).toBe(false)
      expect(existsSync(extFile)).toBe(true)
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
