/** v4 手机端工作区文件浏览器、Git 暂存提交与双向同步快捷指令红绿测试。 */
import { execFileSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBackendApp } from '../src/server/app.ts'

const tempDirs: string[] = []
afterEach(() => { while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true }) })

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

async function reqRaw(port: number, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; buf: Buffer; text: string; json: () => Record<string, unknown> }>((resP, rejP) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const headers: Record<string, string> = payload !== undefined ? { 'content-type': 'application/json' } : {}
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        const text = buf.toString('utf8')
        resP({ status: res.statusCode ?? 0, headers: res.headers, buf, text, json: () => (text ? JSON.parse(text) : {}) as Record<string, unknown> })
      })
    })
    req.on('error', rejP)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

describe('v4 Orca Mobile Workspace, Git & Quick Commands APIs', () => {
  it('Test 1: 工作区文件树、UTF-8 读写、PNG/SVG 安全预览与路径穿越/敏感文件/符号链接 403 拦截', async () => {
    const dir = mkTmp('orca-ws-'), wsDir = join(dir, 'repo'), outsideDir = join(dir, 'outside')
    mkdirSync(join(wsDir, 'src'), { recursive: true })
    mkdirSync(join(wsDir, '.git'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(wsDir, 'README.md'), '# Hello Orca\n', 'utf8')
    writeFileSync(join(wsDir, 'src', 'app.ts'), 'export const ok = true\n', 'utf8')
    writeFileSync(join(wsDir, '.env'), 'SECRET=1\n', 'utf8')
    writeFileSync(join(wsDir, '.env.local'), 'SECRET=2\n', 'utf8')
    writeFileSync(join(wsDir, 'id_ed25519'), 'PRIVATE\n', 'utf8')
    writeFileSync(join(wsDir, 'vault.key'), 'KEY\n', 'utf8')
    writeFileSync(join(wsDir, 'byok-providers.json'), '{}\n', 'utf8')
    writeFileSync(join(wsDir, '.git', 'config'), '[core]\n', 'utf8')
    writeFileSync(join(outsideDir, 'secret.txt'), 'OUTSIDE\n', 'utf8')
    symlinkSync(join(outsideDir, 'secret.txt'), join(wsDir, 'escape-link.txt'))
    symlinkSync(join(outsideDir, 'new-out.txt'), join(wsDir, 'broken-link.txt'))
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    writeFileSync(join(wsDir, 'logo.png'), pngBytes)
    writeFileSync(join(wsDir, 'xss.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8')

    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      initialSettings: {
        workspaces: [
          { id: 'ws1', repository: wsDir, baseBranch: 'main', branchPrefix: 'task/', isolation: 'I1', editMode: 'in-place' },
          { id: 'ws2', repository: outsideDir, baseBranch: 'main', branchPrefix: 'task/', isolation: 'I1', editMode: 'in-place' },
        ],
      },
    })
    const port = await app.start(0)
    try {
      const tree = await reqRaw(port, 'GET', '/api/workspaces/ws1/tree')
      expect(tree.status).toBe(200)
      const entries = tree.json().entries as Array<{ name: string; kind: string }>
      expect(entries[0]).toMatchObject({ name: 'src', kind: 'dir' })
      expect(entries.map(e => e.name)).toContain('README.md')
      for (const hidden of ['.git', '.env', '.env.local', 'id_ed25519', 'vault.key', 'byok-providers.json', 'escape-link.txt']) {
        expect(entries.map(e => e.name)).not.toContain(hidden)
      }

      const readTxt = await reqRaw(port, 'GET', '/api/workspaces/ws1/file?path=src/app.ts')
      expect(readTxt.status).toBe(200)
      expect(readTxt.json()).toMatchObject({ kind: 'text', content: 'export const ok = true\n', truncated: false })

      const saveTxt = await reqRaw(port, 'PUT', '/api/workspaces/ws1/file', { path: 'src/app.ts', content: 'export const ok = 42\n' })
      expect(saveTxt.status).toBe(200)
      expect(readFileSync(join(wsDir, 'src', 'app.ts'), 'utf8')).toBe('export const ok = 42\n')

      const pngMeta = await reqRaw(port, 'GET', '/api/workspaces/ws1/file?path=logo.png')
      expect(pngMeta.status).toBe(200)
      expect(pngMeta.json()).toMatchObject({ kind: 'image', mimeType: 'image/png' })
      expect(String(pngMeta.json().dataUrl)).toMatch(/^data:image\/png;base64,/)

      const pngRaw = await reqRaw(port, 'GET', '/api/workspaces/ws1/file?path=logo.png&raw=1')
      expect(pngRaw.status).toBe(200)
      expect(pngRaw.buf.equals(pngBytes)).toBe(true)
      expect(pngRaw.headers['x-content-type-options']).toBe('nosniff')
      expect(String(pngRaw.headers['content-security-policy'])).toContain("default-src 'none'")
      expect(String(pngRaw.headers['content-security-policy'])).toContain('sandbox')

      const svgRaw = await reqRaw(port, 'GET', '/api/workspaces/ws1/file?path=xss.svg&raw=1')
      expect(svgRaw.status).toBe(200)
      expect(svgRaw.headers['content-type']).toBe('image/svg+xml')
      expect(String(svgRaw.headers['content-security-policy'])).toContain('sandbox')

      for (const badPath of ['../outside/secret.txt', '.env', '.env.local', 'id_ed25519', '.git/config', 'vault.key', 'byok-providers.json', 'escape-link.txt']) {
        const res = await reqRaw(port, 'GET', `/api/workspaces/ws1/file?path=${encodeURIComponent(badPath)}`)
        expect(res.status, badPath).toBe(403)
      }
      for (const badWrite of ['../outside/pwn.txt', 'escape-link.txt', 'broken-link.txt', '.env', '.git/hooks/pre-commit']) {
        const res = await reqRaw(port, 'PUT', '/api/workspaces/ws1/file', { path: badWrite, content: 'pwn' })
        expect(res.status, badWrite).toBe(403)
      }

      const th = await app.threads.create({ workspaceId: 'ws2', harness: 'pi', editMode: 'in-place' })
      const crossWs = await reqRaw(port, 'GET', `/api/workspaces/ws1/tree?threadId=${encodeURIComponent(th.id)}`)
      expect(crossWs.status).toBe(403)
    } finally {
      await app.close()
    }
  })

  it('Test 2: 真实 Git 工作区 status / stage(含参数注入拦截) / unstage / commit 闭环', async () => {
    const dir = mkTmp('orca-git-'), wsDir = join(dir, 'repo')
    mkdirSync(wsDir, { recursive: true })
    const git = (args: string[]) => execFileSync('git', args, { cwd: wsDir, encoding: 'utf8' })
    git(['init', '-b', 'main'])
    git(['config', 'user.name', 'Orca Tester'])
    git(['config', 'user.email', 'orca@example.com'])
    writeFileSync(join(wsDir, 'init.txt'), 'v1\n', 'utf8')
    git(['add', 'init.txt'])
    git(['commit', '-m', 'init'])

    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      initialSettings: {
        workspaces: [{ id: 'ws1', repository: wsDir, baseBranch: 'main', branchPrefix: 'task/', isolation: 'I1', editMode: 'in-place' }],
      },
    })
    const port = await app.start(0)
    try {
      const th = await app.threads.create({ workspaceId: 'ws1', harness: 'pi', editMode: 'in-place' })
      const events: Array<{ type: string; data: Record<string, unknown> }> = []
      const unsub = app.host.bus.subscribe(ev => {
        if (ev.type === 'thread.updated') events.push({ type: ev.type, data: ev.data as Record<string, unknown> })
      })

      writeFileSync(join(wsDir, 'init.txt'), 'v2\n', 'utf8')
      writeFileSync(join(wsDir, 'added.ts'), 'export const x = 1\n', 'utf8')

      const st1 = await reqRaw(port, 'GET', `/api/workspaces/ws1/git-status?threadId=${encodeURIComponent(th.id)}`)
      expect(st1.status).toBe(200)
      expect(st1.json()).toMatchObject({ isGit: true, branch: 'main' })
      const files1 = st1.json().files as Array<{ path: string; staged: boolean }>
      expect(files1.map(f => f.path).sort()).toEqual(['added.ts', 'init.txt'])
      expect(files1.every(f => !f.staged)).toBe(true)

      const injectStage = await reqRaw(port, 'POST', '/api/workspaces/ws1/git-stage', { action: 'stage', paths: ['-f'], threadId: th.id })
      expect(injectStage.status).toBe(403)

      const stg = await reqRaw(port, 'POST', '/api/workspaces/ws1/git-stage', { action: 'stage', paths: ['added.ts'], threadId: th.id })
      expect(stg.status).toBe(200)
      expect((stg.json().files as Array<{ path: string; staged: boolean }>).find(f => f.path === 'added.ts')?.staged).toBe(true)

      const unstg = await reqRaw(port, 'POST', '/api/workspaces/ws1/git-stage', { action: 'unstage', paths: ['added.ts'], threadId: th.id })
      expect(unstg.status).toBe(200)
      expect((unstg.json().files as Array<{ path: string; staged: boolean }>).find(f => f.path === 'added.ts')?.staged).toBe(false)

      const emptyCommit = await reqRaw(port, 'POST', '/api/workspaces/ws1/git-commit', { message: 'empty', threadId: th.id })
      expect(emptyCommit.status).toBe(400)

      const commitRes = await reqRaw(port, 'POST', '/api/workspaces/ws1/git-commit', { message: 'feat: mobile commit', stageAll: true, threadId: th.id })
      expect(commitRes.status).toBe(200)
      const commitJson = commitRes.json()
      expect(commitJson.ok).toBe(true)
      expect(String(commitJson.commitHash)).toMatch(/^[a-f0-9]{6,}$/)
      expect((commitJson.status as { files: unknown[] }).files).toHaveLength(0)
      expect(git(['log', '-1', '--pretty=%s']).trim()).toBe('feat: mobile commit')
      expect(events.some(e => e.type === 'thread.updated' && (e.data.diffStat as { files: number })?.files === 0)).toBe(true)
      unsub()
    } finally {
      await app.close()
    }
  })

  it('Test 3: 快捷指令 CRUD + 沙箱只读直跑（放行 git status -sb，403 拦截 rm -rf / python3 -c）', async () => {
    const dir = mkTmp('orca-qc-'), wsDir = join(dir, 'repo'), ws2Dir = join(dir, 'repo2')
    mkdirSync(wsDir, { recursive: true })
    mkdirSync(ws2Dir, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: wsDir })
    execFileSync('git', ['init', '-b', 'feat-ws2'], { cwd: ws2Dir })

    const app = await createBackendApp({
      stateDir: join(dir, 'state'),
      initialSettings: {
        workspaces: [
          { id: 'ws1', repository: wsDir, baseBranch: 'main', branchPrefix: 'task/', isolation: 'I1', editMode: 'in-place' },
          { id: 'ws2', repository: ws2Dir, baseBranch: 'feat-ws2', branchPrefix: 'task/', isolation: 'I1', editMode: 'in-place' },
        ],
      },
    })
    const port = await app.start(0)
    try {
      const list1 = await reqRaw(port, 'GET', '/api/quick-commands')
      expect(list1.status).toBe(200)
      const seeded = list1.json().items as Array<{ id: string; label: string; kind: string; body: string }>
      expect(seeded).toHaveLength(4)
      const gitCmd = seeded.find(i => i.body === 'git status -sb')!
      expect(gitCmd).toBeTruthy()

      const runRo = await reqRaw(port, 'POST', `/api/quick-commands/${gitCmd.id}/run`, { workspaceId: 'ws1' })
      expect(runRo.status).toBe(200)
      expect(runRo.json().ok).toBe(true)
      expect(runRo.json().exitCode).toBe(0)
      expect(String(runRo.json().output)).toContain('main')

      const th2 = await app.threads.create({ workspaceId: 'ws2', harness: 'pi', editMode: 'in-place' })
      const runWs2Thread = await reqRaw(port, 'POST', `/api/quick-commands/${gitCmd.id}/run`, { threadId: th2.id })
      expect(runWs2Thread.status).toBe(200)
      expect(String(runWs2Thread.json().output)).toContain('feat-ws2')

      const bad1 = await reqRaw(port, 'POST', '/api/quick-commands', { label: '危险删除', kind: 'command', body: 'rm -rf foo' })
      expect(bad1.status).toBe(200)
      const bad1Id = (bad1.json().item as { id: string }).id
      const runBad1 = await reqRaw(port, 'POST', `/api/quick-commands/${bad1Id}/run`, { workspaceId: 'ws1' })
      expect(runBad1.status).toBe(403)

      const bad2 = await reqRaw(port, 'POST', '/api/quick-commands', { label: 'Python 执行', kind: 'command', body: 'python3 -c "print(1)"' })
      expect(bad2.status).toBe(200)
      const bad2Id = (bad2.json().item as { id: string }).id
      const runBad2 = await reqRaw(port, 'POST', `/api/quick-commands/${bad2Id}/run`, { workspaceId: 'ws1' })
      expect(runBad2.status).toBe(403)

      const delRes = await reqRaw(port, 'DELETE', `/api/quick-commands/${bad2Id}`)
      expect(delRes.status).toBe(200)
      expect((delRes.json().items as Array<{ id: string }>).some(i => i.id === bad2Id)).toBe(false)
    } finally {
      await app.close()
    }
  })
})
