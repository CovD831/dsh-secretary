/** Stage 5B Wave 1 P1-2: Workspace 设置表单（cowPaths/verifyCommands/prepare/approvalMode）与自动探测红绿验收。 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createBackendApp } from '../src/server/app.ts'
import { detectWorkspaceCowPaths, normalizeAndValidateWorkspaces } from '../src/server/workspace-helper.ts'

const ROOT = resolve(import.meta.dirname, '..')
const tempRoots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# test\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
}

afterAll(() => {
  for (const d of tempRoots) rmSync(d, { recursive: true, force: true })
})

describe('Stage 5B P1-2: Workspace cowPaths auto-detect & settings round-trip', () => {
  it('detectWorkspaceCowPaths 仅返回存在的候选重型依赖目录，且忽略普通文件与无关目录', () => {
    const repoDir = makeTempDir('s5b-cow-')
    mkdirSync(join(repoDir, 'node_modules'), { recursive: true })
    mkdirSync(join(repoDir, '.venv'), { recursive: true })
    mkdirSync(join(repoDir, 'target'), { recursive: true })
    mkdirSync(join(repoDir, '.next'), { recursive: true })
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, 'vendor'), 'not-a-dir', 'utf8')

    expect(detectWorkspaceCowPaths(repoDir)).toEqual(['node_modules', '.venv', 'target', '.next'])
    expect(() => detectWorkspaceCowPaths(join(repoDir, 'missing'))).toThrow()
  })

  it('normalizeAndValidateWorkspaces 拒绝绝对路径、.. 越界、换行/空字节与非法字段值', async () => {
    const repoDir = makeTempDir('s5b-val-')
    initGitRepo(repoDir)
    const base = { id: 'demo', repository: repoDir, baseBranch: 'main', editMode: 'worktree' }

    const badCowPaths = [
      ['/etc/passwd'],
      ['../outside'],
      ['apps/../../secret'],
      ['node_modules\n.env'],
      ['node_modules\0'],
      [''],
      ['.git'],
      ['sub/.git'],
      ['.GIT'],
      ['.env'],
      ['.env.local'],
      ['apps/.env.production'],
      ['.envrc'],
    ]
    for (const cowPaths of badCowPaths) {
      await expect(normalizeAndValidateWorkspaces([{ ...base, cowPaths }])).rejects.toThrow()
    }

    await expect(normalizeAndValidateWorkspaces([{ ...base, verifyCommands: [''] }])).rejects.toThrow()
    await expect(normalizeAndValidateWorkspaces([{ ...base, verifyCommands: ['pnpm test\nrm -rf /'] }])).rejects.toThrow()
    await expect(normalizeAndValidateWorkspaces([{ ...base, approvalMode: 'yolo' }])).rejects.toThrow()
    await expect(normalizeAndValidateWorkspaces([{ ...base, prepare: 'echo ok\0' }])).rejects.toThrow()
  })

  it('HTTP POST /api/workspaces/detect-cow 与 PUT/GET /api/workspaces 四字段持久化往返', async () => {
    const root = makeTempDir('s5b-http-')
    const repoDir = join(root, 'repo')
    const stateDir = join(root, 'state')
    mkdirSync(repoDir, { recursive: true })
    initGitRepo(repoDir)
    mkdirSync(join(repoDir, 'node_modules'), { recursive: true })
    mkdirSync(join(repoDir, '.pnpm-store'), { recursive: true })

    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    const port = await app.start(0)
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      const detectByRepo = await fetch(`${baseUrl}/api/workspaces/detect-cow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repository: repoDir }),
      })
      expect(detectByRepo.status).toBe(200)
      expect(await detectByRepo.json()).toEqual({ cowPaths: ['node_modules', '.pnpm-store'] })

      const badPut = await fetch(`${baseUrl}/api/workspaces`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaces: [{ id: 'demo', repository: repoDir, editMode: 'worktree', cowPaths: ['../escape'] }],
        }),
      })
      expect(badPut.status).toBe(400)

      const putRes = await fetch(`${baseUrl}/api/workspaces`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaces: [{
            id: 'demo',
            repository: repoDir,
            baseBranch: 'main',
            editMode: 'worktree',
            cowPaths: ['node_modules', '.pnpm-store'],
            verifyCommands: ['pnpm typecheck', 'pnpm test'],
            prepare: 'pnpm install --frozen-lockfile',
            approvalMode: 'always-ask',
          }],
        }),
      })
      expect(putRes.status).toBe(200)

      const detectById = await fetch(`${baseUrl}/api/workspaces/detect-cow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'demo' }),
      })
      expect(detectById.status).toBe(200)
      expect(await detectById.json()).toEqual({ cowPaths: ['node_modules', '.pnpm-store'] })

      const getRes = await fetch(`${baseUrl}/api/workspaces`)
      expect(getRes.status).toBe(200)
      const body = (await getRes.json()) as { items: Array<Record<string, unknown>> }
      expect(body.items).toHaveLength(1)
      expect(body.items[0]).toMatchObject({
        id: 'demo',
        repository: repoDir,
        baseBranch: 'main',
        editMode: 'worktree',
        cowPaths: ['node_modules', '.pnpm-store'],
        verifyCommands: ['pnpm typecheck', 'pnpm test'],
        prepare: 'pnpm install --frozen-lockfile',
        approvalMode: 'always-ask',
      })
    } finally {
      await app.close()
    }
  })

  it('静态守卫：web/drawer-workspaces.js、web/api.js 与 web/styles.css 遵守 DESIGN.md 反模式禁令', () => {
    const drawer = readFileSync(join(ROOT, 'web/drawer-workspaces.js'), 'utf8')
    const apiJs = readFileSync(join(ROOT, 'web/api.js'), 'utf8')
    const css = readFileSync(join(ROOT, 'web/styles.css'), 'utf8')

    for (const [name, src] of [['drawer-workspaces.js', drawer], ['api.js', apiJs]]) {
      expect(src, `${name} 禁止内联 style=`).not.toMatch(/style\s*=/)
      expect(src, `${name} 禁止 style.setProperty / element.style`).not.toMatch(/\.style\b/)
      expect(src, `${name} 禁止 window.alert / alert(`).not.toMatch(/\b(?:window\.)?alert\s*\(/)
      expect(src, `${name} 禁止 window.confirm / confirm(`).not.toMatch(/\b(?:window\.)?confirm\s*\(/)
    }
    expect(css).not.toMatch(/transition\s*:\s*all\b/i)

    expect(apiJs).toContain('/api/workspaces/detect-cow')
    expect(drawer).toContain('ws-cow-paths')
    expect(drawer).toContain('btn-detect-cow')
    expect(drawer).toContain('ws-verify-commands')
    expect(drawer).toContain('ws-prepare')
    expect(drawer).toContain('ws-approval-mode')
    expect(drawer).toContain('Seatbelt')
  })
})
