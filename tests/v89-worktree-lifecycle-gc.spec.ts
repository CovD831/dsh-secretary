import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Settings } from '../src/policy.ts'
import { DirectThreadManager } from '../src/runtime/direct-threads/manager.ts'
import { cleanupDeletedThreadArtifacts } from '../src/runtime/direct-threads/thread-cleanup.ts'
import type { ThreadRecord } from '../src/runtime/direct-threads/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { runWorkspacesGc } from '../src/server/workspace-extras.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { inspectRepoWorktrees, pruneStaleWorktrees } from '../src/workspaces/gc.ts'
import { provisionWorktree } from '../src/workspaces/index.ts'

type SettingsWorkspace = Settings['workspaces'][number]

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function initRepo(prefix = 'v89-wt-repo-'): string {
  const repo = makeTempDir(prefix)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test User')
  git(repo, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(repo, 'README.md'), 'init\n')
  git(repo, 'add', 'README.md')
  git(repo, 'commit', '-m', 'init')
  return repo
}

async function createManagerFixture(opts: { stateDir: string; homeDir: string; workspaces: SettingsWorkspace[] }) {
  const store = new StateStore(join(opts.stateDir, 'state.sqlite'))
  ensureSpineSchema(store.db)
  const bus = new RuntimeEventBus()
  const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(opts.stateDir, 'mem'), lock: new GitRepoLock() }))
  const appender = createSpineAppender(store, flusher)
  const providers = await ProviderManager.create(opts.stateDir)
  const rulings = new RulingManager(store, appender, bus)
  const attachments = new AttachmentStore(opts.stateDir)
  const mgr = new DirectThreadManager({
    stateDir: opts.stateDir,
    sessionsDir: join(opts.stateDir, 'sessions'),
    store,
    appender,
    bus,
    providers,
    rulings,
    attachments,
    homeDir: opts.homeDir,
    getSettings: () => ({
      approvalMode: 'smart-auto',
      briefingMode: 'auto',
      paused: false,
      models: {},
      workspaces: opts.workspaces,
    }),
  })
  return { mgr, bus, store }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('v89 worktree lifecycle GC, audit, and thread delete cleanup', () => {
  it('runs worktree GC on in-place workspaces, prunes dead prunable worktrees, and leaves external trees untouched', async () => {
    const repo = initRepo()
    const stateDir = makeTempDir('v89-gc-state-')
    const extRoot = makeTempDir('v89-gc-ext-')
    const ws: SettingsWorkspace = {
      id: 'inplace-repo', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'in-place',
    }
    const host = await SecretaryHost.create({ stateDir, initialSettings: { workspaces: [ws] } })
    try {
      const managedMerged = join(stateDir, 'worktrees', 'th-merged')
      const managedDead = join(stateDir, 'worktrees', 'th-dead')
      const externalMerged = join(extRoot, 'ext-wt')

      const pMerged = await provisionWorktree({ ticketId: 'th-merged', workspace: ws, executionName: 'merged', targetDir: managedMerged })
      writeFileSync(join(managedMerged, 'm.txt'), 'ok\n')
      git(managedMerged, 'add', 'm.txt')
      git(managedMerged, 'commit', '-m', 'merged')
      git(repo, 'merge', '--no-ff', pMerged.branch, '-m', 'merge m')

      await provisionWorktree({ ticketId: 'th-dead', workspace: ws, executionName: 'dead', targetDir: managedDead })
      rmSync(managedDead, { recursive: true, force: true })

      const pExt = await provisionWorktree({ ticketId: 'ext-1', workspace: ws, executionName: 'ext', targetDir: externalMerged })
      writeFileSync(join(externalMerged, 'e.txt'), 'ext\n')
      git(externalMerged, 'add', 'e.txt')
      git(externalMerged, 'commit', '-m', 'ext')
      git(repo, 'merge', '--no-ff', pExt.branch, '-m', 'merge e')

      const gc = await runWorkspacesGc(host)
      expect(gc.pruned).toBe(1)
      expect(gc.checked).toBe(1)
      expect(gc.removed).toBe(1)
      expect(existsSync(managedMerged)).toBe(false)
      expect(existsSync(externalMerged)).toBe(true)

      const remaining = git(repo, 'worktree', 'list', '--porcelain')
      expect(remaining).not.toContain('th-dead')
      expect(remaining).not.toContain('th-merged')
      expect(remaining).toContain(externalMerged)
    } finally {
      await host.close()
    }
  })

  it('pruneStaleWorktrees counts and removes dead prunable metadata', async () => {
    const repo = initRepo()
    const wtRoot = makeTempDir('v89-prune-wt-')
    const ws: SettingsWorkspace = {
      id: 'repo', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree',
    }
    const deadDir = join(wtRoot, 'dead-one')
    await provisionWorktree({ ticketId: 'dead-1', workspace: ws, executionName: 'dead-1', targetDir: deadDir })
    rmSync(deadDir, { recursive: true, force: true })

    expect(await pruneStaleWorktrees(repo)).toEqual({ pruned: 1 })
    expect(await pruneStaleWorktrees(repo)).toEqual({ pruned: 0 })
  })

  it('inspectRepoWorktrees separates managed vs external, skips main repo/symlinks/.git, and classifies reclaimability', async () => {
    const repo = initRepo()
    const managedRoot = makeTempDir('v89-audit-managed-')
    const extRoot = makeTempDir('v89-audit-ext-')
    const outsideFile = join(extRoot, 'outside-big.bin')
    writeFileSync(outsideFile, 'x'.repeat(2048))

    const ws: SettingsWorkspace = {
      id: 'audit-repo', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree',
    }

    const mergedDir = join(managedRoot, 'wt-merged')
    const pMerged = await provisionWorktree({ ticketId: 'm1', workspace: ws, executionName: 'm1', targetDir: mergedDir })
    writeFileSync(join(mergedDir, 'hello.txt'), '12345')
    symlinkSync(outsideFile, join(mergedDir, 'link.bin'))
    git(mergedDir, 'add', 'hello.txt', 'link.bin')
    git(mergedDir, 'commit', '-m', 'm1')
    git(repo, 'merge', '--no-ff', pMerged.branch, '-m', 'merge m1')

    const dirtyDir = join(managedRoot, 'wt-dirty')
    await provisionWorktree({ ticketId: 'd1', workspace: ws, executionName: 'd1', targetDir: dirtyDir })
    writeFileSync(join(dirtyDir, 'wip.txt'), 'wip')

    const activeDir = join(managedRoot, 'wt-active')
    await provisionWorktree({ ticketId: 'a1', workspace: ws, executionName: 'a1', targetDir: activeDir })

    const lockedDir = join(managedRoot, 'wt-locked')
    await provisionWorktree({ ticketId: 'l1', workspace: ws, executionName: 'l1', targetDir: lockedDir })
    git(repo, 'worktree', 'lock', lockedDir)

    const extDir = join(extRoot, 'wt-external')
    const pExt = await provisionWorktree({ ticketId: 'e1', workspace: ws, executionName: 'e1', targetDir: extDir })
    writeFileSync(join(extDir, 'ext.txt'), 'abc')
    git(extDir, 'add', 'ext.txt')
    git(extDir, 'commit', '-m', 'e1')
    git(repo, 'merge', '--no-ff', pExt.branch, '-m', 'merge e1')

    const deadDir = join(managedRoot, 'wt-dead')
    await provisionWorktree({ ticketId: 'x1', workspace: ws, executionName: 'x1', targetDir: deadDir })
    rmSync(deadDir, { recursive: true, force: true })

    const items = await inspectRepoWorktrees({
      repoDir: repo,
      workspaceId: ws.id,
      baseBranch: 'main',
      managedRootDir: managedRoot,
      activeDirs: new Set([activeDir]),
    })

    const findBySuffix = (name: string) => items.find(it => it.path.endsWith(`/${name}`))!
    expect(items.some(it => it.path === repo)).toBe(false)
    expect(items).toHaveLength(6)

    const mergedItem = findBySuffix('wt-merged')
    expect(mergedItem).toMatchObject({ workspaceId: 'audit-repo', provenance: 'managed', dirty: false, mergedIntoBase: true, active: false, reclaimability: 'safe_auto' })
    expect(mergedItem.sizeBytes).toBeGreaterThan(0)
    expect(mergedItem.sizeBytes).toBeLessThan(1000)

    expect(findBySuffix('wt-dirty')).toMatchObject({ provenance: 'managed', dirty: true, reclaimability: 'needs_confirm' })
    expect(findBySuffix('wt-active')).toMatchObject({ provenance: 'managed', active: true, reclaimability: 'active_protected' })
    expect(findBySuffix('wt-locked')).toMatchObject({ provenance: 'managed', locked: true, reclaimability: 'active_protected' })
    expect(findBySuffix('wt-external')).toMatchObject({ provenance: 'external', dirty: false, mergedIntoBase: true, reclaimability: 'needs_confirm' })
    expect(findBySuffix('wt-dead')).toMatchObject({ provenance: 'managed', prunable: true, sizeBytes: 0, reclaimability: 'safe_auto' })
  })

  it('DirectThreadManager.delete cleans owned artifacts, merged worktrees, and owned sessions while protecting imported/dirty/unmerged', async () => {
    const repo = initRepo()
    const stateDir = makeTempDir('v89-del-state-')
    const homeDir = makeTempDir('v89-del-home-')
    const ws: SettingsWorkspace = {
      id: 'proj', repository: repo, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree',
    }
    const { mgr, bus, store } = await createManagerFixture({ stateDir, homeDir, workspaces: [ws] })
    const deletedEvents: unknown[] = []
    bus.subscribe(ev => { if (ev.type === 'thread.deleted') deletedEvents.push(ev.data) })

    const claudeProjDir = join(homeDir, '.claude', 'projects', 'demo')
    const codexSessDir = join(homeDir, '.codex', 'sessions', '2026', '12')
    const dshDir = join(homeDir, '.dsh')
    mkdirSync(claudeProjDir, { recursive: true })
    mkdirSync(codexSessDir, { recursive: true })
    mkdirSync(dshDir, { recursive: true })
    const authFile = join(homeDir, '.claude', 'config.json')
    writeFileSync(authFile, '{"ok":true}')
    const dshFile = join(dshDir, 'owned-sess-123.jsonl')
    writeFileSync(dshFile, '{"keep":true}\n')

    const ownedClaude = join(claudeProjDir, 'owned-sess-123.jsonl')
    const importedClaude = join(claudeProjDir, 'imported-sess-456.jsonl')
    const ownedCodex = join(codexSessDir, 'rollout-2026-12-25.jsonl')
    writeFileSync(ownedClaude, '{"type":"user"}\n')
    writeFileSync(importedClaude, '{"type":"user"}\n')
    writeFileSync(ownedCodex, JSON.stringify({ type: 'session_meta', payload: { id: 'codex-owned-789' } }) + '\n')

    try {
      const now = '2026-12-25T10:00:00.000Z'
      const mergedWt = join(stateDir, 'worktrees', 'th-wt-merged')
      const pMerged = await provisionWorktree({ ticketId: 'th-wt-merged', workspace: ws, executionName: 'wt-merged', targetDir: mergedWt })
      writeFileSync(join(mergedWt, 'done.txt'), 'ok\n')
      git(mergedWt, 'add', 'done.txt')
      git(mergedWt, 'commit', '-m', 'done')
      git(repo, 'merge', '--no-ff', pMerged.branch, '-m', 'merge done')

      const anonSpace = join(stateDir, 'spaces', 'th-wt-merged')
      const tmpDir = join(stateDir, 'task-tmp', 'th-wt-merged')
      const claudeDir = join(stateDir, 'claude-direct', 'th-wt-merged')
      mkdirSync(anonSpace, { recursive: true })
      mkdirSync(tmpDir, { recursive: true })
      mkdirSync(claudeDir, { recursive: true })

      mgr.threadStore.upsertThread({
        id: 'th-wt-merged', title: 'merged', workspaceId: 'proj', harness: 'claude', editMode: 'worktree',
        workDir: mergedWt, branch: pMerged.branch, baseBranch: 'main', status: 'idle', canSteer: false,
        externalSessionId: 'owned-sess-123', capabilities: ['ego'], createdAt: now, updatedAt: now,
      })
      expect(await mgr.delete('th-wt-merged')).toBe(true)
      expect(existsSync(tmpDir)).toBe(false)
      expect(existsSync(claudeDir)).toBe(false)
      expect(existsSync(mergedWt)).toBe(false)
      expect(existsSync(ownedClaude)).toBe(false)
      expect(existsSync(authFile)).toBe(true)
      expect(existsSync(dshFile)).toBe(true)
      expect(deletedEvents).toContainEqual({ id: 'th-wt-merged', workDir: mergedWt, capabilities: ['ego'] })

      const anonDir = join(stateDir, 'spaces', 'th-anon')
      mkdirSync(anonDir, { recursive: true })
      mgr.threadStore.upsertThread({
        id: 'th-anon', title: 'anon', spaceKind: 'general', harness: 'codex', editMode: 'in-place',
        workDir: anonDir, status: 'idle', canSteer: false, externalSessionId: 'codex-owned-789', createdAt: now, updatedAt: now,
      })
      expect(await mgr.delete('th-anon')).toBe(true)
      expect(existsSync(anonDir)).toBe(false)
      expect(existsSync(ownedCodex)).toBe(false)

      const unmergedWt = join(stateDir, 'worktrees', 'th-wt-unmerged')
      const pUnmerged = await provisionWorktree({ ticketId: 'th-wt-unmerged', workspace: ws, executionName: 'wt-unmerged', targetDir: unmergedWt })
      writeFileSync(join(unmergedWt, 'wip.txt'), 'unmerged')
      mgr.threadStore.upsertThread({
        id: 'th-wt-unmerged', title: 'unmerged', workspaceId: 'proj', harness: 'claude', editMode: 'worktree',
        workDir: unmergedWt, branch: pUnmerged.branch, baseBranch: 'main', status: 'idle', canSteer: false,
        externalSessionId: 'imported-sess-456',
        importedFrom: { provider: 'claude', sessionId: 'imported-sess-456', importedAt: now },
        createdAt: now, updatedAt: now,
      })
      expect(await mgr.delete('th-wt-unmerged')).toBe(true)
      expect(existsSync(unmergedWt)).toBe(true)
      expect(existsSync(importedClaude)).toBe(true)

      const forceWt = join(stateDir, 'worktrees', 'th-wt-force')
      const pForce = await provisionWorktree({ ticketId: 'th-wt-force', workspace: ws, executionName: 'wt-force', targetDir: forceWt })
      writeFileSync(join(forceWt, 'drop.txt'), 'drop')
      mgr.threadStore.upsertThread({
        id: 'th-wt-force', title: 'force', workspaceId: 'proj', harness: 'pi', editMode: 'worktree',
        workDir: forceWt, branch: pForce.branch, baseBranch: 'main', status: 'idle', canSteer: false,
        createdAt: now, updatedAt: now,
      })
      expect(await mgr.delete('th-wt-force', { discardUnmerged: true })).toBe(true)
      expect(existsSync(forceWt)).toBe(false)

      const badRec: ThreadRecord = {
        id: '../escape', title: 'bad', harness: 'pi', editMode: 'in-place',
        workDir: stateDir, status: 'idle', canSteer: false, createdAt: now, updatedAt: now,
      }
      const canary = join(stateDir, 'canary.txt')
      writeFileSync(canary, 'safe')
      await cleanupDeletedThreadArtifacts({ rec: badRec, stateDir, workspaces: [ws], homeDir })
      expect(existsSync(canary)).toBe(true)
    } finally {
      await mgr.close()
      store.close()
    }
  })
})
