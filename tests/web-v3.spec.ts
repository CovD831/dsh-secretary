/** M5.0 后端微补口红绿验收：静态安全托管、并发 409/abort、未配模型 4xx、只读轻轨精简提示词与 Playbook 热创建。 */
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
})
