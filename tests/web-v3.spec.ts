/** M5.0 后端微补口红绿验收：静态安全托管、并发 409/abort、未配模型 4xx、只读轻轨精简提示词与 Playbook 热创建。 */
import { execFileSync } from 'node:child_process'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBackendApp } from '../src/server/app.ts'

const tempDirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function rawGetStatus(port: number, rawPath: string): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: rawPath }, res => {
      res.resume()
      resolveStatus(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

function mkTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function startSlowMockProvider(capturedSystemPrompts: string[]): Promise<{ port: number }> {
  return new Promise(resolveSrv => {
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const messages = body.messages ?? []
        const sys = messages.find(m => m.role === 'system')
        if (sys) capturedSystemPrompts.push(String(sys.content ?? ''))
        const lastUser = JSON.stringify(messages.filter(m => m.role === 'user').at(-1) ?? '')

        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emitChunk = (delta: Record<string, unknown>, finish: string | null = null) => {
          if (res.writableEnded) return
          res.write(`data: ${JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }

        if (lastUser.includes('SLOW_STREAM')) {
          emitChunk({ role: 'assistant', content: '正在思考...' })
          const timer = setTimeout(() => {
            emitChunk({ content: '完整答案' })
            emitChunk({}, 'stop')
            if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end() }
          }, 5000)
          res.on('close', () => clearTimeout(timer))
          return
        }

        emitChunk({ role: 'assistant', content: `reply:${body.model}` })
        emitChunk({}, 'stop')
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(srv)
    srv.listen(0, '127.0.0.1', () => resolveSrv({ port: (srv.address() as { port: number }).port }))
  })
}

describe('M5.0 极简 Web 后端补口验收', () => {
  it('静态资源托管支持白名单后缀、CSP 响应头，且严格阻断目录穿越与符号链接逃逸', async () => {
    const dir = mkTmp('v3-web-static-')
    const stateDir = join(dir, 'state')
    const webDir = join(dir, 'web')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(dir, 'secret.txt'), 'TOP_SECRET', 'utf8')
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>ok</title>', 'utf8')
    writeFileSync(join(webDir, 'app.js'), 'console.log("ok")', 'utf8')
    writeFileSync(join(webDir, 'styles.css'), 'body{margin:0}', 'utf8')
    writeFileSync(join(webDir, 'icon.svg'), '<svg></svg>', 'utf8')
    writeFileSync(join(webDir, 'sprite.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(join(webDir, 'leak.json'), '{"x":1}', 'utf8')
    writeFileSync(join(webDir, '.hidden.js'), 'bad', 'utf8')
    symlinkSync(join(dir, 'secret.txt'), join(webDir, 'escape.js'))

    const app = await createBackendApp({ stateDir, webDir })
    await app.start(0)
    const base = app.server.baseUrl()
    try {
      const root = await fetch(`${base}/`)
      expect(root.status).toBe(200)
      expect(root.headers.get('content-type')).toContain('text/html')
      expect(root.headers.get('content-security-policy')).toContain("script-src 'self'")
      expect(root.headers.get('x-content-type-options')).toBe('nosniff')
      expect(await root.text()).toContain('<title>ok</title>')

      const head = await fetch(`${base}/`, { method: 'HEAD' })
      expect(head.status).toBe(200)
      expect(await head.text()).toBe('')

      expect((await fetch(`${base}/app.js`)).headers.get('content-type')).toContain('text/javascript')
      expect((await fetch(`${base}/styles.css`)).headers.get('content-type')).toContain('text/css')
      expect((await fetch(`${base}/icon.svg`)).headers.get('content-type')).toContain('image/svg+xml')
      expect((await fetch(`${base}/sprite.png`)).headers.get('content-type')).toContain('image/png')

      // 非白名单扩展、隐藏文件、路径穿越与符号链接逃逸一律阻断
      expect((await fetch(`${base}/leak.json`)).status).toBe(404)
      expect((await fetch(`${base}/.hidden.js`)).status).toBe(403)
      expect(await rawGetStatus(app.server.port(), '/%2e%2e/secret.txt')).toBe(403)
      expect(await rawGetStatus(app.server.port(), '/../secret.txt')).toBe(403)
      expect((await fetch(`${base}/escape.js`)).status).toBe(403)

      // /api/* 未知路径仍返回 JSON 404
      const api404 = await fetch(`${base}/api/does-not-exist`)
      expect(api404.status).toBe(404)
      expect(api404.headers.get('content-type')).toContain('application/json')
    } finally {
      await app.close()
    }
  })

  it('未配模型返 400、流式并发返 409、POST /api/chat/abort 中止释放锁、只读提示词注入与 Playbook 热创建', async () => {
    const dir = mkTmp('v3-m50-api-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'work')
    mkdirSync(workDir, { recursive: true })
    const capturedPrompts: string[] = []
    const { port: mockPort } = await startSlowMockProvider(capturedPrompts)

    const app = await createBackendApp({ stateDir })
    await app.start(0)
    const base = app.server.baseUrl()
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }

    try {
      // 1) 未配置模型发 chat 返回 400 且不污染 feed
      const unconf = await api('POST', '/api/chat', { text: '你好' })
      expect(unconf.status).toBe(400)
      expect((await api('GET', '/api/feed')).body['items']).toEqual([])

      // 2) 配置 Mock Provider + 角色
      await api('PUT', '/api/providers/local', {
        name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-test-1111',
        models: [{ id: 'sec-a', name: 'Sec A' }, { id: 'sec-b', name: 'Sec B' }, { id: 'fast-a', name: 'Fast' }],
      })
      await api('PATCH', '/api/settings', {
        models: { secretary: { provider: 'local', model: 'sec-a' }, fastWorker: { provider: 'local', model: 'fast-a' } },
      })

      // 3) 发起慢流对话 -> 收到首个 delta 后测并发 409 -> abort 立即中止 -> 锁释放 -> 切模型后正常完成
      let sawDelta = false
      const unsubDelta = app.host.bus.subscribe(ev => { if (ev.type === 'chat.delta') sawDelta = true })
      const firstPromise = api('POST', '/api/chat', { text: 'SLOW_STREAM 请慢慢说' })
      for (let i = 0; i < 100 && !sawDelta; i++) await new Promise(r => setTimeout(r, 20))
      unsubDelta()
      expect(sawDelta).toBe(true)
      expect(app.host.isChatInFlight()).toBe(true)

      const conflict = await api('POST', '/api/chat', { text: '插队消息' })
      expect(conflict.status).toBe(409)

      const tAbort = Date.now()
      const abortRes = await api('POST', '/api/chat/abort')
      expect(abortRes.status).toBe(200)
      expect(abortRes.body['ok']).toBe(true)

      const firstDone = await firstPromise
      expect(Date.now() - tAbort).toBeLessThan(3000)
      expect(firstDone.status).toBe(200)
      expect(firstDone.body['aborted']).toBe(true)
      expect(app.host.isChatInFlight()).toBe(false)

      // 切换 secretary 模型热生效
      await api('PATCH', '/api/settings', { models: { secretary: { provider: 'local', model: 'sec-b' } } })
      const second = await api('POST', '/api/chat', { text: '正常消息' })
      expect(second.status).toBe(200)
      expect(JSON.stringify(second.body)).toContain('reply:sec-b')

      // 4) 只读轻轨注入精简提速系统提示词
      const roTask = await app.host.tasks.start({ mode: 'readonly', title: '查文件', prompt: '快速看下目录', cwd: workDir })
      await app.host.tasks.waitFor(roTask.id)
      expect(capturedPrompts.some(p => p.includes('只读快速侦察模式'))).toBe(true)

      // 5) GET /api/modules 返回 moduleDirs；POST /api/modules/playbook 校验与热创建
      const modInit = await api('GET', '/api/modules')
      expect(Array.isArray(modInit.body['moduleDirs'])).toBe(true)
      expect((modInit.body['moduleDirs'] as string[]).length).toBeGreaterThanOrEqual(1)

      expect((await api('POST', '/api/modules/playbook', { id: '../escape', content: 'x' })).status).toBe(400)
      expect((await api('POST', '/api/modules/playbook', { id: 'ok-id', content: '  ' })).status).toBe(400)
      expect((await api('POST', '/api/modules/playbook', { id: 'ok-id', content: 'rule', stage: 'enforce' })).status).toBe(400)

      const created = await api('POST', '/api/modules/playbook', {
        id: 'commit-style',
        name: '提交规范',
        description: '使用中文简洁提交信息',
        stage: 'active',
        content: '所有 git commit 标题不超过 50 字。',
      })
      expect(created.status).toBe(200)
      expect(created.body['ok']).toBe(true)
      const filePath = join(stateDir, 'modules', 'commit-style.md')
      expect(existsSync(filePath)).toBe(true)
      expect(readFileSync(filePath, 'utf8')).toContain('所有 git commit 标题不超过 50 字')
      expect((created.body['items'] as Array<{ id: string }>).some(m => m.id === 'commit-style')).toBe(true)
    } finally {
      await app.close()
    }
  }, 15_000)

  it('工作区添加与探测：中文人话错误、不存在/非Git拦截、无 main 分支自动探测与 4xx 状态码', async () => {
    const dir = mkTmp('v3-ws-guard-')
    const stateDir = join(dir, 'state')
    const plainDir = join(dir, 'My Plain Folder')
    const gitRepo = join(dir, 'Demo_Repo')
    mkdirSync(plainDir, { recursive: true })
    mkdirSync(gitRepo, { recursive: true })
    execFileSync('git', ['init', '-b', 'dev-main'], { cwd: gitRepo })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepo })
    writeFileSync(join(gitRepo, 'README.md'), '# hello\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: gitRepo })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo })

    const app = await createBackendApp({ stateDir })
    await app.start(0)
    const base = app.server.baseUrl()
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }

    try {
      // 1) 空工作区返回 400 且绝不泄露原始 Zod JSON 数组
      const emptyWs = await api('PUT', '/api/workspaces', { workspaces: [{ id: '', repository: '', baseBranch: 'main', editMode: 'worktree' }] })
      expect(emptyWs.status).toBe(400)
      const emptyErr = String(emptyWs.body['error'] ?? '')
      expect(emptyErr).not.toContain('"origin"')
      expect(emptyErr).not.toContain('[')
      expect(emptyErr).toContain('工作区')

      // 2) 不存在的路径被立即拦截
      const missingWs = await api('PUT', '/api/workspaces', { workspaces: [{ id: 'ghost', repository: join(dir, 'does-not-exist'), editMode: 'in-place' }] })
      expect(missingWs.status).toBe(400)
      expect(String(missingWs.body['error'] ?? '')).toContain('不存在')

      // 3) 非 Git 目录选 worktree 被拦截并提示改 in-place；改 in-place 且省略 ID 自动推导合法 slug
      const nonGitWt = await api('PUT', '/api/workspaces', { workspaces: [{ id: 'plain', repository: plainDir, editMode: 'worktree' }] })
      expect(nonGitWt.status).toBe(400)
      expect(String(nonGitWt.body['error'] ?? '')).toContain('in-place')

      const nonGitInPlace = await api('PUT', '/api/workspaces', { workspaces: [{ id: '', repository: `"${plainDir}"`, editMode: 'in-place' }] })
      expect(nonGitInPlace.status).toBe(200)
      const items1 = nonGitInPlace.body['items'] as Array<{ id: string; repository: string; editMode: string }>
      expect(items1[0]?.id).toBe('my-plain-folder')
      expect(items1[0]?.repository).toBe(plainDir)

      // 4) 仅含 dev-main（无 main）的 Git 仓自动探测真实当前分支并支持 inspect
      const inspected = await api('POST', '/api/workspaces/inspect', { path: gitRepo })
      expect(inspected.status).toBe(200)
      expect(inspected.body['isGitRepo']).toBe(true)
      expect(inspected.body['currentBranch']).toBe('dev-main')
      expect(inspected.body['suggestedId']).toBe('demo-repo')

      const addGit = await api('PUT', '/api/workspaces', {
        workspaces: [...items1, { id: '', repository: gitRepo, baseBranch: 'main', editMode: 'worktree' }],
      })
      expect(addGit.status).toBe(200)
      const items2 = addGit.body['items'] as Array<{ id: string; baseBranch: string }>
      expect(items2[1]?.id).toBe('demo-repo')
      expect(items2[1]?.baseBranch).toBe('dev-main')

      // 5) 非法 provider ID / 无效 workspaceId 返 400 而非 500
      const badProv = await api('PUT', '/api/providers/BAD_ID', { name: 'Bad', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9', models: [] })
      expect(badProv.status).toBe(400)
      const badTask = await api('POST', '/api/tasks', { mode: 'readonly', title: '查', prompt: '看一眼', workspaceId: 'nonexistent' })
      expect(badTask.status).toBe(400)
      expect(String(badTask.body['error'] ?? '')).toContain('demo-repo')
    } finally {
      await app.close()
    }
  }, 15_000)

  it('秘书非阻塞派发、随时响应、同批多任务聚合精炼简报与只读原始卡片隐藏', async () => {
    const dir = mkTmp('v3-async-brief-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })
    writeFileSync(join(workDir, 'README.md'), '# Sample\n', 'utf8')

    let briefingPromptSeen = ''
    let secretarySystemSeen = ''
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const messages = body.messages ?? []
        const sys = messages.filter(m => m.role === 'system').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
        const last = messages.at(-1)
        const lastUser = JSON.stringify(messages.filter(m => m.role === 'user').at(-1)?.content ?? '')
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        const finishStream = () => { if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end() } }

        if (body.model === 'sec-model') {
          secretarySystemSeen = sys
          if (lastUser.includes('ANALYZE_TWO')) {
            if (last?.role === 'tool') {
              emit({ role: 'assistant', content: '已派后台只读分析，期间可随时问别的。' })
              emit({}, 'stop'); finishStream(); return
            }
            emit({
              role: 'assistant',
              tool_calls: [
                { index: 0, id: 'c_a', type: 'function', function: { name: 'run_readonly', arguments: JSON.stringify({ title: '结构分析', prompt: 'SLOW_RO_1', workspace: 'demo' }) } },
                { index: 1, id: 'c_b', type: 'function', function: { name: 'run_readonly', arguments: JSON.stringify({ title: '依赖分析', prompt: 'SLOW_RO_2', workspace: 'demo' }) } },
              ],
            })
            emit({}, 'tool_calls'); finishStream(); return
          }
          if (lastUser.includes('QUICK_PING')) {
            emit({ role: 'assistant', content: '随时在线，这是即时回答。' })
            emit({}, 'stop'); finishStream(); return
          }
          if (lastUser.includes('后台任务已完成')) {
            briefingPromptSeen = lastUser
            emit({ role: 'assistant', content: '结论：项目结构与依赖均清晰。\n- 入口在 README.md\n- 依赖无冲突' })
            emit({}, 'stop'); finishStream(); return
          }
        }

        // 只读 Worker 模拟 600ms 耗时，且吐出大段原始输出
        const timer = setTimeout(() => {
          emit({ role: 'assistant', content: `WORKER_LONG_RAW_${lastUser.slice(0, 12)} ${'详细原始细节 '.repeat(40)}` })
          emit({}, 'stop'); finishStream()
        }, 600)
        res.on('close', () => clearTimeout(timer))
      })
    })
    servers.push(srv)
    const mockPort = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    const app = await createBackendApp({ stateDir })
    await app.start(0)
    const base = app.server.baseUrl()
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }

    try {
      await api('PUT', '/api/providers/local', {
        name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-test-1234',
        models: [{ id: 'sec-model', name: 'Sec' }, { id: 'ro-model', name: 'RO' }],
      })
      await api('PATCH', '/api/settings', {
        briefingMode: 'auto',
        models: { secretary: { provider: 'local', model: 'sec-model' }, fastWorker: { provider: 'local', model: 'ro-model' } },
        workspaces: [{ id: 'demo', repository: workDir, baseBranch: 'main', editMode: 'in-place' }],
      })

      // 1) 派发 2 个耗时 600ms 的只读分析任务：POST /api/chat 必须非阻塞立刻返回（远小于 600ms）
      const t0 = Date.now()
      const first = await api('POST', '/api/chat', { text: 'ANALYZE_TWO 帮我分析项目' })
      expect(first.status).toBe(200)
      expect(Date.now() - t0).toBeLessThan(500)
      expect(secretarySystemSeen).toContain('ASD-STE100')

      // 2) 子任务还在跑期间，老板立刻再问问题必须随时响应（200 而非 409）
      const ping = await api('POST', '/api/chat', { text: 'QUICK_PING 你现在能回我吗' })
      expect(ping.status).toBe(200)
      expect(JSON.stringify(ping.body)).toContain('随时在线')

      // 3) 等待后台 2 个子任务全部完成并触发聚合简报
      let feedItems: Array<{ kind: string; role: string; text: string; meta?: { sourceTasks?: Array<{ id: string }>; briefing?: boolean } }> = []
      for (let i = 0; i < 60; i++) {
        feedItems = (await api('GET', '/api/feed')).body['items'] as typeof feedItems
        if (feedItems.some(f => f.meta?.briefing)) break
        await new Promise(r => setTimeout(r, 80))
      }

      // 主时间线完全隐藏 readonly 原始 delivery 卡片，只保留 1 条聚合后的精炼简报且附带 2 个跳转任务
      expect(feedItems.filter(f => f.kind === 'delivery')).toHaveLength(0)
      const briefings = feedItems.filter(f => f.meta?.briefing)
      expect(briefings).toHaveLength(1)
      expect(briefings[0]?.text).toContain('结论：项目结构与依赖均清晰')
      expect(briefings[0]?.text).not.toContain('WORKER_LONG_RAW')
      expect(briefings[0]?.meta?.sourceTasks?.length).toBe(2)
      expect(briefingPromptSeen).toContain('ASD-STE100')
    } finally {
      await app.close()
    }
  }, 15_000)

  it('后台自动简报正在生成时，老板新消息立即抢占（返 200 非 409）且事后补发简报', async () => {
    const dir = mkTmp('v3-preempt-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })

    let briefingAttempts = 0
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const messages = body.messages ?? []
        const lastUser = JSON.stringify(messages.filter(m => m.role === 'user').at(-1)?.content ?? '')
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify({ id: 'p', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        const done = () => { if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end() } }

        if (body.model === 'sec' && lastUser.includes('后台任务已完成')) {
          briefingAttempts += 1
          if (briefingAttempts === 1) {
            emit({ role: 'assistant', content: '正在整理简报前半句' })
            const t = setTimeout(() => { emit({ content: '后半句' }); emit({}, 'stop'); done() }, 4000)
            res.on('close', () => clearTimeout(t))
            return
          }
          emit({ role: 'assistant', content: '结论：补发简报成功。' })
          emit({}, 'stop'); done(); return
        }
        if (body.model === 'sec') {
          emit({ role: 'assistant', content: '老板优先：立刻回复你！' })
          emit({}, 'stop'); done(); return
        }
        emit({ role: 'assistant', content: '后台分析原始详情' })
        emit({}, 'stop'); done()
      })
    })
    servers.push(srv)
    const mockPort = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))
    const app = await createBackendApp({ stateDir })
    await app.start(0)
    const base = app.server.baseUrl()
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }

    try {
      await api('PUT', '/api/providers/local', {
        name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-test-1234',
        models: [{ id: 'sec', name: 'Sec' }, { id: 'fast', name: 'Fast' }],
      })
      await api('PATCH', '/api/settings', {
        briefingMode: 'auto',
        models: { secretary: { provider: 'local', model: 'sec' }, fastWorker: { provider: 'local', model: 'fast' } },
        workspaces: [{ id: 'demo', repository: workDir, baseBranch: 'main', editMode: 'in-place' }],
      })

      let sawBriefingDelta = false
      const unsub = app.host.bus.subscribe(ev => {
        if (ev.type === 'chat.delta' && (ev.data as { source?: string })?.source === 'briefing') sawBriefingDelta = true
      })
      await api('POST', '/api/tasks', { mode: 'readonly', title: '巡检', prompt: '看一眼', workspaceId: 'demo' })
      for (let i = 0; i < 80 && !sawBriefingDelta; i++) await new Promise(r => setTimeout(r, 25))
      unsub()
      expect(sawBriefingDelta).toBe(true)

      // 自动简报正在吐字时，老板突然发话 -> 立即抢占返回 200（绝不 409）
      const bossRes = await api('POST', '/api/chat', { text: '先回答我这个问题' })
      expect(bossRes.status).toBe(200)
      expect(JSON.stringify(bossRes.body)).toContain('老板优先')

      // 老板本轮结束后，被抢占的简报自动补发落地
      let feed: Array<{ text: string; meta?: { briefing?: boolean } }> = []
      for (let i = 0; i < 60; i++) {
        feed = (await api('GET', '/api/feed')).body['items'] as typeof feed
        if (feed.some(f => f.meta?.briefing && f.text.includes('补发简报成功'))) break
        await new Promise(r => setTimeout(r, 50))
      }
      expect(feed.some(f => f.meta?.briefing && f.text.includes('补发简报成功'))).toBe(true)
      expect(feed.some(f => f.text.includes('正在整理简报前半句'))).toBe(false)
    } finally {
      await app.close()
    }
  }, 15_000)

  it('默认 receipt 模式：子进程完工只落 1 张精简回执（零主动刷屏）、下轮对话静默同步上下文，并支持按需 POST /api/tasks/:id/brief 解读', async () => {
    const dir = mkTmp('v3-receipt-mode-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })

    let sawSystemWithTaskDigest = false
    let autoBriefingCalled = false
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const messages = body.messages ?? []
        const sys = messages.filter(m => m.role === 'system').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
        const lastUser = JSON.stringify(messages.filter(m => m.role === 'user').at(-1)?.content ?? '')
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        const done = () => { if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end() } }

        if (body.model === 'sec') {
          if (lastUser.includes('DISCOVERY_FACT_42') && !sys.includes('DISCOVERY_FACT_42')) sawSystemWithTaskDigest = true
          if (lastUser.includes('后台任务已完成')) {
            autoBriefingCalled = true
            emit({ role: 'assistant', content: '按需解读：确认发现 DISCOVERY_FACT_42。' })
            emit({}, 'stop'); done(); return
          }
          emit({ role: 'assistant', content: '收到，我在主对话继续陪你聊。' })
          emit({}, 'stop'); done(); return
        }
        emit({ role: 'assistant', content: '只读结论：DISCOVERY_FACT_42 一切正常。' })
        emit({}, 'stop'); done()
      })
    })
    servers.push(srv)
    const mockPort = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))
    const app = await createBackendApp({ stateDir })
    await app.start(0)
    const base = app.server.baseUrl()
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }

    try {
      await api('PUT', '/api/providers/local', {
        name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-test-1234',
        models: [{ id: 'sec', name: 'Sec' }, { id: 'fast', name: 'Fast' }],
      })
      await api('PATCH', '/api/settings', {
        models: { secretary: { provider: 'local', model: 'sec' }, fastWorker: { provider: 'local', model: 'fast' } },
        workspaces: [{ id: 'demo', repository: workDir, baseBranch: 'main', editMode: 'in-place' }],
      })

      // 1) 跑完一个只读任务，默认 receipt 模式下主对话流零异步插入（汇报归右侧栏），绝不自动刷屏挤飞对话
      const started = await api('POST', '/api/tasks', { mode: 'readonly', title: '查健康度', prompt: '查一下', workspaceId: 'demo' })
      expect(started.status).toBe(202)
      const taskId = String(started.body['id'])
      await app.host.tasks.waitFor(taskId)
      await new Promise(r => setTimeout(r, 200))
      const feed1 = (await api('GET', '/api/feed')).body['items'] as Array<{ kind: string; taskId?: string; meta?: { briefing?: boolean } }>
      expect(feed1.filter(f => f.kind === 'delivery')).toHaveLength(0)
      expect(feed1.some(f => f.meta?.briefing)).toBe(false)
      expect(autoBriefingCalled).toBe(false)
      const tasksAfter = (await api('GET', '/api/tasks')).body['items'] as Array<{ id: string; status: string; delivery?: { summary?: string } }>
      expect(tasksAfter.find(t => t.id === taskId)?.delivery?.summary).toContain('DISCOVERY_FACT_42')

      // 2) 下一轮老板发消息时，系统静默把刚完成任务摘要注入秘书系统上下文
      const chatRes = await api('POST', '/api/chat', { text: '顺便问下刚才那个结果怎样？' })
      expect(chatRes.status).toBe(200)
      expect(sawSystemWithTaskDigest).toBe(true)

      // 3) 显式点击「让秘书解读」调 POST /api/tasks/:id/brief 才触发秘书解读
      const briefRes = await api('POST', `/api/tasks/${taskId}/brief`)
      expect(briefRes.status).toBe(202)
      let feed2: Array<{ text: string; meta?: { briefing?: boolean } }> = []
      for (let i = 0; i < 40; i++) {
        feed2 = (await api('GET', '/api/feed')).body['items'] as typeof feed2
        if (feed2.some(f => f.meta?.briefing && f.text.includes('按需解读'))) break
        await new Promise(r => setTimeout(r, 50))
      }
      expect(feed2.some(f => f.meta?.briefing && f.text.includes('按需解读'))).toBe(true)
    } finally {
      await app.close()
    }
  }, 15_000)

  it('单次无状态提炼双端复用：宽表长报告自动提炼进 delivery.brief，主上下文只注入 brief（不含宽表原文）且 task_status 列表态瘦身', async () => {
    const dir = mkTmp('v3-distill-dual-')
    const stateDir = join(dir, 'state')
    const workDir = join(dir, 'repo')
    mkdirSync(workDir, { recursive: true })

    const rawLongTable = [
      '侦察结论（基于实际读取）',
      '',
      '| # | 问题 | 证据 | 影响 | 修复方向 |',
      '| --- | --- | --- | --- | --- |',
      '| 1 | RAW_TABLE_CELL_ALPHA | lib.rs:1560 | 健康路径 O(N) | 拆锁先采样 |',
      '| 2 | RAW_TABLE_CELL_BETA | lib.rs:95 | per-slot 锁竞争 | 合并状态机 |',
    ].join('\n')

    const secSystems: string[] = []
    const secTails: string[] = []
    let distillCalls = 0
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
        const messages = body.messages ?? []
        const sys = messages.filter(m => m.role === 'system').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')
        const lastUser = JSON.stringify(messages.filter(m => m.role === 'user').at(-1)?.content ?? '')
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify({ id: 'd', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        const done = () => { if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end() } }

        if (sys.includes('后台任务结果提炼器')) {
          distillCalls += 1
          const hasGoal = lastUser.includes('锁粒度与采样瓶颈')
          emit({ role: 'assistant', content: `DISTILLED_VERDICT_99（目标对齐=${hasGoal}）\n- lib.rs:1560 健康路径退化为 O(N)\n- lib.rs:95 三把锁竞争需合并` })
          emit({}, 'stop'); done(); return
        }
        if (body.model === 'sec') {
          secSystems.push(sys)
          secTails.push(lastUser)
          emit({ role: 'assistant', content: '已收到提炼简报，直接基于两条要点继续聊。' })
          emit({}, 'stop'); done(); return
        }
        emit({ role: 'assistant', content: rawLongTable })
        emit({}, 'stop'); done()
      })
    })
    servers.push(srv)
    const mockPort = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))
    const app = await createBackendApp({ stateDir })
    await app.start(0)
    const base = app.server.baseUrl()
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }

    try {
      await api('PUT', '/api/providers/local', {
        name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-test-1234',
        models: [{ id: 'sec', name: 'Sec' }, { id: 'fast', name: 'Fast' }],
      })
      await api('PATCH', '/api/settings', {
        models: { secretary: { provider: 'local', model: 'sec' }, fastWorker: { provider: 'local', model: 'fast' } },
        workspaces: [{ id: 'demo', repository: workDir, baseBranch: 'main', editMode: 'in-place' }],
      })

      const started = await api('POST', '/api/tasks', { mode: 'readonly', title: '调度评审', prompt: '请排查锁粒度与采样瓶颈', workspaceId: 'demo' })
      expect(started.status).toBe(202)
      const taskId = String(started.body['id'])
      await app.host.tasks.waitFor(taskId)

      // 等待后台无状态提炼完成
      let taskRec: { delivery?: { summary?: string; brief?: string; briefStatus?: string } } | undefined
      for (let i = 0; i < 60; i++) {
        const list = (await api('GET', '/api/tasks')).body['items'] as Array<{ id: string; delivery?: { summary?: string; brief?: string; briefStatus?: string } }>
        taskRec = list.find(t => t.id === taskId)
        if (taskRec?.delivery?.briefStatus === 'ready') break
        await new Promise(r => setTimeout(r, 40))
      }
      expect(distillCalls).toBe(1)
      expect(taskRec?.delivery?.briefStatus).toBe('ready')
      expect(taskRec?.delivery?.brief).toContain('DISTILLED_VERDICT_99（目标对齐=true）')
      expect(taskRec?.delivery?.summary).toContain('RAW_TABLE_CELL_ALPHA')

      // 下一轮老板发消息：主秘书系统上下文注入的是提炼简报，绝不是原始 5 列表格
      const chatRes = await api('POST', '/api/chat', { text: '两条里哪条先修？' })
      expect(chatRes.status).toBe(200)
      expect(secTails.at(-1)).toContain('DISTILLED_VERDICT_99')
      expect(secTails.at(-1)).not.toContain('RAW_TABLE_CELL_ALPHA')
      expect(secSystems.at(-1)).not.toContain('DISTILLED_VERDICT_99')
    } finally {
      await app.close()
    }
  }, 15_000)
})
