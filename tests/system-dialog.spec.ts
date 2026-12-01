import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initLocalGitRepo, isSafeGitInitTarget, probeWorkspaceDirectory, slugifyWorkspaceId } from '../src/app/system-dialog.ts'

const temps: string[] = []
const makeTemp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'sysdlg-test-')))
  temps.push(d)
  return d
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('system-dialog directory probing & safe git initialization', () => {
  it('slugifies folder names into valid unique workspace ids', () => {
    expect(slugifyWorkspaceId('/Users/demo/My Cool_App!')).toBe('my-cool-app')
    expect(slugifyWorkspaceId('/Users/demo/123app')).toBe('ws-123app')
    expect(slugifyWorkspaceId('/Users/demo/app', ['app', 'app-2'])).toBe('app-3')
  })

  it('probes git repositories, subdirectories, package hints, and initializes blank directories safely with --allow-empty', async () => {
    const root = makeTemp()
    writeFileSync(join(root, '.env'), 'SECRET_TOKEN=must-not-commit\n')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }))
    mkdirSync(join(root, 'node_modules'))

    const before = await probeWorkspaceDirectory(root)
    expect(before.exists).toBe(true)
    expect(before.isDirectory).toBe(true)
    expect(before.isGitRepo).toBe(false)
    expect(before.canInitGit).toBe(true)
    expect(before.suggestedVerifyCommands).toEqual(['npm test'])
    expect(before.suggestedCowPaths).toEqual(['node_modules'])

    const after = await initLocalGitRepo(root)
    expect(after.isGitRepo).toBe(true)
    expect(after.hasCommits).toBe(true)
    expect(after.baseBranch).toBe('main')
    expect(after.gitRoot).toBe(root)

    // Verify commit was --allow-empty and did NOT stage/commit .env!
    const committedFiles = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    expect(committedFiles).toBe('')
    expect(existsSync(join(root, '.env'))).toBe(true)

    const nested = join(root, 'packages', 'web')
    mkdirSync(nested, { recursive: true })
    const subProbe = await probeWorkspaceDirectory(nested)
    expect(subProbe.isGitRepo).toBe(true)
    expect(subProbe.gitRoot).toBe(root)
  })

  it('blocks dangerous git init targets including /, homedir(), Desktop/Downloads/Documents, Library/cloud sync, parent dirs with nested repos, and DSH_HOME while allowing project subfolders', async () => {
    const home = realpathSync(homedir())
    expect(isSafeGitInitTarget('/').ok).toBe(false)
    expect(isSafeGitInitTarget(home).ok).toBe(false)
    expect(isSafeGitInitTarget(join(home, 'Desktop')).ok).toBe(false)
    expect(isSafeGitInitTarget(join(home, 'Documents')).ok).toBe(false)
    expect(isSafeGitInitTarget(join(home, 'Downloads')).ok).toBe(false)
    expect(isSafeGitInitTarget(join(home, 'Library', 'Mobile Documents', 'demo')).ok).toBe(false)
    expect(isSafeGitInitTarget(join(home, 'Desktop', 'my-new-project')).ok).toBe(true)

    const dshHome = process.env.DSH_HOME?.trim() || join(home, '.dsh')
    expect(isSafeGitInitTarget(join(dshHome, 'work', 'demo')).ok).toBe(false)
    await expect(initLocalGitRepo(home)).rejects.toThrow()

    const emptyDir = makeTemp()
    writeFileSync(join(emptyDir, '.DS_Store'), '')
    const emptyProbe = await probeWorkspaceDirectory(emptyDir)
    expect(emptyProbe.isEmpty).toBe(true)
    expect(emptyProbe.hasNestedGitRepos).toBe(false)
    expect(emptyProbe.canInitGit).toBe(true)

    const parentDir = makeTemp()
    const childRepo = join(parentDir, 'existing-app')
    mkdirSync(join(childRepo, '.git'), { recursive: true })
    const parentProbe = await probeWorkspaceDirectory(parentDir)
    expect(parentProbe.isEmpty).toBe(false)
    expect(parentProbe.hasNestedGitRepos).toBe(true)
    expect(parentProbe.nestedGitRepos).toEqual([{ name: 'existing-app', path: childRepo }])
    expect(parentProbe.canInitGit).toBe(false)
    expect(parentProbe.initBlockReason).toContain('本身不是 Git 仓库')
    expect(parentProbe.initBlockReason).toContain('existing-app')
    await expect(initLocalGitRepo(parentDir)).rejects.toThrow('本身不是 Git 仓库')
  })
})
